# Kinetic — Free AI Video Generator & Real-Time Motion Tracker

Zero-cost, browser-native AI video studio powered by real-time optical flow motion tracking — ready to host for **$0/month on Cloudflare Pages**.

## What’s Included
- **Real-time client-side motion tracker (`js/tracker.js`)**:
  - Sparse block-matching optical flow (`10×6` up to `22×12`)
  - Persistent feature points with motion trails
  - Custom ROI bounding-box template lock (drag directly on the canvas)
  - Frame-difference silhouette tracking & decaying motion heatmap
  - Manual motion-path spline drawing (steer static images or scenes)
  - Camera `panX`, `panY`, `zoom`, and energy estimation
- **Motion-driven AI video synthesizer (`js/generator.js`)**:
  - 8 distinct real-time styles: `Cinema`, `Anime`, `Neon`, `Ink`, `Thermal`, `Depth`, `Holo`, `Oil`
  - Prompt-aware atmosphere & particle system (rain, embers, snow, sparks, mist) advected by tracked motion
  - Split-screen before/after compare wipe
  - Exports real playable **`.webm` videos** via `MediaRecorder`
- **Motion Data & ControlNet Export**:
  - Live motion telemetry curves + downloadable **JSON** and **CSV** keyframes
- **3 built-in cinematic demo scenes** (`Tokyo Rain`, `Basalt Cliffs`, `Studio Light`) plus **Webcam**, **Upload Video**, and **Upload Image** support.

## Deploy Free on Cloudflare Pages

### Option 1: Drag & Drop (no CLI)
1. Go to **Cloudflare Dashboard** → *Workers & Pages* → *Create* → *Pages* → **Upload assets**.
2. Upload the contents of this folder (`kinetic-studio/`). No build command required.

### Option 2: Wrangler CLI
```bash
npx wrangler pages deploy ./kinetic-studio --project-name=kinetic-studio
```

### Optional: Free Daily Workers AI Keyframes
Uncomment the `[ai]` section in `wrangler.toml` (or add a Workers AI binding named `AI` in Pages settings) to activate `/api/generate` using Cloudflare's free daily allocation (10,000 Neurons/day).

## Local Preview
```bash
python3 -m http.server 8080 --directory ./kinetic-studio
```
Then open `http://localhost:8080`.
