# Kinetic Studio

Cloudflare Workers web app for **character-in-video generation**: upload a base motion video, add **1–3 character reference images**, choose a background, enter an optional prompt, and generate a video.

## Two Modes
- **Instant Free (Browser):** Live client-side character cutout + custom background compositor with WebM export (no GPU required).
- **Full AI (Colab T4 — Wan 2.1 VACE 1.3B):** Connects via a free `trycloudflare.com` tunnel to [`wan-backend/wan_vace_colab.ipynb`](wan-backend/wan_vace_colab.ipynb), running **`Wan-AI/Wan2.1-VACE-1.3B-diffusers`** (`WanVACEPipeline`, Apache-2.0) with CPU offload, VAE tiling, automatic 5s trimming, and OOM retry.

## Why Wan 2.1 VACE 1.3B?
**Wan 2.2 Animate 14B** (`Wan-AI/Wan2.2-Animate-14B`) is ~28 GB in BF16 and ~18.4 GB even in FP8 before adding encoders and video activations, which exceeds a free Google Colab T4 (16 GB VRAM, ~12–13 GB RAM). **Wan 2.1 VACE 1.3B** fits cleanly on a T4 and supports up to 3 character reference images plus video/mask conditioning.

## Hosting
Deployed automatically on Cloudflare Workers via `wrangler.toml` (`[assets] directory = "."`).
