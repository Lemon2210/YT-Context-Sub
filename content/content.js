/**
 * YT Context Sub — Content script chính (classic script, isolated world).
 *
 * - Không làm gì cho tới khi người dùng bật extension trong popup.
 * - Đổi video (SPA) → hủy mọi tác vụ, xóa trạng thái, chờ URL ổn định 1.5s.
 * - Chỉ dịch theo cửa sổ quanh vị trí đang xem (không dịch cả video dài ngay lập tức).
 * - Overlay đồng bộ currentTime bằng timeupdate + requestVideoFrameCallback (throttle ~100ms).
 * - Fallback STT: người dùng chủ động chia sẻ âm thanh tab, gửi từng đoạn ~30s cho Gemini.
 */
(function initContent(global) {
  'use strict';

  const YTCS = global.YTCS = global.YTCS || {};
  const transcriptApi = YTCS.transcript;
  if (!transcriptApi) {
    console.warn('[YT Context Sub] transcript.js chưa được nạp.');
    return;
  }

  const SETTINGS_KEY = 'ytcs_settings_v1';
  const NAV_GUARD_MS = 1500;
  const STT_SEGMENT_MS = 30000;
  const STT_MAX_QUEUE = 4;
  const MAX_CONTENT_RETRIES = 2;
  const SCHEDULE_MODES = {
    fast: { batchSize: 10, lookaheadBatches: 3, previousContextCount: 4 },
    quality: { batchSize: 18, lookaheadBatches: 2, previousContextCount: 6 }
  };

  /* ============================== Tiện ích nhỏ ============================== */

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeSpace(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function hexToRgba(hex, alpha) {
    let clean = String(hex || '#000000').replace('#', '').trim();
    if (clean.length === 3) clean = clean.split('').map((c) => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) clean = '000000';
    const num = parseInt(clean, 16);
    return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${clamp(Number(alpha) || 0, 0, 1)})`;
  }

  function isAbortError(err) {
    return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 'ABORT_ERR');
  }

  function friendlyError(err) {
    const msg = (err && err.message) ? String(err.message) : 'Có lỗi không xác định';
    if (/Extension context invalidated/i.test(msg)) {
      return 'Extension vừa được tải lại. Hãy tải lại trang YouTube rồi thử lại.';
    }
    if (/Could not establish connection|Receiving end does not exist|message port closed/i.test(msg)) {
      return 'Không kết nối được với background. Hãy tải lại trang YouTube và thử lại.';
    }
    return msg;
  }

  function normalizeLocalSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const d = src.display && typeof src.display === 'object' ? src.display : {};
    let customPos = null;
    if (d.customPos && Number.isFinite(Number(d.customPos.xPct)) && Number.isFinite(Number(d.customPos.yPct))) {
      customPos = { xPct: clamp(Number(d.customPos.xPct), 4, 96), yPct: clamp(Number(d.customPos.yPct), 8, 92) };
    }
    const pos = ['bottom', 'top', 'custom'].includes(d.position) ? d.position : 'bottom';
    const fontSize = Number(d.fontSize);
    const bgOpacity = Number(d.bgOpacity);
    const offsetMs = Number(d.offsetMs);
    return {
      apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : '',
      model: typeof src.model === 'string' && src.model.trim() ? src.model.trim() : 'gemini-3.5-flash-lite',
      mode: src.mode === 'quality' ? 'quality' : 'fast',
      autoResume: Boolean(src.autoResume),
      display: {
        visible: d.visible !== false,
        fontSize: Number.isFinite(fontSize) ? clamp(fontSize, 14, 48) : 22,
        textColor: /^#[0-9a-fA-F]{6}$/.test(d.textColor || '') ? d.textColor : '#ffffff',
        bgColor: /^#[0-9a-fA-F]{6}$/.test(d.bgColor || '') ? d.bgColor : '#000000',
        bgOpacity: Number.isFinite(bgOpacity) ? clamp(bgOpacity, 0, 0.95) : 0.65,
        position: pos === 'custom' && !customPos ? 'bottom' : pos,
        bilingual: d.bilingual !== false,
        offsetMs: Number.isFinite(offsetMs) ? clamp(Math.round(offsetMs), -5000, 5000) : 0,
        keepYoutubeCaptions: Boolean(d.keepYoutubeCaptions),
        customPos
      }
    };
  }

  /* ============================== Trạng thái ============================== */

  let settings = normalizeLocalSettings(null);

  const state = {
    enabled: false,
    phase: 'idle', // idle | preparing | translating | ready | error | stt_consent | stt_starting | stt
    meta: null,
    videoId: '',
    source: null, // 'captions' | 'stt'
    sourceLang: null,
    captionInfo: null,
    noCaptionReason: null,
    cues: [],
    cueIdSet: new Set(),
    translations: new Map(), // cueId -> { text, engine }
    cacheKey: null,
    profile: null,
    provider: null, // 'gemini' | 'gt' | 'source'
    fallbackReason: null,
    error: null,
    message: ''
  };

  let sessionSeq = 0;
  let sessionController = null;
  let inflightBatch = null;
  let schedulerTimer = null;
  let retryInfo = { batchStart: -1, attempts: 0 };
  let lastFailedBatchStart = -1;
  let requestCounter = 0;
  let lastAnchorIdx = -1;

  let metaCache = { videoId: '', title: '', channelKey: '', channelName: '', player: null };

  let lastKnownVideoId = getVideoIdFromUrl();
  let pendingAutoStart = false;
  let navTimer = null;
  let navCheckScheduled = false;
  let lastPublicJson = '';

  let overlay = null;
  let overlayEls = null;
  let lastRenderedKey = '';
  let isOverlayVisible = false;

  let sttPromptEl = null;
  let stt = null;
  let sttCueCounter = 0;

  let captionsRetryTimer = null;
  let nativeCaptionsTurnedOffByUs = false;

  let videoListenersVideo = null;
  let videoAttachTimer = null;
  let videoAttachAttempts = 0;
  let frameHandle = null;
  let frameLoopMode = null; // 'rvfc' | 'raf'
  let frameVideo = null;
  let lastFrameSync = 0;

  /* ============================== URL / metadata ============================== */

  function getVideoIdFromUrl(href) {
    try {
      const url = new URL(href || location.href, location.origin);
      if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return '';
      let id = '';
      if (url.pathname === '/watch') id = url.searchParams.get('v') || '';
      else {
        const match = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,64})/);
        if (match) id = match[1];
      }
      return /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : '';
    } catch {
      return '';
    }
  }

  function getPlayerRoot() {
    const video = document.querySelector('#movie_player video, #shorts-player video, .html5-video-player video') || document.querySelector('video');
    return (video && video.closest('.html5-video-player')) ||
      document.querySelector('#movie_player') ||
      document.querySelector('#shorts-player') ||
      document.querySelector('.html5-video-player');
  }

  function getVideoEl() {
    return document.querySelector('#movie_player video.html5-video-main-video, #movie_player video') ||
      document.querySelector('#shorts-player video') ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video');
  }

  function peekMetaFromDom(videoId) {
    let title = '';
    let channelName = '';
    let channelKey = '';

    const titleEl = document.querySelector('ytd-watch-metadata h1 yt-formatted-string, h1.ytd-watch-metadata yt-formatted-string, #title h1 yt-formatted-string');
    if (titleEl && titleEl.textContent.trim()) title = titleEl.textContent.trim();
    if (!title) {
      const titleMeta = document.querySelector('meta[name="title"], meta[property="og:title"]');
      if (titleMeta && titleMeta.content) title = titleMeta.content.trim();
    }
    if (!title) title = String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();

    const channelEl = document.querySelector('ytd-watch-metadata ytd-channel-name a, ytd-video-owner-renderer #channel-name a, #owner #channel-name a, #upload-info #channel-name a');
    if (channelEl) {
      channelName = normalizeSpace(channelEl.textContent || '');
      const href = channelEl.getAttribute('href') || '';
      const idMatch = href.match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
      const handleMatch = href.match(/\/(@[A-Za-z0-9_.-]+)/);
      channelKey = idMatch ? idMatch[1] : (handleMatch ? handleMatch[1] : '');
    }
    if (!channelName) {
      const authorMeta = document.querySelector('meta[itemprop="author"]');
      if (authorMeta && authorMeta.content) channelName = authorMeta.content.trim();
    }
    if (!channelKey) channelKey = channelName;

    return { videoId, title: title || '', channelName: channelName || '', channelKey: channelKey || '', player: null };
  }

  /**
   * Lấy metadata của video hiện tại: đọc DOM trước, sau đó nhờ background đọc player response
   * (MAIN world, không tốn request mạng trong đa số trường hợp). Không ném lỗi nếu thất bại.
   */
  async function getMetaForCurrentVideo(videoId, { force = false } = {}) {
    if (!force && metaCache.videoId === videoId && (metaCache.channelKey || metaCache.title)) return metaCache;

    const peek = peekMetaFromDom(videoId);
    let player = null;
    try {
      const resp = await transcriptApi.sendMessage({ type: 'YTCS_GET_PLAYER', videoId });
      if (resp && resp.ok && resp.player) player = resp.player;
    } catch (err) {
      console.warn('[YT Context Sub] Không lấy được player:', err && err.message ? err.message : err);
    }
    const meta = {
      videoId,
      title: (player && player.title) || peek.title,
      channelName: (player && player.author) || peek.channelName,
      channelKey: String((player && player.channelId) || peek.channelKey || '').trim(),
      category: (player && player.category) || '',
      description: (player && player.shortDescription) || '',
      keywords: (player && Array.isArray(player.keywords)) ? player.keywords : [],
      player
    };
    metaCache = meta;
    return meta;
  }

  function getDisplayMeta() {
    const currentVid = getVideoIdFromUrl();
    if (state.enabled && state.meta && state.meta.videoId === currentVid) return state.meta;
    if (metaCache.videoId === currentVid && (metaCache.channelKey || metaCache.title)) return metaCache;
    return peekMetaFromDom(currentVid);
  }

  function buildPublicState() {
    const vid = getVideoIdFromUrl();
    const meta = getDisplayMeta();
    const enabled = Boolean(state.enabled);
    return {
      supported: Boolean(vid),
      url: location.href,
      videoId: vid,
      title: meta.title || '',
      channelKey: meta.channelKey || '',
      channelName: meta.channelName || '',
      enabled,
      phase: enabled ? state.phase : 'idle',
      source: enabled ? state.source : null,
      sourceLang: enabled ? state.sourceLang : null,
      provider: enabled ? state.provider : null,
      fallbackReason: enabled ? state.fallbackReason : null,
      error: enabled ? state.error : null,
      message: enabled ? state.message : '',
      translatedCount: enabled ? state.translations.size : 0,
      totalCues: enabled ? state.cues.length : 0,
      captionInfo: enabled ? state.captionInfo : null,
      sttAvailable: Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function' && typeof MediaRecorder !== 'undefined'),
      mode: settings.mode,
      autoResume: Boolean(settings.autoResume),
      hasApiKey: Boolean(settings.apiKey)
    };
  }

  /** Đẩy trạng thái tới popup (và background ack). Bỏ qua nếu không đổi. */
  function broadcastState(force = false) {
    try {
      const pub = buildPublicState();
      const json = JSON.stringify(pub);
      if (!force && json === lastPublicJson) return;
      lastPublicJson = json;
      transcriptApi.sendMessage({ type: 'YTCS_STATE_PUSH', state: pub }).catch(() => {});
    } catch (err) {
      console.warn('[YT Context Sub] broadcastState lỗi:', err);
    }
  }

  async function refreshSettings() {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      settings = normalizeLocalSettings(stored[SETTINGS_KEY]);
    } catch (err) {
      console.warn('[YT Context Sub] Không đọc được cài đặt:', err);
    }
    return settings;
  }

  function sendCancelToBackground() {
    transcriptApi.sendMessage({ type: 'YTCS_CANCEL_TAB' }).catch(() => {});
  }

  /* ============================== Overlay phụ đề ============================== */

  function setOverlayVisible(visible) {
    if (!overlay) return;
    if (isOverlayVisible === visible) {
      overlay.classList.toggle('ytcs-visible', visible);
      overlay.setAttribute('aria-hidden', visible ? 'false' : 'true');
      return;
    }
    isOverlayVisible = visible;
    overlay.classList.toggle('ytcs-visible', visible);
    overlay.setAttribute('aria-hidden', visible ? 'false' : 'true');
    if (!visible) lastRenderedKey = '';
  }

  function hideOverlayNow() {
    if (!overlay) return;
    setOverlayVisible(false);
    lastRenderedKey = '';
  }

  function applyDisplayStyles() {
    if (!overlay) return;
    const d = settings.display;
    overlay.style.setProperty('--ytcs-font-size', `${d.fontSize}px`);
    overlay.style.setProperty('--ytcs-text-color', d.textColor);
    overlay.style.setProperty('--ytcs-bg', hexToRgba(d.bgColor, d.bgOpacity));

    const custom = d.position === 'custom' && d.customPos;
    overlay.classList.toggle('ytcs-bilingual', Boolean(d.bilingual));
    overlay.classList.toggle('ytcs-pos-bottom', !custom && d.position !== 'top');
    overlay.classList.toggle('ytcs-pos-top', !custom && d.position === 'top');
    overlay.classList.toggle('ytcs-pos-custom', Boolean(custom));
    if (custom) {
      overlay.style.left = `${d.customPos.xPct}%`;
      overlay.style.top = `${d.customPos.yPct}%`;
      overlay.style.bottom = 'auto';
      overlay.style.transform = 'translate(-50%, -50%)';
    } else {
      overlay.style.left = '';
      overlay.style.top = '';
      overlay.style.bottom = '';
      overlay.style.transform = '';
    }
  }

  async function persistCustomPosition(customPos) {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const raw = stored[SETTINGS_KEY];
      if (!raw || typeof raw !== 'object') return;
      const next = {
        ...raw,
        display: { ...(raw.display && typeof raw.display === 'object' ? raw.display : {}), position: 'custom', customPos }
      };
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    } catch (err) {
      console.warn('[YT Context Sub] Không lưu được vị trí overlay:', err);
    }
  }

  function createOverlay() {
    const root = document.createElement('div');
    root.id = 'ytcs-overlay';
    root.className = 'ytcs-overlay';
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('role', 'presentation');

    const box = document.createElement('div');
    box.className = 'ytcs-overlay-box';

    const handle = document.createElement('div');
    handle.className = 'ytcs-drag-handle';
    handle.textContent = '⋮⋮';
    handle.title = 'Kéo để di chuyển phụ đề';
    handle.setAttribute('role', 'button');
    handle.setAttribute('aria-label', 'Kéo để di chuyển phụ đề');

    const original = document.createElement('div');
    original.className = 'ytcs-original';
    original.hidden = true;

    const translated = document.createElement('div');
    translated.className = 'ytcs-translated';

    box.append(handle, original, translated);
    root.appendChild(box);
    handle.addEventListener('pointerdown', onDragStart);

    overlay = root;
    overlayEls = { root, box, handle, original, translated };
  }

  function ensureOverlay() {
    const playerRoot = getPlayerRoot();
    if (!playerRoot) return false;
    if (!overlay) createOverlay();
    if (overlay.parentElement !== playerRoot) playerRoot.appendChild(overlay);
    applyDisplayStyles();
    return true;
  }

  function onDragStart(event) {
    if (event.button !== undefined && event.button !== 0) return;
    if (!overlay || !overlayEls) return;
    const playerRoot = getPlayerRoot();
    if (!playerRoot) return;
    event.preventDefault();
    event.stopPropagation();

    const boxRect = overlayEls.box.getBoundingClientRect();
    const playerRect = playerRoot.getBoundingClientRect();
    if (!playerRect.width || !playerRect.height) return;

    const baseX = clamp(((boxRect.left + boxRect.width / 2 - playerRect.left) / playerRect.width) * 100, 4, 96);
    const baseY = clamp(((boxRect.top + boxRect.height / 2 - playerRect.top) / playerRect.height) * 100, 8, 92);
    const startX = event.clientX;
    const startY = event.clientY;
    const handle = overlayEls.handle;
    overlay.classList.add('ytcs-dragging');
    try { handle.setPointerCapture(event.pointerId); } catch { /* ignore */ }

    const onMove = (ev) => {
      ev.preventDefault();
      const dxPct = ((ev.clientX - startX) / playerRect.width) * 100;
      const dyPct = ((ev.clientY - startY) / playerRect.height) * 100;
      const customPos = {
        xPct: Math.round(clamp(baseX + dxPct, 4, 96) * 10) / 10,
        yPct: Math.round(clamp(baseY + dyPct, 8, 92) * 10) / 10
      };
      settings = { ...settings, display: { ...settings.display, position: 'custom', customPos } };
      applyDisplayStyles();
    };

    const onEnd = (ev) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      overlay.classList.remove('ytcs-dragging');
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      if (settings.display.customPos) persistCustomPosition(settings.display.customPos);
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  }

  function getEffectiveTimeMs() {
    const video = getVideoEl();
    if (!video) return 0;
    const offsetMs = Number(settings.display.offsetMs) || 0;
    return video.currentTime * 1000 - offsetMs;
  }

  /** Cập nhật nội dung overlay theo currentTime. Chỉ ghi DOM khi cue/nội dung/định dạng đổi. */
  function syncOverlay(force = false) {
    if (!state.enabled || !settings.display.visible || !state.cues.length) {
      hideOverlayNow();
      return;
    }
    if (document.hidden && !force) return;

    const cueIndex = transcriptApi.findCueIndexAt(state.cues, getEffectiveTimeMs());
    if (cueIndex < 0) {
      setOverlayVisible(false);
      return;
    }
    if (!ensureOverlay()) return;

    const cue = state.cues[cueIndex];
    const tr = state.translations.get(cue.id);
    const viText = tr && tr.text ? tr.text : '';
    const origText = cue.text || '';
    const d = settings.display;
    const displayKey = `${d.bilingual ? 'b' : 't'}|${d.fontSize}|${d.textColor}|${d.bgColor}|${d.bgOpacity}|${d.position}|${JSON.stringify(d.customPos || null)}`;
    const key = `${cue.id}|${cueIndex}|${viText}|${origText}|${displayKey}`;
    if (!force && key === lastRenderedKey && isOverlayVisible) return;

    lastRenderedKey = key;
    const sameText = Boolean(viText) && normalizeSpace(origText) === normalizeSpace(viText);
    const pending = !viText;
    const translatedText = viText || (d.bilingual ? 'Đang dịch…' : origText);

    overlayEls.translated.textContent = translatedText;
    overlayEls.translated.classList.toggle('ytcs-pending', pending);
    overlayEls.original.textContent = origText;
    overlayEls.original.hidden = !d.bilingual || !origText || sameText;
    setOverlayVisible(true);
  }

  /* ============================== Đồng bộ video ============================== */

  function stopFrameLoop() {
    if (frameHandle != null) {
      if (frameLoopMode === 'rvfc' && frameVideo && typeof frameVideo.cancelVideoFrameCallback === 'function') {
        try { frameVideo.cancelVideoFrameCallback(frameHandle); } catch { /* ignore */ }
      } else if (frameLoopMode === 'raf') {
        try { cancelAnimationFrame(frameHandle); } catch { /* ignore */ }
      }
    }
    frameHandle = null;
    frameLoopMode = null;
    frameVideo = null;
  }

  function startFrameLoop() {
    stopFrameLoop();
    if (!state.enabled || document.hidden) return;
    const video = getVideoEl();
    if (!video || video.paused || video.ended) return;

    frameVideo = video;
    const tick = (now) => {
      frameHandle = null;
      if (!frameLoopMode || !state.enabled || document.hidden || frameVideo !== video) return;
      if (now - lastFrameSync >= 100) {
        lastFrameSync = now;
        onPlaybackTick();
      }
      if (video.paused || video.ended) return;
      if (frameLoopMode === 'rvfc') frameHandle = video.requestVideoFrameCallback(tick);
      else if (frameLoopMode === 'raf') frameHandle = requestAnimationFrame(tick);
    };

    if (typeof video.requestVideoFrameCallback === 'function') {
      frameLoopMode = 'rvfc';
      frameHandle = video.requestVideoFrameCallback(tick);
    } else {
      frameLoopMode = 'raf';
      frameHandle = requestAnimationFrame(tick);
    }
  }

  function getCurrentAnchorIndex() {
    if (!state.cues.length) return -1;
    const timeMs = getEffectiveTimeMs();
    const active = transcriptApi.findCueIndexAt(state.cues, timeMs);
    if (active >= 0) return active;
    const next = transcriptApi.findNextCueIndex(state.cues, timeMs);
    return next >= 0 ? next : state.cues.length - 1;
  }

  function onPlaybackTick() {
    if (!state.enabled) return;
    syncOverlay();
    const anchor = getCurrentAnchorIndex();
    if (anchor !== lastAnchorIdx) {
      lastAnchorIdx = anchor;
      // Lỗi trước đó (ví dụ prefetch xa bị đứt mạng): khi vị trí phát tiến gần batch lỗi thì tự thử lại.
      if (state.phase === 'error' && lastFailedBatchStart >= 0) {
        const cfg = SCHEDULE_MODES[state.mode] || SCHEDULE_MODES.fast;
        if (anchor >= lastFailedBatchStart - cfg.batchSize) {
          state.phase = 'translating';
          state.error = null;
          retryInfo = { batchStart: -1, attempts: 0 };
          lastFailedBatchStart = -1;
          broadcastState();
        }
      }
      schedulerTick();
    }
  }

  function onVideoEvent(event) {
    if (!state.enabled) return;
    const video = videoListenersVideo;
    switch (event.type) {
      case 'timeupdate':
        if (!document.hidden) onPlaybackTick();
        break;
      case 'seeked':
        handleSeeked();
        break;
      case 'play':
        startFrameLoop();
        onPlaybackTick();
        schedulerTick();
        break;
      case 'pause':
        stopFrameLoop();
        onPlaybackTick();
        break;
      case 'ended':
        stopFrameLoop();
        syncOverlay(true);
        break;
      case 'loadedmetadata':
      case 'durationchange':
        syncOverlay(true);
        schedulerTick();
        break;
      default:
        break;
    }
    void video;
  }

  function bindVideo(video) {
    unbindVideo();
    if (!video) return;
    videoListenersVideo = video;
    for (const name of ['timeupdate', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange']) {
      video.addEventListener(name, onVideoEvent);
    }
    if (!video.paused && !video.ended) startFrameLoop();
  }

  function unbindVideo() {
    if (!videoListenersVideo) return;
    for (const name of ['timeupdate', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange']) {
      videoListenersVideo.removeEventListener(name, onVideoEvent);
    }
    videoListenersVideo = null;
  }

  function ensureVideoAttached() {
    const video = getVideoEl();
    if (video) {
      if (videoAttachTimer) { clearTimeout(videoAttachTimer); videoAttachTimer = null; }
      videoAttachAttempts = 0;
      if (videoListenersVideo !== video) bindVideo(video);
      return video;
    }
    // Video có thể chưa xuất hiện ngay sau khi điều hướng SPA: thử lại thưa (tối đa ~6 giây).
    if (state.enabled && !videoAttachTimer && videoAttachAttempts < 12) {
      videoAttachAttempts += 1;
      videoAttachTimer = setTimeout(() => {
        videoAttachTimer = null;
        if (!state.enabled) return;
        if (ensureVideoAttached()) {
          syncOverlay(true);
          startFrameLoop();
          schedulerTick();
        }
      }, 500);
    }
    return null;
  }

  function handleSeeked() {
    if (!state.enabled) return;
    if (state.source === 'captions') {
      const anchor = getCurrentAnchorIndex();
      const stillUseful = inflightBatch && anchor >= inflightBatch.batchStart - 1 && anchor <= inflightBatch.batchEnd;
      if ((inflightBatch && !stillUseful) || schedulerTimer) cancelPendingBatch();
      if (state.phase === 'error') {
        state.phase = 'translating';
        state.error = null;
        retryInfo = { batchStart: -1, attempts: 0 };
        lastFailedBatchStart = -1;
      }
      lastAnchorIdx = -1;
    }
    syncOverlay(true);
    startFrameLoop();
    schedulerTick();
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopFrameLoop();
      return;
    }
    if (!state.enabled) return;
    syncOverlay(true);
    startFrameLoop();
    lastAnchorIdx = -1;
    if (state.source === 'captions') schedulerTick();
  }

  /* ============================== Lập lịch dịch theo cửa sổ ============================== */

  function cancelPendingBatch() {
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = null;
    }
    retryInfo = { batchStart: -1, attempts: 0 };
    lastFailedBatchStart = -1;
    if (inflightBatch) {
      inflightBatch = null;
      requestCounter += 1;
      sendCancelToBackground();
    }
  }

  /**
   * Chọn batch kế tiếp trong cửa sổ [vị trí hiện tại .. + batchSize × lookaheadBatches].
   * Mỗi tab chỉ có 1 batch in-flight để giữ mạch ngữ cảnh/glossary và tiết kiệm token.
   */
  function schedulerTick() {
    if (!state.enabled || document.hidden) return;
    if (state.source !== 'captions' || !state.cues.length) return;
    if (state.phase === 'error' || state.phase === 'stt_consent' || state.phase === 'preparing') return;
    if (inflightBatch || schedulerTimer) return;
    // Tạm dừng video thì không gửi batch mới (tiết kiệm token); play sẽ gọi lại schedulerTick.
    const videoEl = getVideoEl();
    if (videoEl && (videoEl.paused || videoEl.ended)) return;

    const anchor = getCurrentAnchorIndex();
    if (anchor < 0) return;
    lastAnchorIdx = anchor;

    const cfg = SCHEDULE_MODES[state.mode] || SCHEDULE_MODES.fast;
    const maxIndex = state.cues.length - 1;
    const nearEnd = Math.min(maxIndex, anchor + cfg.batchSize - 1);
    const windowEnd = Math.min(maxIndex, anchor + cfg.batchSize * cfg.lookaheadBatches - 1);

    // 1) Cửa sổ gần (các câu sắp phát) còn câu chưa dịch → bắt đầu batch từ câu đầu tiên còn thiếu.
    let start = -1;
    for (let i = anchor; i <= nearEnd; i += 1) {
      if (!state.translations.has(state.cues[i].id)) { start = i; break; }
    }

    // 2) Cửa sổ gần đã đủ: chỉ prefetch xa hơn khi đã tích được ít nhất nửa batch câu mới,
    //    tránh gửi một request cho từng câu khi video trôi qua.
    if (start < 0) {
      let firstPending = -1;
      let pendingCount = 0;
      for (let i = nearEnd + 1; i <= windowEnd; i += 1) {
        if (!state.translations.has(state.cues[i].id)) {
          if (firstPending < 0) firstPending = i;
          pendingCount += 1;
        }
      }
      const prefetchThreshold = Math.max(1, Math.ceil(cfg.batchSize / 2));
      if (pendingCount >= prefetchThreshold) start = firstPending;
    }

    if (start < 0) {
      if (state.phase !== 'ready') {
        state.phase = 'ready';
        state.message = state.translations.size >= state.cues.length
          ? 'Đã dịch xong toàn bộ phụ đề.'
          : 'Đang hiển thị phụ đề.';
        broadcastState();
      }
      return;
    }

    const batch = [];
    let end = start - 1;
    for (let i = start; i <= windowEnd && batch.length < cfg.batchSize; i += 1) {
      const cue = state.cues[i];
      if (!state.translations.has(cue.id)) {
        batch.push({ id: cue.id, text: cue.text });
        end = i;
      }
    }
    if (!batch.length) return;

    const previousContext = [];
    for (let i = Math.max(0, start - cfg.previousContextCount); i < start; i += 1) {
      const cue = state.cues[i];
      const tr = state.translations.get(cue.id);
      previousContext.push({ text: cue.text, translation: tr && tr.text ? tr.text : '' });
    }

    const requestId = ++requestCounter;
    inflightBatch = { requestId, anchor, batchStart: start, batchEnd: end };
    state.phase = 'translating';
    state.error = null;
    state.message = 'Đang dịch phụ đề…';
    broadcastState();

    const token = sessionSeq;
    const meta = state.meta || {};
    const payload = {
      type: 'YTCS_TRANSLATE_BATCH',
      requestId,
      videoId: meta.videoId,
      channelKey: meta.channelKey || '',
      sourceLang: state.sourceLang || 'auto',
      batch,
      previousContext,
      sampleCues: state.cues.slice(0, 15).map((cue) => cue.text),
      videoMeta: {
        title: meta.title || '',
        author: meta.channelName || '',
        channelId: meta.channelKey || '',
        category: meta.category || '',
        description: meta.description || '',
        keywords: meta.keywords || []
      }
    };

    transcriptApi.sendMessage(payload)
      .then((resp) => handleBatchResponse(token, requestId, start, resp))
      .catch((err) => {
        if (inflightBatch && inflightBatch.requestId === requestId) inflightBatch = null;
        handleBatchError(token, requestId, start, {
          code: (err && err.code) || 'MESSAGE_ERROR',
          message: friendlyError(err)
        });
      });
  }

  function handleBatchResponse(token, requestId, batchStart, resp) {
    if (token !== sessionSeq || !inflightBatch || inflightBatch.requestId !== requestId) return;
    inflightBatch = null;

    if (!resp || !resp.ok) {
      const err = (resp && resp.error) || { code: 'NO_RESPONSE', message: 'Background không phản hồi yêu cầu dịch' };
      if (err.code === 'ABORTED') {
        // Job bị hủy ngoài ý muốn (không phải do cancelPendingBatch vì requestId đã khớp) → thử lại.
        if (token === sessionSeq) schedulerTick();
        return;
      }
      handleBatchError(token, requestId, batchStart, { code: err.code || 'ERROR', message: err.message || 'Không dịch được' });
      return;
    }

    let added = 0;
    const items = Array.isArray(resp.translations) ? resp.translations : [];
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || typeof item.text !== 'string') continue;
      const text = normalizeSpace(item.text);
      if (!text || !state.cueIdSet.has(item.id)) continue;
      const engine = item.engine === 'gt' ? 'gt' : (item.engine === 'source' ? 'source' : 'gemini');
      const before = state.translations.get(item.id);
      if (!before) added += 1;
      state.translations.set(item.id, { text, engine });
    }

    if (added === 0) {
      handleBatchError(token, requestId, batchStart, { code: 'BAD_RESPONSE', message: 'Không nhận được câu dịch mới' });
      return;
    }

    retryInfo = { batchStart: -1, attempts: 0 };
    lastFailedBatchStart = -1;
    if (resp.provider === 'gemini') {
      state.provider = 'gemini';
      state.fallbackReason = null;
    } else if (resp.provider === 'gt') {
      state.provider = 'gt';
      state.fallbackReason = resp.fallbackReason || 'error';
    } else if (resp.provider === 'source') {
      state.provider = 'source';
      state.fallbackReason = null;
    }
    state.error = null;
    if (state.translations.size >= state.cues.length) state.phase = 'ready';

    broadcastState();
    syncOverlay();
    schedulerTick();
  }

  function handleBatchError(token, requestId, batchStart, err) {
    void requestId;
    if (token !== sessionSeq) return;
    if (err && err.code === 'ABORTED') return;

    if (retryInfo.batchStart !== batchStart) retryInfo = { batchStart, attempts: 0 };
    if (retryInfo.attempts < MAX_CONTENT_RETRIES) {
      const attempt = retryInfo.attempts;
      retryInfo.attempts += 1;
      const delay = attempt === 0 ? 2000 : 5000;
      state.phase = 'translating';
      state.error = null;
      state.message = `Lỗi tạm thời, sẽ thử lại sau ${Math.round(delay / 1000)} giây…`;
      broadcastState();
      schedulerTimer = setTimeout(() => {
        schedulerTimer = null;
        if (token === sessionSeq) schedulerTick();
      }, delay);
      return;
    }

    retryInfo = { batchStart: -1, attempts: 0 };
    lastFailedBatchStart = batchStart;
    state.phase = 'error';
    state.message = '';
    state.error = {
      code: (err && err.code) || 'ERROR',
      message: (err && err.message) || 'Không dịch được phụ đề'
    };
    broadcastState();
  }

  /* ============================== Phiên dịch caption ============================== */

  function stopFrameAndUnbindForReset() {
    stopFrameLoop();
    unbindVideo();
    if (videoAttachTimer) {
      clearTimeout(videoAttachTimer);
      videoAttachTimer = null;
    }
    videoAttachAttempts = 0;
  }

  function resetSessionState({ restoreCaptions = true } = {}) {
    sessionSeq += 1;

    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
      sessionController = null;
    }
    cancelPendingBatch();
    stopFrameAndUnbindForReset();
    stopSttCapture();
    hideSttPrompt();
    hideOverlayNow();
    if (captionsRetryTimer) {
      clearTimeout(captionsRetryTimer);
      captionsRetryTimer = null;
    }
    if (restoreCaptions) restoreNativeCaptions();

    state.enabled = false;
    state.phase = 'idle';
    state.meta = null;
    state.videoId = getVideoIdFromUrl();
    state.source = null;
    state.sourceLang = null;
    state.captionInfo = null;
    state.noCaptionReason = null;
    state.cues = [];
    state.cueIdSet = new Set();
    state.translations = new Map();
    state.cacheKey = null;
    state.profile = null;
    state.provider = null;
    state.fallbackReason = null;
    state.error = null;
    state.message = '';

    lastAnchorIdx = -1;
    lastRenderedKey = '';
    retryInfo = { batchStart: -1, attempts: 0 };
    lastFailedBatchStart = -1;
    sttCueCounter = 0;
  }

  function disableByUser() {
    pendingAutoStart = false;
    clearNavTimer();
    resetSessionState({ restoreCaptions: true });
    lastKnownVideoId = getVideoIdFromUrl();
    broadcastState(true);
  }

  async function initCaptionSession(result, meta, token) {
    if (token !== sessionSeq) return;

    state.source = 'captions';
    state.sourceLang = result.languageCode || 'auto';
    state.captionInfo = {
      kind: result.kind || 'manual',
      languageCode: state.sourceLang,
      name: (result.track && result.track.name) || ''
    };
    state.noCaptionReason = null;
    state.cues = result.cues.map((cue) => ({ id: cue.id, startMs: cue.startMs, endMs: cue.endMs, text: cue.text }));
    state.cueIdSet = new Set(state.cues.map((cue) => cue.id));
    state.translations = new Map();
    state.cacheKey = null;
    state.profile = null;
    state.provider = null;
    state.fallbackReason = null;
    state.error = null;
    state.mode = settings.mode;
    state.meta = meta;

    ensureVideoAttached();
    ensureOverlay();
    applyDisplayStyles();

    // Nguồn đã là tiếng Việt → không gọi API, hiển thị trực tiếp.
    if (String(state.sourceLang).toLowerCase().startsWith('vi')) {
      for (const cue of state.cues) state.translations.set(cue.id, { text: cue.text, engine: 'source' });
      state.phase = 'ready';
      state.provider = 'source';
      state.fallbackReason = null;
      state.message = 'Phụ đề gốc đã là tiếng Việt — hiển thị trực tiếp.';
      broadcastState(true);
      syncOverlay(true);
      startFrameLoop();
      return;
    }

    state.phase = 'translating';
    state.message = 'Đang tải bản dịch đã lưu…';
    broadcastState(true);

    // Tải cache trước để hiển thị tức thì, không gọi API cho phần đã có.
    try {
      const resp = await transcriptApi.sendMessage({
        type: 'YTCS_LOAD_CACHE',
        videoId: meta.videoId,
        channelKey: meta.channelKey || ''
      });
      if (token !== sessionSeq) return;
      if (resp && resp.ok) {
        state.cacheKey = resp.cacheKey || null;
        state.profile = resp.profile || null;
        if (resp.found && Array.isArray(resp.translations)) {
          for (const item of resp.translations) {
            if (!item || typeof item.id !== 'string' || typeof item.text !== 'string') continue;
            if (!state.cueIdSet.has(item.id) || !item.text) continue;
            state.translations.set(item.id, { text: item.text, engine: item.engine === 'gt' ? 'gt' : 'gemini' });
          }
        }
      }
    } catch (err) {
      console.warn('[YT Context Sub] Không tải được cache:', err && err.message ? err.message : err);
    }
    if (token !== sessionSeq) return;

    state.phase = 'translating';
    state.error = null;
    state.message = state.translations.size > 0
      ? 'Đã tải bản dịch đã lưu — đang dịch tiếp…'
      : 'Đang dịch phụ đề…';
    broadcastState(true);
    syncOverlay(true);
    lastAnchorIdx = -1;
    schedulerTick();
    startFrameLoop();
  }

  /**
   * Bắt đầu phiên dịch cho video hiện tại. Không gọi API nặng trước khi người dùng bật.
   */
  async function startSession() {
    await refreshSettings();
    const vid = getVideoIdFromUrl();
    if (!vid) {
      pendingAutoStart = false;
      resetSessionState({ restoreCaptions: true });
      lastKnownVideoId = '';
      broadcastState(true);
      return;
    }

    pendingAutoStart = false;
    clearNavTimer();
    // Reset tác vụ cũ nhưng không bật lại caption YouTube để tránh nhấp nháy.
    resetSessionState({ restoreCaptions: false });
    const token = sessionSeq;
    sessionController = new AbortController();
    const signal = sessionController.signal;

    state.enabled = true;
    state.videoId = vid;
    state.phase = 'preparing';
    state.message = 'Đang lấy thông tin video…';
    state.mode = settings.mode;
    broadcastState(true);

    try {
      const meta = await getMetaForCurrentVideo(vid, { force: true });
      if (token !== sessionSeq) return;
      if (getVideoIdFromUrl() !== vid) { scheduleNavCheck(); return; }

      state.meta = meta;
      lastKnownVideoId = vid;
      ensureVideoAttached();
      ensureOverlay();
      applyDisplayStyles();
      tryDisableNativeCaptions(0);

      state.message = 'Đang tải phụ đề…';
      broadcastState();

      let transcriptResult;
      if (meta.player) {
        try {
          transcriptResult = await transcriptApi.fetchTranscript(meta.player, { signal });
        } catch (err) {
          if (token !== sessionSeq || isAbortError(err) || signal.aborted) return;
          transcriptResult = { ok: false, reason: 'caption_failed', message: friendlyError(err) };
        }
      } else {
        transcriptResult = { ok: false, reason: 'no_player', message: 'Không lấy được thông tin player của video' };
      }
      if (token !== sessionSeq || signal.aborted) return;
      if (getVideoIdFromUrl() !== vid) { scheduleNavCheck(); return; }

      if (transcriptResult && transcriptResult.ok) {
        await initCaptionSession(transcriptResult, meta, token);
        return;
      }

      // Không có caption hoặc tải caption thất bại → chờ người dùng đồng ý dùng Gemini audio.
      state.source = null;
      state.sourceLang = null;
      state.captionInfo = null;
      state.cues = [];
      state.cueIdSet = new Set();
      state.translations = new Map();
      state.noCaptionReason = (transcriptResult && transcriptResult.reason) || 'no_captions';
      state.phase = 'stt_consent';
      state.error = null;
      state.provider = null;
      state.fallbackReason = null;
      state.message = state.noCaptionReason === 'no_captions'
        ? 'Video không có phụ đề có sẵn. Có thể nghe & dịch bằng Gemini (tốn token).'
        : 'Không tải được phụ đề có sẵn. Có thể nghe & dịch bằng Gemini (tốn token).';
      broadcastState(true);
      syncOverlay(true);
      showSttPrompt(state.noCaptionReason);
    } catch (err) {
      if (token !== sessionSeq || isAbortError(err)) return;
      state.phase = 'error';
      state.message = '';
      state.error = { code: (err && err.code) || 'ERROR', message: friendlyError(err) };
      broadcastState(true);
    }
  }

  /* ============================== STT fallback (Gemini audio) ============================== */

  function buildSttPrompt() {
    if (sttPromptEl) return sttPromptEl;
    const wrap = document.createElement('div');
    wrap.id = 'ytcs-stt-prompt';
    wrap.className = 'ytcs-prompt';
    wrap.hidden = true;

    const card = document.createElement('div');
    card.className = 'ytcs-prompt-card';

    const title = document.createElement('div');
    title.className = 'ytcs-prompt-title';

    const desc = document.createElement('div');
    desc.className = 'ytcs-prompt-desc';

    const warning = document.createElement('div');
    warning.className = 'ytcs-prompt-warning';

    const actions = document.createElement('div');
    actions.className = 'ytcs-prompt-actions';

    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'ytcs-btn-primary';
    startBtn.textContent = 'Bắt đầu nghe & dịch (Gemini)';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ytcs-btn-secondary';
    cancelBtn.textContent = 'Hủy';

    const stopEvent = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    startBtn.addEventListener('click', (ev) => {
      stopEvent(ev);
      startSttFlow(sessionSeq);
    });
    cancelBtn.addEventListener('click', (ev) => {
      stopEvent(ev);
      disableByUser();
    });
    wrap.addEventListener('click', stopEvent);
    wrap.addEventListener('pointerdown', (ev) => ev.stopPropagation());

    actions.append(startBtn, cancelBtn);
    card.append(title, desc, warning, actions);
    wrap.appendChild(card);
    sttPromptEl = wrap;
    return wrap;
  }

  function showSttPrompt(reason) {
    const el = buildSttPrompt();
    const playerRoot = getPlayerRoot();
    if (!playerRoot) return;
    if (el.parentElement !== playerRoot) playerRoot.appendChild(el);

    const titleEl = el.querySelector('.ytcs-prompt-title');
    const descEl = el.querySelector('.ytcs-prompt-desc');
    const warningEl = el.querySelector('.ytcs-prompt-warning');
    if (reason === 'caption_failed' || reason === 'no_player') {
      titleEl.textContent = 'Không tải được phụ đề có sẵn';
      descEl.textContent = 'YouTube không trả về caption cho video này. Bạn có thể để Gemini nghe trực tiếp âm thanh tab và dịch sang tiếng Việt.';
    } else {
      titleEl.textContent = 'Video không có phụ đề có sẵn';
      descEl.textContent = 'Bạn có thể để Gemini nghe trực tiếp âm thanh tab (không tải video) và tạo phụ đề tiếng Việt.';
    }
    warningEl.textContent = 'Lưu ý: tính năng nghe & dịch audio dùng Gemini API, TỐN TOKEN theo thời lượng video và không có fallback Google Translate. Khi bấm bắt đầu, hãy chọn “Tab này” và bật “Chia sẻ âm thanh tab”. Phụ đề hiện sau mỗi ~30 giây và có thể lệch thời gian (chỉnh Offset nếu cần).';
    el.hidden = false;
  }

  function hideSttPrompt() {
    if (sttPromptEl) sttPromptEl.hidden = true;
  }

  function chooseSttMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'];
    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      } catch { /* ignore */ }
    }
    return '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : '');
      };
      reader.onerror = () => reject(reader.error || new Error('Không đọc được dữ liệu âm thanh'));
      reader.readAsDataURL(blob);
    });
  }

  function writeAscii(view, offset, text) {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  }

  /** AudioBuffer mono → WAV PCM 16-bit (ArrayBuffer). */
  function encodeWavPcm16(audioBuffer) {
    const samples = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;
    const dataSize = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataSize, true);
    for (let i = 0, offset = 44; i < samples.length; i += 1, offset += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    }
    return buffer;
  }

  function decodeAudioDataSafe(ctx, arrayBuffer) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = (buf) => { if (!settled && buf) { settled = true; resolve(buf); } };
      const bad = (err) => { if (!settled) { settled = true; reject(err || new Error('Không giải mã được âm thanh')); } };
      try {
        const maybe = ctx.decodeAudioData(arrayBuffer, ok, bad);
        if (maybe && typeof maybe.then === 'function') maybe.then(ok, bad);
      } catch (err) {
        bad(err);
      }
    });
  }

  /**
   * Chuyển blob ghi âm (webm/opus) → WAV PCM 16-bit mono 16 kHz để Gemini chắc chắn nhận
   * (Gemini không hỗ trợ audio/webm cho inlineData). Trả về null nếu không giải mã được.
   */
  async function blobToWavBase64(blob) {
    const OfflineCtx = global.OfflineAudioContext || global.webkitOfflineAudioContext;
    if (typeof OfflineCtx !== 'function') return null;
    let arrayBuffer;
    try { arrayBuffer = await blob.arrayBuffer(); } catch { return null; }
    if (!arrayBuffer || arrayBuffer.byteLength < 100) return null;

    let decoded;
    try {
      const decodeCtx = new OfflineCtx(1, 1, 16000);
      decoded = await decodeAudioDataSafe(decodeCtx, arrayBuffer);
    } catch (err) {
      console.warn('[YT Context Sub] Không giải mã được audio ghi âm:', err && err.message ? err.message : err);
      return null;
    }
    if (!decoded || !decoded.length) return null;

    const targetRate = 16000;
    const rawDuration = Number(decoded.duration);
    const baseDuration = Number.isFinite(rawDuration) && rawDuration > 0
      ? rawDuration
      : decoded.length / (decoded.sampleRate || targetRate);
    const durationSec = clamp(baseDuration || 0, 0.2, 120);

    let wavBuffer;
    try {
      const frames = Math.max(1, Math.ceil(durationSec * targetRate));
      const renderCtx = new OfflineCtx(1, frames, targetRate);
      const source = renderCtx.createBufferSource();
      source.buffer = decoded;
      source.connect(renderCtx.destination);
      source.start(0);
      const rendered = await renderCtx.startRendering();
      wavBuffer = encodeWavPcm16(rendered);
    } catch (err) {
      console.warn('[YT Context Sub] Không chuyển được audio sang WAV:', err && err.message ? err.message : err);
      return null;
    }

    try {
      const base64 = await blobToBase64(new Blob([wavBuffer], { type: 'audio/wav' }));
      if (!base64) return null;
      return { base64, mimeType: 'audio/wav', durationSec: Math.round(durationSec * 10) / 10 };
    } catch {
      return null;
    }
  }

  function stopMediaStream(stream) {
    try { stream && stream.getTracks && stream.getTracks().forEach((track) => { try { track.stop(); } catch { /* ignore */ } }); } catch { /* ignore */ }
  }

  function formatSttError(code, message) {
    const base = message || 'Không nghe & dịch được audio';
    if (code === 'QUOTA') return `Gemini hết quota nên không thể nghe & dịch audio. ${base}`;
    if (code === 'AUTH') return `Gemini API key không hợp lệ hoặc bị từ chối. ${base}`;
    if (code === 'MODEL_NOT_FOUND') return `Không tìm thấy model Gemini đã chọn. Mở Nâng cao → Model Gemini, xóa trống để dùng mặc định rồi bấm Lưu model. Chi tiết: ${base}`;
    if (code === 'NO_API_KEY') return base;
    return base;
  }

  function stopSttCapture() {
    const current = stt;
    if (!current) return;
    stt = null;
    current.stopped = true;
    current.queue.length = 0;
    if (current.segmentTimer) {
      clearTimeout(current.segmentTimer);
      current.segmentTimer = null;
    }
    if (current.recorder) {
      const recorder = current.recorder;
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
      current.recorder = null;
    }
    for (const track of current.audioTracks) {
      try { track.onended = null; track.stop(); } catch { /* ignore */ }
    }
    stopMediaStream(current.stream);
    sendCancelToBackground();
  }

  function handleSttFailure(token, err) {
    if (token !== sessionSeq) return;
    stopSttCapture();
    state.phase = 'error';
    state.message = '';
    state.error = {
      code: (err && err.code) || 'STT_FAILED',
      message: formatSttError(err && err.code, err && err.message)
    };
    broadcastState(true);
  }

  function appendSttCues(rawCues, startedVideoMs) {
    if (!Array.isArray(rawCues) || !rawCues.length) return;
    let added = 0;
    for (const cue of rawCues) {
      const relStart = Number(cue && cue.start);
      const relEnd = Number(cue && cue.end);
      if (!Number.isFinite(relStart) || !Number.isFinite(relEnd)) continue;
      const text = normalizeSpace(cue && cue.text);
      const source = normalizeSpace(cue && cue.source) || text;
      if (!text && !source) continue;

      const startMs = Math.max(0, Math.round(startedVideoMs + Math.max(0, relStart) * 1000));
      const endMs = Math.max(startMs + 300, Math.round(startedVideoMs + Math.max(relEnd, relStart + 0.4) * 1000));
      const id = `s${sttCueCounter++}`;
      state.cues.push({ id, startMs, endMs, text: source || text });
      state.cueIdSet.add(id);
      state.translations.set(id, { text: text || source, engine: 'gemini' });
      added += 1;
      if (state.cues.length >= transcriptApi.MAX_CUES) break;
    }
    if (!added) return;
    state.cues.sort((a, b) => a.startMs - b.startMs);
    state.source = 'stt';
    state.provider = 'gemini';
    state.fallbackReason = null;
    state.phase = 'stt';
    state.message = 'Đang nghe và dịch audio…';
    lastAnchorIdx = -1;
    syncOverlay();
    broadcastState();
  }

  function pumpSttQueue(token) {
    const current = stt;
    if (!current || current.processing || current.stopped || token !== sessionSeq) return;
    const item = current.queue.shift();
    if (!item) return;
    current.processing = true;

    (async () => {
      try {
        let audioBase64 = '';
        let mimeType = item.mimeType;
        let durationSec = item.durationSec;
        const wav = await blobToWavBase64(item.blob);
        if (!stt || stt !== current || current.stopped || token !== sessionSeq) return;
        if (wav && wav.base64) {
          audioBase64 = wav.base64;
          mimeType = wav.mimeType;
          durationSec = wav.durationSec;
        } else {
          audioBase64 = await blobToBase64(item.blob);
        }
        if (!stt || stt !== current || current.stopped || token !== sessionSeq) return;
        const resp = await transcriptApi.sendMessage({
          type: 'YTCS_TRANSCRIBE_AUDIO',
          audioBase64,
          mimeType,
          durationSec
        });
        if (!stt || stt !== current || current.stopped || token !== sessionSeq) return;
        if (!resp || !resp.ok) {
          const e = (resp && resp.error) || { code: 'STT_FAILED', message: 'Gemini không phản hồi' };
          if (e.code === 'ABORTED') return;
          handleSttFailure(token, { code: e.code || 'STT_FAILED', message: e.message || 'Không nghe & dịch được audio' });
          return;
        }
        appendSttCues(resp.cues || [], item.startedVideoMs);
      } catch (err) {
        if (!stt || stt !== current || current.stopped || token !== sessionSeq) return;
        if (isAbortError(err)) return;
        handleSttFailure(token, { code: (err && err.code) || 'STT_FAILED', message: friendlyError(err) });
      } finally {
        if (stt === current && !current.stopped) {
          current.processing = false;
          if (token === sessionSeq && current.queue.length) pumpSttQueue(token);
        }
      }
    })();
  }

  function startSttSegment(token) {
    const current = stt;
    if (!current || current.stopped || token !== sessionSeq || !state.enabled) return;

    const video = getVideoEl();
    const startedVideoMs = (video ? video.currentTime : 0) * 1000;
    const startedAt = performance.now();

    let recorder;
    try {
      const mime = chooseSttMimeType();
      const options = { audioBitsPerSecond: 32000 };
      if (mime) options.mimeType = mime;
      recorder = new MediaRecorder(current.stream, options);
    } catch (err) {
      handleSttFailure(token, { code: 'RECORDER_ERROR', message: `Không khởi động được ghi âm thanh: ${(err && err.message) || err}` });
      return;
    }

    const chunks = [];
    current.recorder = recorder;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    recorder.onerror = () => {
      handleSttFailure(token, { code: 'RECORDER_ERROR', message: 'Lỗi ghi âm thanh tab.' });
    };
    recorder.onstop = () => {
      if (!stt || stt !== current || current.recorder !== recorder) return;
      if (current.segmentTimer) {
        clearTimeout(current.segmentTimer);
        current.segmentTimer = null;
      }
      if (current.stopped || token !== sessionSeq) return;

      const durationSec = clamp((performance.now() - startedAt) / 1000, 0.5, 90);
      const mimeType = String(recorder.mimeType || 'audio/webm').split(';')[0] || 'audio/webm';
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      if (blob.size >= 1200) {
        current.queue.push({ blob, mimeType, durationSec, startedVideoMs });
      }
      if (current.queue.length > STT_MAX_QUEUE) {
        handleSttFailure(token, {
          code: 'STT_OVERLOAD',
          message: 'Gemini phản hồi quá chậm nên không theo kịp âm thanh. Hãy thử lại hoặc dùng video có phụ đề sẵn.'
        });
        return;
      }
      pumpSttQueue(token);
      if (!current.stopped && token === sessionSeq && stt === current) startSttSegment(token);
    };

    try {
      recorder.start();
    } catch (err) {
      handleSttFailure(token, { code: 'RECORDER_ERROR', message: `Không bắt đầu được ghi âm thanh: ${(err && err.message) || err}` });
      return;
    }
    current.segmentTimer = setTimeout(() => {
      if (stt === current && current.recorder === recorder && recorder.state === 'recording') {
        try { recorder.stop(); } catch (err) {
          handleSttFailure(token, { code: 'RECORDER_ERROR', message: `Không kết thúc được đoạn ghi âm: ${(err && err.message) || err}` });
        }
      }
    }, STT_SEGMENT_MS);
  }

  async function startSttFlow(token) {
    if (token !== sessionSeq || !state.enabled) return;
    hideSttPrompt();
    await refreshSettings();
    if (token !== sessionSeq || !state.enabled) return;

    if (!settings.apiKey) {
      state.phase = 'error';
      state.message = '';
      state.error = { code: 'NO_API_KEY', message: 'Cần nhập Gemini API key trong popup để nghe và dịch audio (không có fallback Google Translate cho âm thanh).' };
      broadcastState(true);
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      state.phase = 'error';
      state.message = '';
      state.error = { code: 'STT_UNSUPPORTED', message: 'Trình duyệt này không hỗ trợ chia sẻ âm thanh tab để nghe & dịch audio.' };
      broadcastState(true);
      return;
    }

    state.phase = 'stt_starting';
    state.error = null;
    state.message = 'Đang chờ bạn chọn “Tab này” và bật “Chia sẻ âm thanh tab”…';
    broadcastState(true);

    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        surfaceSwitching: 'exclude'
      });
    } catch (err) {
      if (token !== sessionSeq || !state.enabled) return;
      state.phase = 'stt_consent';
      state.error = null;
      state.message = 'Bạn chưa chia sẻ âm thanh tab. Nhấn nút bên dưới để thử lại.';
      broadcastState(true);
      showSttPrompt(state.noCaptionReason || 'no_captions');
      return;
    }

    if (token !== sessionSeq || !state.enabled) {
      stopMediaStream(stream);
      return;
    }

    const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
    stream.getVideoTracks && stream.getVideoTracks().forEach((track) => { try { track.stop(); } catch { /* ignore */ } });
    if (!audioTracks.length) {
      stopMediaStream(stream);
      state.phase = 'stt_consent';
      state.error = null;
      state.message = 'Chưa chọn chia sẻ âm thanh tab. Hãy chọn “Tab này” và bật “Chia sẻ âm thanh tab” rồi thử lại.';
      broadcastState(true);
      showSttPrompt(state.noCaptionReason || 'no_captions');
      return;
    }

    stt = {
      stream,
      audioTracks,
      stopped: false,
      recorder: null,
      queue: [],
      processing: false,
      segmentTimer: null,
      sessionToken: token
    };
    audioTracks[0].onended = () => {
      if (stt && stt.sessionToken === token) {
        stopSttCapture();
        if (state.enabled && token === sessionSeq) {
          state.phase = 'ready';
          state.message = 'Âm thanh tab đã dừng.';
          broadcastState(true);
        }
      }
    };

    ensureVideoAttached();
    state.source = 'stt';
    state.sourceLang = 'auto';
    state.captionInfo = null;
    state.noCaptionReason = null;
    state.phase = 'stt';
    state.provider = 'gemini';
    state.fallbackReason = null;
    state.error = null;
    state.message = 'Đang nghe và dịch audio…';
    state.meta = state.meta || metaCache;
    broadcastState(true);
    startSttSegment(token);
  }

  /* ============================== Caption gốc của YouTube ============================== */

  function clearCaptionRetry() {
    if (captionsRetryTimer) {
      clearTimeout(captionsRetryTimer);
      captionsRetryTimer = null;
    }
  }

  /** Khi extension bật: tự tắt caption gốc của YouTube để tránh chồng chữ. */
  function tryDisableNativeCaptions(attempt = 0) {
    clearCaptionRetry();
    if (!state.enabled || settings.display.keepYoutubeCaptions) return;
    const button = document.querySelector('.ytp-subtitles-button');
    if (button) {
      if (button.getAttribute('aria-pressed') === 'true') {
        try {
          button.click();
          nativeCaptionsTurnedOffByUs = true;
        } catch { /* ignore */ }
      }
      return;
    }
    if (attempt < 12) {
      captionsRetryTimer = setTimeout(() => {
        captionsRetryTimer = null;
        tryDisableNativeCaptions(attempt + 1);
      }, 450);
    }
  }

  /** Khôi phục caption gốc nếu chính extension đã tắt nó. */
  function restoreNativeCaptions() {
    clearCaptionRetry();
    if (!nativeCaptionsTurnedOffByUs) return;
    nativeCaptionsTurnedOffByUs = false;
    const button = document.querySelector('.ytp-subtitles-button');
    if (button && button.getAttribute('aria-pressed') !== 'true') {
      try { button.click(); } catch { /* ignore */ }
    }
  }

  function applyNativeCaptionPolicy() {
    if (!state.enabled) return;
    if (settings.display.keepYoutubeCaptions) restoreNativeCaptions();
    else tryDisableNativeCaptions(0);
  }

  /* ============================== Điều hướng SPA ============================== */

  function clearNavTimer() {
    if (navTimer) {
      clearTimeout(navTimer);
      navTimer = null;
    }
  }

  function handleVideoChanged(newVid) {
    const wasEnabled = state.enabled;
    // Giữ ý định tự động chạy nếu trước đó đang bật (hoặc đang chờ auto-resume) và người dùng chọn "auto".
    // Nếu URL đổi tiếp trong 1,5s, ý định này vẫn được giữ và timer được đặt lại.
    pendingAutoStart = Boolean((wasEnabled || pendingAutoStart) && settings.autoResume && newVid);
    clearNavTimer();

    // Dừng mọi tác vụ, abort request, xóa trạng thái, ẩn overlay.
    resetSessionState({ restoreCaptions: true });
    metaCache = { videoId: newVid, title: '', channelKey: '', channelName: '', player: null };
    lastKnownVideoId = newVid;
    broadcastState(true);

    if (!pendingAutoStart) return;
    const targetVid = newVid;
    navTimer = setTimeout(() => {
      navTimer = null;
      if (lastKnownVideoId !== targetVid || !pendingAutoStart || getVideoIdFromUrl() !== targetVid) return;
      refreshSettings().then(() => {
        if (!pendingAutoStart || lastKnownVideoId !== targetVid || getVideoIdFromUrl() !== targetVid) return;
        if (!settings.autoResume) { pendingAutoStart = false; return; }
        pendingAutoStart = false;
        startSession().catch((err) => console.warn('[YT Context Sub] Tự động dịch lỗi:', err));
      });
    }, NAV_GUARD_MS);
  }

  /** Chỉ xử lý khi videoId đổi; URL thay đổi trong lúc đang chờ 1.5s sẽ hủy auto-start. */
  function checkNavigation() {
    const newVid = getVideoIdFromUrl();
    if (newVid === lastKnownVideoId) return;
    handleVideoChanged(newVid);
  }

  function scheduleNavCheck() {
    if (navCheckScheduled) return;
    navCheckScheduled = true;
    Promise.resolve().then(() => {
      navCheckScheduled = false;
      checkNavigation();
    });
  }

  function setupNavigationObservers() {
    for (const eventName of ['yt-navigate-finish', 'yt-page-data-updated']) {
      window.addEventListener(eventName, scheduleNavCheck, true);
      document.addEventListener(eventName, scheduleNavCheck, true);
    }
    window.addEventListener('popstate', scheduleNavCheck, true);

    // Quan sát attribute video-id của watch page (rẻ, không observe toàn bộ childList).
    try {
      const attrObserver = new MutationObserver(scheduleNavCheck);
      attrObserver.observe(document.documentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: ['video-id']
      });
    } catch (err) {
      console.warn('[YT Context Sub] Không gắn được observer video-id:', err);
    }
    // Tiêu đề trang đổi sau khi SPA navigation hoàn tất.
    if (document.head) {
      try {
        const headObserver = new MutationObserver(scheduleNavCheck);
        headObserver.observe(document.head, { subtree: true, childList: true, characterData: true });
      } catch (err) {
        console.warn('[YT Context Sub] Không gắn được observer tiêu đề:', err);
      }
    }
  }

  /* ============================== Sự kiện storage / runtime ============================== */

  function onStorageChanged(changes, areaName) {
    if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
    settings = normalizeLocalSettings(changes[SETTINGS_KEY].newValue);
    if (!state.enabled) {
      broadcastState();
      return;
    }
    applyDisplayStyles();
    lastRenderedKey = '';
    syncOverlay(true);
    applyNativeCaptionPolicy();
    // Không tự gọi schedulerTick ở đây: khi đổi mode/glossary/model, popup sẽ gửi YTCS_RESTART
    // để tránh một batch lỡ dùng cửa sổ mode cũ trong lúc chờ restart.
    if (state.phase === 'ready') lastAnchorIdx = -1;
  }

  function handleSetEnabled(message, sendResponse) {
    if (message.enabled) {
      sendResponse({ ok: true, accepted: true });
      startSession().catch((err) => console.warn('[YT Context Sub] startSession lỗi:', err));
    } else {
      disableByUser();
      sendResponse({ ok: true, accepted: true });
    }
  }

  async function handleGetState(sendResponse) {
    try {
      await refreshSettings();
      const vid = getVideoIdFromUrl();
      if (vid && !state.enabled) {
        const meta = await getMetaForCurrentVideo(vid, { force: false });
        if (getVideoIdFromUrl() === vid && !state.enabled) metaCache = meta;
      }
      sendResponse({ ok: true, state: buildPublicState() });
    } catch (err) {
      sendResponse({
        ok: false,
        error: { message: friendlyError(err) },
        state: buildPublicState()
      });
    }
  }

  function onRuntimeMessage(message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') return false;
    switch (message.type) {
      case 'YTCS_GET_STATE':
        handleGetState(sendResponse);
        return true;
      case 'YTCS_SET_ENABLED':
        handleSetEnabled(message, sendResponse);
        return false;
      case 'YTCS_START':
        sendResponse({ ok: true, accepted: true });
        startSession().catch((err) => console.warn('[YT Context Sub] startSession lỗi:', err));
        return false;
      case 'YTCS_RESTART':
        sendResponse({ ok: true, accepted: true });
        if (state.enabled) {
          startSession().catch((err) => console.warn('[YT Context Sub] restart lỗi:', err));
        } else {
          refreshSettings().then(() => broadcastState(true));
        }
        return false;
      default:
        return false;
    }
  }

  function cleanupForUnload() {
    clearNavTimer();
    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
    }
    cancelPendingBatch();
    stopSttCapture();
    stopFrameLoop();
    unbindVideo();
    if (videoAttachTimer) {
      clearTimeout(videoAttachTimer);
      videoAttachTimer = null;
    }
    if (captionsRetryTimer) {
      clearTimeout(captionsRetryTimer);
      captionsRetryTimer = null;
    }
  }

  /* ============================== Khởi tạo ============================== */

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', cleanupForUnload);
  setupNavigationObservers();
  refreshSettings().catch(() => {});
})(globalThis);
