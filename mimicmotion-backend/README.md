# Tencent MimicMotion Backend (Free GPU Setup)

Connects **[Tencent/MimicMotion](https://github.com/Tencent/MimicMotion)** (ICML 2025) to the **Kinetic** website hosted free on Cloudflare Pages.

## Option 1 · Free Google Colab T4 GPU (Recommended)
1. Upload [`mimicmotion_colab.ipynb`](./mimicmotion_colab.ipynb) to [Google Colab](https://colab.research.google.com/).
2. Choose *Runtime → Change runtime type → T4 GPU*.
3. Run all cells. The final cell prints a free HTTPS URL like `https://random-words.trycloudflare.com`.
4. Open **Kinetic** → set *Generation Engine* to **Tencent MimicMotion** → paste that URL → click **Test** → upload a **Character Reference Photo** + load a **Motion Video** (or Webcam) → click **Generate AI Video**.

> **VRAM tip on free T4 (15 GB):** Start with **16 frames** (`16 (T4)`) and **20 steps**. Higher frame counts (`48–72`) work best on 16–24 GB+ GPUs.

## Option 2 · Your Own GPU (Local / Kaggle)
```bash
git clone https://github.com/Tencent/MimicMotion.git
pip install -r mimicmotion-backend/requirements.txt
# Download weights into MimicMotion/models/ per Tencent/MimicMotion README
MIMICMOTION_DIR=./MimicMotion uvicorn mimicmotion-backend.server:app --host 0.0.0.0 --port 8000
# Expose with free Cloudflare Quick Tunnel (no account required):
cloudflared tunnel --url http://localhost:8000
```

## License Note
- **Tencent/MimicMotion code:** Apache-2.0
- **Model weights (`tencent/MimicMotion`):** Academic, research, and education (non-commercial) use only; fine-tuned from `stabilityai/stable-video-diffusion-img2vid-xt-1-1` (Stability AI Community License).
