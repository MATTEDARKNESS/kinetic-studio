"""
Kinetic Studio Backend — Wan 2.1 VACE 1.3B (Diffusers)
------------------------------------------------------
Designed for free Google Colab T4 GPUs (16 GB VRAM, ~12-13 GB RAM).

Why Wan 2.1 VACE 1.3B instead of Wan 2.2 Animate 14B:
  Wan 2.2 Animate 14B is ~28 GB in BF16 and ~18.4 GB even in FP8 before
  encoders and video activations — it exceeds a T4's 16 GB VRAM and free
  Colab's ~12-13 GB system RAM. Wan 2.1 VACE 1.3B (Apache-2.0) fits cleanly
  with CPU offload + VAE tiling and natively accepts multiple character
  reference images + video + mask conditioning via WanVACEPipeline.

Endpoints:
  GET  /health           -> GPU / VRAM / model readiness
  POST /generate         -> Queue a character replacement job (returns job_id)
  GET  /status/{job_id}  -> Poll real step progress, warnings, or errors
  GET  /result/{job_id}  -> Download generated MP4 once status == "done"
"""
from __future__ import annotations

import gc
import os
import random
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image, ImageFilter, ImageOps

MODEL_ID = os.environ.get("WAN_MODEL_ID", "Wan-AI/Wan2.1-VACE-1.3B-diffusers")
MAX_DURATION_SEC = 5.0
DEFAULT_FPS = 16

BASE_SYSTEM_PROMPT = (
    "Recreate the exact movement, timing and camera angle of the source video. "
    "Replace the person with the character from the reference images, same face, "
    "hair and body proportions, wearing the outfit from the reference. "
    "Photorealistic, natural gym lighting, accurate martial arts technique, "
    "no text, no watermark."
)

DEFAULT_NEGATIVE_PROMPT = (
    "blurry, low quality, distorted face, extra limbs, missing limbs, "
    "deformed hands, bent skeleton, warped body, flicker, jitter, "
    "text, caption, subtitle, logo, watermark"
)

# Vertical 9:16 presets (all dimensions are exact multiples of 16 for Wan VAE + patch size)
RESOLUTION_PRESETS: Dict[str, Tuple[int, int]] = {
    "480p": (480, 832),
    "720p": (720, 1280),
}

# Frame counts obey Wan's required (4 * k + 1) rule at 16 fps
DURATION_TO_FRAMES: Dict[int, int] = {
    3: 49,  # 4 * 12 + 1 (~3.06s @ 16 fps)
    5: 81,  # 4 * 20 + 1 (~5.06s @ 16 fps)
}

# OOM single-retry fallback dimensions & frame limits
OOM_FALLBACK: Dict[str, Tuple[int, int, int, int]] = {
    # current_res -> (retry_w, retry_h, retry_frames, retry_steps)
    "720p": (480, 832, 49, 20),
    "480p": (384, 672, 33, 20),
}

