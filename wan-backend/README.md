# Wan 2.1 VACE 1.3B Backend (Free Colab T4)

Replaces the older skeleton-warp backend with **[Wan 2.1 VACE 1.3B](https://huggingface.co/Wan-AI/Wan2.1-VACE-1.3B-diffusers)** (`WanVACEPipeline`, Apache-2.0) running on Google Colab's free **T4 GPU (16 GB VRAM)**.

## Why Wan 2.1 VACE 1.3B instead of Wan 2.2 Animate 14B?
- **Wan 2.2 Animate 14B** (`Wan-AI/Wan2.2-Animate-14B`) is ~28 GB in BF16 and **~18.4 GB even in FP8** before adding encoders and video activations — it does not fit cleanly on a free T4 (16 GB VRAM, ~12–13 GB system RAM).
- **Wan 2.1 VACE 1.3B** fits a T4 with CPU offload + VAE tiling and supports **1–3 character reference images**, video + person mask conditioning, and exact movement/timing transfer.

## API Endpoints
- `GET /health` — returns GPU name, VRAM, model ID, and active job count.
- `POST /generate` — accepts `base_video`, 1–3 `character_images`, optional `background_image`, `prompt`, `duration` (`3` or `5`, capped at 5s), `resolution` (`480p` default `480×832` vertical 9:16, or `720p` `720×1280`), and optional `seed`.
- `GET /status/{job_id}` — returns live progress (`0–100%`), stage, denoising step, OOM retry warnings, or plain-language errors.
- `GET /result/{job_id}` — returns the generated MP4 video once finished.

## Quick Start
1. Open [`wan_vace_colab.ipynb`](./wan_vace_colab.ipynb) in Google Colab.
2. Select **Runtime → Change runtime type → T4 GPU**.
3. Run all cells in order.
4. Copy the printed `https://*.trycloudflare.com` URL and paste it into Kinetic Studio under **Full AI (Colab)**.
