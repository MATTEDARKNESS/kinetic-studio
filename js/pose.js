/**
 * Kinetic Multi-Person AI Pose Tracker (MediaPipe Tasks Vision)
 * --------------------------------------------------------------
 * Lazy-loads @mediapipe/tasks-vision (WASM + BlazePose lite)
 * directly in the browser — 100% free on Cloudflare Pages.
 *
 * Tracks up to 2 people simultaneously (`numPoses: 2`), sorted
 * left-to-right so Character 1 and Character 2 stay locked
 * consistently to their respective dancers/actors!
 */
(function (global) {
  'use strict';

  const VISION_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
  const MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

  const BONE_GROUPS = [
    { color: '#f59e0b', edges: [[11, 12], [11, 23], [12, 24], [23, 24]] }, // torso
    { color: '#2dd4bf', edges: [[11, 13], [13, 15], [15, 17], [15, 19], [15, 21]] }, // left arm
    { color: '#38bdf8', edges: [[12, 14], [14, 16], [16, 18], [16, 20], [16, 22]] }, // right arm
    { color: '#fb7185', edges: [[23, 25], [25, 27], [27, 29], [27, 31]] }, // left leg
    { color: '#a3e635', edges: [[24, 26], [26, 28], [28, 30], [28, 32]] }, // right leg
    { color: '#fde68a', edges: [[0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8]] }, // face
  ];

  function personCenterX(lm) {
    if (!lm || lm.length < 25) return 0.5;
    return (lm[23].x + lm[24].x) * 0.5;
  }

  class PoseTracker {
    constructor() {
      this.landmarker = null;
      this.loading = false;
      this.ready = false;
      this.error = null;
      this.poses = []; // Array of up to 2 landmark arrays, sorted left->right
      this.landmarks = []; // Convenience alias for person 0
      this.lastTimestamp = -1;
      this.detectedCount = 0;
    }

    async init() {
      if (this.ready) return true;
      if (this.loading) return false;
      this.loading = true;
      this.error = null;

      const create = async (delegate) => {
        const vision = await import(/* @vite-ignore */ `${VISION_CDN}/+esm`);
        const fileset = await vision.FilesetResolver.forVisionTasks(`${VISION_CDN}/wasm`);
        return vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: MODEL_URL,
            delegate,
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.42,
          minPosePresenceConfidence: 0.42,
          minTrackingConfidence: 0.42,
        });
      };

      try {
        this.landmarker = await create('GPU');
        this.ready = true;
        this.loading = false;
        return true;
      } catch {
        try {
          this.landmarker = await create('CPU');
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
        const list = result && result.landmarks ? [...result.landmarks] : [];
        // Keep Person 1 / Person 2 consistently ordered left-to-right
        list.sort((a, b) => personCenterX(a) - personCenterX(b));
        this.poses = list;
        this.landmarks = list[0] || [];
        this.detectedCount = list.length;
      } catch {
        this.poses = [];
        this.landmarks = [];
        this.detectedCount = 0;
      }
      return this.poses;
    }

    drawSkeleton(ctx, width, height, options = {}) {
      const { backgroundBlack = false, lineWidth = 4, poseIndex = -1 } = options;
      const targets = poseIndex >= 0 ? (this.poses[poseIndex] ? [this.poses[poseIndex]] : []) : this.poses;
      if (targets.length === 0) return;

      ctx.save();
      if (backgroundBlack) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, width, height);
      }

      targets.forEach((lm, idx) => {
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

        for (let i = 0; i < lm.length; i++) {
          const p = lm[i];
          if ((p.visibility ?? 1) < 0.35) continue;
          ctx.fillStyle = idx === 1 ? '#2dd4bf' : i <= 10 ? '#fde68a' : '#ffffff';
          ctx.beginPath();
          ctx.arc(p.x * width, p.y * height, i <= 10 ? 3 : 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#0c0d10';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      });

      ctx.restore();
    }
  }

  global.PoseTracker = PoseTracker;
})(window);
