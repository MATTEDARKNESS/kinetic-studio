/**
 * Kinetic Character-in-Video Studio Controller (Single Character)
 * ----------------------------------------------------------------
 * 1. Base / Motion Video (Upload video / Webcam / Idle demo)
 * 2. Character Reference (1 character, 1–3 reference images, auto/AI cutout)
 * 3. Custom Background (Base Video / Scenes / Prompt / Upload photo or video)
 * 4. Generate Video (Instant Free WebM OR Full AI Wan 2.1 VACE 1.3B on Colab T4)
 */
(function () {
  'use strict';

  const W = 1280;
  const H = 720;
  const MAX_CHAR_REFS = 3;
  const WAN_URL_KEY = 'kinetic.wanUrl';
  const $ = (id) => document.getElementById(id);

  const stageCanvas = $('stage-canvas');
  const stageCtx = stageCanvas.getContext('2d');
  const pipCanvas = $('pip-canvas');
  const pipCtx = pipCanvas.getContext('2d');

  const compositor = new window.CharacterCompositor(W, H);
  const tracker = new window.MotionTracker({ width: 160, height: 90 });
  const poseTracker = new window.PoseTracker();
  const slot0 = compositor.slots[0];
  compositor.slots[1].enabled = false;

  const motionVideo = document.createElement('video');
  motionVideo.muted = true;
  motionVideo.loop = true;
  motionVideo.playsInline = true;

  const state = {
    playing: true,
    tSec: 0,
    lastTs: performance.now(),
    motionMode: 'idle', // idle | video | webcam
    motionStream: null,
    motionVideoUrl: null,
    motionVideoFile: null,
    characterRefs: [], // 1–3 uploaded refs: { file, url, name }
    bgRawFile: null,
    showPip: true,
    showPose: false,
    engine: 'local', // local | wan
    draggingChar: false,
    dragOffsetX: 0,
    dragOffsetY: 0,
    takes: [],
    activeModalTakeId: null,
    toastTimer: null,
    wanPolling: false,
  };

  // Preload demo character (pure green studio portrait cuts out cleanly with zero halo!)
  const demoCharImg = new Image();
  demoCharImg.src = 'assets/demo_character.jpg';
  demoCharImg.onload = () => {
    compositor.setCharacterImage(0, demoCharImg, null);
    updateCutoutBadge();
    refreshCharThumb();
    renderCharRefStrip();
  };

  try {
    const savedUrl = localStorage.getItem(WAN_URL_KEY);
    if (savedUrl) $('wan-url-input').value = savedUrl;
  } catch {}

  function showToast(msg, ms = 2800) {
    const el = $('vp-toast');
    el.textContent = msg;
    el.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  function updateCutoutBadge() {
    $('cutout-tag').textContent =
      slot0.cutoutMethod === 'ai' ? 'AI MASK' :
      slot0.cutoutMethod === 'none' ? 'RAW PHOTO' : 'AUTO CUTOUT';
  }

  function refreshCharThumb() {
    if (slot0.cutCanvas.width > 0) {
      $('char-thumb-img').src = slot0.cutCanvas.toDataURL('image/png');
    }
  }

  // -------------------- View switching --------------------
  document.querySelectorAll('.view-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view;
      document.querySelectorAll('.view-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.view-panel').forEach((p) => p.classList.toggle('active', p.id === `view-${target}`));
    });
  });

  $('brand-home').addEventListener('click', (e) => {
    e.preventDefault();
    $('tab-studio').click();
  });

  // -------------------- Step 1: Base / Motion Video --------------------
  function stopMotionStream() {
    if (state.motionStream) {
      state.motionStream.getTracks().forEach((t) => t.stop());
      state.motionStream = null;
    }
    motionVideo.pause();
  }

  function setMotionTab(activeId) {
    ['mot-idle', 'mot-video-label', 'mot-webcam'].forEach((id) => {
      $(id).classList.toggle('active', id === activeId);
    });
  }

  $('mot-idle').addEventListener('click', () => {
    stopMotionStream();
    state.motionMode = 'idle';
    setMotionTab('mot-idle');
    $('vp-motion-label').textContent = 'MOTION · GENTLE IDLE';
    $('motion-file-note').textContent = 'Upload a video whose movement your character should copy.';
    $('motion-pip').hidden = true;
    tracker.reset();
  });

  $('input-motion-video').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    stopMotionStream();
    if (state.motionVideoUrl) URL.revokeObjectURL(state.motionVideoUrl);
    state.motionVideoFile = file;
    state.motionVideoUrl = URL.createObjectURL(file);
    motionVideo.srcObject = null;
    motionVideo.src = state.motionVideoUrl;
    motionVideo.play().catch(() => {});
    state.motionMode = 'video';
    setMotionTab('mot-video-label');
    $('vp-motion-label').textContent = 'MOTION · BASE VIDEO';
    $('motion-file-note').textContent = `Base video: ${file.name}`;
    $('base-bg-note').textContent = `Using "${file.name}" as your background.`;
    $('motion-pip').hidden = !state.showPip;
    tracker.reset();
    showToast(`Base video loaded: ${file.name}`);
    e.target.value = '';
  });

  $('mot-webcam').addEventListener('click', async () => {
    stopMotionStream();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 360 }, facingMode: 'user' },
        audio: false,
      });
      state.motionStream = stream;
      motionVideo.srcObject = stream;
      await motionVideo.play();
      state.motionMode = 'webcam';
      setMotionTab('mot-webcam');
      $('vp-motion-label').textContent = 'MOTION · WEBCAM LIVE';
      $('motion-file-note').textContent = 'Webcam capturing live motion.';
      $('motion-pip').hidden = !state.showPip;
      tracker.reset();
      showToast('Webcam driving your character live!');
    } catch (err) {
      showToast(`Webcam unavailable: ${err.message || 'permission denied'}`, 3500);
    }
  });

  $('slider-motion').addEventListener('input', (e) => {
    compositor.motionStrength = Number(e.target.value) / 100;
    $('val-motion').textContent = `${e.target.value}%`;
  });

  // -------------------- Step 2: Character Reference (1–3 images) --------------------
  function syncPreviewToFirstRef() {
    if (state.characterRefs.length === 0) {
      compositor.setCharacterImage(0, demoCharImg, null);
      refreshCharThumb();
      updateCutoutBadge();
      return;
    }
    const primary = state.characterRefs[0];
    const img = new Image();
    img.onload = () => {
      compositor.setCharacterImage(0, img, primary.file);
      refreshCharThumb();
      updateCutoutBadge();
    };
    img.src = primary.url;
  }

  function renderCharRefStrip() {
    const strip = $('char-ref-strip');
    if (!strip) return;
    strip.innerHTML = '';

    state.characterRefs.forEach((ref, idx) => {
      const chip = document.createElement('div');
      chip.className = 'ref-chip';
      chip.title = `Ref ${idx + 1}: ${ref.name}`;

      const img = document.createElement('img');
      img.src = ref.url;
      img.alt = `Character reference ${idx + 1}`;
      chip.appendChild(img);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'ref-remove';
      rm.textContent = '×';
      rm.setAttribute('aria-label', `Remove reference ${idx + 1}`);
      rm.addEventListener('click', () => {
        const [removed] = state.characterRefs.splice(idx, 1);
        if (removed && removed.url) URL.revokeObjectURL(removed.url);
        renderCharRefStrip();
        if (idx === 0) syncPreviewToFirstRef();
        showToast(`Removed character ref ${idx + 1}`);
      });
      chip.appendChild(rm);
      strip.appendChild(chip);
    });

    if (state.characterRefs.length < MAX_CHAR_REFS) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'ref-add';
      addBtn.id = 'btn-char-add';
      addBtn.textContent = '+';
      addBtn.title = `Add character reference (${state.characterRefs.length}/${MAX_CHAR_REFS})`;
      addBtn.setAttribute('aria-label', 'Add another character reference image');
      addBtn.addEventListener('click', () => $('input-char-add').click());
      strip.appendChild(addBtn);
    }

    const hint = document.createElement('span');
    hint.className = 'ref-hint';
    if (state.characterRefs.length === 0) {
      hint.textContent = 'Add 1–3 angles of the same character for Full AI (Colab).';
    } else {
      hint.textContent = `${state.characterRefs.length}/${MAX_CHAR_REFS} refs ready`;
    }
    strip.appendChild(hint);
  }

  function addCharacterFiles(fileList, replaceAll) {
    const files = Array.from(fileList || []).filter((f) => f && f.type.startsWith('image/'));
    if (files.length === 0) return;

    const prevCount = replaceAll ? 0 : state.characterRefs.length;
    if (replaceAll) {
      state.characterRefs.forEach((r) => { if (r.url) URL.revokeObjectURL(r.url); });
      state.characterRefs = [];
    }

    const remaining = MAX_CHAR_REFS - state.characterRefs.length;
    if (remaining <= 0) {
      showToast(`Maximum ${MAX_CHAR_REFS} character reference images reached.`);
      return;
    }

    const toAdd = files.slice(0, remaining);
    const skipped = files.length - toAdd.length;
    for (const file of toAdd) {
      state.characterRefs.push({
        file,
        url: URL.createObjectURL(file),
        name: file.name,
      });
    }

    renderCharRefStrip();
    if (replaceAll || prevCount === 0) {
      syncPreviewToFirstRef();
    }
    if (skipped > 0) {
      showToast(`Added ${toAdd.length} reference image(s). Kept first ${MAX_CHAR_REFS} max.`, 3500);
    } else {
      showToast(`Loaded ${state.characterRefs.length}/${MAX_CHAR_REFS} character reference(s).`);
    }
  }

  $('input-char-file').addEventListener('change', (e) => {
    addCharacterFiles(e.target.files, true);
    e.target.value = '';
  });

  $('input-char-add').addEventListener('change', (e) => {
    addCharacterFiles(e.target.files, false);
    e.target.value = '';
  });

  $('chk-remove-bg').addEventListener('change', (e) => {
    slot0.removeBg = e.target.checked;
    compositor.rebuildCutout(0);
    refreshCharThumb();
    updateCutoutBadge();
  });

  $('btn-ai-cutout').addEventListener('click', async () => {
    const btn = $('btn-ai-cutout');
    btn.disabled = true;
    btn.textContent = 'Cutting out…';
    showToast('Running MediaPipe AI person segmentation locally…', 4000);
    const res = await compositor.runAICutout(0);
    btn.disabled = false;
    btn.textContent = 'Smart AI Cutout';
    if (res.ok) {
      $('chk-remove-bg').checked = true;
      refreshCharThumb();
      updateCutoutBadge();
      showToast('AI cutout complete — background removed!');
    } else {
      showToast(`AI cutout unavailable (${res.reason.slice(0, 48)}) — using edge cutout`);
    }
  });

  $('slider-char-scale').addEventListener('input', (e) => {
    slot0.scale = Number(e.target.value) / 100;
    $('val-char-scale').textContent = `${e.target.value}%`;
  });

  $('slider-edge').addEventListener('input', (e) => {
    slot0.edgeThreshold = Number(e.target.value);
    $('val-edge').textContent = e.target.value;
    if (slot0.cutoutMethod !== 'ai') {
      compositor.rebuildCutout(0);
      refreshCharThumb();
    }
  });

  // -------------------- Step 3: Custom Background --------------------
  document.querySelectorAll('[data-bgmode]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.bgmode;
      compositor.bgMode = mode;
      document.querySelectorAll('[data-bgmode]').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.bg-pane').forEach((p) => { p.hidden = p.id !== `bgpane-${mode}`; });
      updateBgBadge();
      if (mode === 'base_video' && state.motionMode === 'idle') {
        showToast('Upload a Base Video in Step 1 to use it as your background.');
      }
    });
  });

  function updateBgBadge() {
    if (compositor.bgMode === 'base_video') {
      $('vp-bg-label').textContent = 'BASE VIDEO BG';
    } else if (compositor.bgMode === 'preset') {
      const p = window.BG_PRESETS[compositor.bgPreset];
      $('vp-bg-label').textContent = (p ? p.label : 'SCENE').toUpperCase();
    } else if (compositor.bgMode === 'prompt') {
      $('vp-bg-label').textContent = 'PROMPT SCENE';
    } else {
      $('vp-bg-label').textContent = compositor.bgIsVideo ? 'CUSTOM BG VIDEO' : 'CUSTOM BG PHOTO';
    }
  }

  document.querySelectorAll('.preset-card').forEach((card) => {
    card.addEventListener('click', () => {
      compositor.bgPreset = card.dataset.preset;
      compositor.bgMode = 'preset';
      document.querySelectorAll('.preset-card').forEach((c) => c.classList.toggle('active', c === card));
      updateBgBadge();
    });
  });

  $('bg-prompt-input').addEventListener('input', (e) => {
    compositor.setBgPrompt(e.target.value);
    compositor.bgMode = 'prompt';
    updateBgBadge();
  });

  document.querySelectorAll('.prompt-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('bg-prompt-input').value = chip.dataset.bgprompt;
      compositor.setBgPrompt(chip.dataset.bgprompt);
      compositor.bgMode = 'prompt';
      updateBgBadge();
      showToast(`Background set: ${chip.textContent}`);
    });
  });

  $('input-bg-image').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    state.bgRawFile = file;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        compositor.setBgUploadedImage(img);
        $('bg-upload-status').textContent = `Active photo: ${file.name}`;
        updateBgBadge();
        showToast(`Background photo applied: ${file.name}`);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  $('input-bg-video').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    state.bgRawFile = file;
    compositor.setBgUploadedVideo(file);
    $('bg-upload-status').textContent = `Active video: ${file.name}`;
    updateBgBadge();
    showToast(`Looping background video: ${file.name}`);
    e.target.value = '';
  });

  $('slider-lighting').addEventListener('input', (e) => {
    compositor.lightingMatch = Number(e.target.value) / 100;
    $('val-lighting').textContent = `${e.target.value}%`;
  });

  $('slider-shadow').addEventListener('input', (e) => {
    compositor.shadowStrength = Number(e.target.value) / 100;
    $('val-shadow').textContent = `${e.target.value}%`;
  });

  // -------------------- Transport & Canvas Controls --------------------
  $('btn-toggle-pip').addEventListener('click', () => {
    state.showPip = !state.showPip;
    $('btn-toggle-pip').classList.toggle('active', state.showPip);
    $('motion-pip').hidden = !(state.showPip && state.motionMode !== 'idle');
  });

  $('btn-toggle-pose').addEventListener('click', async () => {
    state.showPose = !state.showPose;
    $('btn-toggle-pose').classList.toggle('active', state.showPose);
    if (state.showPose && !poseTracker.ready) {
      showToast('Loading MediaPipe AI Pose model…', 3500);
      const ok = await poseTracker.init();
      showToast(ok ? 'AI Pose tracking active' : 'AI Pose unavailable offline');
    }
  });

  function getNorm(clientX, clientY) {
    const r = stageCanvas.getBoundingClientRect();
    return {
      x: Math.max(0.05, Math.min(0.95, (clientX - r.left) / r.width)),
      y: Math.max(0.15, Math.min(0.95, (clientY - r.top) / r.height)),
    };
  }

  stageCanvas.addEventListener('pointerdown', (e) => {
    const p = getNorm(e.clientX, e.clientY);
    state.draggingChar = true;
    state.dragOffsetX = slot0.x - p.x;
    state.dragOffsetY = slot0.y - p.y;
    stageCanvas.setPointerCapture(e.pointerId);
  });

  window.addEventListener('pointermove', (e) => {
    if (!state.draggingChar) return;
    const p = getNorm(e.clientX, e.clientY);
    slot0.x = Math.max(0.08, Math.min(0.92, p.x + state.dragOffsetX));
    slot0.y = Math.max(0.28, Math.min(0.88, p.y + state.dragOffsetY));
  });

  window.addEventListener('pointerup', () => { state.draggingChar = false; });

  $('btn-reset-pos').addEventListener('click', () => {
    slot0.x = 0.5;
    slot0.y = 0.54;
    slot0.scale = 0.82;
    $('slider-char-scale').value = 82;
    $('val-char-scale').textContent = '82%';
    showToast('Character centered');
  });

  $('btn-play-pause').addEventListener('click', () => {
    state.playing = !state.playing;
    $('icon-pause').hidden = !state.playing;
    $('icon-play').hidden = state.playing;
    if (state.motionMode !== 'idle') {
      if (state.playing) motionVideo.play().catch(() => {});
      else motionVideo.pause();
    }
  });

  $('btn-save-ref').addEventListener('click', async () => {
    const blob = await compositor.exportCompositeRefBlob(768, 1024, motionVideo);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kinetic-frame.jpg';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Saved composited frame!');
  });

  // -------------------- Step 4: Generation --------------------
  const COLAB_OFFLINE_MSG =
    'Colab session appears offline or expired. Restart the notebook and paste the new trycloudflare URL.';

  function isDeadSessionStatus(httpStatus) {
    return httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || httpStatus === 530;
  }

  function updateResWarning() {
    const warn = $('res-warning');
    if (warn) warn.hidden = $('wan-resolution').value !== '720p';
  }

  document.querySelectorAll('[data-engine]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.engine = btn.dataset.engine;
      document.querySelectorAll('[data-engine]').forEach((b) => b.classList.toggle('active', b === btn));
      $('colab-box').hidden = state.engine !== 'wan';
      $('local-dur-row').hidden = state.engine !== 'local';
      $('status-text').textContent = state.engine === 'wan' ? 'Full AI · Wan VACE' : 'Ready · Free Mode';
      $('gen-hint').textContent =
        state.engine === 'wan'
          ? 'Runs Wan 2.1 VACE 1.3B on your free Google Colab T4 (max 5s · 16 fps · 9:16)'
          : 'Renders real playable WebM right in your browser ($0)';
      if (state.engine === 'wan') updateResWarning();
    });
  });

  $('wan-resolution').addEventListener('change', updateResWarning);

  $('wan-url-input').addEventListener('change', (e) => {
    try { localStorage.setItem(WAN_URL_KEY, e.target.value.trim()); } catch {}
  });

  $('btn-wan-test').addEventListener('click', async () => {
    const base = $('wan-url-input').value.trim().replace(/\/+$/, '');
    const st = $('wan-status');
    if (!base) {
      st.textContent = 'Paste your https://*.trycloudflare.com URL first';
      st.className = 'wan-status err';
      return;
    }
    try { localStorage.setItem(WAN_URL_KEY, base); } catch {}
    st.textContent = 'Checking Colab GPU server…';
    st.className = 'wan-status';
    try {
      const res = await fetch(`${base}/health`);
      if (!res.ok) {
        if (isDeadSessionStatus(res.status)) throw new Error(COLAB_OFFLINE_MSG);
        throw new Error(`HTTP ${res.status}`);
      }
      const info = await res.json();
      const gpuLabel = info.gpu_name ? `${info.gpu_name}${info.vram_gb ? ` (${info.vram_gb} GB)` : ''}` : 'No CUDA GPU detected';
      st.textContent = `ONLINE: ${gpuLabel} · ${info.model || 'Wan 2.1 VACE 1.3B'}`;
      st.className = info.cuda === false ? 'wan-status warn' : 'wan-status ok';
      showToast('Connected to Colab Wan 2.1 VACE server!');
    } catch (err) {
      const msg = err.name === 'TypeError' ? COLAB_OFFLINE_MSG : err.message;
      st.textContent = msg;
      st.className = 'wan-status err';
    }
  });

  async function canvasToBlob(canvas, type = 'image/jpeg', q = 0.92) {
    return new Promise((res) => canvas.toBlob(res, type, q));
  }

  function sleep(ms) {
    return new Promise((res) => setTimeout(res, ms));
  }

  function recordMotionVideo(durationSec = 3) {
    return new Promise((resolve, reject) => {
      const recCanvas = document.createElement('canvas');
      recCanvas.width = 480;
      recCanvas.height = 832;
      const rCtx = recCanvas.getContext('2d');
      const timer = setInterval(() => {
        if (motionVideo.readyState >= 2) {
          rCtx.drawImage(motionVideo, 0, 0, recCanvas.width, recCanvas.height);
        }
      }, 62);
      const stream = recCanvas.captureStream(16);
      const mime = ['video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
      const chunks = [];
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      rec.onerror = (e) => { clearInterval(timer); stream.getTracks().forEach((t) => t.stop()); reject(e.error); };
      rec.onstop = () => {
        clearInterval(timer);
        stream.getTracks().forEach((t) => t.stop());
        resolve(new Blob(chunks, { type: mime || 'video/webm' }));
      };
      rec.start(200);
      setTimeout(() => { if (rec.state === 'recording') rec.stop(); }, durationSec * 1000);
    });
  }

  async function buildCharacterFiles() {
    if (state.characterRefs.length > 0) {
      return state.characterRefs.slice(0, MAX_CHAR_REFS).map((r) => ({ blob: r.file, name: r.name }));
    }
    const demoBlob = await canvasToBlob(slot0.rawCanvas, 'image/jpeg', 0.92);
    return [{ blob: demoBlob, name: 'character.jpg' }];
  }

  async function resolveBackgroundImage() {
    if (compositor.bgMode === 'upload' && state.bgRawFile && !compositor.bgIsVideo) {
      return { blob: state.bgRawFile, name: state.bgRawFile.name };
    }
    if (compositor.bgMode === 'preset') {
      const preset = window.BG_PRESETS[compositor.bgPreset];
      if (preset && preset.src) {
        try {
          const resp = await fetch(preset.src);
          if (resp.ok) return { blob: await resp.blob(), name: `${compositor.bgPreset}.jpg` };
        } catch {}
      }
    }
    return null;
  }

  function composeClientExtraPrompt() {
    const parts = [];
    const custom = ($('wan-prompt-input').value || '').trim();
    if (compositor.bgMode === 'prompt') {
      const bgText = ($('bg-prompt-input').value || '').trim();
      if (bgText) parts.push(`Background: ${bgText}.`);
    }
    if (custom) parts.push(custom);
    return parts.join(' ').trim();
  }

  async function generateWithWan() {
    const base = $('wan-url-input').value.trim().replace(/\/+$/, '');
    const st = $('wan-status');
    if (!base) {
      showToast('Paste your Colab URL first — or tap "Open Free Colab T4 Notebook"', 4000);
      st.textContent = 'Paste your https://*.trycloudflare.com URL first.';
      st.className = 'wan-status err';
      return;
    }
    if (state.motionMode === 'idle') {
      showToast('Upload a Base Video or enable Webcam in Step 1 first!', 4000);
      return;
    }
    if (state.wanPolling) return;

    const genBtn = $('btn-generate');
    const topBtn = $('btn-render-top');
    const duration = Number($('wan-duration').value) || 3;
    const resolution = $('wan-resolution').value || '480p';
    const seedRaw = $('wan-seed').value.trim();
    const seed = seedRaw !== '' ? parseInt(seedRaw, 10) : -1;

    genBtn.disabled = true;
    topBtn.disabled = true;
    state.wanPolling = true;
    $('gen-progress').hidden = false;
    $('gen-progress-fill').style.width = '5%';
    $('status-dot').classList.add('busy');

    try {
      $('btn-generate-label').textContent = 'Preparing upload…';
      st.textContent = 'Preparing base video & character references…';
      st.className = 'wan-status';

      const charFiles = await buildCharacterFiles();
      let vidBlob = state.motionVideoFile;
      let vidName = vidBlob ? vidBlob.name : 'motion.webm';
      if (state.motionMode === 'webcam' || !vidBlob) {
        st.textContent = `Recording ${duration}s webcam motion…`;
        vidBlob = await recordMotionVideo(duration);
        vidName = 'motion.webm';
      }

      const form = new FormData();
      form.append('base_video', vidBlob, vidName);
      charFiles.forEach((c) => form.append('character_images', c.blob, c.name));

      const bgFile = await resolveBackgroundImage();
      if (bgFile) form.append('background_image', bgFile.blob, bgFile.name);

      form.append('prompt', composeClientExtraPrompt());
      form.append('duration', String(duration));
      form.append('resolution', resolution);
      form.append('seed', String(Number.isFinite(seed) ? seed : -1));

      $('gen-progress-fill').style.width = '10%';
      $('btn-generate-label').textContent = 'Uploading to Colab…';
      st.textContent = `Sending ${charFiles.length} character ref(s) to Wan 2.1 VACE 1.3B…`;

      let startRes;
      try {
        startRes = await fetch(`${base}/generate`, { method: 'POST', body: form });
      } catch (netErr) {
        throw new Error(COLAB_OFFLINE_MSG);
      }
      if (!startRes.ok) {
        if (isDeadSessionStatus(startRes.status)) throw new Error(COLAB_OFFLINE_MSG);
        const errBody = await startRes.json().catch(() => null);
        const detail = (errBody && errBody.detail) || (await startRes.text().catch(() => ''));
        throw new Error(String(detail || `HTTP ${startRes.status}`).slice(0, 180));
      }

      const job = await startRes.json();
      const jobId = job.job_id;
      if (!jobId) throw new Error('Server did not return a job_id.');

      if (job.trimmed && job.note) {
        showToast(job.note, 5500);
        st.textContent = job.note;
        st.className = 'wan-status warn';
      }

      // Poll GET /status/{job_id} until complete or error
      let statusData = job;
      let consecutiveNetErrors = 0;
      while (true) {
        await sleep(2500);
        let pollRes;
        try {
          pollRes = await fetch(`${base}/status/${encodeURIComponent(jobId)}`);
          consecutiveNetErrors = 0;
        } catch (err) {
          consecutiveNetErrors++;
          if (consecutiveNetErrors >= 3) throw new Error(COLAB_OFFLINE_MSG);
          st.textContent = `Reconnecting to Colab (${consecutiveNetErrors}/3)…`;
          st.className = 'wan-status warn';
          continue;
        }

        if (!pollRes.ok) {
          if (isDeadSessionStatus(pollRes.status) || pollRes.status === 404) {
            throw new Error(COLAB_OFFLINE_MSG);
          }
          throw new Error(`Status check failed (HTTP ${pollRes.status}).`);
        }

        statusData = await pollRes.json();
        const pct = Math.max(5, Math.min(99, Number(statusData.progress) || 0));
        $('gen-progress-fill').style.width = `${pct}%`;

        const stageText = statusData.stage || statusData.status || 'Running';
        const stepInfo = statusData.total_steps && statusData.step > 0 ? ` · ${statusData.step}/${statusData.total_steps}` : '';
        $('btn-generate-label').textContent = `Generating ${pct}%${stepInfo}`;

        const extraNote = statusData.warning || (statusData.trimmed ? statusData.note : '');
        st.textContent = extraNote ? `${stageText} (${pct}%) — ${extraNote}` : `${stageText} (${pct}%)`;
        st.className = statusData.warning || statusData.trimmed ? 'wan-status warn' : 'wan-status';

        if (statusData.status === 'done') break;
        if (statusData.status === 'error') {
          throw new Error(statusData.error || 'Generation failed on Colab GPU.');
        }
      }

      $('btn-generate-label').textContent = 'Downloading MP4…';
      const resultRes = await fetch(`${base}/result/${encodeURIComponent(jobId)}`);
      if (!resultRes.ok) {
        if (isDeadSessionStatus(resultRes.status) || resultRes.status === 404) {
          throw new Error(COLAB_OFFLINE_MSG);
        }
        throw new Error(`Could not download MP4 (HTTP ${resultRes.status}).`);
      }

      const mp4 = await resultRes.blob();
      const fps = Number(statusData.fps) || 16;
      const frames = Number(statusData.num_frames) || (duration === 5 ? 81 : 49);
      const outW = statusData.width || (resolution === '720p' ? 720 : 480);
      const outH = statusData.height || (resolution === '720p' ? 1280 : 832);
      const take = {
        id: `take-${Date.now()}`,
        index: state.takes.length + 1,
        url: URL.createObjectURL(mp4),
        thumb: compositor.outCanvas.toDataURL('image/jpeg', 0.72),
        duration: Math.round((frames / fps) * 10) / 10,
        resolution: `${outW}×${outH}`,
        sizeKB: Math.round(mp4.size / 1024),
        ext: 'mp4',
        prompt: `Wan 2.1 VACE 1.3B · seed ${statusData.seed ?? seed}`,
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      state.takes.unshift(take);
      renderTakes();

      const doneMsg = statusData.warning
        ? `Done (${take.sizeKB} KB MP4) — ${statusData.warning}`
        : `Done! ${take.sizeKB} KB MP4 ready (${outW}×${outH})`;
      st.textContent = doneMsg;
      st.className = statusData.warning ? 'wan-status warn' : 'wan-status ok';
      showToast(`AI Video Take #${take.index} ready!`, 4000);
    } catch (err) {
      st.textContent = err.message;
      st.className = 'wan-status err';
      showToast(err.message.slice(0, 96), 5000);
    } finally {
      state.wanPolling = false;
      genBtn.disabled = false;
      topBtn.disabled = false;
      $('btn-generate-label').textContent = 'Generate Video';
      $('gen-progress').hidden = true;
      $('gen-progress-fill').style.width = '0%';
      $('status-dot').classList.remove('busy');
    }
  }

  async function generateVideo() {
    if (state.engine === 'wan') {
      await generateWithWan();
      return;
    }

    if (compositor.recording) {
      compositor.forceStop();
      return;
    }

    const dur = Number($('select-duration').value) || 5;
    if (!state.playing) $('btn-play-pause').click();
    $('btn-generate-label').textContent = 'Stop Early';
    $('gen-progress').hidden = false;
    $('rec-badge').hidden = false;
    $('status-dot').classList.add('busy');

    try {
      const take = await compositor.startRecording(dur, 30);
      take.id = `take-${Date.now()}`;
      take.index = state.takes.length + 1;
      take.prompt = `${$('vp-bg-label').textContent} · ${$('vp-motion-label').textContent}`;
      state.takes.unshift(take);
      renderTakes();
      showToast(`Saved Video Take #${take.index} (${take.sizeKB} KB · WebM)`);
    } catch (err) {
      showToast(`Could not render: ${err.message}`);
    } finally {
      $('btn-generate-label').textContent = 'Generate Video';
      $('gen-progress').hidden = true;
      $('gen-progress-fill').style.width = '0%';
      $('rec-badge').hidden = true;
      $('status-dot').classList.remove('busy');
    }
  }

  $('btn-generate').addEventListener('click', generateVideo);
  $('btn-render-top').addEventListener('click', generateVideo);

  function renderTakes() {
    const row = $('takes-row');
    $('takes-count').textContent = String(state.takes.length);
    if (state.takes.length === 0) {
      row.innerHTML = `<div class="takes-empty" id="takes-empty">Upload a <strong>Base Video</strong>, add your <strong>Character Photo</strong>, pick or describe a <strong>Background</strong>, and hit <strong>Generate Video</strong>.</div>`;
      return;
    }
    row.innerHTML = '';
    for (const take of state.takes) {
      const ext = take.ext || 'webm';
      const el = document.createElement('div');
      el.className = 'take-item';
      el.innerHTML = `
        <div class="take-thumb">
          <img src="${take.thumb}" alt="Take ${take.index} thumbnail" />
          <span class="take-badge">${take.duration}s · ${ext.toUpperCase()}</span>
        </div>
        <div class="take-info">
          <div style="min-width:0">
            <div class="take-title">Take #${take.index}</div>
            <div class="take-sub">${take.resolution} · ${take.sizeKB} KB</div>
          </div>
          <a class="take-dl" href="${take.url}" download="kinetic-take-${take.index}.${ext}" aria-label="Download Take ${take.index}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </a>
        </div>`;
      el.addEventListener('click', (e) => {
        if (e.target.closest('.take-dl')) return;
        openTakeModal(take);
      });
      row.appendChild(el);
    }
  }

  function openTakeModal(take) {
    const ext = take.ext || 'webm';
    state.activeModalTakeId = take.id;
    $('take-modal-title').textContent = `Take #${take.index}`;
    $('take-modal-meta').textContent = `${take.duration}s · ${take.resolution} · ${take.sizeKB} KB · ${ext.toUpperCase()} · ${take.createdAt}`;
    $('take-modal-prompt').textContent = take.prompt || '';
    $('modal-video').src = take.url;
    $('btn-modal-download').href = take.url;
    $('btn-modal-download').download = `kinetic-take-${take.index}.${ext}`;
    $('btn-modal-download').textContent = `Download ${ext.toUpperCase()}`;
    $('take-modal').hidden = false;
    $('modal-video').play().catch(() => {});
  }

  function closeModal() {
    $('take-modal').hidden = true;
    $('modal-video').pause();
    $('modal-video').src = '';
    state.activeModalTakeId = null;
  }

  $('btn-close-modal').addEventListener('click', closeModal);
  $('take-modal').addEventListener('click', (e) => { if (e.target === $('take-modal')) closeModal(); });
  $('btn-modal-delete').addEventListener('click', () => {
    const i = state.takes.findIndex((t) => t.id === state.activeModalTakeId);
    if (i !== -1) { URL.revokeObjectURL(state.takes[i].url); state.takes.splice(i, 1); renderTakes(); }
    closeModal();
  });

  function formatTimecode(sec) {
    const f = String(Math.floor(sec * 30) % 30).padStart(2, '0');
    const s = String(Math.floor(sec) % 60).padStart(2, '0');
    const m = String(Math.floor(sec / 60) % 60).padStart(2, '0');
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    return `${h}:${m}:${s}:${f}`;
  }

  // -------------------- Main Render Loop --------------------
  let tick = 0;
  function loop(now) {
    const dt = Math.min(0.1, (now - state.lastTs) / 1000);
    state.lastTs = now;
    if (state.playing) state.tSec += dt;

    let motionData = null;
    let poses = null;

    if (state.motionMode !== 'idle' && motionVideo.readyState >= 2) {
      if (state.playing) {
        motionData = tracker.analyze(motionVideo, state.tSec);
        if (state.showPose && poseTracker.ready) {
          poses = poseTracker.detect(motionVideo, now);
        }
      }

      if (state.showPip) {
        pipCtx.save();
        if (state.motionMode === 'webcam') {
          pipCtx.translate(pipCanvas.width, 0);
          pipCtx.scale(-1, 1);
        }
        pipCtx.drawImage(motionVideo, 0, 0, pipCanvas.width, pipCanvas.height);
        pipCtx.restore();
        if (state.showPose && poseTracker.ready) {
          poseTracker.drawSkeleton(pipCtx, pipCanvas.width, pipCanvas.height, { lineWidth: 2.5 });
        }
      }
    }

    const out = compositor.renderFrame(motionData, state.tSec, poses, motionVideo);
    stageCtx.drawImage(out, 0, 0, W, H);

    if (compositor.recording) {
      const pct = Math.round(compositor.getProgress() * 100);
      $('gen-progress-fill').style.width = `${pct}%`;
      $('rec-badge-text').textContent = `RENDERING ${pct}%`;
      compositor.stopIfReady();
    }

    tick++;
    if (tick % 4 === 0) {
      $('timecode').textContent = formatTimecode(state.tSec);
    }

    requestAnimationFrame(loop);
  }

  requestAnimationFrame(loop);
})();
