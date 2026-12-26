/**
 * Kinetic Motion Tracker Engine
 * -------------------------------------------------
 * Runs 100% client-side in real time using grayscale
 * analysis buffers:
 *  - Sparse block-matching optical flow (SAD)
 *  - Persistent strong feature points with trails
 *  - Frame-difference motion silhouette & centroid
 *  - Custom ROI bounding-box template tracker
 *  - Manual spline motion path interpolation
 *  - Accumulated decaying motion heatmap
 *  - Global camera pan/tilt/zoom estimation
 */
(function (global) {
  'use strict';

  const DENSITY_MAP = {
    1: { cols: 10, rows: 6 },
    2: { cols: 14, rows: 8 },
    3: { cols: 18, rows: 10 },
    4: { cols: 22, rows: 12 },
  };

  class MotionTracker {
    constructor(options = {}) {
      this.width = options.width || 192;
      this.height = options.height || 108;

      this.analysisCanvas = document.createElement('canvas');
      this.analysisCanvas.width = this.width;
      this.analysisCanvas.height = this.height;
      this.ctx = this.analysisCanvas.getContext('2d', { willReadFrequently: true });

      this.heatmapCanvas = document.createElement('canvas');
      this.heatmapCanvas.width = this.width;
      this.heatmapCanvas.height = this.height;
      this.heatCtx = this.heatmapCanvas.getContext('2d');
      this.heatImg = this.heatCtx.createImageData(this.width, this.height);

      this.prevGray = null;
      this.currGray = new Float32Array(this.width * this.height);
      this.diffMask = new Uint8ClampedArray(this.width * this.height);
      this.heatBuffer = new Float32Array(this.width * this.height);

      // Configuration
      this.mode = 'flow'; // flow | roi | diff | path
      this.sensitivity = 58; // 10..100
      this.densityLevel = 2; // 1..4
      this.smoothing = 0.65; // 0..0.92
      this.trailLength = 18; // frames

      // Outputs
      this.vectors = [];
      this.prevVectorGrid = new Map();
      this.features = [];
      this.featureIdCounter = 1;
      this.centroid = { x: 0.5, y: 0.5, active: false };
      this.motionBox = { x: 0.35, y: 0.3, w: 0.3, h: 0.4, active: false };

      // ROI Object Lock (normalized 0..1 coordinates)
      this.roi = null; // { x, y, w, h, vx, vy, confidence }
      this.roiTemplate = null; // { data, w, h }

      // Manual drawn motion path (normalized { x, y })
      this.manualPath = [];
      this.pathProgress = 0;

      // Global camera motion estimates (smoothed)
      this.panX = 0;
      this.panY = 0;
      this.zoom = 0;
      this.energy = 0; // 0..100
      this.meanSpeed = 0;

      // History buffer for timeline & JSON export
      this.history = [];
      this.maxHistory = 360;
      this.frameIndex = 0;
    }

    getGrid() {
      return DENSITY_MAP[this.densityLevel] || DENSITY_MAP[2];
    }

    reset() {
      this.prevGray = null;
      this.heatBuffer.fill(0);
      this.vectors = [];
      this.prevVectorGrid.clear();
      this.features = [];
      this.roi = null;
      this.roiTemplate = null;
      this.manualPath = [];
      this.panX = 0;
      this.panY = 0;
      this.zoom = 0;
      this.energy = 0;
      this.meanSpeed = 0;
      this.history = [];
      this.frameIndex = 0;
    }

    clearROI() {
      this.roi = null;
      this.roiTemplate = null;
    }

    clearPath() {
      this.manualPath = [];
      this.pathProgress = 0;
    }

    setROI(nx, ny, nw, nh) {
      const x = Math.max(0.02, Math.min(0.92, nx));
      const y = Math.max(0.02, Math.min(0.92, ny));
      const w = Math.max(0.06, Math.min(0.96 - x, nw));
      const h = Math.max(0.06, Math.min(0.96 - y, nh));

      this.roi = { x, y, w, h, vx: 0, vy: 0, confidence: 1.0 };

      // Capture template patch from current grayscale frame
      const tx = Math.floor(x * this.width);
      const ty = Math.floor(y * this.height);
      const tw = Math.max(8, Math.min(48, Math.floor(w * this.width)));
      const th = Math.max(8, Math.min(36, Math.floor(h * this.height)));
      const stepX = (w * this.width) / tw;
      const stepY = (h * this.height) / th;
      const data = new Float32Array(tw * th);

      for (let j = 0; j < th; j++) {
        const sy = Math.min(this.height - 1, Math.floor(ty + j * stepY));
        for (let i = 0; i < tw; i++) {
          const sx = Math.min(this.width - 1, Math.floor(tx + i * stepX));
          data[j * tw + i] = this.currGray[sy * this.width + sx];
        }
      }

      this.roiTemplate = { data, tw, th };
    }

    addPathPoint(nx, ny) {
      const x = Math.max(0, Math.min(1, nx));
      const y = Math.max(0, Math.min(1, ny));
      const last = this.manualPath[this.manualPath.length - 1];
      if (!last || Math.hypot(x - last.x, y - last.y) > 0.015) {
        this.manualPath.push({ x, y });
        if (this.manualPath.length > 160) this.manualPath.shift();
      }
    }

    sampleManualPath(tNorm) {
      const path = this.manualPath;
      if (path.length < 2) return null;
      const f = (tNorm % 1) * (path.length - 1);
      const i0 = Math.floor(f);
      const i1 = Math.min(path.length - 1, i0 + 1);
      const frac = f - i0;
      const p0 = path[i0];
      const p1 = path[i1];
      return {
        x: p0.x + (p1.x - p0.x) * frac,
        y: p0.y + (p1.y - p0.y) * frac,
        dx: (p1.x - p0.x) * 45,
        dy: (p1.y - p0.y) * 45,
      };
    }

    analyze(sourceCanvasOrVideo, elapsedSec = 0) {
      const W = this.width;
      const H = this.height;

      try {
        this.ctx.drawImage(sourceCanvasOrVideo, 0, 0, W, H);
      } catch (e) {
        return this.getSnapshot();
      }

      const frame = this.ctx.getImageData(0, 0, W, H).data;
      for (let i = 0, p = 0; i < W * H; i++, p += 4) {
        this.currGray[i] = frame[p] * 0.299 + frame[p + 1] * 0.587 + frame[p + 2] * 0.114;
      }

      if (!this.prevGray) {
        this.prevGray = new Float32Array(this.currGray);
        return this.getSnapshot();
      }

      const diffThresh = Math.max(4, 34 - this.sensitivity * 0.28);
      const { cols, rows } = this.getGrid();

      // 1) Frame Difference + Heatmap + Centroid + Motion Box
      let activeCount = 0;
      let sumX = 0;
      let sumY = 0;
      let sumWeight = 0;
      let minX = W, maxX = 0, minY = H, maxY = 0;

      for (let y = 0; y < H; y++) {
        const rowOff = y * W;
        for (let x = 0; x < W; x++) {
          const idx = rowOff + x;
          const d = Math.abs(this.currGray[idx] - this.prevGray[idx]);
          this.heatBuffer[idx] *= 0.90;

          if (d > diffThresh) {
            const normD = Math.min(1, (d - diffThresh) / 40);
            this.diffMask[idx] = Math.min(255, Math.floor(normD * 255));
            this.heatBuffer[idx] = Math.min(1, this.heatBuffer[idx] + normD * 0.45);
            activeCount++;
            sumX += x * normD;
            sumY += y * normD;
            sumWeight += normD;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          } else {
            this.diffMask[idx] = 0;
          }
        }
      }

      const rawEnergy = Math.min(100, (activeCount / (W * H)) * 290 * (this.sensitivity / 58));
      this.energy = this.energy * 0.72 + rawEnergy * 0.28;

      if (sumWeight > 6) {
        const cx = sumX / sumWeight / W;
        const cy = sumY / sumWeight / H;
        const sm = this.smoothing;
        this.centroid.x = this.centroid.x * sm + cx * (1 - sm);
        this.centroid.y = this.centroid.y * sm + cy * (1 - sm);
        this.centroid.active = true;

        this.motionBox.x = this.motionBox.x * sm + (minX / W) * (1 - sm);
        this.motionBox.y = this.motionBox.y * sm + (minY / H) * (1 - sm);
        this.motionBox.w = this.motionBox.w * sm + Math.max(0.08, (maxX - minX) / W) * (1 - sm);
        this.motionBox.h = this.motionBox.h * sm + Math.max(0.08, (maxY - minY) / H) * (1 - sm);
        this.motionBox.active = true;
      } else {
        this.centroid.active = false;
        this.motionBox.active = false;
      }

      // 2) Sparse Block-Matching Optical Flow
      const patchR = 3; // 7x7 patch (sampled at step 2 for speed)
      const searchR = 4;
      const cellW = W / cols;
      const cellH = H / rows;
      const nextVectors = [];
      let panSumX = 0;
      let panSumY = 0;
      let divSum = 0;
      let validVecCount = 0;
      let speedSum = 0;

      const minTexVar = Math.max(12, 62 - this.sensitivity * 0.45);
      const sm = this.smoothing;

      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const cx = Math.floor((gx + 0.5) * cellW);
          const cy = Math.floor((gy + 0.5) * cellH);
          if (cx < searchR + patchR || cx >= W - searchR - patchR || cy < searchR + patchR || cy >= H - searchR - patchR) {
            continue;
          }

          // Check patch texture variance on prev frame
          let mean = 0;
          let count = 0;
          for (let py = -patchR; py <= patchR; py += 2) {
            const pRow = (cy + py) * W;
            for (let px = -patchR; px <= patchR; px += 2) {
              mean += this.prevGray[pRow + cx + px];
              count++;
            }
          }
          mean /= count;
          let variance = 0;
          for (let py = -patchR; py <= patchR; py += 2) {
            const pRow = (cy + py) * W;
            for (let px = -patchR; px <= patchR; px += 2) {
              const delta = this.prevGray[pRow + cx + px] - mean;
              variance += delta * delta;
            }
          }
          variance /= count;
          if (variance < minTexVar) continue;

          // Zero-shift SAD baseline
          let zeroSad = 0;
          for (let py = -patchR; py <= patchR; py += 2) {
            const pRow = (cy + py) * W;
            for (let px = -patchR; px <= patchR; px += 2) {
              zeroSad += Math.abs(this.prevGray[pRow + cx + px] - this.currGray[pRow + cx + px]);
            }
          }

          let bestSad = zeroSad * 0.92; // slight bias toward 0 to reduce noise
          let bestDx = 0;
          let bestDy = 0;

          if (zeroSad > 16) {
            for (let sy = -searchR; sy <= searchR; sy += 1) {
              for (let sx = -searchR; sx <= searchR; sx += 1) {
                if (sx === 0 && sy === 0) continue;
                let sad = 0;
                for (let py = -patchR; py <= patchR; py += 2) {
                  const row1 = (cy + py) * W;
                  const row2 = (cy + py + sy) * W;
                  for (let px = -patchR; px <= patchR; px += 2) {
                    sad += Math.abs(this.prevGray[row1 + cx + px] - this.currGray[row2 + cx + px + sx]);
                    if (sad >= bestSad) break;
                  }
                  if (sad >= bestSad) break;
                }
                if (sad < bestSad) {
                  bestSad = sad;
                  bestDx = sx;
                  bestDy = sy;
                }
              }
            }
          }

          const key = `${gx},${gy}`;
          const prevV = this.prevVectorGrid.get(key) || { dx: 0, dy: 0 };
          const sdx = prevV.dx * sm + bestDx * (1 - sm);
          const sdy = prevV.dy * sm + bestDy * (1 - sm);
          this.prevVectorGrid.set(key, { dx: sdx, dy: sdy });

          const mag = Math.hypot(sdx, sdy);
          if (mag > 0.25) {
            const nx = cx / W;
            const ny = cy / H;
            nextVectors.push({ x: nx, y: ny, dx: sdx, dy: sdy, mag });
            panSumX += sdx;
            panSumY += sdy;
            speedSum += mag;
            const rx = nx - 0.5;
            const ry = ny - 0.5;
            divSum += rx * sdx + ry * sdy;
            validVecCount++;
          }
        }
      }

      this.vectors = nextVectors;

      let targetPanX = 0;
      let targetPanY = 0;
      let targetZoom = 0;
      if (validVecCount > 0) {
        targetPanX = panSumX / validVecCount;
        targetPanY = panSumY / validVecCount;
        targetZoom = (divSum / validVecCount) * 8;
        this.meanSpeed = this.meanSpeed * 0.7 + (speedSum / validVecCount) * 0.3;
      } else {
        this.meanSpeed *= 0.85;
      }

      // Blend manual path velocity if in path mode or path exists
      if (this.manualPath.length >= 2) {
        this.pathProgress = (this.pathProgress + 0.008) % 1;
        const sample = this.sampleManualPath(this.pathProgress);
        if (sample) {
          this.centroid = { x: sample.x, y: sample.y, active: true };
          if (this.mode === 'path') {
            targetPanX = sample.dx;
            targetPanY = sample.dy;
          }
        }
      }

      this.panX = this.panX * 0.78 + targetPanX * 0.22;
      this.panY = this.panY * 0.78 + targetPanY * 0.22;
      this.zoom = this.zoom * 0.82 + targetZoom * 0.18;

      // 3) Update Persistent Feature Points & Trails
      this.updateFeatures(nextVectors);

      // 4) Update Custom ROI Lock Tracking
      if (this.roi && this.roiTemplate) {
        this.trackROI();
      }

      // 5) Render Heatmap ImageData
      this.renderHeatmapBuffer();

      // 6) Record Telemetry History
      this.frameIndex++;
      if (this.frameIndex % 2 === 0) {
        this.history.push({
          f: this.frameIndex,
          t: Number(elapsedSec.toFixed(2)),
          energy: Number(this.energy.toFixed(1)),
          panX: Number(this.panX.toFixed(2)),
          panY: Number(this.panY.toFixed(2)),
          zoom: Number(this.zoom.toFixed(2)),
          speed: Number(this.meanSpeed.toFixed(2)),
          vecCount: this.vectors.length,
          centroid: {
            x: Number(this.centroid.x.toFixed(3)),
            y: Number(this.centroid.y.toFixed(3)),
          },
          roi: this.roi
            ? {
                x: Number(this.roi.x.toFixed(3)),
                y: Number(this.roi.y.toFixed(3)),
                w: Number(this.roi.w.toFixed(3)),
                h: Number(this.roi.h.toFixed(3)),
                conf: Number(this.roi.confidence.toFixed(2)),
              }
            : null,
        });
        if (this.history.length > this.maxHistory) {
          this.history.shift();
        }
      }

      // Swap buffers
      this.prevGray.set(this.currGray);

      return this.getSnapshot();
    }

    updateFeatures(vectors) {
      const maxPts = 18 + this.densityLevel * 6;
      const alive = [];

      // Advance existing points using nearest vector
      for (const feat of this.features) {
        let bestV = null;
        let bestDist = 0.085;
        for (const v of vectors) {
          const d = Math.hypot(v.x - feat.x, v.y - feat.y);
          if (d < bestDist) {
            bestDist = d;
            bestV = v;
          }
        }
        if (bestV) {
          feat.x = Math.max(0.01, Math.min(0.99, feat.x + (bestV.dx / this.width) * 1.15));
          feat.y = Math.max(0.01, Math.min(0.99, feat.y + (bestV.dy / this.height) * 1.15));
          feat.mag = bestV.mag;
          feat.life = Math.min(120, feat.life + 1);
          feat.miss = 0;
        } else {
          feat.miss++;
        }

        feat.trail.push({ x: feat.x, y: feat.y });
        while (feat.trail.length > this.trailLength) {
          feat.trail.shift();
        }

        if (feat.miss < 6) {
          alive.push(feat);
        }
      }

      // Spawn new strong feature points from highest-magnitude vectors
      if (alive.length < maxPts && vectors.length > 0) {
        const sorted = [...vectors].sort((a, b) => b.mag - a.mag);
        for (const v of sorted) {
          if (alive.length >= maxPts) break;
          const tooClose = alive.some((f) => Math.hypot(f.x - v.x, f.y - v.y) < 0.065);
          if (!tooClose) {
            alive.push({
              id: this.featureIdCounter++,
              x: v.x,
              y: v.y,
              mag: v.mag,
              life: 1,
              miss: 0,
              trail: [{ x: v.x, y: v.y }],
            });
          }
        }
      }

      this.features = alive;
    }

    trackROI() {
      const W = this.width;
      const H = this.height;
      const roi = this.roi;
      const tpl = this.roiTemplate;

      const curX = roi.x * W;
      const curY = roi.y * H;
      const boxW = roi.w * W;
      const boxH = roi.h * H;
      const stepX = boxW / tpl.tw;
      const stepY = boxH / tpl.th;

      const searchX = 12;
      const searchY = 9;
      let bestScore = Infinity;
      let bestOx = 0;
      let bestOy = 0;

      for (let oy = -searchY; oy <= searchY; oy += 2) {
        const baseY = curY + roi.vy + oy;
        if (baseY < 1 || baseY + boxH >= H - 1) continue;
        for (let ox = -searchX; ox <= searchX; ox += 2) {
          const baseX = curX + roi.vx + ox;
          if (baseX < 1 || baseX + boxW >= W - 1) continue;

          let sad = 0;
          let samples = 0;
          for (let j = 0; j < tpl.th; j += 2) {
            const sy = Math.floor(baseY + j * stepY);
            const row = sy * W;
            for (let i = 0; i < tpl.tw; i += 2) {
              const sx = Math.floor(baseX + i * stepX);
              sad += Math.abs(this.currGray[row + sx] - tpl.data[j * tpl.tw + i]);
              samples++;
            }
          }
          const avg = sad / Math.max(1, samples);
          if (avg < bestScore) {
            bestScore = avg;
            bestOx = ox + roi.vx;
            bestOy = oy + roi.vy;
          }
        }
      }

      const confidence = Math.max(0, Math.min(1, 1 - bestScore / 65));
      roi.confidence = roi.confidence * 0.65 + confidence * 0.35;

      if (confidence > 0.25) {
        const nextX = Math.max(0.01, Math.min(0.99 - roi.w, roi.x + bestOx / W));
        const nextY = Math.max(0.01, Math.min(0.99 - roi.h, roi.y + bestOy / H));
        roi.vx = roi.vx * 0.5 + bestOx * 0.5;
        roi.vy = roi.vy * 0.5 + bestOy * 0.5;
        roi.x = nextX;
        roi.y = nextY;

        // Gentle template adaptation to handle lighting shifts
        if (confidence > 0.65) {
          const alpha = 0.08;
          for (let j = 0; j < tpl.th; j++) {
            const sy = Math.min(H - 1, Math.floor(roi.y * H + j * stepY));
            for (let i = 0; i < tpl.tw; i++) {
              const sx = Math.min(W - 1, Math.floor(roi.x * W + i * stepX));
              const idx = j * tpl.tw + i;
              tpl.data[idx] = tpl.data[idx] * (1 - alpha) + this.currGray[sy * W + sx] * alpha;
            }
          }
        }
      }
    }

    renderHeatmapBuffer() {
      const data = this.heatImg.data;
      const buf = this.heatBuffer;
      for (let i = 0, p = 0; i < buf.length; i++, p += 4) {
        const v = buf[i];
        if (v < 0.04) {
          data[p + 3] = 0;
        } else if (v < 0.45) {
          const t = v / 0.45;
          data[p] = Math.floor(20 + t * 25);
          data[p + 1] = Math.floor(140 + t * 72);
          data[p + 2] = Math.floor(155 + t * 36);
          data[p + 3] = Math.floor(t * 140);
        } else {
          const t = (v - 0.45) / 0.55;
          data[p] = Math.floor(45 + t * 200);
          data[p + 1] = Math.floor(212 - t * 54);
          data[p + 2] = Math.floor(191 - t * 180);
          data[p + 3] = Math.floor(140 + t * 90);
        }
      }
      this.heatCtx.putImageData(this.heatImg, 0, 0);
    }

    drawOverlays(ctx, width, height, overlays = {}, options = {}) {
      const {
        vectors = true,
        points = true,
        roi = true,
        heatmap = false,
      } = overlays;

      ctx.save();

      // Heatmap overlay
      if (heatmap) {
        ctx.save();
        ctx.globalAlpha = 0.65;
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(this.heatmapCanvas, 0, 0, width, height);
        ctx.restore();
      }

      // Silhouette diff boxes in diff mode
      if (this.mode === 'diff' && this.motionBox.active) {
        const bx = this.motionBox.x * width;
        const by = this.motionBox.y * height;
        const bw = this.motionBox.w * width;
        const bh = this.motionBox.h * height;
        ctx.save();
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
        ctx.lineWidth = 1.75;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(bx, by, bw, bh);
        ctx.fillStyle = 'rgba(245, 158, 11, 0.08)';
        ctx.fillRect(bx, by, bw, bh);
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(12, 13, 16, 0.8)';
        ctx.fillRect(bx, Math.max(0, by - 20), 118, 18);
        ctx.fillStyle = '#f59e0b';
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.fillText(`MOTION ${Math.round(this.energy)}%`, bx + 6, Math.max(12, by - 7));
        ctx.restore();
      }

      // Optical flow vectors
      if (vectors && this.vectors.length > 0) {
        ctx.save();
        ctx.lineCap = 'round';
        for (const v of this.vectors) {
          const x1 = v.x * width;
          const y1 = v.y * height;
          const scale = 6.2;
          const x2 = x1 + v.dx * scale;
          const y2 = y1 + v.dy * scale;
          const alpha = Math.min(0.92, 0.25 + v.mag * 0.16);
          const color = v.mag > 2.4 ? `rgba(245, 158, 11, ${alpha})` : `rgba(45, 212, 191, ${alpha})`;

          ctx.strokeStyle = color;
          ctx.lineWidth = v.mag > 2.4 ? 1.8 : 1.25;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          // Small arrow tip
          const angle = Math.atan2(y2 - y1, x2 - x1);
          const tipLen = Math.min(6, 2.5 + v.mag * 0.8);
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - tipLen * Math.cos(angle - 0.5), y2 - tipLen * Math.sin(angle - 0.5));
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - tipLen * Math.cos(angle + 0.5), y2 - tipLen * Math.sin(angle + 0.5));
          ctx.stroke();
        }
        ctx.restore();
      }

      // Persistent tracked feature points & trails
      if (points && this.features.length > 0) {
        ctx.save();
        for (const f of this.features) {
          if (f.trail.length > 1) {
            ctx.beginPath();
            ctx.moveTo(f.trail[0].x * width, f.trail[0].y * height);
            for (let i = 1; i < f.trail.length; i++) {
              ctx.lineTo(f.trail[i].x * width, f.trail[i].y * height);
            }
            ctx.strokeStyle = 'rgba(45, 212, 191, 0.42)';
            ctx.lineWidth = 1.4;
            ctx.stroke();
          }

          const px = f.x * width;
          const py = f.y * height;
          ctx.fillStyle = '#0c0d10';
          ctx.beginPath();
          ctx.arc(px, py, 3.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = f.mag > 2.2 ? '#f59e0b' : '#2dd4bf';
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }
        ctx.restore();
      }

      // ROI Object Lock box
      if (roi && this.roi) {
        const rx = this.roi.x * width;
        const ry = this.roi.y * height;
        const rw = this.roi.w * width;
        const rh = this.roi.h * height;
        const corner = Math.min(18, rw * 0.25, rh * 0.25);

        ctx.save();
        ctx.fillStyle = 'rgba(245, 158, 11, 0.08)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(rx, ry, rw, rh);

        // Bold corner brackets
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        // TL
        ctx.moveTo(rx, ry + corner); ctx.lineTo(rx, ry); ctx.lineTo(rx + corner, ry);
        // TR
        ctx.moveTo(rx + rw - corner, ry); ctx.lineTo(rx + rw, ry); ctx.lineTo(rx + rw, ry + corner);
        // BL
        ctx.moveTo(rx, ry + rh - corner); ctx.lineTo(rx, ry + rh); ctx.lineTo(rx + corner, ry + rh);
        // BR
        ctx.moveTo(rx + rw - corner, ry + rh); ctx.lineTo(rx + rw, ry + rh); ctx.lineTo(rx + rw, ry + rh - corner);
        ctx.stroke();

        // Crosshair
        const cx = rx + rw / 2;
        const cy = ry + rh / 2;
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy);
        ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8);
        ctx.stroke();

        // Label badge
        const label = `LOCK ${Math.round(this.roi.confidence * 100)}%`;
        ctx.fillStyle = 'rgba(12, 13, 16, 0.86)';
        ctx.fillRect(rx, Math.max(0, ry - 20), 86, 18);
        ctx.fillStyle = '#f59e0b';
        ctx.font = '600 10.5px "JetBrains Mono", monospace';
        ctx.fillText(label, rx + 6, Math.max(12, ry - 7));
        ctx.restore();
      }

      // Active drag box preview
      if (options.dragBox) {
        const d = options.dragBox;
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(d.x * width, d.y * height, d.w * width, d.h * height);
        ctx.fillStyle = 'rgba(245, 158, 11, 0.12)';
        ctx.fillRect(d.x * width, d.y * height, d.w * width, d.h * height);
        ctx.restore();
      }

      // Manual drawn motion path spline
      if (this.manualPath.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(this.manualPath[0].x * width, this.manualPath[0].y * height);
        for (let i = 1; i < this.manualPath.length; i++) {
          ctx.lineTo(this.manualPath[i].x * width, this.manualPath[i].y * height);
        }
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();

        // Direction markers
        ctx.fillStyle = '#2dd4bf';
        const sample = this.sampleManualPath(this.pathProgress);
        if (sample) {
          ctx.beginPath();
          ctx.arc(sample.x * width, sample.y * height, 7, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#0c0d10';
          ctx.lineWidth = 2;
          ctx.stroke();
        }

        // Start node
        const p0 = this.manualPath[0];
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(p0.x * width, p0.y * height, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.restore();
    }

    getSnapshot() {
      return {
        mode: this.mode,
        vectors: this.vectors,
        features: this.features,
        centroid: { ...this.centroid },
        motionBox: { ...this.motionBox },
        roi: this.roi ? { ...this.roi } : null,
        panX: this.panX,
        panY: this.panY,
        zoom: this.zoom,
        energy: this.energy,
        meanSpeed: this.meanSpeed,
        manualPathLength: this.manualPath.length,
        frameIndex: this.frameIndex,
      };
    }

    exportJSON(meta = {}) {
      const grid = this.getGrid();
      return {
        schema: 'kinetic.motion.v1',
        exportedAt: new Date().toISOString(),
        tracker: {
          mode: this.mode,
          sensitivity: this.sensitivity,
          grid: `${grid.cols}x${grid.rows}`,
          smoothing: this.smoothing,
          trailLength: this.trailLength,
        },
        generation: meta,
        summary: {
          totalFrames: this.history.length,
          peakEnergy: Number(Math.max(0, ...this.history.map((h) => h.energy)).toFixed(1)),
          meanSpeed: Number(
            (
              this.history.reduce((s, h) => s + h.speed, 0) /
              Math.max(1, this.history.length)
            ).toFixed(2)
          ),
          dominantPanX: Number(this.panX.toFixed(2)),
          dominantPanY: Number(this.panY.toFixed(2)),
        },
        manualPath: this.manualPath.map((p, i) => ({
          i,
          x: Number(p.x.toFixed(4)),
          y: Number(p.y.toFixed(4)),
        })),
        frames: this.history,
      };
    }
  }

  global.MotionTracker = MotionTracker;
})(window);
