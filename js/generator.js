/**
 * Kinetic Motion-Driven AI Video Synthesizer
 * -------------------------------------------------
 * Combines prompt atmosphere parsing, real-time optical flow
 * data, and 8 fast pixel/vector stylization passes to generate
 * playable, downloadable WebM videos 100% free in the browser.
 *
 * Also supports blending an optional AI-generated keyframe
 * returned from Cloudflare Workers AI (/api/generate) or a
 * custom user endpoint.
 */
(function (global) {
  'use strict';

  const STYLE_LABELS = {
    cinema: 'CINEMA',
    anime: 'ANIME',
    neon: 'NEON',
    ink: 'INK',
    thermal: 'THERMAL',
    depth: 'DEPTH',
    holo: 'HOLO',
    oil: 'OIL',
  };

  function parsePrompt(text) {
    const p = (text || '').toLowerCase();
    const weather =
      /snow|arctic|blizzard|frost|ice/.test(p) ? 'snow' :
      /ember|fire|lava|flame|volcan|ash/.test(p) ? 'embers' :
      /spark|electric|lightning|plasma/.test(p) ? 'sparks' :
      /rain|storm|monsoon|drizzle|wet/.test(p) ? 'rain' :
      /mist|fog|haze|smoke|dust/.test(p) ? 'mist' : 'dust';

    let tint = { r: 245, g: 168, b: 64 }; // warm cinema amber default
    if (/arctic|ice|aurora|teal|cyan|ocean|underwater/.test(p)) {
      tint = { r: 45, g: 212, b: 191 };
    } else if (/crimson|blood|red|mars|inferno/.test(p)) {
      tint = { r: 239, g: 92, b: 68 };
    } else if (/emerald|forest|jungle|moss|matrix/.test(p)) {
      tint = { r: 52, g: 211, b: 153 };
    } else if (/gold|sunset|amber|warm|desert|tungsten/.test(p)) {
      tint = { r: 245, g: 180, b: 70 };
    }

    const highEnergy = /high-speed|fast|action|explosive|rush|sprint|chase/.test(p);
    return { weather, tint, highEnergy };
  }

  class VideoSynthesizer {
    constructor(width = 1280, height = 720) {
      this.width = width;
      this.height = height;

      // Full-res output canvas
      this.outCanvas = document.createElement('canvas');
      this.outCanvas.width = width;
      this.outCanvas.height = height;
      this.outCtx = this.outCanvas.getContext('2d');

      // Working pixel-filter canvas (kept crisp yet fast for 60fps CPU processing)
      this.fxW = 384;
      this.fxH = 216;
      this.fxCanvas = document.createElement('canvas');
      this.fxCanvas.width = this.fxW;
      this.fxCanvas.height = this.fxH;
      this.fxCtx = this.fxCanvas.getContext('2d', { willReadFrequently: true });
      this.fxOut = this.fxCtx.createImageData(this.fxW, this.fxH);

      // Trail / persistence buffer for motion blur & neon ribbons
      this.trailCanvas = document.createElement('canvas');
      this.trailCanvas.width = width;
      this.trailCanvas.height = height;
      this.trailCtx = this.trailCanvas.getContext('2d');

      // Configuration
      this.style = 'cinema';
      this.prompt = '';
      this.promptMeta = parsePrompt('');
      this.motionInfluence = 0.8; // 0..1

      // Optional remote AI keyframe
      this.aiKeyframe = null;

      // Advected atmospheric particles
      this.particles = Array.from({ length: 90 }, () => this.spawnParticle());

      // Recording state
      this.recording = false;
      this.recorder = null;
      this.recordedChunks = [];
      this.recordCanvas = null;
      this.recordCtx = null;
      this.recordResolve = null;
      this.recordStart = 0;
      this.recordDuration = 5;
    }

    spawnParticle() {
      return {
        x: Math.random(),
        y: Math.random(),
        vx: (Math.random() - 0.5) * 0.002,
        vy: 0.001 + Math.random() * 0.004,
        size: 1 + Math.random() * 2.6,
        alpha: 0.25 + Math.random() * 0.6,
      };
    }

    setStyle(style) {
      if (STYLE_LABELS[style]) {
        this.style = style;
        this.trailCtx.clearRect(0, 0, this.width, this.height);
      }
    }

    getStyleLabel() {
      return STYLE_LABELS[this.style] || 'CINEMA';
    }

    setPrompt(text) {
      this.prompt = text;
      this.promptMeta = parsePrompt(text);
    }

    setAIKeyframe(img) {
      this.aiKeyframe = img || null;
    }

    renderFrame(sourceCanvas, tracker, tSec) {
      const W = this.width;
      const H = this.height;
      const ctx = this.outCtx;
      const inf = this.motionInfluence;

      // Sample pixel-processed image at fxW x fxH
      this.fxCtx.drawImage(sourceCanvas, 0, 0, this.fxW, this.fxH);
      const srcImg = this.fxCtx.getImageData(0, 0, this.fxW, this.fxH);
      this.applyPixelStyle(srcImg.data, this.fxOut.data, tracker, tSec);
      this.fxCtx.putImageData(this.fxOut, 0, 0);

      // Dynamic camera re-framing driven by tracked motion
      const panShiftX = -tracker.panX * 16 * inf;
      const panShiftY = -tracker.panY * 12 * inf;
      const zoomBoost = 1 + Math.max(-0.04, Math.min(0.1, tracker.zoom * 0.025 * inf)) + 0.04 * inf;

      ctx.save();
      if (this.style === 'ink') {
        ctx.fillStyle = '#efe7d6';
      } else {
        ctx.fillStyle = '#07080a';
      }
      ctx.fillRect(0, 0, W, H);

      // Subtle motion-blur ghost trail on dynamic styles
      if (this.style === 'cinema' || this.style === 'neon' || this.style === 'holo') {
        ctx.save();
        ctx.globalAlpha = this.style === 'neon' ? 0.36 : 0.22 * inf;
        ctx.drawImage(this.trailCanvas, panShiftX * 0.4, panShiftY * 0.4, W, H);
        ctx.restore();
      }

      // Draw transformed styled frame
      ctx.save();
      ctx.translate(W * 0.5 + panShiftX, H * 0.5 + panShiftY);
      ctx.scale(zoomBoost, zoomBoost);
      ctx.imageSmoothingEnabled = this.style !== 'holo';
      ctx.drawImage(this.fxCanvas, -W * 0.5, -H * 0.5, W, H);

      // Optional Workers AI / Custom Endpoint keyframe blend
      if (this.aiKeyframe) {
        ctx.globalAlpha = 0.52;
        ctx.globalCompositeOperation = 'soft-light';
        ctx.drawImage(this.aiKeyframe, -W * 0.5, -H * 0.5, W, H);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
      }
      ctx.restore();

      // Oil motion painterly brush-stroke overlay driven by optical flow vectors
      if (this.style === 'oil') {
        this.drawOilStrokes(ctx, srcImg.data, tracker, W, H, inf);
      }

      // Style-specific vector/lighting layers
      if (this.style === 'anime') {
        this.drawSpeedLines(ctx, tracker, W, H, tSec, inf);
      } else if (this.style === 'neon') {
        this.drawNeonRibbons(ctx, tracker, W, H, inf);
      } else if (this.style === 'holo') {
        this.drawHoloOverlay(ctx, tracker, W, H, tSec, inf);
      } else if (this.style === 'cinema') {
        this.drawCinemaGrade(ctx, tracker, W, H, tSec, inf);
      } else if (this.style === 'ink') {
        this.drawInkHatching(ctx, tracker, W, H, inf);
      }

      // Prompt-reactive particles pushed by tracked optical flow
      this.updateAndDrawParticles(ctx, tracker, W, H, inf);

      ctx.restore();

      // Update persistence buffer
      this.trailCtx.clearRect(0, 0, W, H);
      this.trailCtx.drawImage(this.outCanvas, 0, 0, W, H);

      // If recording WebM, push frame to recording canvas
      if (this.recording && this.recordCtx) {
        this.recordCtx.drawImage(this.outCanvas, 0, 0, this.recordCanvas.width, this.recordCanvas.height);
      }

      return this.outCanvas;
    }

    applyPixelStyle(src, dst, tracker, tSec) {
      const W = this.fxW;
      const H = this.fxH;
      const style = this.style;
      const tint = this.promptMeta.tint;
      const heat = tracker.heatBuffer;
      const hW = tracker.width;
      const hH = tracker.height;
      const inf = this.motionInfluence;

      // Helper luminance lookup for Sobel edges & relief depth
      const lum = (x, y) => {
        const cx = Math.max(0, Math.min(W - 1, x));
        const cy = Math.max(0, Math.min(H - 1, y));
        const i = (cy * W + cx) * 4;
        return src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114;
      };

      const glitchShift = Math.round(Math.min(8, tracker.meanSpeed * 1.6 * inf));

      for (let y = 0; y < H; y++) {
        const hy = Math.floor((y / H) * hH);
        const hRow = hy * hW;
        const rowOff = y * W;
        const scan = style === 'holo' ? (y % 4 === 0 ? 0.65 : 1.0) : 1.0;

        for (let x = 0; x < W; x++) {
          const i = (rowOff + x) * 4;
          const r = src[i];
          const g = src[i + 1];
          const b = src[i + 2];
          const l = r * 0.299 + g * 0.587 + b * 0.114;

          if (style === 'cinema') {
            // S-curve film contrast + teal-shadow / warm-amber-highlight split toning
            const n = l / 255;
            const cr = r * (0.94 + n * 0.24) + (tint.r - 128) * n * 0.16;
            const cg = g * (0.95 + n * 0.14) + (tint.g - 128) * n * 0.08;
            const cb = b * (1.06 - n * 0.18) + (1 - n) * 14;
            dst[i] = Math.max(0, Math.min(255, cr));
            dst[i + 1] = Math.max(0, Math.min(255, cg));
            dst[i + 2] = Math.max(0, Math.min(255, cb));
            dst[i + 3] = 255;
          } else if (style === 'anime') {
            // Quantized cel shading + crisp ink edges
            const levels = 5;
            const q = (v) => Math.round((v / 255) * levels) * (255 / levels);
            const gx = Math.abs(lum(x + 1, y) - lum(x - 1, y));
            const gy = Math.abs(lum(x, y + 1) - lum(x, y - 1));
            const edge = gx + gy;
            if (edge > 52) {
              dst[i] = 18;
              dst[i + 1] = 16;
              dst[i + 2] = 24;
            } else {
              dst[i] = Math.min(255, q(r) * 1.12);
              dst[i + 1] = Math.min(255, q(g) * 1.08);
              dst[i + 2] = Math.min(255, q(b) * 1.14);
            }
            dst[i + 3] = 255;
          } else if (style === 'neon') {
            const gx = Math.abs(lum(x + 1, y) - lum(x - 1, y));
            const gy = Math.abs(lum(x, y + 1) - lum(x, y - 1));
            const rawEdge = gx + gy;
            const edge = rawEdge > 38 ? Math.min(1, (rawEdge - 38) / 72) : 0;
            const shiftIdx = (rowOff + Math.min(W - 1, x + glitchShift)) * 4;
            const hx = Math.floor((x / W) * hW);
            const hVal = Math.min(1, (heat[hRow + hx] || 0) * 1.4);
            const base = l * 0.09;
            const chr = Math.max(0, src[shiftIdx] - r) * 0.14;
            // Dark slate base + crisp teal contours + amber motion heat
            dst[i] = Math.min(255, base * 0.7 + edge * 32 + hVal * 245 * inf + chr);
            dst[i + 1] = Math.min(255, base * 0.95 + edge * 212 + hVal * 158 * inf);
            dst[i + 2] = Math.min(255, base * 1.25 + edge * 195 + hVal * 18);
            dst[i + 3] = 255;
          } else if (style === 'ink') {
            const gx = Math.abs(lum(x + 1, y) - lum(x - 1, y));
            const gy = Math.abs(lum(x, y + 1) - lum(x, y - 1));
            const edge = Math.min(1, (gx + gy) / 55);
            const paper = 238 - (1 - l / 255) * 62 - edge * 185;
            dst[i] = Math.max(20, Math.min(246, paper + 6));
            dst[i + 1] = Math.max(18, Math.min(238, paper - 2));
            dst[i + 2] = Math.max(18, Math.min(220, paper - 18));
            dst[i + 3] = 255;
          } else if (style === 'thermal') {
            const hx = Math.floor((x / W) * hW);
            const mHeat = (heat[hRow + hx] || 0) * inf;
            const t = Math.max(0, Math.min(1, (l / 255) * 0.65 + mHeat * 0.72));
            // FLIR Ironbow palette (deep slate -> teal -> amber -> white-hot)
            if (t < 0.35) {
              const k = t / 0.35;
              dst[i] = 14 + k * 28;
              dst[i + 1] = 22 + k * 66;
              dst[i + 2] = 52 + k * 76;
            } else if (t < 0.72) {
              const k = (t - 0.35) / 0.37;
              dst[i] = 42 + k * 203;
              dst[i + 1] = 88 + k * 84;
              dst[i + 2] = 128 - k * 108;
            } else {
              const k = (t - 0.72) / 0.28;
              dst[i] = 245 + k * 10;
              dst[i + 1] = 172 + k * 80;
              dst[i + 2] = 20 + k * 215;
            }
            dst[i + 3] = 255;
          } else if (style === 'depth') {
            // Sculpted relief shading from luminance gradient
            const dx = (lum(x + 1, y) - lum(x - 1, y)) * 0.04;
            const dy = (lum(x, y + 1) - lum(x, y - 1)) * 0.04;
            const nz = 1;
            const len = Math.hypot(dx, dy, nz);
            const shade = Math.max(0.08, Math.min(1.0, ((-dx * 0.6 - dy * 0.5 + nz * 0.7) / len) * 0.85 + l / 700));
            dst[i] = Math.min(255, shade * 238);
            dst[i + 1] = Math.min(255, shade * 214);
            dst[i + 2] = Math.min(255, shade * 188);
            dst[i + 3] = 255;
          } else if (style === 'holo') {
            const sliceOffset = Math.sin(y * 0.15 + tSec * 6) * (tracker.energy * 0.06 * inf);
            const sx = Math.max(0, Math.min(W - 1, Math.round(x + sliceOffset)));
            const si = (rowOff + sx) * 4;
            const sl = src[si] * 0.299 + src[si + 1] * 0.587 + src[si + 2] * 0.114;
            const gx = Math.abs(lum(sx + 1, y) - lum(sx - 1, y));
            const edge = Math.min(1, gx / 48);
            dst[i] = Math.min(255, (sl * 0.18 + edge * 55) * scan);
            dst[i + 1] = Math.min(255, (sl * 0.82 + edge * 210) * scan);
            dst[i + 2] = Math.min(255, (sl * 0.92 + edge * 215) * scan);
            dst[i + 3] = 255;
          } else if (style === 'oil') {
            // Soft painterly warm base before oriented strokes
            dst[i] = Math.min(255, r * 0.92 + 12);
            dst[i + 1] = Math.min(255, g * 0.88 + 6);
            dst[i + 2] = Math.min(255, b * 0.82);
            dst[i + 3] = 255;
          }
        }
      }
    }

    drawCinemaGrade(ctx, tracker, W, H, tSec, inf) {
      // Subtle anamorphic streak centered on tracked motion centroid
      const fx = tracker.centroid.x * W;
      const fy = tracker.centroid.y * H;
      const flareAlpha = Math.min(0.28, (0.06 + tracker.energy * 0.0022) * inf);
      const t = this.promptMeta.tint;
      const grad = ctx.createRadialGradient(fx, fy, 10, fx, fy, W * 0.34);
      grad.addColorStop(0, `rgba(${t.r}, ${t.g}, ${t.b}, ${flareAlpha})`);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);

      // Vignette
      const vig = ctx.createRadialGradient(W * 0.5, H * 0.5, W * 0.25, W * 0.5, H * 0.5, W * 0.68);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(5,6,8,0.52)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, W, H);

      // 2.39:1 subtle cinema bars
      const barH = Math.round(H * 0.055);
      ctx.fillStyle = 'rgba(6, 7, 9, 0.92)';
      ctx.fillRect(0, 0, W, barH);
      ctx.fillRect(0, H - barH, W, barH);
    }

    drawSpeedLines(ctx, tracker, W, H, tSec, inf) {
      const intensity = Math.max(0.2, Math.min(1, (tracker.energy / 55) * inf + (this.promptMeta.highEnergy ? 0.35 : 0)));
      const cx = tracker.centroid.x * W;
      const cy = tracker.centroid.y * H;
      const count = Math.round(18 + intensity * 26);

      ctx.save();
      ctx.strokeStyle = 'rgba(255, 252, 240, 0.42)';
      ctx.lineCap = 'round';
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + Math.sin(tSec * 2 + i) * 0.08;
        const r1 = W * (0.28 + ((i * 37 + Math.floor(tSec * 18)) % 10) * 0.02);
        const r2 = W * 0.72;
        ctx.lineWidth = (i % 3 === 0 ? 2.4 : 1.1) * intensity;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawNeonRibbons(ctx, tracker, W, H, inf) {
      ctx.save();
      ctx.lineCap = 'round';
      const t = this.promptMeta.tint;
      for (const f of tracker.features) {
        if (f.trail.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(f.trail[0].x * W, f.trail[0].y * H);
        for (let i = 1; i < f.trail.length; i++) {
          ctx.lineTo(f.trail[i].x * W, f.trail[i].y * H);
        }
        ctx.strokeStyle = f.mag > 2.1
          ? `rgba(${t.r}, ${t.g}, ${t.b}, ${0.85 * inf})`
          : `rgba(45, 212, 191, ${0.72 * inf})`;
        ctx.lineWidth = Math.min(4.2, 1.4 + f.mag * 0.7);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawInkHatching(ctx, tracker, W, H, inf) {
      ctx.save();
      ctx.strokeStyle = `rgba(38, 30, 22, ${0.32 * inf})`;
      ctx.lineWidth = 1.1;
      for (const v of tracker.vectors) {
        const x = v.x * W;
        const y = v.y * H;
        const len = Math.min(34, 8 + v.mag * 7 * inf);
        const ang = Math.atan2(v.dy, v.dx);
        ctx.beginPath();
        ctx.moveTo(x - Math.cos(ang) * len * 0.5, y - Math.sin(ang) * len * 0.5);
        ctx.lineTo(x + Math.cos(ang) * len * 0.5, y + Math.sin(ang) * len * 0.5);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawHoloOverlay(ctx, tracker, W, H, tSec, inf) {
      ctx.save();
      // Sweeping scan beam
      const sy = ((tSec * 0.24) % 1) * H;
      const g = ctx.createLinearGradient(0, sy - 42, 0, sy + 12);
      g.addColorStop(0, 'rgba(45, 212, 191, 0)');
      g.addColorStop(0.85, `rgba(45, 212, 191, ${0.28 * inf})`);
      g.addColorStop(1, 'rgba(45, 212, 191, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, sy - 42, W, 54);

      // Subtle holographic tracking ring on dominant centroid
      const cx = tracker.centroid.x * W;
      const cy = tracker.centroid.y * H;
      ctx.strokeStyle = 'rgba(45, 212, 191, 0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, 34 + tracker.energy * 0.4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    drawOilStrokes(ctx, srcData, tracker, W, H, inf) {
      ctx.save();
      const fw = this.fxW;
      const fh = this.fxH;
      const baseAngle = Math.atan2(tracker.panY, tracker.panX);
      const count = 260;
      for (let i = 0; i < count; i++) {
        // Deterministic spatial hash so strokes don't flicker wildly
        const nx = ((i * 73.13) % 1000) / 1000;
        const ny = ((i * 197.71) % 1000) / 1000;
        const sx = Math.min(fw - 1, Math.floor(nx * fw));
        const sy = Math.min(fh - 1, Math.floor(ny * fh));
        const idx = (sy * fw + sx) * 4;
        const r = srcData[idx];
        const g = srcData[idx + 1];
        const b = srcData[idx + 2];

        const ang = (Math.hypot(tracker.panX, tracker.panY) > 0.25 ? baseAngle : (r - g) * 0.01) + (i % 5) * 0.08;
        const len = 18 + (i % 4) * 9 + tracker.meanSpeed * 4 * inf;
        ctx.save();
        ctx.translate(nx * W, ny * H);
        ctx.rotate(ang);
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.55)`;
        ctx.beginPath();
        ctx.ellipse(0, 0, len, 6.5, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    }

    updateAndDrawParticles(ctx, tracker, W, H, inf) {
      const { weather, tint } = this.promptMeta;
      const driftX = tracker.panX * 0.004 * inf;
      const driftY = tracker.panY * 0.004 * inf;

      ctx.save();
      for (const p of this.particles) {
        if (weather === 'rain') {
          p.x -= 0.004 - driftX * 1.4;
          p.y += 0.022 + driftY;
        } else if (weather === 'embers') {
          p.x += (Math.random() - 0.5) * 0.003 + driftX;
          p.y -= 0.006 - driftY;
        } else if (weather === 'snow') {
          p.x += Math.sin(p.y * 12) * 0.002 + driftX;
          p.y += 0.004 + driftY * 0.5;
        } else if (weather === 'sparks') {
          p.x += p.vx * 3 + driftX * 2;
          p.y += p.vy * 1.4 + driftY * 2;
        } else {
          p.x += 0.0012 + driftX;
          p.y -= 0.0008 - driftY;
        }

        if (p.y > 1.05) { p.y = -0.05; p.x = Math.random(); }
        if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
        if (p.x > 1.05) p.x = -0.05;
        if (p.x < -0.05) p.x = 1.05;

        const px = p.x * W;
        const py = p.y * H;

        if (weather === 'rain') {
          ctx.strokeStyle = `rgba(215, 232, 250, ${p.alpha * 0.38})`;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px - 6 + driftX * 900, py + 22);
          ctx.stroke();
        } else if (weather === 'embers' || weather === 'sparks') {
          ctx.fillStyle = `rgba(${tint.r}, ${tint.g}, ${tint.b}, ${p.alpha * 0.85})`;
          ctx.beginPath();
          ctx.arc(px, py, p.size * 1.15, 0, Math.PI * 2);
          ctx.fill();
        } else if (weather === 'snow') {
          ctx.fillStyle = `rgba(240, 246, 255, ${p.alpha * 0.7})`;
          ctx.beginPath();
          ctx.arc(px, py, p.size * 1.2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = `rgba(${tint.r}, ${tint.g}, ${tint.b}, ${p.alpha * 0.25})`;
          ctx.beginPath();
          ctx.arc(px, py, p.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    startRecording(durationSec = 5, resolution = '1280x720', fps = 30) {
      if (this.recording) {
        return Promise.reject(new Error('Already recording a clip.'));
      }
      if (typeof MediaRecorder === 'undefined') {
        return Promise.reject(new Error('WebM MediaRecorder is not supported in this browser.'));
      }

      const [rw, rh] = resolution.split('x').map(Number);
      this.recordCanvas = document.createElement('canvas');
      this.recordCanvas.width = rw || 1280;
      this.recordCanvas.height = rh || 720;
      this.recordCtx = this.recordCanvas.getContext('2d');
      this.recordCtx.drawImage(this.outCanvas, 0, 0, this.recordCanvas.width, this.recordCanvas.height);

      const stream = this.recordCanvas.captureStream(fps);
      const mimeTypes = [
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm',
      ];
      const mimeType = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || '';

      this.recordedChunks = [];
      this.recordDuration = durationSec;
      this.recordStart = performance.now();
      this.recording = true;

      return new Promise((resolve, reject) => {
        try {
          const recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 3_500_000 } : undefined);
          this.recorder = recorder;
          recorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              this.recordedChunks.push(ev.data);
            }
          };
          recorder.onerror = (ev) => {
            this.recording = false;
            reject(ev.error || new Error('MediaRecorder failed'));
          };
          recorder.onstop = () => {
            this.recording = false;
            stream.getTracks().forEach((t) => t.stop());
            const blob = new Blob(this.recordedChunks, { type: mimeType || 'video/webm' });
            const url = URL.createObjectURL(blob);
            const thumb = this.recordCanvas.toDataURL('image/jpeg', 0.72);
            resolve({
              blob,
              url,
              thumb,
              duration: durationSec,
              resolution: `${this.recordCanvas.width}×${this.recordCanvas.height}`,
              sizeKB: Math.round(blob.size / 1024),
              style: this.style,
              prompt: this.prompt,
              mimeType: mimeType || 'video/webm',
              createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            });
          };
          recorder.start(200);
        } catch (err) {
          this.recording = false;
          reject(err);
        }
      });
    }

    getRecordingProgress() {
      if (!this.recording) return 0;
      const elapsed = (performance.now() - this.recordStart) / 1000;
      return Math.min(1, elapsed / Math.max(0.5, this.recordDuration));
    }

    stopRecordingIfReady() {
      if (this.recording && this.recorder && this.getRecordingProgress() >= 1) {
        if (this.recorder.state === 'recording') {
          this.recorder.stop();
        }
        return true;
      }
      return false;
    }

    forceStopRecording() {
      if (this.recording && this.recorder && this.recorder.state === 'recording') {
        this.recorder.stop();
      }
    }
  }

  global.VideoSynthesizer = VideoSynthesizer;
  global.STYLE_LABELS = STYLE_LABELS;
})(window);
