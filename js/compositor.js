/**
 * Kinetic 2-Character + Base Video Scene Compositor
 * -------------------------------------------------
 * - Supports 1 OR 2 independent character slots (with individual
 *   reference photo, auto/AI cutout, position, size, and pose target).
 * - Supports 4 background modes:
 *     'base_video' -> uses the uploaded Base / Reference Video itself!
 *     'preset'     -> Tokyo Rain / Basalt Cliffs / Studio Light
 *     'prompt'     -> atmospheric prompt-driven scene (AI-generated on Colab)
 *     'upload'     -> user's custom background photo or looping video
 * - Pure alpha cutout with zero bounding-box halo (strict green-screen
 *   despill + hard alpha floor + isolated lighting-wrap mask).
 * - Motion capture drives Character 1 from Person 1 and Character 2
 *   from Person 2 (MediaPipe Pose numPoses=2) OR optical flow fallback.
 */
(function (global) {
  'use strict';

  const VISION_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
  const SEG_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';

  const BG_PRESETS = {
    tokyo: { label: 'Tokyo Rain', src: 'assets/scene_runner.jpg', weather: 'rain', tint: [245, 175, 85] },
    cliffs: { label: 'Basalt Cliffs', src: 'assets/scene_drone.jpg', weather: 'mist', tint: [220, 195, 155] },
    studio: { label: 'Studio Light', src: 'assets/scene_dancer.jpg', weather: 'dust', tint: [245, 195, 125] },
  };

  function parseBgPrompt(text) {
    const p = (text || '').toLowerCase();
    let palette = ['#101828', '#1e293b', '#c27834'];
    let weather = 'dust';
    let tint = [245, 175, 95];
    let mood = 'dusk';

    if (/beach|tropical|ocean|island|sea|summer/.test(p)) {
      palette = ['#0ea5e9', '#38bdf8', '#f59e0b']; weather = 'dust'; tint = [255, 224, 150]; mood = 'sunny';
    } else if (/tokyo|cyberpunk|neon|city|street|alley|night/.test(p)) {
      palette = ['#090d16', '#16243d', '#0f766e']; weather = 'rain'; tint = [45, 212, 191]; mood = 'night';
    } else if (/snow|winter|arctic|ice|mountain|aurora/.test(p)) {
      palette = ['#0b1628', '#1e3a5f', '#7dd3fc']; weather = 'snow'; tint = [165, 225, 255]; mood = 'winter';
    } else if (/fire|volcan|lava|mars|desert|sunset|canyon/.test(p)) {
      palette = ['#1f110c', '#7c2d12', '#f59e0b']; weather = 'embers'; tint = [251, 146, 60]; mood = 'sunset';
    } else if (/forest|jungle|nature|garden|green|woods/.test(p)) {
      palette = ['#0a1912', '#14532d', '#4ade80']; weather = 'mist'; tint = [134, 239, 172]; mood = 'nature';
    } else if (/white|clean|minimal|studio|bright/.test(p)) {
      palette = ['#e5e7eb', '#d1d5db', '#f9fafb']; weather = 'none'; tint = [245, 245, 245]; mood = 'studio';
    } else if (/space|galaxy|cosmos|moon|planet|sci-fi/.test(p)) {
      palette = ['#05060b', '#0f172a', '#1d4ed8']; weather = 'stars'; tint = [147, 197, 253]; mood = 'space';
    }
    if (/rain|storm|monsoon/.test(p)) weather = 'rain';
    if (/snow|blizzard/.test(p)) weather = 'snow';
    if (/ember|spark|fire/.test(p)) weather = 'embers';
    if (/fog|mist|haze/.test(p)) weather = 'mist';
    return { palette, weather, tint, mood };
  }

  function makeCharacterSlot(id, defaults = {}) {
    const rawCanvas = document.createElement('canvas');
    const cutCanvas = document.createElement('canvas');
    const tintCanvas = document.createElement('canvas');
    return {
      id,
      enabled: defaults.enabled ?? (id === 0),
      img: null,
      rawFile: null,
      rawCanvas,
      rawCtx: rawCanvas.getContext('2d', { willReadFrequently: true }),
      cutCanvas,
      cutCtx: cutCanvas.getContext('2d', { willReadFrequently: true }),
      tintCanvas,
      tintCtx: tintCanvas.getContext('2d'),
      removeBg: true,
      edgeThreshold: 40,
      cutoutMethod: 'chroma', // chroma | ai | none
      scale: defaults.scale ?? 0.80,
      x: defaults.x ?? (id === 0 ? 0.5 : 0.68),
      y: defaults.y ?? 0.54,
      poseTarget: defaults.poseTarget ?? (id === 0 ? 0 : 1), // 0 = Person 1, 1 = Person 2
      bounds: { cx: 0.5, cy: 0.5, w: 0.25, h: 0.7 }, // updated each frame for drag hit-test
    };
  }

  class CharacterCompositor {
    constructor(width = 1280, height = 720) {
      this.width = width;
      this.height = height;

      this.outCanvas = document.createElement('canvas');
      this.outCanvas.width = width;
      this.outCanvas.height = height;
      this.outCtx = this.outCanvas.getContext('2d');

      this.slots = [
        makeCharacterSlot(0, { enabled: true, x: 0.5, y: 0.54, scale: 0.82, poseTarget: 0 }),
        makeCharacterSlot(1, { enabled: false, x: 0.68, y: 0.54, scale: 0.78, poseTarget: 1 }),
      ];

      this.segmenter = null;
      this.segLoading = false;

      // Global blending
      this.lightingMatch = 0.36;
      this.shadowStrength = 0.52;
      this.motionStrength = 0.82;

      // Background
      this.bgMode = 'preset'; // preset | base_video | prompt | upload
      this.bgPreset = 'tokyo';
      this.bgPrompt = 'Rainy neon Tokyo street at night, warm amber reflections';
      this.bgPromptStyle = parseBgPrompt(this.bgPrompt);
      this.presetImages = {};
      this.bgUploadedImage = null;
      this.bgUploadedVideo = document.createElement('video');
      this.bgUploadedVideo.muted = true;
      this.bgUploadedVideo.loop = true;
      this.bgUploadedVideo.playsInline = true;
      this.bgIsVideo = false;
      this.bgObjectUrl = null;

      // Atmospheric particles
      this.particles = Array.from({ length: 85 }, () => ({
        x: Math.random(), y: Math.random(),
        s: 0.8 + Math.random() * 2.4,
        sp: 0.35 + Math.random() * 0.9,
        a: 0.24 + Math.random() * 0.52,
      }));

      // Recorder
      this.recording = false;
      this.recorder = null;
      this.chunks = [];
      this.recStart = 0;
      this.recDuration = 5;

      this.preloadPresets();
    }

    preloadPresets() {
      Object.entries(BG_PRESETS).forEach(([key, cfg]) => {
        const img = new Image();
        img.src = cfg.src;
        img.onload = () => { this.presetImages[key] = img; };
      });
    }

    setCharacterImage(slotIdx, img, rawFile = null) {
      const slot = this.slots[slotIdx];
      if (!slot) return;
      slot.img = img;
      slot.rawFile = rawFile;
      slot.enabled = true;

      const maxDim = 960;
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      const scale = Math.min(1, maxDim / Math.max(iw, ih));
      const w = Math.max(1, Math.round(iw * scale));
      const h = Math.max(1, Math.round(ih * scale));

      slot.rawCanvas.width = w;
      slot.rawCanvas.height = h;
      slot.rawCtx.clearRect(0, 0, w, h);
      slot.rawCtx.drawImage(img, 0, 0, w, h);

      slot.cutCanvas.width = w;
      slot.cutCanvas.height = h;
      slot.tintCanvas.width = w;
      slot.tintCanvas.height = h;

      // If turning on Character 2, spread them neatly side by side
      if (slotIdx === 1 && Math.abs(this.slots[0].x - 0.5) < 0.04) {
        this.slots[0].x = 0.34;
        this.slots[1].x = 0.66;
      }

      this.rebuildCutout(slotIdx);
    }

    rebuildCutout(slotIdx) {
      const slot = this.slots[slotIdx];
      if (!slot || !slot.rawCanvas.width) return;
      const w = slot.rawCanvas.width;
      const h = slot.rawCanvas.height;

      if (!slot.removeBg) {
        slot.cutCtx.clearRect(0, 0, w, h);
        slot.cutCtx.drawImage(slot.rawCanvas, 0, 0);
        slot.cutoutMethod = 'none';
        return;
      }

      const imgData = slot.rawCtx.getImageData(0, 0, w, h);
      const d = imgData.data;

      // Sample border pixels to detect uniform studio/chroma backdrop
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      const sample = (x, y) => {
        const i = (y * w + x) * 4;
        sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; cnt++;
      };
      for (let x = 0; x < w; x += Math.max(1, Math.floor(w / 24))) {
        sample(x, 2);
        sample(x, Math.min(h - 1, 10));
      }
      for (let y = 0; y < Math.floor(h * 0.72); y += Math.max(1, Math.floor(h / 20))) {
        sample(2, y);
        sample(w - 3, y);
      }
      const br = sr / Math.max(1, cnt);
      const bg = sg / Math.max(1, cnt);
      const bb = sb / Math.max(1, cnt);
      const isGreenScreen = bg > br + 28 && bg > bb + 24;
      const isBlueScreen = bb > br + 28 && bb > bg + 20;

      const thr = slot.edgeThreshold * 2.25;
      const soft = 26;

      for (let p = 0; p < d.length; p += 4) {
        const r = d[p], g = d[p + 1], b = d[p + 2];
        let alpha = 255;

        if (isGreenScreen) {
          // Strong green-dominance check handles uneven studio green shadows cleanly
          const maxRB = Math.max(r, b);
          const greenDiff = g - maxRB;
          if (greenDiff > 18) {
            alpha = greenDiff > 34 ? 0 : Math.round(((34 - greenDiff) / 16) * 255);
          } else {
            const dist = Math.hypot(r - br, g - bg, b - bb);
            if (dist < thr) alpha = 0;
            else if (dist < thr + soft) alpha = Math.round(((dist - thr) / soft) * 255);
          }
          // Despill green fringe around hair/white shoes
          if (alpha > 0 && g > maxRB + 4) {
            d[p + 1] = Math.round(maxRB + (g - maxRB) * 0.12);
          }
        } else if (isBlueScreen) {
          const maxRG = Math.max(r, g);
          const blueDiff = b - maxRG;
          if (blueDiff > 18) {
            alpha = blueDiff > 34 ? 0 : Math.round(((34 - blueDiff) / 16) * 255);
          }
          if (alpha > 0 && b > maxRG + 4) {
            d[p + 2] = Math.round(maxRG + (b - maxRG) * 0.12);
          }
        } else {
          const dist = Math.hypot(r - br, g - bg, b - bb);
          if (dist < thr) alpha = 0;
          else if (dist < thr + soft) alpha = Math.round(((dist - thr) / soft) * 255);
        }

        // Hard floor eliminates faint residual rectangular halos completely!
        d[p + 3] = alpha < 48 ? 0 : alpha > 228 ? 255 : alpha;
      }

      slot.cutCtx.putImageData(imgData, 0, 0);
      slot.cutoutMethod = 'chroma';
    }

    async runAICutout(slotIdx) {
      const slot = this.slots[slotIdx];
      if (!slot || !slot.img) return { ok: false, reason: 'No character image loaded' };
      try {
        if (!this.segmenter) {
          if (this.segLoading) return { ok: false, reason: 'Segmenter busy' };
          this.segLoading = true;
          const vision = await import(/* @vite-ignore */ `${VISION_CDN}/+esm`);
          const fileset = await vision.FilesetResolver.forVisionTasks(`${VISION_CDN}/wasm`);
          this.segmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: SEG_MODEL_URL, delegate: 'CPU' },
            runningMode: 'IMAGE',
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
          this.segLoading = false;
        }

        const res = this.segmenter.segment(slot.rawCanvas);
        const maskObj = res && res.confidenceMasks && res.confidenceMasks[0];
        if (!maskObj) throw new Error('No person mask detected');

        const w = slot.rawCanvas.width;
        const h = slot.rawCanvas.height;
        const src = slot.rawCtx.getImageData(0, 0, w, h);
        const out = new ImageData(new Uint8ClampedArray(src.data), w, h);
        const probs = maskObj.getAsFloat32Array();
        const th = Math.max(0.2, Math.min(0.85, slot.edgeThreshold / 100));

        for (let i = 0, p = 0; i < w * h; i++, p += 4) {
          const v = probs[i];
          const a = v <= th - 0.1 ? 0 : v >= th + 0.1 ? 255 : Math.round(((v - (th - 0.1)) / 0.2) * 255);
          out.data[p + 3] = a < 45 ? 0 : a;
        }

        const cornerAvg =
          (out.data[3] + out.data[(w - 1) * 4 + 3] + out.data[(h - 1) * w * 4 + 3] + out.data[(w * h - 1) * 4 + 3]) / 4;
        if (cornerAvg > 140) {
          for (let p = 3; p < out.data.length; p += 4) out.data[p] = 255 - out.data[p];
        }

        slot.cutCtx.putImageData(out, 0, 0);
        slot.cutoutMethod = 'ai';
        slot.removeBg = true;
        if (maskObj.close) maskObj.close();
        return { ok: true };
      } catch (err) {
        this.segLoading = false;
        this.rebuildCutout(slotIdx);
        return { ok: false, reason: err && err.message ? err.message : 'AI cutout unavailable' };
      }
    }

    findSlotAt(nx, ny) {
      // Check top-most (slot 1) first so overlapping drags feel natural
      for (let i = this.slots.length - 1; i >= 0; i--) {
        const s = this.slots[i];
        if (!s.enabled || !s.cutCanvas.width) continue;
        const b = s.bounds;
        if (Math.abs(nx - b.cx) <= b.w * 0.55 && Math.abs(ny - b.cy) <= b.h * 0.55) {
          return i;
        }
      }
      return -1;
    }

    setBgPrompt(text) {
      this.bgPrompt = text;
      this.bgPromptStyle = parseBgPrompt(text);
    }

    setBgUploadedImage(img) {
      this.bgUploadedImage = img;
      this.bgIsVideo = false;
      this.bgMode = 'upload';
    }

    setBgUploadedVideo(file) {
      if (this.bgObjectUrl) URL.revokeObjectURL(this.bgObjectUrl);
      this.bgObjectUrl = URL.createObjectURL(file);
      this.bgUploadedVideo.src = this.bgObjectUrl;
      this.bgUploadedVideo.loop = true;
      this.bgUploadedVideo.muted = true;
      this.bgUploadedVideo.play().catch(() => {});
      this.bgIsVideo = true;
      this.bgMode = 'upload';
    }

    drawCover(ctx, media, W, H, panX = 0, panY = 0, zoom = 1.04) {
      const iw = media.naturalWidth || media.videoWidth || media.width;
      const ih = media.naturalHeight || media.videoHeight || media.height;
      if (!iw || !ih) return;
      const scale = Math.max(W / iw, H / ih) * zoom;
      const dw = iw * scale;
      const dh = ih * scale;
      ctx.drawImage(media, (W - dw) * 0.5 + panX, (H - dh) * 0.5 + panY, dw, dh);
    }

    drawBackground(ctx, W, H, tSec, baseVideoEl, panX, panY, zoom) {
      if (this.bgMode === 'base_video' && baseVideoEl && baseVideoEl.readyState >= 2) {
        this.drawCover(ctx, baseVideoEl, W, H, 0, 0, 1.0);
        return { weather: 'none', tint: [235, 220, 200] };
      }

      if (this.bgMode === 'upload') {
        if (this.bgIsVideo && this.bgUploadedVideo.readyState >= 2) {
          this.drawCover(ctx, this.bgUploadedVideo, W, H, panX * 0.25, panY * 0.2, 1.04);
          return { weather: 'none', tint: [230, 215, 195] };
        }
        if (this.bgUploadedImage) {
          this.drawCover(ctx, this.bgUploadedImage, W, H, panX * 0.55, panY * 0.3, zoom);
          return { weather: this.bgPromptStyle.weather, tint: this.bgPromptStyle.tint };
        }
      }

      if (this.bgMode === 'prompt') {
        this.drawProceduralPromptBg(ctx, W, H, tSec, panX);
        return { weather: this.bgPromptStyle.weather, tint: this.bgPromptStyle.tint };
      }

      const preset = BG_PRESETS[this.bgPreset] || BG_PRESETS.tokyo;
      const img = this.presetImages[this.bgPreset];
      if (img) {
        this.drawCover(ctx, img, W, H, panX * 0.6, panY * 0.32, zoom);
      } else {
        ctx.fillStyle = '#0e1118';
        ctx.fillRect(0, 0, W, H);
      }
      return { weather: preset.weather, tint: preset.tint };
    }

    drawProceduralPromptBg(ctx, W, H, tSec, panX) {
      const { palette, mood, tint } = this.bgPromptStyle;
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, palette[0]);
      g.addColorStop(0.58, palette[1]);
      g.addColorStop(1, palette[2]);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);

      const orbX = W * 0.5 + panX * 0.35 + Math.sin(tSec * 0.25) * 40;
      const orbY = mood === 'sunny' ? H * 0.28 : H * 0.45;
      const glow = ctx.createRadialGradient(orbX, orbY, 20, orbX, orbY, W * 0.42);
      glow.addColorStop(0, `rgba(${tint[0]}, ${tint[1]}, ${tint[2]}, 0.52)`);
      glow.addColorStop(1, `rgba(${tint[0]}, ${tint[1]}, ${tint[2]}, 0)`);
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);

      ctx.fillStyle = mood === 'studio' ? 'rgba(0,0,0,0.05)' : 'rgba(5, 7, 12, 0.36)';
      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let x = 0; x <= W; x += 60) {
        ctx.lineTo(x, H * 0.72 + Math.sin(x * 0.0055 + tSec * 0.05) * 28 + Math.cos(x * 0.011) * 16);
      }
      ctx.lineTo(W, H);
      ctx.closePath();
      ctx.fill();
    }

    drawParticles(ctx, W, H, weather, tint, driftX) {
      if (weather === 'none') return;
      ctx.save();
      for (const p of this.particles) {
        if (weather === 'rain') { p.x -= 0.004 - driftX * 0.002; p.y += 0.022 * p.sp; }
        else if (weather === 'snow') { p.x += Math.sin(p.y * 10) * 0.0018; p.y += 0.0035 * p.sp; }
        else if (weather === 'embers') { p.x += (Math.random() - 0.5) * 0.002; p.y -= 0.0055 * p.sp; }
        else if (weather === 'stars') { p.x += 0.0002; }
        else { p.x += 0.001 * p.sp; p.y -= 0.0005; }

        if (p.y > 1.05) { p.y = -0.05; p.x = Math.random(); }
        if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
        if (p.x > 1.05) p.x = -0.05;
        if (p.x < -0.05) p.x = 1.05;

        const px = p.x * W, py = p.y * H;
        if (weather === 'rain') {
          ctx.strokeStyle = `rgba(215, 232, 250, ${p.a * 0.42})`;
          ctx.lineWidth = 1.3;
          ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px - 6, py + 22); ctx.stroke();
        } else if (weather === 'snow' || weather === 'stars') {
          ctx.fillStyle = `rgba(240, 246, 255, ${p.a * 0.78})`;
          ctx.beginPath(); ctx.arc(px, py, p.s * (weather === 'stars' ? 0.9 : 1.3), 0, Math.PI * 2); ctx.fill();
        } else if (weather === 'embers') {
          ctx.fillStyle = `rgba(${tint[0]}, ${tint[1]}, ${tint[2]}, ${p.a * 0.9})`;
          ctx.beginPath(); ctx.arc(px, py, p.s * 1.2, 0, Math.PI * 2); ctx.fill();
        } else {
          ctx.fillStyle = `rgba(${tint[0]}, ${tint[1]}, ${tint[2]}, ${p.a * 0.2})`;
          ctx.beginPath(); ctx.arc(px, py, p.s * 2.2, 0, Math.PI * 2); ctx.fill();
        }
      }
      ctx.restore();
    }

    drawSlot(ctx, slot, env, motionData, poses, tSec, W, H) {
      if (!slot.enabled || !slot.cutCanvas.width || !slot.cutCanvas.height) return;

      const m = this.motionStrength;
      const lm = poses && poses.length > 0 ? (poses[slot.poseTarget] || poses[0]) : null;

      let offsetX = 0, offsetY = 0, tilt = 0, scaleY = 1, scaleX = 1;
      if (lm && lm.length >= 25) {
        const hipX = (lm[23].x + lm[24].x) * 0.5;
        const hipY = (lm[23].y + lm[24].y) * 0.5;
        const shX = (lm[11].x + lm[12].x) * 0.5;
        const shY = (lm[11].y + lm[12].y) * 0.5;
        offsetX = (hipX - 0.5) * W * 0.42 * m;
        offsetY = (hipY - 0.56) * H * 0.28 * m;
        tilt = Math.max(-0.24, Math.min(0.24, Math.atan2(shX - hipX, hipY - shY) * 0.95 * m));
        // Subtle bounce/squash synced to vertical torso motion
        scaleY = 1 + Math.max(-0.04, Math.min(0.05, (0.55 - hipY) * 0.2 * m));
        // Slight horizontal mirror-tilt cue if hands rise
        if (lm[15] && lm[16]) {
          const handsUp = ((shY - lm[15].y) + (shY - lm[16].y)) * 0.5;
          if (handsUp > 0.05) scaleX = 1 + Math.min(0.06, handsUp * 0.14 * m);
        }
      } else if (motionData && motionData.energy > 3) {
        const phase = slot.id === 1 ? 0.5 : 0;
        offsetX = (motionData.centroid.x - 0.5) * 120 * m + motionData.panX * 14 * m;
        offsetY = Math.sin(tSec * 3.1 + phase) * Math.min(18, motionData.energy * 0.25) * m;
        tilt = Math.max(-0.14, Math.min(0.14, motionData.panX * 0.028 * m));
      } else {
        const phase = slot.id === 1 ? 1.1 : 0;
        offsetX = Math.sin(tSec * 0.85 + phase) * 14 * m;
        offsetY = Math.abs(Math.sin(tSec * 1.7 + phase)) * -7 * m;
        tilt = Math.sin(tSec * 0.85 + phase) * 0.02 * m;
      }

      const breath = 1 + Math.sin(tSec * 2.1 + slot.id) * 0.01;
      const aspect = slot.cutCanvas.width / slot.cutCanvas.height;
      const drawH = H * slot.scale * breath * scaleY;
      const drawW = drawH * aspect * scaleX;
      const cx = slot.x * W + offsetX;
      const footY = slot.y * H + drawH * 0.48 + offsetY;

      slot.bounds = { cx: cx / W, cy: (footY - drawH * 0.5) / H, w: drawW / W, h: drawH / H };

      // Soft ground contact shadow
      if (this.shadowStrength > 0.02) {
        ctx.save();
        const sg = ctx.createRadialGradient(cx, footY, 6, cx, footY, drawW * 0.52);
        sg.addColorStop(0, `rgba(0,0,0,${0.6 * this.shadowStrength})`);
        sg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = sg;
        ctx.beginPath();
        ctx.ellipse(cx, footY, drawW * 0.48, Math.max(12, drawH * 0.045), 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Prepare isolated tinted character on its own offscreen canvas so ZERO box halo ever leaks!
      let drawSource = slot.cutCanvas;
      if (this.lightingMatch > 0.01) {
        const tc = slot.tintCtx;
        const tw = slot.tintCanvas.width;
        const th = slot.tintCanvas.height;
        tc.globalCompositeOperation = 'source-over';
        tc.clearRect(0, 0, tw, th);
        tc.drawImage(slot.cutCanvas, 0, 0);
        tc.globalCompositeOperation = 'source-atop';
        tc.fillStyle = `rgba(${env.tint[0]}, ${env.tint[1]}, ${env.tint[2]}, ${this.lightingMatch * 0.28})`;
        tc.fillRect(0, 0, tw, th);
        tc.globalCompositeOperation = 'source-over';
        drawSource = slot.tintCanvas;
      }

      ctx.save();
      ctx.translate(cx, footY);
      ctx.rotate(tilt);
      ctx.drawImage(drawSource, -drawW * 0.5, -drawH, drawW, drawH);
      ctx.restore();
    }

    renderFrame(motionData, tSec, poses = null, baseVideoEl = null) {
      const ctx = this.outCtx;
      const W = this.width;
      const H = this.height;
      const m = this.motionStrength;

      const bgPanX = (motionData ? -motionData.panX * 14 * m : 0) + Math.sin(tSec * 0.4) * 14;
      const bgPanY = (motionData ? -motionData.panY * 8 * m : 0) + Math.cos(tSec * 0.3) * 5;
      const bgZoom = 1.07 + Math.sin(tSec * 0.28) * 0.02;

      const env = this.drawBackground(ctx, W, H, tSec, baseVideoEl, bgPanX, bgPanY, bgZoom);

      const vig = ctx.createRadialGradient(W * 0.5, H * 0.45, W * 0.18, W * 0.5, H * 0.5, W * 0.72);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(5,7,11,0.42)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, W, H);

      // Draw Character 1 & optional Character 2
      this.drawSlot(ctx, this.slots[0], env, motionData, poses, tSec, W, H);
      this.drawSlot(ctx, this.slots[1], env, motionData, poses, tSec, W, H);

      this.drawParticles(ctx, W, H, env.weather, env.tint, motionData ? motionData.panX : 0);
      return this.outCanvas;
    }

    async exportCompositeRefBlob(width = 576, height = 1024, baseVideoEl = null) {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const ctx = c.getContext('2d');
      const env = this.drawBackground(ctx, width, height, 0, baseVideoEl, 0, 0, 1.02);
      this.drawSlot(ctx, this.slots[0], env, null, null, 0, width, height);
      this.drawSlot(ctx, this.slots[1], env, null, null, 0, width, height);
      return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/jpeg', 0.93));
    }

    startRecording(durationSec = 5, fps = 30) {
      if (this.recording) return Promise.reject(new Error('Already rendering'));
      const stream = this.outCanvas.captureStream(fps);
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) =>
        typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)
      ) || '';
      this.chunks = [];
      this.recDuration = durationSec;
      this.recStart = performance.now();
      this.recording = true;

      return new Promise((resolve, reject) => {
        try {
          const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 3_500_000 } : undefined);
          this.recorder = rec;
          rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) this.chunks.push(e.data); };
          rec.onerror = (e) => { this.recording = false; stream.getTracks().forEach((t) => t.stop()); reject(e.error); };
          rec.onstop = () => {
            this.recording = false;
            stream.getTracks().forEach((t) => t.stop());
            const blob = new Blob(this.chunks, { type: mime || 'video/webm' });
            resolve({
              blob,
              url: URL.createObjectURL(blob),
              thumb: this.outCanvas.toDataURL('image/jpeg', 0.72),
              duration: durationSec,
              resolution: `${this.width}×${this.height}`,
              sizeKB: Math.round(blob.size / 1024),
              ext: 'webm',
              createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            });
          };
          rec.start(200);
        } catch (err) {
          this.recording = false;
          reject(err);
        }
      });
    }

    getProgress() {
      if (!this.recording) return 0;
      return Math.min(1, ((performance.now() - this.recStart) / 1000) / Math.max(0.5, this.recDuration));
    }

    stopIfReady() {
      if (this.recording && this.recorder && this.getProgress() >= 1 && this.recorder.state === 'recording') {
        this.recorder.stop();
        return true;
      }
      return false;
    }

    forceStop() {
      if (this.recording && this.recorder && this.recorder.state === 'recording') {
        this.recorder.stop();
      }
    }
  }

  global.CharacterCompositor = CharacterCompositor;
  global.BG_PRESETS = BG_PRESETS;
})(window);
