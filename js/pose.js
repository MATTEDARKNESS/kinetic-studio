/**
 * Kinetic AI Pose Skeleton Tracker (MediaPipe Tasks Vision)
 * ---------------------------------------------------------
 * Lazy-loads @mediapipe/tasks-vision (WASM + BlazePose lite)
 * directly in the browser — 100% free on Cloudflare Pages with
 * zero backend required.
 *
 * Outputs 33 3D body landmarks and draws a color-coded
 * MimicMotion / OpenPose-style skeleton overlay.
 */
(function (global) {
  'use strict';

  const VISION_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
  const MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

  // Color-coded bone connections inspired by OpenPose/DWPose
  const BONE_GROUPS = [
    { color: '#f59e0b', edges: [[11, 12], [11, 23], [12, 24], [23, 24]] }, // torso
    { color: '#2dd4bf', edges: [[11, 13], [13, 15], [15, 17], [15, 19], [15, 21]] }, // left arm
    { color: '#38bdf8', edges: [[12, 14], [14, 16], [16, 18], [16, 20], [16, 22]] }, // right arm
    { color: '#fb7185', edges: [[23, 25], [25, 27], [27, 29], [27, 31]] }, // left leg
    { color: '#a3e635', edges: [[24, 26], [26, 28], [28, 30], [28, 32]] }, // right leg
    { color: '#fde68a', edges: [[0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8]] }, // face
  ];

  class PoseTracker {
    constructor() {
      this.landmarker = null;
      this.loading = false;
      this.ready = false;
      this.error = null;
      this.landmarks = [];
      this.lastTimestamp = -1;
      this.detectedCount = 0;
    }

    async init() {
      if (this.ready) return true;
      if (this.loading) return false;
      this.loading = true;
      this.error = null;

      try {
        const vision = await import(/* @vite-ignore */ `${VISION_CDN}/+esm`);
        const fileset = await vision.FilesetResolver.forVisionTasks(`${VISION_CDN}/wasm`);
        this.landmarker = await vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: MODEL_URL,
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.45,
          minPosePresenceConfidence: 0.45,
          minTrackingConfidence: 0.45,
        });
        this.ready = true;
        this.loading = false;
        return true;
      } catch (gpuErr) {
        // Clean CPU WASM fallback if WebGL/GPU delegate is unavailable
        try {
          const vision = await import(/* @vite-ignore */ `${VISION_CDN}/+esm`);
          const fileset = await vision.FilesetResolver.forVisionTasks(`${VISION_CDN}/wasm`);
          this.landmarker = await vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: MODEL_URL,
              delegate: 'CPU',
            },
            runningMode: 'VIDEO',
            numPoses: 1,
          });
          this.ready = true;
          this.loading = false;
          return true;
        } catch (cpuErr) {
          this.error = cpuErr && cpuErr.message ? cpuErr.message : 'Failed to load MediaPipe Pose model';
          this.loading = false;
          return false;
        }
      }
    }

    detect(sourceCanvasOrVideo, timestampMs) {
      if (!this.ready || !this.landmarker) return [];
      const ts = Math.max(this.lastTimestamp + 1, Math.round(timestampMs));
      this.lastTimestamp = ts;

      try {
        const result = this.landmarker.detectForVideo(sourceCanvasOrVideo, ts);
        this.landmarks = result && result.landmarks && result.landmarks[0] ? result.landmarks[0] : [];
        this.detectedCount = this.landmarks.length;
      } catch {
        this.landmarks = [];
        this.detectedCount = 0;
      }
      return this.landmarks;
    }

    drawSkeleton(ctx, width, height, options = {}) {
      const lm = this.landmarks;
      if (!lm || lm.length === 0) return;

      const { backgroundBlack = false, lineWidth = 4 } = options;
      ctx.save();
      if (backgroundBlack) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, width, height);
      }

      ctx.lineCap = 'round';
      ctx.lineWidth = lineWidth;

      for (const group of BONE_GROUPS) {
        ctx.strokeStyle = group.color;
        for (const [a, b] of group.edges) {
          const pA = lm[a];
          const pB = lm[b];
          if (!pA || !pB) continue;
          if ((pA.visibility ?? 1) < 0.35 || (pB.visibility ?? 1) < 0.35) continue;
          ctx.beginPath();
          ctx.moveTo(pA.x * width, pA.y * height);
          ctx.lineTo(pB.x * width, pB.y * height);
          ctx.stroke();
        }
      }

      // Draw joints
      for (let i = 0; i < lm.length; i++) {
        const p = lm[i];
        if ((p.visibility ?? 1) < 0.35) continue;
        ctx.fillStyle = i <= 10 ? '#fde68a' : '#ffffff';
        ctx.beginPath();
        ctx.arc(p.x * width, p.y * height, i <= 10 ? 3.2 : 4.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#0c0d10';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      ctx.restore();
    }
  }

  global.PoseTracker = PoseTracker;
})(window);
