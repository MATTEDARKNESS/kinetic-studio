"""
FastAPI backend for Kinetic Character-in-Video Studio.
------------------------------------------------------
Pipeline on POST /api/mimicmotion:
  1. Remove old background from character reference using `rembg` (when composing).
  2. Prepare new background:
       - bg_mode == "upload": cover-fit uploaded bg_image (576x1024)
       - bg_mode == "prompt": generate real AI background via SDXL-Turbo
         (flushes VRAM before running MimicMotion so T4 15GB stays healthy!)
       - bg_mode == "preset": uses client-sent composite_ref directly
  3. Composite character onto new background (centered + soft ground shadow).
  4. Run official Tencent/MimicMotion (inference.py) to animate the character
     inside the new background using the driving motion video.
"""
from __future__ import annotations

import gc
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path
from typing import Optional

import yaml
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image, ImageDraw, ImageFilter, ImageOps
from starlette.background import BackgroundTask

MIMIC_DIR = Path(os.environ.get("MIMICMOTION_DIR", "./MimicMotion")).resolve()
BASE_MODEL_PATH = os.environ.get(
    "MIMICMOTION_BASE_MODEL", "stabilityai/stable-video-diffusion-img2vid-xt-1-1"
)
BG_MODEL_ID = os.environ.get("BG_MODEL_ID", "stabilityai/sdxl-turbo")
CKPT_PATH = os.environ.get("MIMICMOTION_CKPT", "models/MimicMotion_1-1.pth")
DWPOSE_DET = MIMIC_DIR / "models" / "DWPose" / "yolox_l.onnx"
DWPOSE_POSE = MIMIC_DIR / "models" / "DWPose" / "dw-ll_ucoco_384.onnx"

