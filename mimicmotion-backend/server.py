"""
FastAPI backend wrapper for Tencent/MimicMotion.
-------------------------------------------------
Exposes:
  GET  /health           -> GPU / VRAM / model readiness
  POST /api/mimicmotion  -> Accepts ref_image + ref_video, runs inference.py,
                            returns generated MP4 video bytes.

CORS is enabled so your Cloudflare Pages site (*.pages.dev or localhost)
can call this backend directly over a free Cloudflare Quick Tunnel
(`cloudflared tunnel --url http://localhost:8000`).
"""
from __future__ import annotations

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
from starlette.background import BackgroundTask

MIMIC_DIR = Path(os.environ.get("MIMICMOTION_DIR", "./MimicMotion")).resolve()
BASE_MODEL_PATH = os.environ.get(
    "MIMICMOTION_BASE_MODEL", "stabilityai/stable-video-diffusion-img2vid-xt-1-1"
)
CKPT_PATH = os.environ.get("MIMICMOTION_CKPT", "models/MimicMotion_1-1.pth")
DWPOSE_DET = MIMIC_DIR / "models" / "DWPose" / "yolox_l.onnx"
DWPOSE_POSE = MIMIC_DIR / "models" / "DWPose" / "dw-ll_ucoco_384.onnx"

app = FastAPI(title="Kinetic MimicMotion Backend", version="1.0.0")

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
    gpu = _gpu_info()
    return {
        "status": "ok",
        "service": "mimicmotion-backend",
        "mimic_dir_exists": MIMIC_DIR.exists(),
        "weights_ready": _weights_ready(),
        **gpu,
    }


def _ensure_mp4(src_path: Path, dst_path: Path) -> Path:
    """Convert WebM/MOV/other uploads into H.264 MP4 for decord/MimicMotion."""
    if src_path.suffix.lower() == ".mp4":
        shutil.copyfile(src_path, dst_path)
        return dst_path

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise HTTPException(
            status_code=500,
            detail="ffmpeg is required on the GPU server to convert WebM uploads to MP4.",
        )

    cmd = [
        ffmpeg,
        "-y",
        "-i",
        str(src_path),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-an",
        str(dst_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=f"ffmpeg conversion failed: {proc.stderr[-300:]}")
    return dst_path


def _cleanup(path: Path):
    shutil.rmtree(path, ignore_errors=True)


@app.post("/api/mimicmotion")
async def generate_mimicmotion(
    ref_image: UploadFile = File(...),
    ref_video: UploadFile = File(...),
    num_frames: int = Form(16),
    resolution: int = Form(576),
    frames_overlap: int = Form(6),
    num_inference_steps: int = Form(20),
    noise_aug_strength: float = Form(0.0),
    guidance_scale: float = Form(2.0),
    sample_stride: int = Form(2),
    fps: int = Form(15),
    seed: int = Form(42),
    enable_cpu_offload: Optional[bool] = Form(False),
):
    if not MIMIC_DIR.exists() or not (MIMIC_DIR / "inference.py").exists():
        raise HTTPException(
            status_code=503,
            detail=f"Tencent/MimicMotion repo not found at {MIMIC_DIR}. Set MIMICMOTION_DIR env var.",
        )
    if not _weights_ready():
        raise HTTPException(
            status_code=503,
            detail="MimicMotion_1-1.pth or DWPose ONNX weights missing under models/.",
        )

    num_frames = max(8, min(72, int(num_frames)))
    num_inference_steps = max(10, min(40, int(num_inference_steps)))
    resolution = max(256, min(1024, int(resolution)))
    fps = max(8, min(30, int(fps)))

    job_dir = Path(tempfile.mkdtemp(prefix="kinetic_mm_"))
    try:
        img_ext = Path(ref_image.filename or "ref.jpg").suffix or ".jpg"
        vid_ext = Path(ref_video.filename or "motion.webm").suffix or ".webm"

        raw_img = job_dir / f"ref{img_ext}"
        raw_vid = job_dir / f"raw_motion{vid_ext}"
        mp4_vid = job_dir / f"motion_{uuid.uuid4().hex[:6]}.mp4"
        out_dir = job_dir / "outputs"
        out_dir.mkdir(parents=True, exist_ok=True)

        raw_img.write_bytes(await ref_image.read())
        raw_vid.write_bytes(await ref_video.read())
        _ensure_mp4(raw_vid, mp4_vid)

        cfg = {
            "base_model_path": BASE_MODEL_PATH,
            "ckpt_path": CKPT_PATH,
            "test_case": [
                {
                    "ref_video_path": str(mp4_vid),
                    "ref_image_path": str(raw_img),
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
        if enable_cpu_offload:
            env["ENABLE_CPU_OFFLOAD"] = "1"

        cmd = [
            os.environ.get("PYTHON_BIN", "python3"),
            "inference.py",
            "--inference_config",
            str(cfg_path),
            "--output_dir",
            str(out_dir),
        ]

        proc = subprocess.run(cmd, cwd=str(MIMIC_DIR), env=env, capture_output=True, text=True)
        if proc.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail=f"MimicMotion inference failed: {proc.stderr[-600:] or proc.stdout[-600:]}",
            )

        mp4s = sorted(out_dir.glob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not mp4s:
            raise HTTPException(status_code=500, detail="inference.py completed without writing an MP4 file.")

        return FileResponse(
            path=str(mp4s[0]),
            media_type="video/mp4",
            filename=f"mimicmotion_{seed}.mp4",
            background=BackgroundTask(_cleanup, job_dir),
        )
    except HTTPException:
        _cleanup(job_dir)
        raise
    except Exception as exc:
        _cleanup(job_dir)
        return JSONResponse(status_code=500, content={"error": str(exc)})