app = FastAPI(title="Kinetic Studio — Wan 2.1 VACE 1.3B Backend", version="3.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Single-GPU job state
_jobs_lock = threading.Lock()
_gpu_lock = threading.Lock()
_jobs: Dict[str, dict] = {}
_pipeline = None
_seg_model = None
_seg_weights = None
_custom_runner: Optional[Callable[[dict, Path, Callable], Tuple[Path, dict]]] = None

JOBS_ROOT = Path(os.environ.get("KINETIC_JOBS_DIR", tempfile.gettempdir())) / "kinetic_wan_jobs"
JOBS_ROOT.mkdir(parents=True, exist_ok=True)


def compose_prompt(user_prompt: str) -> str:
    extra = (user_prompt or "").strip()
    if extra:
        return f"{BASE_SYSTEM_PROMPT} {extra}"
    return BASE_SYSTEM_PROMPT


def snap_wan_frames(duration_sec: float, fps: int = DEFAULT_FPS) -> int:
    """Clamp duration to <= 5s and snap frame count to Wan's (4 * k + 1) rule."""
    clamped = max(1.0, min(MAX_DURATION_SEC, float(duration_sec)))
    if clamped <= 3.1:
        return DURATION_TO_FRAMES[3]
    if clamped >= 4.5:
        return DURATION_TO_FRAMES[5]
    raw = int(round(clamped * fps))
    k = max(2, min(20, round((raw - 1) / 4)))
    return 4 * k + 1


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
    return {"cuda": False, "gpu_name": None, "vram_gb": 0.0}


def _cleanup_cuda():
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
    except Exception:
        pass


def _probe_duration_sec(video_path: Path) -> Optional[float]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    cmd = [
        ffprobe, "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        str(video_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        return None
    try:
        return float(proc.stdout.strip())
    except ValueError:
        return None


def _trim_and_extract_frames(
    video_path: Path,
    work_dir: Path,
    width: int,
    height: int,
    target_frames: int,
    fps: int = DEFAULT_FPS,
) -> Tuple[List[Image.Image], bool, Optional[str]]:
    """Trim source video to first 5s if needed and extract `target_frames` at `fps`."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed on the server.")

    orig_dur = _probe_duration_sec(video_path)
    trimmed = False
    note = None
    if orig_dur is not None and orig_dur > MAX_DURATION_SEC + 0.15:
        trimmed = True
        note = (
            f"Source video is {orig_dur:.1f}s long. "
            f"Only the first {int(MAX_DURATION_SEC)} seconds were processed to fit the T4 GPU."
        )

    frames_dir = work_dir / f"src_frames_{width}x{height}_{target_frames}"
    frames_dir.mkdir(parents=True, exist_ok=True)
    pattern = str(frames_dir / "frame_%04d.png")

    # Scale to cover target 9:16 frame, then center-crop to exact (width, height)
    vf = (
        f"fps={fps},"
        f"scale={width}:{height}:force_original_aspect_ratio=increase,"
        f"crop={width}:{height}"
    )
    cmd = [
        ffmpeg, "-y",
        "-i", str(video_path),
        "-t", f"{MAX_DURATION_SEC:.2f}",
        "-vf", vf,
        "-frames:v", str(target_frames),
        "-an",
        pattern,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg could not read the base video: {proc.stderr[-300:]}")

    paths = sorted(frames_dir.glob("frame_*.png"))
    if not paths:
        raise RuntimeError("No frames could be extracted from the base video.")

    frames = [Image.open(p).convert("RGB") for p in paths]
    # Pad tail by repeating the last frame so length matches Wan's (4*k + 1) requirement
    while len(frames) < target_frames:
        frames.append(frames[-1].copy())
    return frames[:target_frames], trimmed, note


def _load_person_segmenter():
    global _seg_model, _seg_weights
    if _seg_model is not None:
        return _seg_model, _seg_weights
    import torch
    from torchvision.models.segmentation import (
        DeepLabV3_MobileNet_V3_Large_Weights,
        deeplabv3_mobilenet_v3_large,
    )

    weights = DeepLabV3_MobileNet_V3_Large_Weights.DEFAULT
    model = deeplabv3_mobilenet_v3_large(weights=weights)
    model.eval()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(device)
    _seg_model, _seg_weights = model, weights
    return _seg_model, _seg_weights


def _build_vace_inputs(
    src_frames: List[Image.Image],
    has_custom_bg: bool,
) -> Tuple[List[Image.Image], List[Image.Image], Optional[str]]:
    """
    Build (conditioning_video, mask_video) for WanVACEPipeline.
      Mask convention (official WanVACE docs):
        - white (255): area to generate / replace
        - black (0): area to preserve from the source video
    """
    w, h = src_frames[0].size
    warning = None

    if has_custom_bg:
        # When user supplies a custom background image, allow full-frame regeneration
        # guided by the reference images + source motion cue.
        full_white = Image.new("RGB", (w, h), (255, 255, 255))
        return src_frames, [full_white.copy() for _ in src_frames], (
            "Custom background supplied: passed as a reference image to Wan 2.1 VACE 1.3B."
        )

    try:
        import numpy as np
        import torch

        model, weights = _load_person_segmenter()
        preprocess = weights.transforms()
        device = next(model.parameters()).device
        person_class_id = 15  # COCO class 15 = person

        masks: List[Image.Image] = []
        masked_video: List[Image.Image] = []
        found_any = False

        with torch.no_grad():
            for frame in src_frames:
                inp = preprocess(frame).unsqueeze(0).to(device)
                out = model(inp)["out"][0]
                pred = out.argmax(0).cpu().numpy()
                binary = (pred == person_class_id).astype(np.uint8) * 255
                if binary.sum() > 0:
                    found_any = True

                m_img = Image.fromarray(binary, mode="L").resize((w, h), Image.Resampling.NEAREST)
                # Dilate mask slightly so the replacement outfit/hair/limbs fit naturally
                m_img = m_img.filter(ImageFilter.MaxFilter(21))
                m_arr = (np.array(m_img) > 127).astype(np.uint8)

                f_arr = np.array(frame, dtype=np.uint8).copy()
                # Neutral gray inside masked region per VACE conditioning convention
                f_arr[m_arr == 1] = 128

                masks.append(Image.fromarray(m_arr * 255, mode="L").convert("RGB"))
                masked_video.append(Image.fromarray(f_arr, mode="RGB"))

        if not found_any:
            warning = (
                "No clear person silhouette detected automatically; "
                "using a centered replacement mask so generation can proceed."
            )
            return _fallback_center_mask(src_frames) + (warning,)

        return masked_video, masks, None
    except Exception as exc:
        warning = f"Person segmentation fallback used ({str(exc)[:80]})."
        return _fallback_center_mask(src_frames) + (warning,)


def _fallback_center_mask(src_frames: List[Image.Image]) -> Tuple[List[Image.Image], List[Image.Image]]:
    import numpy as np

    w, h = src_frames[0].size
    mask = np.zeros((h, w), dtype=np.uint8)
    mask[int(h * 0.08) : int(h * 0.96), int(w * 0.12) : int(w * 0.88)] = 255
    mask_rgb = Image.fromarray(mask, mode="L").convert("RGB")

    cond_frames: List[Image.Image] = []
    for frame in src_frames:
        arr = np.array(frame, dtype=np.uint8).copy()
        arr[mask == 255] = 128
        cond_frames.append(Image.fromarray(arr, mode="RGB"))
    return cond_frames, [mask_rgb.copy() for _ in src_frames]


def _get_pipeline(flow_shift: float):
    """Load Wan-AI/Wan2.1-VACE-1.3B-diffusers once with T4-safe settings."""
    global _pipeline
    import torch
    from diffusers import AutoencoderKLWan, WanVACEPipeline
    from diffusers.schedulers.scheduling_unipc_multistep import UniPCMultistepScheduler

    if _pipeline is None:
        os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
        # T4 GPUs (Turing sm_75) lack native bf16; use fp16 for transformer/text encoder
        # and fp32 for AutoencoderKLWan per official Wan Diffusers docs.
        dtype = torch.float16 if torch.cuda.is_available() else torch.float32
        vae = AutoencoderKLWan.from_pretrained(
            MODEL_ID,
            subfolder="vae",
            torch_dtype=torch.float32,
        )
        pipe = WanVACEPipeline.from_pretrained(
            MODEL_ID,
            vae=vae,
            torch_dtype=dtype,
            low_cpu_mem_usage=True,
        )
        if hasattr(pipe.vae, "enable_tiling"):
            pipe.vae.enable_tiling()
        if hasattr(pipe.vae, "enable_slicing"):
            pipe.vae.enable_slicing()
        if torch.cuda.is_available():
            pipe.enable_model_cpu_offload()
        _pipeline = pipe

    _pipeline.scheduler = UniPCMultistepScheduler.from_config(
        _pipeline.scheduler.config,
        flow_shift=flow_shift,
    )
    return _pipeline


def _is_oom_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "out of memory" in msg or "cuda error: out of memory" in msg or exc.__class__.__name__ == "OutOfMemoryError"


def _set_job(job_id: str, **updates):
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id].update(updates)


def _run_wan_attempt(
    work_dir: Path,
    base_video: Path,
    ref_paths: List[Path],
    bg_path: Optional[Path],
    prompt: str,
    width: int,
    height: int,
    num_frames: int,
    steps: int,
    seed: int,
    flow_shift: float,
    on_progress: Callable[[int, str, int, int], None],
) -> Tuple[Path, bool, Optional[str], Optional[str]]:
    import torch
    from diffusers.utils import export_to_video

    on_progress(12, "Extracting frames from base video", 0, steps)
    src_frames, trimmed, note = _trim_and_extract_frames(
        base_video, work_dir, width, height, num_frames, DEFAULT_FPS
    )

    on_progress(22, "Building person replacement mask", 0, steps)
    cond_video, mask_video, mask_warn = _build_vace_inputs(src_frames, has_custom_bg=bg_path is not None)

    ref_images = [ImageOps.fit(Image.open(p).convert("RGB"), (width, height)) for p in ref_paths]
    if bg_path is not None:
        ref_images.append(ImageOps.fit(Image.open(bg_path).convert("RGB"), (width, height)))

    on_progress(30, "Loading Wan 2.1 VACE 1.3B pipeline", 0, steps)
    pipe = _get_pipeline(flow_shift=flow_shift)

    # Free segmenter VRAM before diffusion denoising
    _cleanup_cuda()

    device = "cuda" if torch.cuda.is_available() else "cpu"
    generator = torch.Generator(device=device).manual_seed(seed)

    def step_cb(_pipe, step_idx, _timestep, callback_kwargs):
        done = step_idx + 1
        pct = 32 + int((done / max(1, steps)) * 56)
        on_progress(pct, f"Generating video (step {done}/{steps})", done, steps)
        return callback_kwargs

    on_progress(32, f"Generating video (step 0/{steps})", 0, steps)
    output = pipe(
        video=cond_video,
        mask=mask_video,
        reference_images=ref_images,
        prompt=prompt,
        negative_prompt=DEFAULT_NEGATIVE_PROMPT,
        height=height,
        width=width,
        num_frames=num_frames,
        num_inference_steps=steps,
        guidance_scale=5.0,
        generator=generator,
        callback_on_step_end=step_cb,
    )
    frames = output.frames[0]

    on_progress(92, "Encoding MP4 video", steps, steps)
    out_mp4 = work_dir / f"result_{seed}_{width}x{height}.mp4"
    export_to_video(frames, str(out_mp4), fps=DEFAULT_FPS)

    # Ensure browser-friendly H.264 yuv420p encoding when ffmpeg is available
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        h264_mp4 = work_dir / f"final_{seed}_{width}x{height}.mp4"
        proc = subprocess.run(
            [
                ffmpeg, "-y", "-i", str(out_mp4),
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                str(h264_mp4),
            ],
            capture_output=True,
        )
        if proc.returncode == 0 and h264_mp4.exists():
            out_mp4 = h264_mp4

    _cleanup_cuda()
    return out_mp4, trimmed, note, mask_warn


def _worker(job_id: str, params: dict, work_dir: Path):
    start_ts = time.time()
    try:
        with _gpu_lock:
            _set_job(job_id, status="running", progress=5, stage="Starting job")

            def on_progress(pct: int, stage: str, step: int, total: int):
                _set_job(
                    job_id,
                    progress=pct,
                    stage=stage,
                    step=step,
                    total_steps=total,
                    elapsed_sec=round(time.time() - start_ts, 1),
                )

            if _custom_runner is not None:
                out_path, meta = _custom_runner(params, work_dir, on_progress)
                _set_job(
                    job_id,
                    status="done",
                    progress=100,
                    stage="Complete",
                    output_path=str(out_path),
                    elapsed_sec=round(time.time() - start_ts, 1),
                    **meta,
                )
                return

            res_key = params["resolution_key"]
            width, height = params["width"], params["height"]
            num_frames = params["num_frames"]
            steps = params["steps"]
            flow_shift = 5.0 if res_key == "720p" else 3.0

            try:
                out_mp4, trimmed, note, mask_warn = _run_wan_attempt(
                    work_dir=work_dir,
                    base_video=params["base_video"],
                    ref_paths=params["ref_paths"],
                    bg_path=params["bg_path"],
                    prompt=params["composed_prompt"],
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    steps=steps,
                    seed=params["seed"],
                    flow_shift=flow_shift,
                    on_progress=on_progress,
                )
                _set_job(
                    job_id,
                    status="done",
                    progress=100,
                    stage="Complete",
                    output_path=str(out_mp4),
                    trimmed=trimmed,
                    note=note,
                    warning=mask_warn,
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    elapsed_sec=round(time.time() - start_ts, 1),
                )
            except Exception as first_exc:
                if not _is_oom_error(first_exc):
                    raise
                # Automatic single retry at lower resolution and fewer frames
                _cleanup_cuda()
                fb_w, fb_h, fb_frames, fb_steps = OOM_FALLBACK.get(res_key, (384, 672, 33, 20))
                oom_note = (
                    f"GPU ran out of memory at {width}x{height} ({num_frames} frames). "
                    f"Retried automatically at {fb_w}x{fb_h} ({fb_frames} frames)."
                )
                _set_job(
                    job_id,
                    retried_oom=True,
                    warning=oom_note,
                    width=fb_w,
                    height=fb_h,
                    num_frames=fb_frames,
                    stage=f"Out of memory — retrying at {fb_w}x{fb_h}, {fb_frames} frames",
                    progress=15,
                )
                try:
                    out_mp4, trimmed, note, mask_warn = _run_wan_attempt(
                        work_dir=work_dir,
                        base_video=params["base_video"],
                        ref_paths=params["ref_paths"],
                        bg_path=params["bg_path"],
                        prompt=params["composed_prompt"],
                        width=fb_w,
                        height=fb_h,
                        num_frames=fb_frames,
                        steps=fb_steps,
                        seed=params["seed"],
                        flow_shift=3.0,
                        on_progress=on_progress,
                    )
                    combined_warn = f"{oom_note} {mask_warn}".strip() if mask_warn else oom_note
                    _set_job(
                        job_id,
                        status="done",
                        progress=100,
                        stage="Complete (retried at lower resolution)",
                        output_path=str(out_mp4),
                        trimmed=trimmed,
                        note=note,
                        warning=combined_warn,
                        width=fb_w,
                        height=fb_h,
                        num_frames=fb_frames,
                        retried_oom=True,
                        elapsed_sec=round(time.time() - start_ts, 1),
                    )
                except Exception as retry_exc:
                    _cleanup_cuda()
                    if _is_oom_error(retry_exc):
                        raise RuntimeError(
                            "CUDA ran out of memory even after retrying at "
                            f"{fb_w}x{fb_h} with {fb_frames} frames. "
                            "Try a 3s clip at 480p or restart the Colab runtime to clear VRAM."
                        ) from retry_exc
                    raise
    except Exception as exc:
        _cleanup_cuda()
        _set_job(
            job_id,
            status="error",
            stage="Failed",
            error=str(exc)[:600],
            elapsed_sec=round(time.time() - start_ts, 1),
        )


@app.get("/health")
def health():
    with _jobs_lock:
        active = sum(1 for j in _jobs.values() if j["status"] in ("queued", "running"))
    return {
        "status": "ok",
        "service": "kinetic-wan-vace-backend",
        "model": MODEL_ID,
        "pipeline_loaded": _pipeline is not None,
        "active_jobs": active,
        "max_duration_sec": int(MAX_DURATION_SEC),
        "default_fps": DEFAULT_FPS,
        "default_resolution": "480p (480x832)",
        **_gpu_info(),
    }


@app.post("/generate")
async def generate(
    base_video: UploadFile = File(...),
    character_images: List[UploadFile] = File(...),
    background_image: Optional[UploadFile] = File(None),
    prompt: str = Form(""),
    duration: float = Form(3.0),
    resolution: str = Form("480p"),
    seed: int = Form(-1),
    num_inference_steps: int = Form(25),
):
    if not character_images or len(character_images) < 1:
        raise HTTPException(status_code=400, detail="Upload at least 1 character reference image.")
    if len(character_images) > 3:
        raise HTTPException(status_code=400, detail="You can upload at most 3 character reference images.")

    res_key = resolution.strip().lower()
    if res_key not in RESOLUTION_PRESETS:
        raise HTTPException(status_code=400, detail="resolution must be '480p' or '720p'.")

    width, height = RESOLUTION_PRESETS[res_key]
    num_frames = snap_wan_frames(duration, DEFAULT_FPS)
    steps = max(10, min(40, int(num_inference_steps)))
    actual_seed = random.randint(0, 2**31 - 1) if int(seed) < 0 else int(seed)
    composed = compose_prompt(prompt)

    job_id = uuid.uuid4().hex[:12]
    work_dir = JOBS_ROOT / job_id
    work_dir.mkdir(parents=True, exist_ok=True)

    vid_ext = Path(base_video.filename or "base.mp4").suffix or ".mp4"
    base_video_path = work_dir / f"base_video{vid_ext}"
    base_video_path.write_bytes(await base_video.read())

    # Check base video length immediately so caller gets an upfront note if > 5s
    orig_dur = _probe_duration_sec(base_video_path)
    trimmed = False
    note = None
    if orig_dur is not None and orig_dur > MAX_DURATION_SEC + 0.15:
        trimmed = True
        note = (
            f"Source video is {orig_dur:.1f}s long. "
            f"Only the first {int(MAX_DURATION_SEC)} seconds will be processed."
        )

    ref_paths: List[Path] = []
    for idx, img_file in enumerate(character_images):
        ext = Path(img_file.filename or f"char_{idx}.png").suffix or ".png"
        p = work_dir / f"char_{idx}{ext}"
        p.write_bytes(await img_file.read())
        ref_paths.append(p)

    bg_path: Optional[Path] = None
    if background_image is not None and background_image.filename:
        ext = Path(background_image.filename).suffix or ".jpg"
        bg_path = work_dir / f"bg{ext}"
        bg_path.write_bytes(await background_image.read())

    job_record = {
        "job_id": job_id,
        "status": "queued",
        "progress": 0,
        "stage": "Queued",
        "step": 0,
        "total_steps": steps,
        "model": MODEL_ID,
        "width": width,
        "height": height,
        "resolution": res_key,
        "num_frames": num_frames,
        "fps": DEFAULT_FPS,
        "seed": actual_seed,
        "composed_prompt": composed,
        "trimmed": trimmed,
        "note": note,
        "warning": None,
        "error": None,
        "retried_oom": False,
        "elapsed_sec": 0.0,
        "output_path": None,
        "created_at": time.time(),
    }
    with _jobs_lock:
        _jobs[job_id] = job_record

    params = {
        "base_video": base_video_path,
        "ref_paths": ref_paths,
        "bg_path": bg_path,
        "composed_prompt": composed,
        "resolution_key": res_key,
        "width": width,
        "height": height,
        "num_frames": num_frames,
        "steps": steps,
        "seed": actual_seed,
    }
    threading.Thread(target=_worker, args=(job_id, params, work_dir), daemon=True).start()

    return JSONResponse(
        status_code=202,
        content={
            "job_id": job_id,
            "status": "queued",
            "model": MODEL_ID,
            "width": width,
            "height": height,
            "num_frames": num_frames,
            "fps": DEFAULT_FPS,
            "seed": actual_seed,
            "trimmed": trimmed,
            "note": note,
            "composed_prompt": composed,
        },
    )


@app.get("/status/{job_id}")
def status(job_id: str):
    with _jobs_lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found (Colab may have restarted).")
        return {k: v for k, v in job.items() if k != "output_path"}


@app.get("/result/{job_id}")
def result(job_id: str):
    with _jobs_lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found (Colab may have restarted).")
        if job["status"] == "error":
            raise HTTPException(status_code=500, detail=job.get("error") or "Generation failed.")
        if job["status"] != "done" or not job.get("output_path"):
            raise HTTPException(status_code=409, detail=f"Job is still {job['status']}.")
        out_path = Path(job["output_path"])
        seed = job["seed"]

    if not out_path.exists():
        raise HTTPException(status_code=404, detail="Generated video file is missing on server.")

    return FileResponse(
        path=str(out_path),
        media_type="video/mp4",
        filename=f"kinetic_wan_vace_{seed}.mp4",
    )