app = FastAPI(title="Kinetic MimicMotion + AI Background Backend", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _gpu_info() -> dict:
    try:
        import torch

        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            return {
                "cuda": True,
                "gpu_name": props.name,
                "vram_gb": round(props.total_memory / (1024**3), 1),
            }
    except Exception:
        pass
    return {"cuda": False, "gpu_name": None, "vram_gb": 0}


def _weights_ready() -> bool:
    ckpt_file = (MIMIC_DIR / CKPT_PATH) if not Path(CKPT_PATH).is_absolute() else Path(CKPT_PATH)
    return ckpt_file.exists() and DWPOSE_DET.exists() and DWPOSE_POSE.exists()


@app.get("/health")
def health():
    return {
        "status": "ok",
        "service": "kinetic-mimicmotion-v2",
        "mimic_dir_exists": MIMIC_DIR.exists(),
        "weights_ready": _weights_ready(),
        **_gpu_info(),
    }


def _ensure_mp4(src_path: Path, dst_path: Path) -> Path:
    if src_path.suffix.lower() == ".mp4":
        shutil.copyfile(src_path, dst_path)
        return dst_path
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise HTTPException(status_code=500, detail="ffmpeg is required to convert WebM to MP4.")
    cmd = [
        ffmpeg, "-y", "-i", str(src_path),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an",
        str(dst_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=f"ffmpeg failed: {proc.stderr[-300:]}")
    return dst_path


def _cutout_character(img_path: Path) -> Image.Image:
    raw = Image.open(img_path).convert("RGBA")
    try:
        from rembg import remove

        return remove(raw)
    except Exception:
        return raw


def _generate_bg_image(prompt: str, width: int = 576, height: int = 1024) -> Image.Image:
    import torch
    from diffusers import AutoPipelineForText2Image

    pipe = AutoPipelineForText2Image.from_pretrained(
        BG_MODEL_ID,
        torch_dtype=torch.float16 if torch.cuda.is_available() else torch.float32,
        variant="fp16" if torch.cuda.is_available() else None,
    )
    if torch.cuda.is_available():
        pipe.to("cuda")

    full_prompt = f"{prompt}, cinematic photography background environment, wide empty scene, no people, high detail"
    img = pipe(prompt=full_prompt, num_inference_steps=4, guidance_scale=0.0, width=width, height=height).images[0]

    # Free VRAM immediately before MimicMotion runs
    del pipe
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    return img.convert("RGBA")


def _compose_character_on_bg(char_rgba: Image.Image, bg_rgba: Image.Image, width: int = 576, height: int = 1024) -> Image.Image:
    bg = ImageOps.fit(bg_rgba.convert("RGBA"), (width, height), method=Image.Resampling.LANCZOS)

    # Fit character cleanly inside 78% of frame height
    bbox = char_rgba.getbbox()
    if bbox:
        char_rgba = char_rgba.crop(bbox)
    cw, ch = char_rgba.size
    target_h = int(height * 0.78)
    scale = target_h / max(1, ch)
    nw, nh = max(1, int(cw * scale)), max(1, int(ch * scale))
    if nw > int(width * 0.9):
        s2 = (width * 0.9) / nw
        nw, nh = int(nw * s2), int(nh * s2)
    char_resized = char_rgba.resize((nw, nh), Image.Resampling.LANCZOS)

    x = (width - nw) // 2
    foot_y = int(height * 0.93)
    y = foot_y - nh

    # Soft ground shadow
    shadow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(shadow)
    draw.ellipse(
        [x + int(nw * 0.12), foot_y - 16, x + int(nw * 0.88), foot_y + 18],
        fill=(0, 0, 0, 125),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(14))

    composed = Image.alpha_composite(bg, shadow)
    composed.alpha_composite(char_resized, (x, y))
    return composed.convert("RGB")


def _cleanup(path: Path):
    shutil.rmtree(path, ignore_errors=True)


@app.post("/api/mimicmotion")
async def generate_mimicmotion(
    ref_image: UploadFile = File(...),
    ref_video: UploadFile = File(...),
    bg_mode: str = Form("preset"),
    bg_prompt: str = Form(""),
    bg_image: Optional[UploadFile] = File(None),
    composite_ref: Optional[UploadFile] = File(None),
    num_frames: int = Form(16),
    resolution: int = Form(576),
    frames_overlap: int = Form(6),
    num_inference_steps: int = Form(20),
    noise_aug_strength: float = Form(0.0),
    guidance_scale: float = Form(2.0),
    sample_stride: int = Form(2),
    fps: int = Form(15),
    seed: int = Form(42),
):
    if not MIMIC_DIR.exists() or not (MIMIC_DIR / "inference.py").exists():
        raise HTTPException(status_code=503, detail=f"MimicMotion not found at {MIMIC_DIR}")
    if not _weights_ready():
        raise HTTPException(status_code=503, detail="MimicMotion weights missing under models/.")

    num_frames = max(8, min(72, int(num_frames)))
    num_inference_steps = max(10, min(40, int(num_inference_steps)))
    resolution = max(256, min(1024, int(resolution)))
    width, height = resolution, int(round(resolution * 16 / 9 / 8) * 8)

    job_dir = Path(tempfile.mkdtemp(prefix="kinetic_mm_"))
    try:
        raw_img = job_dir / f"char{Path(ref_image.filename or 'char.jpg').suffix or '.jpg'}"
        raw_img.write_bytes(await ref_image.read())

        raw_vid = job_dir / f"raw{Path(ref_video.filename or 'motion.webm').suffix or '.webm'}"
        raw_vid.write_bytes(await ref_video.read())
        mp4_vid = job_dir / f"motion_{uuid.uuid4().hex[:6]}.mp4"
        _ensure_mp4(raw_vid, mp4_vid)

        final_ref = job_dir / "final_ref.jpg"
        if bg_mode == "preset" and composite_ref is not None:
            final_ref.write_bytes(await composite_ref.read())
        elif bg_mode == "base_video":
            frame0 = job_dir / "base_frame0.png"
            ffmpeg = shutil.which("ffmpeg")
            if ffmpeg:
                subprocess.run(
                    [ffmpeg, "-y", "-i", str(mp4_vid), "-frames:v", "1", str(frame0)],
                    capture_output=True,
                )
            if frame0.exists():
                char_cut = _cutout_character(raw_img)
                bg_rgba = Image.open(frame0).convert("RGBA")
                _compose_character_on_bg(char_cut, bg_rgba, width, height).save(final_ref, quality=94)
            else:
                shutil.copyfile(raw_img, final_ref)
        elif bg_mode == "upload" and bg_image is not None:
            bg_path = job_dir / f"bg{Path(bg_image.filename or 'bg.jpg').suffix or '.jpg'}"
            bg_path.write_bytes(await bg_image.read())
            char_cut = _cutout_character(raw_img)
            bg_rgba = Image.open(bg_path).convert("RGBA")
            _compose_character_on_bg(char_cut, bg_rgba, width, height).save(final_ref, quality=94)
        elif bg_mode == "prompt" and bg_prompt.strip():
            char_cut = _cutout_character(raw_img)
            bg_rgba = _generate_bg_image(bg_prompt.strip(), width=width, height=height)
            _compose_character_on_bg(char_cut, bg_rgba, width, height).save(final_ref, quality=94)
        else:
            shutil.copyfile(raw_img, final_ref)

        out_dir = job_dir / "outputs"
        out_dir.mkdir(parents=True, exist_ok=True)

        cfg = {
            "base_model_path": BASE_MODEL_PATH,
            "ckpt_path": CKPT_PATH,
            "test_case": [
                {
                    "ref_video_path": str(mp4_vid),
                    "ref_image_path": str(final_ref),
                    "num_frames": num_frames,
                    "resolution": resolution,
                    "frames_overlap": min(frames_overlap, max(1, num_frames // 4)),
                    "num_inference_steps": num_inference_steps,
                    "noise_aug_strength": noise_aug_strength,
                    "guidance_scale": guidance_scale,
                    "sample_stride": sample_stride,
                    "fps": fps,
                    "seed": seed,
                }
            ],
        }
        cfg_path = job_dir / "run_config.yaml"
        cfg_path.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")

        env = os.environ.copy()
        env["PYTORCH_CUDA_ALLOC_CONF"] = "max_split_size_mb:256"
        cmd = [
            os.environ.get("PYTHON_BIN", "python3"),
            "inference.py",
            "--inference_config", str(cfg_path),
            "--output_dir", str(out_dir),
        ]
        proc = subprocess.run(cmd, cwd=str(MIMIC_DIR), env=env, capture_output=True, text=True)
        if proc.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail=f"MimicMotion failed: {proc.stderr[-500:] or proc.stdout[-500:]}",
            )

        mp4s = sorted(out_dir.glob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not mp4s:
            raise HTTPException(status_code=500, detail="No MP4 produced.")

        return FileResponse(
            path=str(mp4s[0]),
            media_type="video/mp4",
            filename=f"kinetic_mimicmotion_{seed}.mp4",
            background=BackgroundTask(_cleanup, job_dir),
        )
    except HTTPException:
        _cleanup(job_dir)
        raise
    except Exception as exc:
        _cleanup(job_dir)
        return JSONResponse(status_code=500, content={"error": str(exc)})
