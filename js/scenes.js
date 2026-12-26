/**
 * Kinetic Source Scene Manager
 * -------------------------------------------------
 * Feeds live frames into the tracker from:
 *  - 3 built-in cinematic animated demo scenes
 *    (backed by local photography + parallax + moving subjects)
 *  - Live webcam stream (getUserMedia)
 *  - Uploaded video file (.mp4 / .webm / .mov)
 *  - Uploaded still image (animated with Ken Burns / parallax)
 */
(function (global) {
  'use strict';

  const DEMO_CONFIGS = {
    runner: {
      title: 'Tokyo Rain',
      src: 'assets/scene_runner.jpg',
    },
    drone: {
      title: 'Basalt Cliffs',
      src: 'assets/scene_drone.jpg',
    },
    dancer: {
      title: 'Studio Light',
      src: 'assets/scene_dancer.jpg',
    },
  };

  class SceneSource {
    constructor(width = 1280, height = 720) {
      this.width = width;
      this.height = height;
      this.canvas = document.createElement('canvas');
      this.canvas.width = width;
      this.canvas.height = height;
      this.ctx = this.canvas.getContext('2d');

      this.type = 'demo'; // demo | webcam | video | image
      this.demoId = 'runner';
      this.images = {};
      this.uploadedImage = null;

      this.videoEl = document.createElement('video');
      this.videoEl.muted = true;
      this.videoEl.loop = true;
      this.videoEl.playsInline = true;
      this.videoEl.crossOrigin = 'anonymous';
      this.mediaStream = null;
      this.objectUrl = null;

      // Animated raindrops / mist / orbs for demo motion richness
      this.rain = Array.from({ length: 110 }, () => ({
        x: Math.random(),
        y: Math.random(),
        len: 0.025 + Math.random() * 0.045,
        speed: 0.55 + Math.random() * 0.9,
      }));
      this.dust = Array.from({ length: 65 }, () => ({
        x: Math.random(),
        y: Math.random(),
        r: 1 + Math.random() * 2.8,
        speedX: 0.02 + Math.random() * 0.05,
        speedY: (Math.random() - 0.5) * 0.03,
        phase: Math.random() * Math.PI * 2,
      }));

      this.preloadDemos();
    }

    preloadDemos() {
      Object.entries(DEMO_CONFIGS).forEach(([id, cfg]) => {
        const img = new Image();
        img.src = cfg.src;
        img.onload = () => {
          this.images[id] = img;
        };
      });
    }

    setDemo(id) {
      this.stopStream();
      this.type = 'demo';
      this.demoId = DEMO_CONFIGS[id] ? id : 'runner';
    }

    async startWebcam() {
      this.stopStream();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Webcam is unavailable in this browser context.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        audio: false,
      });
      this.mediaStream = stream;
      this.videoEl.srcObject = stream;
      await this.videoEl.play();
      this.type = 'webcam';
    }

    loadVideoFile(file) {
      this.stopStream();
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = URL.createObjectURL(file);
      this.videoEl.srcObject = null;
      this.videoEl.src = this.objectUrl;
      this.videoEl.loop = true;
      this.videoEl.play().catch(() => {});
      this.type = 'video';
    }

    loadImageFile(file) {
      this.stopStream();
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const img = new Image();
          img.onload = () => {
            this.uploadedImage = img;
            this.type = 'image';
            resolve();
          };
          img.onerror = reject;
          img.src = reader.result;
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
    }

    stopStream() {
      if (this.mediaStream) {
        this.mediaStream.getTracks().forEach((t) => t.stop());
        this.mediaStream = null;
      }
      this.videoEl.pause();
    }

    drawCover(img, panX = 0, panY = 0, zoom = 1.06) {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;
      const iw = img.naturalWidth || img.videoWidth || img.width;
      const ih = img.naturalHeight || img.videoHeight || img.height;
      if (!iw || !ih) return;

      const scale = Math.max(W / iw, H / ih) * zoom;
      const dw = iw * scale;
      const dh = ih * scale;
      const dx = (W - dw) * 0.5 + panX;
      const dy = (H - dh) * 0.5 + panY;
      ctx.drawImage(img, dx, dy, dw, dh);
    }

    renderFrame(tSec, mirrorWebcam = true) {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;

      ctx.fillStyle = '#090a0d';
      ctx.fillRect(0, 0, W, H);

      if ((this.type === 'webcam' || this.type === 'video') && this.videoEl.readyState >= 2) {
        ctx.save();
        if (this.type === 'webcam' && mirrorWebcam) {
          ctx.translate(W, 0);
          ctx.scale(-1, 1);
        }
        this.drawCover(this.videoEl, 0, 0, 1.0);
        ctx.restore();
        return this.canvas;
      }

      if (this.type === 'image' && this.uploadedImage) {
        const px = Math.sin(tSec * 0.45) * 44;
        const py = Math.cos(tSec * 0.32) * 20;
        const z = 1.08 + Math.sin(tSec * 0.25) * 0.04;
        this.drawCover(this.uploadedImage, px, py, z);
        return this.canvas;
      }

      // Demo animated scenes
      const bg = this.images[this.demoId];
      if (this.demoId === 'runner') {
        this.renderRunnerScene(bg, tSec);
      } else if (this.demoId === 'drone') {
        this.renderDroneScene(bg, tSec);
      } else {
        this.renderDancerScene(bg, tSec);
      }

      return this.canvas;
    }

    renderRunnerScene(bg, t) {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;

      // Subtle handheld dolly camera sway
      const camX = Math.sin(t * 0.55) * 32;
      const camY = Math.cos(t * 0.4) * 12;
      const zoom = 1.1 + Math.sin(t * 0.32) * 0.045;
      if (bg) {
        this.drawCover(bg, camX, camY, zoom);
      } else {
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0, '#10141e');
        g.addColorStop(1, '#26180f');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
      }

      // Moving oncoming vehicle light streaks & silhouettes for strong optical flow
      for (let i = 0; i < 3; i++) {
        const phase = ((t * (0.28 + i * 0.09) + i * 0.35) % 1.35) - 0.15;
        const vx = phase * W;
        const vy = H * (0.63 + i * 0.055);
        const carW = 90 + i * 26;
        const carH = 38 + i * 10;

        // Headlight volumetric beam
        const beam = ctx.createLinearGradient(vx + carW * 0.8, vy, vx + carW * 2.5, vy + 18);
        beam.addColorStop(0, i % 2 === 0 ? 'rgba(255, 224, 150, 0.38)' : 'rgba(245, 110, 65, 0.35)');
        beam.addColorStop(1, 'rgba(255, 200, 120, 0)');
        ctx.fillStyle = beam;
        ctx.beginPath();
        ctx.moveTo(vx + carW * 0.75, vy + 4);
        ctx.lineTo(vx + carW * 2.6, vy - 28);
        ctx.lineTo(vx + carW * 2.6, vy + carH + 22);
        ctx.lineTo(vx + carW * 0.75, vy + carH - 4);
        ctx.closePath();
        ctx.fill();

        // Dark sleek vehicle silhouette
        ctx.fillStyle = 'rgba(12, 14, 18, 0.78)';
        ctx.beginPath();
        ctx.roundRect(vx, vy, carW, carH, 10);
        ctx.fill();
        ctx.beginPath();
        ctx.roundRect(vx + carW * 0.18, vy - carH * 0.45, carW * 0.56, carH * 0.52, 8);
        ctx.fill();

        // Tail / headlight glow
        ctx.fillStyle = i % 2 === 0 ? '#fde68a' : '#f87171';
        ctx.beginPath();
        ctx.arc(vx + carW - 8, vy + carH * 0.55, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(251, 191, 36, 0.25)';
        ctx.fillRect(vx + 6, vy + carH + 3, carW * 0.9, 10);
      }

      // Diagonal falling rain streaks
      ctx.save();
      ctx.strokeStyle = 'rgba(210, 225, 245, 0.26)';
      ctx.lineWidth = 1.2;
      for (const drop of this.rain) {
        const y = ((drop.y + t * drop.speed) % 1.15) - 0.1;
        const x = ((drop.x - t * drop.speed * 0.16) % 1 + 1) % 1;
        ctx.beginPath();
        ctx.moveTo(x * W, y * H);
        ctx.lineTo((x - drop.len * 0.18) * W, (y + drop.len) * H);
        ctx.stroke();
      }
      ctx.restore();
    }

    renderDroneScene(bg, t) {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;

      // Sweeping orbital drone glide
      const panX = Math.sin(t * 0.7) * 90;
      const panY = Math.sin(t * 0.45) * 26;
      const zoom = 1.18 + Math.sin(t * 0.5) * 0.08;
      if (bg) {
        this.drawCover(bg, panX, panY, zoom);
      }

      // Drifting layered cloud mist bands
      for (let i = 0; i < 4; i++) {
        const cx = ((t * (18 + i * 7) + i * 360) % (W + 520)) - 260;
        const cy = H * (0.28 + i * 0.13);
        const grad = ctx.createRadialGradient(cx, cy, 10, cx, cy, 220 + i * 35);
        grad.addColorStop(0, 'rgba(245, 232, 206, 0.16)');
        grad.addColorStop(1, 'rgba(245, 232, 206, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(cx - 260, cy - 110, 520, 220);
      }

      // Gliding seabird / drone subject flying across cliffs
      const bx = ((t * 145) % (W + 240)) - 120;
      const by = H * 0.34 + Math.sin(t * 1.9) * 34;
      const wing = Math.sin(t * 7.5) * 14;
      ctx.save();
      ctx.translate(bx, by);
      ctx.strokeStyle = 'rgba(20, 22, 28, 0.9)';
      ctx.lineWidth = 3.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-26, wing);
      ctx.quadraticCurveTo(-10, -10, 0, 0);
      ctx.quadraticCurveTo(10, -10, 26, wing);
      ctx.stroke();
      ctx.restore();

      // Atmospheric sun dust
      ctx.fillStyle = 'rgba(255, 238, 198, 0.38)';
      for (const p of this.dust) {
        const x = ((p.x + t * p.speedX) % 1) * W;
        const y = ((p.y + Math.sin(t + p.phase) * 0.03) % 1 + 1) % 1 * H;
        ctx.beginPath();
        ctx.arc(x, y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    renderDancerScene(bg, t) {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;

      const panX = Math.sin(t * 0.4) * 24;
      const zoom = 1.07 + Math.sin(t * 0.3) * 0.03;
      if (bg) {
        this.drawCover(bg, panX, 0, zoom);
      }

      // Articulated kinetic pendulum / hovering luminous sculpture in spotlight
      const cx = W * 0.5 + Math.sin(t * 0.9) * W * 0.22;
      const cy = H * 0.52 + Math.sin(t * 1.8) * H * 0.09;

      // Ground contact shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.ellipse(cx, H * 0.77, 54, 14, 0, 0, Math.PI * 2);
      ctx.fill();

      // Orbiting kinetic rings (rich feature points for optical flow!)
      ctx.save();
      ctx.translate(cx, cy);
      for (let i = 0; i < 3; i++) {
        ctx.save();
        ctx.rotate(t * (0.9 + i * 0.45) * (i % 2 === 0 ? 1 : -1));
        ctx.strokeStyle = i === 0 ? 'rgba(245, 158, 11, 0.92)' : i === 1 ? 'rgba(45, 212, 191, 0.82)' : 'rgba(245, 240, 230, 0.78)';
        ctx.lineWidth = i === 0 ? 4.5 : 3;
        ctx.beginPath();
        ctx.ellipse(0, 0, 56 + i * 24, 22 + i * 9, 0, 0, Math.PI * 2);
        ctx.stroke();

        // Orbiting solid node
        const a = t * (2.2 + i * 0.6);
        const nx = Math.cos(a) * (56 + i * 24);
        const ny = Math.sin(a) * (22 + i * 9);
        ctx.fillStyle = '#fef3c7';
        ctx.beginPath();
        ctx.arc(nx, ny, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Solid core sphere
      const coreGrad = ctx.createRadialGradient(-10, -10, 4, 0, 0, 32);
      coreGrad.addColorStop(0, '#fff7e6');
      coreGrad.addColorStop(0.55, '#d97706');
      coreGrad.addColorStop(1, '#291509');
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(0, 0, 30, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Haze motes drifting through the tungsten cone
      ctx.fillStyle = 'rgba(255, 220, 165, 0.42)';
      for (const p of this.dust) {
        const x = ((p.x + t * p.speedX * 0.7) % 1) * W;
        const y = ((p.y + t * 0.025 + Math.sin(t + p.phase) * 0.02) % 1 + 1) % 1 * H;
        ctx.beginPath();
        ctx.arc(x, y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  global.SceneSource = SceneSource;
  global.DEMO_CONFIGS = DEMO_CONFIGS;
})(window);
