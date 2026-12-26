/**
 * Kinetic Studio Application Controller
 */
(function () {
  'use strict';

  const STAGE_W = 1280;
  const STAGE_H = 720;

  // Core instances
  const scenes = new window.SceneSource(STAGE_W, STAGE_H);
  const tracker = new window.MotionTracker({ width: 192, height: 108 });
  const poseTracker = new window.PoseTracker();
  const synth = new window.VideoSynthesizer(STAGE_W, STAGE_H);

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const stageCanvas = $('stage-canvas');
  const stageCtx = stageCanvas.getContext('2d');
  const timelineCanvas = $('timeline-canvas');
  const timelineCtx = timelineCanvas.getContext('2d');
  const chartCanvas = $('chart-canvas');
  const chartCtx = chartCanvas.getContext('2d');

  // State
  const state = {
    view: 'studio',
    playing: true,
    tSec: 0,
    lastFrameTs: performance.now(),
    fpsSamples: [],
    splitPos: 0.5,
    overlays: {
      vectors: true,
      points: true,
      roi: true,
      heatmap: false,
      pose: false,
      compare: true,
    },
    takes: [],
    activeModalTakeId: null,
    draggingSplit: false,
    draggingROI: false,
    drawingPath: false,
    roiStart: null,
    dragBox: null,
    toastTimer: null,
    uploadedVideoFile: null,
    mimicRefFile: null,
    mimicRefPreviewUrl: null,
  };

  synth.setPrompt($('prompt-input').value);
  try {
    const savedUrl = localStorage.getItem('kinetic.mimicUrl');
    if (savedUrl) $('mimic-url-input').value = savedUrl;
  } catch {}

  // -------------------- Toast helper --------------------
  function showToast(msg, ms = 2800) {
    const el = $('vp-toast');
    el.textContent = msg;
    el.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  // -------------------- View switching --------------------
  document.querySelectorAll('.view-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view;
      state.view = target;
      document.querySelectorAll('.view-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.view-panel').forEach((p) => p.classList.toggle('active', p.id === `view-${target}`));
      if (target === 'data') {
        refreshMotionDataView();
      }
    });
  });

  $('brand-home').addEventListener('click', (e) => {
    e.preventDefault();
    $('tab-studio').click();
  });

  // -------------------- Source controls --------------------
  function setActiveSourceBtn(id) {
    document.querySelectorAll('[data-source], .file-label').forEach((b) => b.classList.remove('active'));
    const el = $(id);
    if (el) el.classList.add('active');
  }

  $('src-demo').addEventListener('click', () => {
    scenes.setDemo($('demo-scene-select').value);
    tracker.reset();
    synth.setAIKeyframe(null);
    setActiveSourceBtn('src-demo');
    showToast(`Loaded demo scene: ${$('demo-scene-select').selectedOptions[0].textContent}`);
  });

  $('demo-scene-select').addEventListener('change', (e) => {
    scenes.setDemo(e.target.value);
    tracker.reset();
    synth.setAIKeyframe(null);
    setActiveSourceBtn('src-demo');
    showToast(`Switched to ${e.target.selectedOptions[0].textContent}`);
  });

  $('src-webcam').addEventListener('click', async () => {
    try {
      await scenes.startWebcam();
      tracker.reset();
      synth.setAIKeyframe(null);
      setActiveSourceBtn('src-webcam');
      showToast('Live webcam tracking active — processed 100% locally');
    } catch (err) {
      showToast(`Webcam unavailable: ${err.message || 'permission denied'}`, 3800);
    }
  });

  $('input-video-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    state.uploadedVideoFile = file;
    scenes.loadVideoFile(file);
    tracker.reset();
    synth.setAIKeyframe(null);
    setActiveSourceBtn('src-video-label');
    showToast(`Loaded video: ${file.name}`);
    e.target.value = '';
  });

  $('input-image-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      await scenes.loadImageFile(file);
      tracker.reset();
      synth.setAIKeyframe(null);
      setActiveSourceBtn('src-image-label');
      showToast(`Loaded image: ${file.name} (auto-motion parallax active)`);
    } catch (err) {
      showToast('Could not read that image file.');
    }
    e.target.value = '';
  });

  async function ensurePoseTracker() {
    if (poseTracker.ready) return true;
    showToast('Loading MediaPipe AI Pose model (runs locally)…', 4000);
    const ok = await poseTracker.init();
    if (ok) {
      showToast('AI Pose skeleton tracking active (33 landmarks)');
    } else {
      showToast(`Pose model unavailable: ${poseTracker.error || 'offline'}`, 4000);
    }
    return ok;
  }

  // -------------------- Overlay toggles --------------------
  document.querySelectorAll('[data-overlay]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.overlay;
      state.overlays[key] = !state.overlays[key];
      btn.classList.toggle('active', state.overlays[key]);
      if (key === 'pose' && state.overlays.pose) {
        ensurePoseTracker();
      }
      updateSplitUI();
    });
  });

  function updateSplitUI() {
    const showSplit = state.overlays.compare;
    $('split-handle').style.display = showSplit ? 'block' : 'none';
    $('label-raw').style.display = showSplit ? 'block' : 'none';
    $('label-gen').style.left = showSplit ? '' : 'auto';
    $('split-handle').style.left = `${(state.splitPos * 100).toFixed(2)}%`;
    $('split-handle').setAttribute('aria-valuenow', Math.round(state.splitPos * 100));
  }

  // -------------------- Tracker mode & sliders --------------------
  const MODE_BADGE = {
    flow: 'OPTICAL FLOW',
    pose: 'AI POSE (MEDIAPIPE)',
    roi: 'ROI LOCK',
    diff: 'SILHOUETTE DIFF',
    path: 'MOTION SPLINE',
  };

  const MODE_HINT = {
    flow: 'Drag on frame to lock an ROI target',
    pose: '33-point skeleton tracking for MimicMotion (best on Webcam or Video)',
    roi: 'Click & drag a bounding box around any moving subject',
    diff: 'Detects active motion regions automatically',
    path: 'Click & drag on frame to draw a custom motion trajectory',
  };

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      tracker.mode = mode;
      document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('tracker-mode-badge').textContent = MODE_BADGE[mode] || mode.toUpperCase();
      $('vp-hint').textContent = MODE_HINT[mode] || '';
      if (mode === 'pose') {
        state.overlays.pose = true;
        $('ov-pose').classList.add('active');
        ensurePoseTracker();
      }
      if (mode === 'path' && tracker.manualPath.length < 2) {
        showToast('Draw a curve directly on the viewport to steer motion');
      }
    });
  });

  const DENSITY_LABELS = { 1: '10×6', 2: '14×8', 3: '18×10', 4: '22×12' };

  $('slider-sensitivity').addEventListener('input', (e) => {
    tracker.sensitivity = Number(e.target.value);
    $('val-sensitivity').textContent = `${tracker.sensitivity}%`;
  });

  $('slider-density').addEventListener('input', (e) => {
    tracker.densityLevel = Number(e.target.value);
    $('val-density').textContent = DENSITY_LABELS[tracker.densityLevel] || '14×8';
  });

  $('slider-smoothing').addEventListener('input', (e) => {
    tracker.smoothing = Number(e.target.value) / 100;
    $('val-smoothing').textContent = `${e.target.value}%`;
  });

  $('slider-trail').addEventListener('input', (e) => {
    tracker.trailLength = Number(e.target.value);
    $('val-trail').textContent = `${tracker.trailLength}f`;
  });

  // -------------------- Generator controls --------------------
  $('prompt-input').addEventListener('input', (e) => {
    synth.setPrompt(e.target.value);
  });

  $('btn-clear-prompt').addEventListener('click', () => {
    const def = 'Rain-soaked cyberpunk alley at dusk, warm amber reflections, drifting mist, dramatic camera momentum';
    $('prompt-input').value = def;
    synth.setPrompt(def);
  });

  document.querySelectorAll('.prompt-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('prompt-input').value = chip.dataset.prompt;
      synth.setPrompt(chip.dataset.prompt);
      showToast(`Applied prompt preset: ${chip.textContent}`);
    });
  });

  document.querySelectorAll('.style-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const style = btn.dataset.style;
      synth.setStyle(style);
      document.querySelectorAll('.style-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('label-style-name').textContent = synth.getStyleLabel();
    });
  });

  $('slider-influence').addEventListener('input', (e) => {
    synth.motionInfluence = Number(e.target.value) / 100;
    $('val-influence').textContent = `${e.target.value}%`;
  });

  $('select-provider').addEventListener('change', (e) => {
    const v = e.target.value;
    $('mimicmotion-panel').hidden = v !== 'mimicmotion';
    $('custom-endpoint-wrap').hidden = v !== 'custom';
    $('workers-ai-note').hidden = v !== 'workers-ai';
    $('status-text').textContent =
      v === 'mimicmotion' ? 'MimicMotion GPU Link' :
      v === 'local' ? 'Free Local Engine' :
      v === 'workers-ai' ? 'Workers AI Ready' :
      'Custom API Endpoint';
    $('gen-meta').textContent =
      v === 'mimicmotion' ? 'Runs on your free Colab T4 or local GPU' :
      v === 'local' ? 'Zero API cost · Renders real WebM video locally' :
      v === 'workers-ai' ? 'Uses /api/generate free daily tier + local motion render' :
      'Sends tracked motion JSON + keyframe to your custom endpoint';
    if (v === 'mimicmotion') {
      state.overlays.pose = true;
      $('ov-pose').classList.add('active');
    }
  });

  $('input-mimic-ref').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    state.mimicRefFile = file;
    if (state.mimicRefPreviewUrl) URL.revokeObjectURL(state.mimicRefPreviewUrl);
    state.mimicRefPreviewUrl = URL.createObjectURL(file);
    $('mimic-ref-thumb').innerHTML = `<img src="${state.mimicRefPreviewUrl}" alt="Character reference photo" />`;
    showToast(`Reference photo ready: ${file.name}`);
    e.target.value = '';
  });

  $('mimic-url-input').addEventListener('change', (e) => {
    try {
      localStorage.setItem('kinetic.mimicUrl', e.target.value.trim());
    } catch {}
  });

  $('btn-mimic-test').addEventListener('click', async () => {
    const base = $('mimic-url-input').value.trim().replace(/\/+$/, '');
    const statusEl = $('mimic-status');
    if (!base) {
      statusEl.textContent = 'Paste your https://*.trycloudflare.com URL first';
      statusEl.className = 'mimic-status err';
      return;
    }
    try { localStorage.setItem('kinetic.mimicUrl', base); } catch {}
    statusEl.textContent = 'Checking GPU server…';
    statusEl.className = 'mimic-status';
    try {
      const res = await fetch(`${base}/health`, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json();
      const gpu = info.gpu_name || (info.cuda ? 'CUDA GPU' : 'CPU');
      const vram = info.vram_gb ? ` · ${info.vram_gb}GB` : '';
      const weights = info.weights_ready ? 'weights OK' : 'weights missing';
      statusEl.textContent = `ONLINE: ${gpu}${vram} · ${weights}`;
      statusEl.className = 'mimic-status ok';
      showToast('Connected to Tencent MimicMotion backend');
    } catch (err) {
      statusEl.textContent = `Offline or blocked (${err.message.slice(0, 38)})`;
      statusEl.className = 'mimic-status err';
    }
  });

  // -------------------- Transport controls --------------------
  function togglePlay() {
    state.playing = !state.playing;
    $('icon-pause').hidden = !state.playing;
    $('icon-play').hidden = state.playing;
    if (scenes.videoEl && (scenes.type === 'video' || scenes.type === 'webcam')) {
      if (state.playing) scenes.videoEl.play().catch(() => {});
      else scenes.videoEl.pause();
    }
  }

  $('btn-play-pause').addEventListener('click', togglePlay);
  $('btn-step-back').addEventListener('click', () => {
    state.tSec = Math.max(0, state.tSec - 1 / 30);
    renderSingleTick(true);
  });
  $('btn-step-fwd').addEventListener('click', () => {
    state.tSec += 1 / 30;
    renderSingleTick(true);
  });
  $('btn-reset-track').addEventListener('click', () => {
    tracker.clearROI();
    tracker.clearPath();
    tracker.heatBuffer.fill(0);
    showToast('Cleared ROI lock, path spline & heatmap');
  });

  // -------------------- Interactive viewport pointers --------------------
  function getNormPos(clientX, clientY) {
    const rect = stageCanvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  }

  const splitHandle = $('split-handle');
  splitHandle.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    state.draggingSplit = true;
    splitHandle.setPointerCapture(e.pointerId);
  });
  splitHandle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') state.splitPos = Math.max(0.05, state.splitPos - 0.04);
    if (e.key === 'ArrowRight') state.splitPos = Math.min(0.95, state.splitPos + 0.04);
    updateSplitUI();
  });

  stageCanvas.addEventListener('pointerdown', (e) => {
    const pos = getNormPos(e.clientX, e.clientY);
    if (tracker.mode === 'path') {
      state.drawingPath = true;
      tracker.clearPath();
      tracker.addPathPoint(pos.x, pos.y);
    } else {
      state.draggingROI = true;
      state.roiStart = pos;
      state.dragBox = { x: pos.x, y: pos.y, w: 0, h: 0 };
    }
    stageCanvas.setPointerCapture(e.pointerId);
  });

  window.addEventListener('pointermove', (e) => {
    if (state.draggingSplit) {
      const pos = getNormPos(e.clientX, e.clientY);
      state.splitPos = Math.max(0.05, Math.min(0.95, pos.x));
      updateSplitUI();
      return;
    }
    if (state.drawingPath) {
      const pos = getNormPos(e.clientX, e.clientY);
      tracker.addPathPoint(pos.x, pos.y);
      return;
    }
    if (state.draggingROI && state.roiStart) {
      const pos = getNormPos(e.clientX, e.clientY);
      state.dragBox = {
        x: Math.min(state.roiStart.x, pos.x),
        y: Math.min(state.roiStart.y, pos.y),
        w: Math.abs(pos.x - state.roiStart.x),
        h: Math.abs(pos.y - state.roiStart.y),
      };
    }
  });

  window.addEventListener('pointerup', () => {
    state.draggingSplit = false;
    if (state.drawingPath) {
      state.drawingPath = false;
      if (tracker.manualPath.length >= 2) {
        showToast(`Motion spline captured (${tracker.manualPath.length} nodes)`);
      }
    }
    if (state.draggingROI) {
      state.draggingROI = false;
      if (state.dragBox && state.dragBox.w > 0.04 && state.dragBox.h > 0.04) {
        tracker.setROI(state.dragBox.x, state.dragBox.y, state.dragBox.w, state.dragBox.h);
        showToast('ROI target locked — tracking across frames');
      }
      state.dragBox = null;
      state.roiStart = null;
    }
  });

  // -------------------- Generation / Recording --------------------
  async function maybeFetchRemoteKeyframe(sourceCanvas) {
    const provider = $('select-provider').value;
    if (provider === 'local') return;

    const endpoint = provider === 'workers-ai' ? '/api/generate' : $('custom-endpoint-input').value.trim();
    if (!endpoint) {
      showToast('No custom endpoint URL set — using free local synth instead');
      return;
    }

    $('btn-generate-label').textContent = 'Requesting AI Keyframe…';
    const payload = {
      prompt: $('prompt-input').value.trim(),
      style: synth.style,
      motion: tracker.exportJSON({ source: scenes.type }),
      keyframe: sourceCanvas.toDataURL('image/jpeg', 0.7),
    };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(errText || `HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data.image) {
        await new Promise((resolve) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            synth.setAIKeyframe(img);
            resolve();
          };
          img.onerror = resolve;
          img.src = data.image;
        });
        showToast('AI keyframe received & blended with live motion tracker');
      } else {
        showToast(data.message || 'Endpoint responded — continuing with local motion synth');
      }
    } catch (err) {
      showToast(`Remote endpoint unavailable (${err.message.slice(0, 48)}) — rendering locally`, 4000);
    }
  }

  function recordSourceClip(durationSec = 3) {
    return new Promise((resolve, reject) => {
      if (typeof MediaRecorder === 'undefined') {
        reject(new Error('MediaRecorder unavailable for capturing motion clip.'));
        return;
      }
      const stream = scenes.canvas.captureStream(15);
      const mime = ['video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
      const chunks = [];
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2_000_000 } : undefined);
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      rec.onerror = (e) => { stream.getTracks().forEach((t) => t.stop()); reject(e.error || new Error('Record failed')); };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        resolve(new Blob(chunks, { type: mime || 'video/webm' }));
      };
      rec.start(200);
      setTimeout(() => { if (rec.state === 'recording') rec.stop(); }, durationSec * 1000);
    });
  }

  async function generateMimicMotion() {
    const base = $('mimic-url-input').value.trim().replace(/\/+$/, '');
    if (!base) {
      showToast('Paste your free Colab / GPU URL (see Deploy Free tab)', 3800);
      $('mimic-url-input').focus();
      return;
    }
    if (!state.mimicRefFile) {
      showToast('Upload a Character Reference Photo first', 3600);
      return;
    }

    const genBtn = $('btn-generate');
    const topBtn = $('btn-record-top');
    const statusEl = $('mimic-status');
    const progressEl = $('gen-progress');
    const progressFill = $('gen-progress-fill');

    genBtn.disabled = true;
    topBtn.disabled = true;
    progressEl.hidden = false;
    progressFill.style.width = '18%';
    $('status-dot').classList.add('busy');

    try {
      let motionBlob = state.uploadedVideoFile;
      let motionName = motionBlob ? motionBlob.name : 'motion.webm';
      if (!motionBlob || scenes.type !== 'video') {
        $('btn-generate-label').textContent = 'Recording 3s motion clip…';
        statusEl.textContent = 'Capturing 3s motion reference…';
        statusEl.className = 'mimic-status';
        motionBlob = await recordSourceClip(3);
        motionName = 'motion.webm';
      }

      progressFill.style.width = '40%';
      $('btn-generate-label').textContent = 'Running MimicMotion on GPU…';
      statusEl.textContent = 'Sending to GPU (may take 1–4 min on T4)…';
      statusEl.className = 'mimic-status';

      const form = new FormData();
      form.append('ref_image', state.mimicRefFile, state.mimicRefFile.name || 'ref.jpg');
      form.append('ref_video', motionBlob, motionName);
      form.append('num_frames', $('mimic-frames').value || '16');
      form.append('num_inference_steps', $('mimic-steps').value || '20');
      form.append('seed', $('mimic-seed').value || '42');
      form.append('resolution', '576');
      form.append('fps', '15');
      form.append('frames_overlap', '6');
      form.append('guidance_scale', '2.0');
      form.append('sample_stride', '2');

      const res = await fetch(`${base}/api/mimicmotion`, {
        method: 'POST',
        body: form,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(errText.slice(0, 120) || `HTTP ${res.status}`);
      }

      progressFill.style.width = '92%';
      const mp4Blob = await res.blob();
      const url = URL.createObjectURL(mp4Blob);
      const thumb = state.mimicRefPreviewUrl || '';
      const frames = Number($('mimic-frames').value) || 16;

      const take = {
        id: `take-${Date.now()}`,
        index: state.takes.length + 1,
        blob: mp4Blob,
        url,
        thumb,
        duration: Math.round((frames / 15) * 10) / 10,
        resolution: '576×1024',
        sizeKB: Math.round(mp4Blob.size / 1024),
        style: 'mimicmotion',
        ext: 'mp4',
        prompt: `Tencent MimicMotion · ${frames}f · seed ${$('mimic-seed').value}`,
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };

      state.takes.unshift(take);
      renderTakes();
      statusEl.textContent = `Done! Rendered ${take.sizeKB} KB MP4`;
      statusEl.className = 'mimic-status ok';
      showToast(`MimicMotion Take #${take.index} ready (${take.sizeKB} KB · MP4)`, 4200);
    } catch (err) {
      statusEl.textContent = `Error: ${err.message.slice(0, 60)}`;
      statusEl.className = 'mimic-status err';
      showToast(`MimicMotion error: ${err.message.slice(0, 70)}`, 4600);
    } finally {
      genBtn.disabled = false;
      topBtn.disabled = false;
      $('btn-generate-label').textContent = 'Generate AI Video';
      progressEl.hidden = true;
      progressFill.style.width = '0%';
      $('status-dot').classList.remove('busy');
    }
  }

  async function generateClip() {
    if ($('select-provider').value === 'mimicmotion') {
      await generateMimicMotion();
      return;
    }

    if (synth.recording) {
      synth.forceStopRecording();
      return;
    }

    const duration = Number($('select-duration').value) || 5;
    const resolution = $('select-res').value || '1280x720';
    const genBtn = $('btn-generate');
    const topBtn = $('btn-record-top');
    const progressEl = $('gen-progress');
    const progressFill = $('gen-progress-fill');

    if (!state.playing) togglePlay();

    genBtn.disabled = true;
    topBtn.disabled = true;
    $('status-dot').classList.add('busy');

    try {
      const currentFrame = scenes.renderFrame(state.tSec);
      await maybeFetchRemoteKeyframe(currentFrame);

      genBtn.disabled = false;
      topBtn.disabled = false;
      $('btn-generate-label').textContent = 'Stop Early';
      progressEl.hidden = false;
      progressFill.style.width = '0%';
      $('rec-badge').hidden = false;

      const take = await synth.startRecording(duration, resolution, 30);
      take.id = `take-${Date.now()}`;
      take.index = state.takes.length + 1;
      take.ext = 'webm';
      state.takes.unshift(take);
      renderTakes();
      showToast(`Saved Take #${take.index} (${take.sizeKB} KB · WebM)`, 3400);
    } catch (err) {
      showToast(`Render error: ${err.message}`, 4000);
    } finally {
      genBtn.disabled = false;
      topBtn.disabled = false;
      $('btn-generate-label').textContent = 'Generate AI Video';
      progressEl.hidden = true;
      progressFill.style.width = '0%';
      $('rec-badge').hidden = true;
      $('status-dot').classList.remove('busy');
    }
  }

  $('btn-generate').addEventListener('click', generateClip);
  $('btn-record-top').addEventListener('click', generateClip);

  function renderTakes() {
    const row = $('takes-row');
    $('takes-count').textContent = String(state.takes.length);

    if (state.takes.length === 0) {
      row.innerHTML = `<div class="takes-empty" id="takes-empty">Click <strong>Generate AI Video</strong> to capture motion vectors and render a playable <code>.webm</code> clip — 100% free in your browser.</div>`;
      return;
    }

    row.innerHTML = '';
    for (const take of state.takes) {
      const ext = take.ext || 'webm';
      const card = document.createElement('div');
      card.className = 'take-item';
      card.innerHTML = `
        <div class="take-thumb">
          <img src="${take.thumb}" alt="Preview thumbnail for Take ${take.index}" />
          <span class="take-badge">${take.duration}s · ${take.style.toUpperCase()}</span>
        </div>
        <div class="take-info">
          <div style="min-width:0">
            <div class="take-title">Take #${take.index} · ${take.style}</div>
            <div class="take-sub">${take.resolution} · ${take.sizeKB} KB · ${ext.toUpperCase()}</div>
          </div>
          <a class="take-dl" href="${take.url}" download="kinetic-take-${take.index}.${ext}" title="Download ${ext.toUpperCase()}" aria-label="Download Take ${take.index}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </a>
        </div>
      `;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.take-dl')) return;
        openTakeModal(take);
      });
      row.appendChild(card);
    }
  }

  // -------------------- Take modal --------------------
  function openTakeModal(take) {
    const ext = take.ext || 'webm';
    state.activeModalTakeId = take.id;
    $('take-modal-title').textContent = `Take #${take.index} · ${take.style.toUpperCase()}`;
    $('take-modal-meta').textContent = `${take.duration}s · ${take.resolution} · ${take.sizeKB} KB · ${ext.toUpperCase()} · ${take.createdAt}`;
    $('take-modal-prompt').textContent = take.prompt || 'Motion-driven render';
    $('modal-video').src = take.url;
    $('btn-modal-download').href = take.url;
    $('btn-modal-download').download = `kinetic-take-${take.index}.${ext}`;
    $('btn-modal-download').textContent = `Download ${ext.toUpperCase()}`;
    $('take-modal').hidden = false;
    $('modal-video').play().catch(() => {});
  }

  function closeTakeModal() {
    $('take-modal').hidden = true;
    $('modal-video').pause();
    $('modal-video').src = '';
    state.activeModalTakeId = null;
  }

  $('btn-close-modal').addEventListener('click', closeTakeModal);
  $('take-modal').addEventListener('click', (e) => {
    if (e.target === $('take-modal')) closeTakeModal();
  });
  $('btn-modal-delete').addEventListener('click', () => {
    const idx = state.takes.findIndex((t) => t.id === state.activeModalTakeId);
    if (idx !== -1) {
      URL.revokeObjectURL(state.takes[idx].url);
      state.takes.splice(idx, 1);
      renderTakes();
    }
    closeTakeModal();
  });

  // -------------------- Motion Data & Exports --------------------
  function getExportPayload() {
    return tracker.exportJSON({
      source: scenes.type,
      demoScene: scenes.type === 'demo' ? scenes.demoId : null,
      style: synth.style,
      prompt: synth.prompt,
      motionInfluence: synth.motionInfluence,
    });
  }

  function downloadBlob(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportJSON() {
    const json = JSON.stringify(getExportPayload(), null, 2);
    downloadBlob(json, `kinetic-motion-${Date.now()}.json`, 'application/json');
    showToast('Downloaded Motion JSON payload');
  }

  $('btn-export-json-top').addEventListener('click', exportJSON);
  $('btn-download-json').addEventListener('click', exportJSON);

  $('btn-copy-json').addEventListener('click', async () => {
    const json = JSON.stringify(getExportPayload(), null, 2);
    try {
      await navigator.clipboard.writeText(json);
      showToast('Motion JSON copied to clipboard');
    } catch {
      showToast('Copy failed — use Download JSON instead');
    }
  });

  $('btn-export-csv').addEventListener('click', () => {
    const rows = ['frame,time_s,energy_pct,pan_x,pan_y,zoom,mean_speed,vectors,centroid_x,centroid_y'];
    for (const h of tracker.history) {
      rows.push([h.f, h.t, h.energy, h.panX, h.panY, h.zoom, h.speed, h.vecCount, h.centroid.x, h.centroid.y].join(','));
    }
    downloadBlob(rows.join('\n'), `kinetic-motion-${Date.now()}.csv`, 'text/csv');
    showToast('Downloaded Motion CSV');
  });

  $('btn-clear-history').addEventListener('click', () => {
    tracker.history = [];
    refreshMotionDataView();
  });

  document.querySelectorAll('.copy-chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(chip.dataset.copy);
        const old = chip.textContent;
        chip.textContent = 'Copied';
        setTimeout(() => (chip.textContent = old), 1400);
      } catch {
        chip.textContent = 'Select & Copy';
      }
    });
  });

  function refreshMotionDataView() {
    const payload = getExportPayload();
    const text = JSON.stringify(payload, null, 2);
    $('kpi-frames').textContent = String(payload.summary.totalFrames);
    $('kpi-peak').textContent = `${payload.summary.peakEnergy}%`;
    $('kpi-speed').textContent = `${payload.summary.meanSpeed} px/f`;
    $('kpi-path').textContent = String(payload.manualPath.length);
    $('json-size').textContent = `${(text.length / 1024).toFixed(1)} KB`;
    // Keep preview snappy for large buffers
    $('json-preview').textContent = text.length > 26000 ? `${text.slice(0, 26000)}\n  // … truncated in preview (full data in Download JSON)` : text;
    drawChart();
  }

  function drawChart() {
    const ctx = chartCtx;
    const W = chartCanvas.width;
    const H = chartCanvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c0d10';
    ctx.fillRect(0, 0, W, H);

    // Subtle horizontal guides
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (H / 4) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }

    const hist = tracker.history;
    if (hist.length < 2) {
      ctx.fillStyle = '#6f7584';
      ctx.font = '12px "JetBrains Mono", monospace';
      ctx.fillText('Collecting motion samples…', 20, H / 2);
      return;
    }

    const plotSeries = (getter, color, width = 2) => {
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      hist.forEach((h, i) => {
        const x = (i / (hist.length - 1)) * W;
        const y = getter(h);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };

    plotSeries((h) => H - (h.energy / 100) * (H - 22) - 10, '#f59e0b', 2.2);
    plotSeries((h) => H * 0.5 - Math.max(-1, Math.min(1, h.panX / 3.5)) * (H * 0.36), '#2dd4bf', 1.8);
    plotSeries((h) => H * 0.5 - Math.max(-1, Math.min(1, h.panY / 3.5)) * (H * 0.36), 'rgba(200,206,220,0.65)', 1.4);
  }

  // -------------------- Timeline Waveform --------------------
  function drawTimeline() {
    const ctx = timelineCtx;
    const W = timelineCanvas.width;
    const H = timelineCanvas.height;
    ctx.clearRect(0, 0, W, H);

    const hist = tracker.history;
    if (hist.length === 0) return;

    const bars = 96;
    const barW = W / bars;
    const start = Math.max(0, hist.length - bars);

    for (let i = 0; i < bars; i++) {
      const sample = hist[start + i];
      if (!sample) continue;
      const e = Math.min(1, sample.energy / 100);
      const bh = Math.max(2, e * (H - 6));
      const x = i * barW;
      const y = (H - bh) * 0.5;
      ctx.fillStyle = sample.energy > 55 ? '#f59e0b' : 'rgba(45, 212, 191, 0.65)';
      ctx.fillRect(x + 1, y, Math.max(1.5, barW - 2), bh);
    }
  }

  // -------------------- Telemetry meters --------------------
  function setBipolarMeter(fillId, value, maxVal) {
    const el = $(fillId);
    const norm = Math.max(-1, Math.min(1, value / maxVal));
    if (norm >= 0) {
      el.style.left = '50%';
      el.style.width = `${norm * 50}%`;
    } else {
      const w = -norm * 50;
      el.style.left = `${50 - w}%`;
      el.style.width = `${w}%`;
    }
  }

  function formatTimecode(sec) {
    const totalFrames = Math.floor(sec * 30);
    const ff = String(totalFrames % 30).padStart(2, '0');
    const ss = String(Math.floor(sec) % 60).padStart(2, '0');
    const mm = String(Math.floor(sec / 60) % 60).padStart(2, '0');
    const hh = String(Math.floor(sec / 3600)).padStart(2, '0');
    return `${hh}:${mm}:${ss}:${ff}`;
  }

  // -------------------- Main Render Loop --------------------
  let uiTick = 0;

  function renderSingleTick(forceAnalyze = false) {
    const sourceCanvas = scenes.renderFrame(state.tSec);
    if (state.playing || forceAnalyze) {
      tracker.analyze(sourceCanvas, state.tSec);
      if (state.overlays.pose && poseTracker.ready) {
        poseTracker.detect(sourceCanvas, performance.now());
      }
    }
    const genCanvas = synth.renderFrame(sourceCanvas, tracker, state.tSec);

    // Composite to main stage canvas (full generated or split compare)
    stageCtx.clearRect(0, 0, STAGE_W, STAGE_H);
    if (state.overlays.compare) {
      const splitX = Math.round(state.splitPos * STAGE_W);

      // Left half: raw source + tracking overlays
      stageCtx.save();
      stageCtx.beginPath();
      stageCtx.rect(0, 0, splitX, STAGE_H);
      stageCtx.clip();
      stageCtx.drawImage(sourceCanvas, 0, 0, STAGE_W, STAGE_H);
      tracker.drawOverlays(stageCtx, STAGE_W, STAGE_H, state.overlays, { dragBox: state.dragBox });
      if (state.overlays.pose && poseTracker.ready) {
        poseTracker.drawSkeleton(stageCtx, STAGE_W, STAGE_H, { lineWidth: 4 });
      }
      stageCtx.restore();

      // Right half: AI generated video output
      stageCtx.save();
      stageCtx.beginPath();
      stageCtx.rect(splitX, 0, STAGE_W - splitX, STAGE_H);
      stageCtx.clip();
      stageCtx.drawImage(genCanvas, 0, 0, STAGE_W, STAGE_H);
      if (state.overlays.pose && poseTracker.ready) {
        poseTracker.drawSkeleton(stageCtx, STAGE_W, STAGE_H, { backgroundBlack: tracker.mode === 'pose', lineWidth: 4.5 });
      }
      // Keep active drag box / path visible across both sides
      if (state.dragBox || tracker.manualPath.length >= 2) {
        tracker.drawOverlays(
          stageCtx,
          STAGE_W,
          STAGE_H,
          { vectors: false, points: false, roi: false, heatmap: false },
          { dragBox: state.dragBox }
        );
      }
      stageCtx.restore();
    } else {
      stageCtx.drawImage(genCanvas, 0, 0, STAGE_W, STAGE_H);
      if (state.overlays.vectors || state.overlays.points || state.overlays.roi || state.overlays.heatmap || state.dragBox) {
        tracker.drawOverlays(stageCtx, STAGE_W, STAGE_H, state.overlays, { dragBox: state.dragBox });
      }
      if (state.overlays.pose && poseTracker.ready) {
        poseTracker.drawSkeleton(stageCtx, STAGE_W, STAGE_H, { lineWidth: 4 });
      }
    }

    // Recording progress update
    if (synth.recording) {
      const pct = synth.getRecordingProgress();
      $('gen-progress-fill').style.width = `${Math.round(pct * 100)}%`;
      $('rec-badge-text').textContent = `RENDERING ${Math.round(pct * 100)}%`;
      synth.stopRecordingIfReady();
    }
  }

  function loop(now) {
    const dt = Math.min(0.1, (now - state.lastFrameTs) / 1000);
    state.lastFrameTs = now;

    if (state.playing) {
      state.tSec += dt;
    }

    renderSingleTick(false);

    // FPS tracking
    if (dt > 0) {
      state.fpsSamples.push(1 / dt);
      if (state.fpsSamples.length > 20) state.fpsSamples.shift();
    }

    uiTick++;
    if (uiTick % 3 === 0) {
      const avgFps = state.fpsSamples.reduce((a, b) => a + b, 0) / Math.max(1, state.fpsSamples.length);
      $('stat-fps').textContent = String(Math.round(avgFps));
      $('stat-pts').textContent = String(tracker.features.length);
      $('stat-vec').textContent = tracker.meanSpeed.toFixed(1);
      $('timecode').textContent = formatTimecode(state.tSec);

      $('tel-panx').textContent = tracker.panX.toFixed(1);
      $('tel-tilty').textContent = tracker.panY.toFixed(1);
      $('tel-energy').textContent = `${Math.round(tracker.energy)}%`;
      $('tel-zoom').textContent = tracker.zoom.toFixed(1);

      setBipolarMeter('bar-panx', tracker.panX, 3.5);
      setBipolarMeter('bar-tilty', tracker.panY, 3.5);
      setBipolarMeter('bar-zoom', tracker.zoom, 3.5);
      $('bar-energy').style.width = `${Math.min(100, tracker.energy)}%`;

      drawTimeline();

      if (state.view === 'data' && uiTick % 12 === 0) {
        refreshMotionDataView();
      }
    }

    requestAnimationFrame(loop);
  }

  // Initialize default ROI hint & kick off loop
  updateSplitUI();
  requestAnimationFrame(loop);
})();
