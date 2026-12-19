/**
 * YT Context Sub — Popup (ES module).
 *
 * - Điều khiển content script trên tab YouTube đang mở (bật/tắt, bắt đầu, khởi động lại).
 * - Quản lý cài đặt trong chrome.storage.local: API key, chế độ, hiển thị, glossary, prompt, model.
 * - Không bao giờ ghi log API key; key chỉ được lưu cục bộ và gửi cho background qua storage.
 */
import {
  FALLBACK_TEXT,
  GEMINI_MODEL,
  MAX_GLOSSARY_PER_SCOPE,
  MODE_CONFIG,
  STORAGE_KEYS,
  normalizeModelName,
  normalizeSettings,
  sanitizeGlossaryArray,
  truncate
} from '../lib/utils.js';

const $ = (id) => document.getElementById(id);

const PHASE_INFO = {
  idle: { cls: 'dot-idle', text: 'Chưa bật dịch cho video này' },
  preparing: { cls: 'dot-busy', text: 'Đang chuẩn bị…' },
  translating: { cls: 'dot-busy', text: 'Đang dịch phụ đề…' },
  ready: { cls: 'dot-ok', text: 'Đã sẵn sàng' },
  error: { cls: 'dot-error', text: 'Gặp lỗi' },
  stt_consent: { cls: 'dot-warn', text: 'Chưa có phụ đề — chờ bạn xác nhận' },
  stt_starting: { cls: 'dot-busy', text: 'Đang chờ chia sẻ âm thanh tab…' },
  stt: { cls: 'dot-busy', text: 'Đang nghe & dịch audio…' }
};

const GLOSSARY_TYPES = [
  ['term', 'Thuật ngữ'],
  ['name', 'Tên riêng'],
  ['xung_ho', 'Xưng hô']
];

/* ============================== Trạng thái popup ============================== */

let settings = normalizeSettings(null);
let currentTabId = null;
let currentTabUrl = '';
let isYouTubeTab = false;
let contentReady = false;
let currentState = null;

let activeScope = 'channel';
let scopeUserChosen = false;
let loadedChannelKey = null;
let loadedScope = null;
let glossaryDraft = [];
let promptDraft = '';
let glossaryDirty = false;
let promptDirty = false;
let draftRevision = 0;

let saveChain = Promise.resolve();
let lastLocalWriteAt = 0;
const noteTimers = new Map();

/* ============================== Tiện ích ============================== */

function friendlyMessage(err) {
  const msg = (err && err.message) ? String(err.message) : String(err || 'Lỗi không xác định');
  if (/Extension context invalidated/i.test(msg)) return 'Extension vừa được tải lại. Hãy đóng và mở lại popup.';
  if (msg === 'TIMEOUT_POPUP') return 'Trang YouTube không phản hồi. Hãy tải lại trang (F5).';
  return msg;
}

function withTimeout(promise, ms, message = 'TIMEOUT_POPUP') {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(message));
    }, ms);
    Promise.resolve(promise).then((value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    }, (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function isConnectionError(msg) {
  return /Could not establish connection|Receiving end does not exist|message port closed|The message port closed/i.test(msg);
}

function getVideoIdFromUrl(href) {
  try {
    const url = new URL(href || '', 'https://www.youtube.com');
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

function showNote(id, text, ms = 2400) {
  const el = $(id);
  if (!el) return;
  if (noteTimers.has(id)) {
    clearTimeout(noteTimers.get(id));
    noteTimers.delete(id);
  }
  el.textContent = text || '';
  if (text && ms > 0) {
    noteTimers.set(id, setTimeout(() => {
      noteTimers.delete(id);
      el.textContent = '';
    }, ms));
  }
}

function showBanner(id, text) {
  const el = $(id);
  if (!el) return;
  if (text) {
    el.textContent = text;
    el.hidden = false;
  } else {
    el.textContent = '';
    el.hidden = true;
  }
}

function showBannerMessage(text) { showBanner('bannerMessage', text); }
function showBannerError(text) { showBanner('bannerError', text); }

function hideBanners() {
  showBanner('bannerFallback', '');
  showBanner('bannerError', '');
  showBanner('bannerMessage', '');
}

/* ============================== Đọc/ghi cài đặt ============================== */

/**
 * Đọc-mới-rồi-ghi tuần tự để không đè mất dữ liệu background vừa học (glossary tự động)
 * hay vị trí overlay vừa kéo. Mutator nhận bản nháp đã normalize và sửa trực tiếp.
 */
function updateSettings(mutator) {
  const run = saveChain.then(async () => {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    const base = normalizeSettings(stored[STORAGE_KEYS.SETTINGS]);
    const draft = JSON.parse(JSON.stringify(base));
    const outcome = mutator(draft);
    const next = normalizeSettings(outcome || draft);
    lastLocalWriteAt = Date.now();
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
    settings = next;
    return next;
  });
  saveChain = run.then(() => undefined, () => undefined);
  return run;
}

function updateDisplay(patch) {
  return updateSettings((draft) => {
    Object.assign(draft.display, patch);
  }).then((next) => {
    updatePositionOptionState();
    return next;
  }).catch((err) => {
    showBannerError(`Không lưu được cài đặt hiển thị: ${friendlyMessage(err)}`);
    return null;
  });
}

/* ============================== Giao tiếp với content script ============================== */

function markDisconnected(message) {
  contentReady = false;
  $('chkEnabled').disabled = true;
  $('chkEnabled').checked = false;
  $('btnStart').disabled = true;
  $('statusDot').className = 'dot dot-idle';
  $('statusText').textContent = 'Chưa kết nối với trang';
  $('progressWrap').hidden = true;
  $('progressText').textContent = '';
  $('progressBar').style.width = '0%';
  hideBanners();
  showBannerMessage(message);
}

async function sendToTab(message, { timeoutMs = 9000, silent = false } = {}) {
  if (typeof currentTabId !== 'number') return null;
  try {
    const resp = await withTimeout(chrome.tabs.sendMessage(currentTabId, message), timeoutMs);
    if (!resp) {
      if (!silent) showBannerError('Trang YouTube chưa phản hồi. Hãy tải lại trang (F5) rồi thử lại.');
      return null;
    }
    return resp;
  } catch (err) {
    const msg = String((err && err.message) || err || '');
    if (isConnectionError(msg)) {
      markDisconnected('Extension chưa chạy trên tab này. Hãy tải lại trang YouTube (F5) rồi mở lại popup.');
    } else if (msg === 'TIMEOUT_POPUP') {
      if (!silent) showBannerError('Trang YouTube không phản hồi. Hãy tải lại trang (F5) rồi thử lại.');
    } else if (!silent) {
      showBannerError(`Không gửi được yêu cầu: ${msg}`);
    }
    return null;
  }
}

async function restartIfEnabled() {
  if (!contentReady || !currentState || !currentState.enabled) return;
  const resp = await sendToTab({ type: 'YTCS_RESTART' }, { timeoutMs: 10000, silent: true });
  if ((!resp || !resp.ok) && contentReady) {
    showBannerError('Không khởi động lại được phiên dịch. Hãy tắt rồi bật lại công tắc dịch.');
  }
}

/* ============================== Hiển thị trạng thái ============================== */

function describeSource(state) {
  if (!state || !state.source) return '';
  if (state.source === 'stt') return 'Nghe & dịch audio (Gemini)';
  if (state.source === 'captions') {
    const kind = state.captionInfo && state.captionInfo.kind === 'asr' ? 'ASR' : 'thủ công';
    const lang = state.sourceLang ? `, ${state.sourceLang}` : '';
    let text = `Phụ đề YouTube (${kind}${lang})`;
    if (state.provider === 'gemini') text += ' • Gemini';
    else if (state.provider === 'gt') text += ' • Google Translate';
    else if (state.provider === 'source') text += ' • bản gốc';
    return text;
  }
  return '';
}

function setBusyStatus(text) {
  $('statusDot').className = 'dot dot-busy';
  $('statusText').textContent = text;
}

function applyState(state) {
  if (!state || typeof state !== 'object') return;
  contentReady = true;
  currentState = state;

  const enabled = Boolean(state.enabled);
  const supported = state.supported !== false;

  $('videoTitle').textContent = state.title || (supported ? 'Video YouTube' : 'Không tìm thấy video đang phát');
  $('videoTitle').title = state.title || '';

  const parts = [];
  if (state.channelName) parts.push(`Kênh: ${state.channelName}`);
  const srcLabel = describeSource(state);
  if (enabled && srcLabel) parts.push(srcLabel);
  $('videoChannel').textContent = parts.join(' • ');

  if (!supported) {
    $('statusDot').className = 'dot dot-idle';
    $('statusText').textContent = 'Hãy mở một video YouTube (watch, shorts…)';
    $('progressWrap').hidden = true;
    $('progressText').textContent = '';
    $('progressBar').style.width = '0%';
    $('chkEnabled').checked = false;
    $('chkEnabled').disabled = true;
    $('btnStart').disabled = true;
    $('btnStart').textContent = 'Dịch video này';
    hideBanners();
    updateScopeOptions();
    maybeReloadScopeDraft();
    return;
  }

  $('chkEnabled').disabled = false;
  $('chkEnabled').checked = enabled;
  $('btnStart').disabled = false;
  $('btnStart').textContent = enabled ? 'Khởi động lại video này' : 'Dịch video này';

  const info = PHASE_INFO[state.phase] || PHASE_INFO.idle;
  $('statusDot').className = `dot ${info.cls}`;
  let statusText = info.text;
  if (!enabled) statusText = 'Chưa bật dịch cho video này';
  else if (state.phase === 'ready' || state.phase === 'stt') statusText = state.message || info.text;
  $('statusText').textContent = statusText;
  $('statusText').title = state.message || '';

  const total = Number(state.totalCues) || 0;
  const done = Math.min(Number(state.translatedCount) || 0, total);
  if (enabled && total > 0) {
    $('progressWrap').hidden = false;
    $('progressText').textContent = `${done}/${total} câu`;
    $('progressBar').style.width = `${Math.round((done / total) * 100)}%`;
  } else {
    $('progressWrap').hidden = true;
    $('progressText').textContent = '';
    $('progressBar').style.width = '0%';
  }

  let fbText = enabled && state.fallbackReason
    ? (FALLBACK_TEXT[state.fallbackReason] || FALLBACK_TEXT.error)
    : '';
  if (enabled && state.fallbackReason === 'model') {
    fbText = `${FALLBACK_TEXT.model}. Mở Nâng cao → Model Gemini, xóa trống (hoặc nhập model hợp lệ) rồi bấm Lưu model.`;
  }
  showBanner('bannerFallback', fbText);

  const errText = enabled && state.error && state.error.message ? state.error.message : '';
  showBanner('bannerError', errText);

  const msgText = enabled && state.message && ['stt_consent', 'stt_starting', 'stt'].includes(state.phase)
    ? state.message
    : '';
  showBannerMessage(msgText);

  updateScopeOptions();
  maybeReloadScopeDraft();
}

function showNonYouTubeStatus(message) {
  contentReady = false;
  currentState = null;
  $('videoTitle').textContent = 'Không phải trang YouTube';
  $('videoTitle').title = '';
  $('videoChannel').textContent = '';
  $('statusDot').className = 'dot dot-idle';
  $('statusText').textContent = message || 'Chỉ hoạt động trên youtube.com';
  $('progressWrap').hidden = true;
  $('progressText').textContent = '';
  $('progressBar').style.width = '0%';
  $('chkEnabled').checked = false;
  $('chkEnabled').disabled = true;
  $('btnStart').disabled = true;
  hideBanners();
  updateScopeOptions();
  maybeReloadScopeDraft();
}

function setConnectingUI() {
  $('videoTitle').textContent = 'Đang kiểm tra tab…';
  $('videoChannel').textContent = '';
  $('statusDot').className = 'dot dot-busy';
  $('statusText').textContent = 'Đang kết nối với trang YouTube…';
  $('chkEnabled').disabled = true;
  $('btnStart').disabled = true;
  $('progressWrap').hidden = true;
  hideBanners();
}

async function connectToActiveTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    tabs = [];
  }
  const tab = tabs && tabs[0];
  if (!tab || typeof tab.id !== 'number') {
    showNonYouTubeStatus('Không xác định được tab hiện tại.');
    return;
  }
  currentTabId = tab.id;
  currentTabUrl = tab.url || tab.pendingUrl || '';

  let hostOk = false;
  try {
    const u = new URL(currentTabUrl);
    hostOk = /(^|\.)youtube\.com$/i.test(u.hostname);
  } catch { /* ignore */ }
  if (!hostOk) {
    isYouTubeTab = false;
    showNonYouTubeStatus('Chỉ hoạt động trên youtube.com');
    return;
  }

  isYouTubeTab = true;
  setConnectingUI();
  const resp = await sendToTab({ type: 'YTCS_GET_STATE' }, { timeoutMs: 15000, silent: true });
  if (resp && resp.state) {
    applyState(resp.state);
    if (!resp.ok) showBannerError((resp.error && resp.error.message) || 'Không đọc được trạng thái trang.');
    return;
  }
  markDisconnected('Không kết nối được với extension trên tab này. Hãy tải lại trang YouTube (F5) rồi mở lại popup.');
}

/* ============================== Điều khiển chính ============================== */

async function onToggleEnabled() {
  const want = $('chkEnabled').checked;
  const resp = await sendToTab({ type: 'YTCS_SET_ENABLED', enabled: want }, { timeoutMs: 10000, silent: true });
  if (!resp || !resp.ok) {
    $('chkEnabled').checked = !want;
    if (contentReady) {
      showBannerError(want ? 'Không bật được dịch trên tab này.' : 'Không tắt được dịch trên tab này.');
    }
    return;
  }
  showBannerError('');
  if (want) setBusyStatus('Đang chuẩn bị…');
}

async function onStartClick() {
  const resp = await sendToTab({ type: 'YTCS_START' }, { timeoutMs: 10000, silent: true });
  if (!resp || !resp.ok) {
    if (contentReady) showBannerError('Không bắt đầu được phiên dịch. Hãy tải lại trang YouTube rồi thử lại.');
    return;
  }
  showBannerError('');
  $('chkEnabled').checked = true;
  setBusyStatus('Đang chuẩn bị…');
}

async function onModeChange(value) {
  const mode = value === 'quality' ? 'quality' : 'fast';
  try {
    await updateSettings((draft) => { draft.mode = mode; });
    updateModeUI();
  } catch (err) {
    showBannerError(`Không lưu được chế độ dịch: ${friendlyMessage(err)}`);
    syncModeUI();
    return;
  }
  if (contentReady && currentState && currentState.enabled) void restartIfEnabled();
}

function updateModeUI() {
  const mode = settings.mode === 'quality' ? 'quality' : 'fast';
  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.checked = radio.value === mode;
  }
  const cfg = MODE_CONFIG[mode] || MODE_CONFIG.fast;
  $('modeBadge').textContent = cfg.label;
  $('modeBadge').title = mode === 'quality'
    ? 'Chế độ Chất lượng cao: phân tích bối cảnh, batch lớn hơn'
    : 'Chế độ Nhanh: batch nhỏ, ít token';
}

function syncModeUI() { updateModeUI(); }

/* ============================== API key & model ============================== */

function updateKeyStatus() {
  const hasKey = Boolean(settings.apiKey);
  const pill = $('keyStatus');
  pill.textContent = hasKey ? 'Đã có key' : 'Chưa có key';
  pill.className = `pill ${hasKey ? 'pill-ok' : 'pill-muted'}`;
}

async function saveApiKey() {
  const raw = $('inpApiKey').value.trim();
  const previousKey = settings.apiKey;
  try {
    await updateSettings((draft) => { draft.apiKey = raw; });
    $('inpApiKey').value = raw;
    updateKeyStatus();
    showNote('keySaved', raw ? 'Đã lưu key.' : 'Đã xóa key.');
  } catch (err) {
    showNote('keySaved', '');
    showBannerError(`Không lưu được API key: ${friendlyMessage(err)}`);
    return;
  }
  // Vừa thêm/đổi key khi đang lỗi hoặc đang phải fallback Google Translate → khởi động lại để thử Gemini ngay.
  if (raw && raw !== previousKey && contentReady && currentState && currentState.enabled &&
      (currentState.phase === 'error' || currentState.fallbackReason)) {
    void restartIfEnabled();
  }
}

function toggleKeyVisibility() {
  const input = $('inpApiKey');
  const btn = $('btnToggleKey');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Ẩn' : 'Hiện';
}

async function saveModel() {
  // Chuẩn hóa tên model: bỏ tiền tố "models/", map model cũ đã ngừng (vd gemini-2.5-flash) về mặc định.
  const model = normalizeModelName($('inpModel').value);
  const changed = model !== settings.model;
  try {
    if (changed) await updateSettings((draft) => { draft.model = model; });
    $('inpModel').value = settings.model || GEMINI_MODEL;
    showNote('advancedSaved', 'Đã lưu model.');
  } catch (err) {
    showNote('advancedSaved', '');
    showBannerError(`Không lưu được model: ${friendlyMessage(err)}`);
    return;
  }
  if (changed) void restartIfEnabled();
}

/* ============================== Hiển thị overlay ============================== */

function updatePositionOptionState() {
  const posSel = $('selPosition');
  const d = settings.display;
  const customOpt = posSel.querySelector('option[value="custom"]');
  const hasCustom = Boolean(d.customPos) || d.position === 'custom';
  if (customOpt) {
    customOpt.disabled = !hasCustom;
    customOpt.textContent = hasCustom ? 'Tùy chỉnh (đã kéo)' : 'Tùy chỉnh (kéo trên video)';
  }
}

function syncDisplayControls() {
  const d = settings.display;
  $('rngFontSize').value = String(d.fontSize);
  $('valFontSize').textContent = String(d.fontSize);
  $('rngBgOpacity').value = String(d.bgOpacity);
  $('valBgOpacity').textContent = String(Math.round(d.bgOpacity * 100));
  $('inpTextColor').value = d.textColor;
  $('inpBgColor').value = d.bgColor;
  updatePositionOptionState();
  $('selPosition').value = d.position;
  if ($('inpOffset') !== document.activeElement) $('inpOffset').value = String(d.offsetMs);
  $('chkBilingual').checked = Boolean(d.bilingual);
  $('chkOverlayVisible').checked = d.visible !== false;
  $('chkKeepYtCaptions').checked = Boolean(d.keepYoutubeCaptions);
}

function syncStaticForm() {
  $('inpApiKey').value = settings.apiKey;
  $('inpModel').value = settings.model;
  $('chkAutoResume').checked = Boolean(settings.autoResume);
  updateModeUI();
  updateKeyStatus();
  syncDisplayControls();
}

/* ============================== Glossary & prompt ============================== */

function currentChannelKey() {
  return String((currentState && currentState.channelKey) || '').trim();
}

function updateScopeOptions() {
  const key = currentChannelKey();
  const channelName = (currentState && currentState.channelName) || '';
  const channelOpt = $('selScope').querySelector('option[value="channel"]');
  if (channelOpt) {
    channelOpt.textContent = channelName ? `Kênh hiện tại — ${truncate(channelName, 26)}` : 'Kênh hiện tại';
    channelOpt.disabled = !key;
  }
  if (!key) {
    activeScope = 'global';
  } else if (!scopeUserChosen) {
    activeScope = 'channel';
  }
  if (activeScope === 'channel' && !key) activeScope = 'global';
  $('selScope').value = activeScope;
}

function maybeReloadScopeDraft() {
  updateScopeOptions();
  const key = activeScope === 'channel' ? currentChannelKey() : '';
  if (loadedScope === activeScope && loadedChannelKey === key) return;
  if (glossaryDirty || promptDirty) {
    // Không xóa bản nháp đang sửa và không để bản nháp bị lưu nhầm sang phạm vi khác.
    if (loadedScope) {
      activeScope = loadedScope;
      $('selScope').value = activeScope;
      scopeUserChosen = true;
    }
    return;
  }
  loadScopeDraft();
}

function loadScopeDraft() {
  const key = currentChannelKey();
  if (activeScope === 'channel' && !key) activeScope = 'global';
  $('selScope').value = activeScope;

  if (activeScope === 'channel' && key) {
    glossaryDraft = sanitizeGlossaryArray(settings.glossary.channels[key]).map((item) => ({ ...item }));
    promptDraft = typeof settings.prompt.channels[key] === 'string' ? settings.prompt.channels[key] : '';
  } else {
    glossaryDraft = sanitizeGlossaryArray(settings.glossary.global).map((item) => ({ ...item }));
    promptDraft = typeof settings.prompt.global === 'string' ? settings.prompt.global : '';
  }
  loadedScope = activeScope;
  loadedChannelKey = activeScope === 'channel' ? key : '';

  glossaryDirty = false;
  promptDirty = false;
  $('txtPrompt').value = promptDraft;
  renderGlossary();
}

function onRowEdited(item, rowEl) {
  if (item.auto) {
    delete item.auto;
    if (rowEl) {
      rowEl.classList.remove('is-auto');
      const note = rowEl.querySelector('.glossary-auto-note');
      if (note) note.remove();
    }
  }
  glossaryDirty = true;
  draftRevision += 1;
}

function renderGlossary() {
  const wrap = $('glossaryRows');
  if (!wrap) return;
  wrap.textContent = '';
  $('glossaryCount').textContent = `${glossaryDraft.length}/${MAX_GLOSSARY_PER_SCOPE}`;

  if (!glossaryDraft.length) {
    const empty = document.createElement('div');
    empty.className = 'glossary-empty';
    empty.textContent = 'Chưa có mục nào. Thêm thuật ngữ, tên riêng hoặc cách xưng hô để dịch nhất quán.';
    wrap.appendChild(empty);
  }

  glossaryDraft.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = `glossary-row${item.auto ? ' is-auto' : ''}`;

    const source = document.createElement('input');
    source.type = 'text';
    source.placeholder = 'Nguồn (vd: Elon Musk)';
    source.title = 'Từ/cụm từ gốc';
    source.value = item.source || '';
    source.addEventListener('input', () => {
      item.source = source.value;
      onRowEdited(item, row);
    });

    const target = document.createElement('input');
    target.type = 'text';
    target.placeholder = 'Bản dịch (vd: tỷ phú Musk)';
    target.title = 'Bản dịch cố định mong muốn';
    target.value = item.target || '';
    target.addEventListener('input', () => {
      item.target = target.value;
      onRowEdited(item, row);
    });

    const type = document.createElement('select');
    type.className = 'glossary-type';
    type.title = 'Loại mục';
    for (const [value, label] of GLOSSARY_TYPES) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      type.appendChild(opt);
    }
    type.value = ['name', 'term', 'xung_ho'].includes(item.type) ? item.type : 'term';
    type.addEventListener('change', () => {
      item.type = type.value;
      onRowEdited(item, row);
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-remove';
    remove.textContent = '×';
    remove.title = 'Xóa mục này';
    remove.setAttribute('aria-label', 'Xóa mục glossary');
    remove.addEventListener('click', () => {
      glossaryDraft.splice(index, 1);
      glossaryDirty = true;
      draftRevision += 1;
      renderGlossary();
    });

    row.append(source, target, type, remove);

    if (item.auto) {
      const note = document.createElement('div');
      note.className = 'glossary-auto-note';
      note.textContent = '↳ Tự học từ Gemini (sửa hoặc xóa để thành mục của bạn)';
      row.appendChild(note);
    }
    wrap.appendChild(row);
  });

  $('btnAddTerm').disabled = glossaryDraft.length >= MAX_GLOSSARY_PER_SCOPE;
}

function addGlossaryRow() {
  if (glossaryDraft.length >= MAX_GLOSSARY_PER_SCOPE) return;
  glossaryDraft.push({ source: '', target: '', type: 'term' });
  glossaryDirty = true;
  draftRevision += 1;
  renderGlossary();
  const rows = $('glossaryRows').querySelectorAll('.glossary-row');
  const last = rows[rows.length - 1];
  if (last) {
    const input = last.querySelector('input');
    if (input) input.focus();
  }
}

function onScopeChanged() {
  const wanted = $('selScope').value === 'channel' ? 'channel' : 'global';
  if (wanted === 'channel' && !currentChannelKey()) {
    $('selScope').value = loadedScope || 'global';
    return;
  }
  if (wanted === loadedScope) {
    activeScope = wanted;
    scopeUserChosen = true;
    return;
  }
  if ((glossaryDirty || promptDirty) && !window.confirm('Bạn có thay đổi glossary/prompt chưa lưu. Chuyển phạm vi sẽ bỏ thay đổi này?')) {
    $('selScope').value = loadedScope || 'global';
    activeScope = loadedScope || 'global';
    return;
  }
  scopeUserChosen = true;
  activeScope = wanted;
  loadScopeDraft();
}

async function saveScope({ noteText = 'Đã lưu glossary & prompt.' } = {}) {
  const scope = activeScope === 'channel' && currentChannelKey() ? 'channel' : 'global';
  const key = currentChannelKey();
  const rev = draftRevision;
  const rowsToSave = sanitizeGlossaryArray(glossaryDraft.map((item) => ({ ...item })));
  const promptToSave = truncate(String($('txtPrompt').value || '').trim(), 4000);

  try {
    await updateSettings((draft) => {
      if (scope === 'channel' && key) {
        if (rowsToSave.length) draft.glossary.channels[key] = rowsToSave;
        else delete draft.glossary.channels[key];
        if (promptToSave) draft.prompt.channels[key] = promptToSave;
        else delete draft.prompt.channels[key];
      } else {
        draft.glossary.global = rowsToSave;
        draft.prompt.global = promptToSave;
      }
    });
  } catch (err) {
    showNote('glossarySaved', '');
    showBannerError(`Không lưu được glossary: ${friendlyMessage(err)}`);
    return;
  }

  // Chỉ đồng bộ lại bản nháp nếu người dùng chưa gõ thêm / đổi phạm vi trong lúc lưu.
  if (activeScope === scope) {
    loadedScope = scope;
    loadedChannelKey = scope === 'channel' ? key : '';
    if (draftRevision === rev) {
      glossaryDirty = false;
      promptDirty = false;
      glossaryDraft = rowsToSave.map((item) => ({ ...item }));
      promptDraft = promptToSave;
      $('txtPrompt').value = promptToSave;
      renderGlossary();
    }
  }
  showNote('glossarySaved', noteText);
  if (contentReady && currentState && currentState.enabled) void restartIfEnabled();
}

/* ============================== Nâng cao ============================== */

async function clearVideoCache() {
  const videoId = (currentState && currentState.videoId) || getVideoIdFromUrl(currentTabUrl);
  if (!videoId) {
    showNote('advancedSaved', 'Không xác định được video hiện tại.');
    return;
  }
  try {
    const resp = await withTimeout(
      chrome.runtime.sendMessage({ type: 'YTCS_CLEAR_VIDEO_CACHE', videoId }),
      9000
    );
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error && resp.error.message) || 'Background không phản hồi');
    }
    showNote('advancedSaved', `Đã xóa cache video (${Number(resp.removed) || 0} mục).`);
    if (contentReady && currentState && currentState.enabled) void restartIfEnabled();
  } catch (err) {
    showNote('advancedSaved', '');
    showBannerError(`Không xóa được cache: ${friendlyMessage(err)}`);
  }
}

/* ============================== Sự kiện ============================== */

function bindEvents() {
  $('chkEnabled').addEventListener('change', () => { void onToggleEnabled(); });
  $('btnStart').addEventListener('click', () => { void onStartClick(); });
  $('chkAutoResume').addEventListener('change', () => {
    const value = $('chkAutoResume').checked;
    updateSettings((draft) => { draft.autoResume = value; }).catch((err) => {
      showBannerError(`Không lưu được tùy chọn: ${friendlyMessage(err)}`);
    });
  });

  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener('change', () => {
      if (radio.checked) void onModeChange(radio.value);
    });
  }

  $('btnSaveKey').addEventListener('click', () => { void saveApiKey(); });
  $('inpApiKey').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void saveApiKey(); }
  });
  $('btnToggleKey').addEventListener('click', toggleKeyVisibility);

  $('rngFontSize').addEventListener('input', () => {
    const value = Number($('rngFontSize').value);
    $('valFontSize').textContent = String(value);
    void updateDisplay({ fontSize: value });
  });
  $('rngBgOpacity').addEventListener('input', () => {
    const value = Number($('rngBgOpacity').value);
    $('valBgOpacity').textContent = String(Math.round(value * 100));
    void updateDisplay({ bgOpacity: value });
  });
  $('inpTextColor').addEventListener('change', () => {
    void updateDisplay({ textColor: $('inpTextColor').value });
  });
  $('inpBgColor').addEventListener('change', () => {
    void updateDisplay({ bgColor: $('inpBgColor').value });
  });
  $('selPosition').addEventListener('change', () => {
    const value = $('selPosition').value;
    if (value === 'custom' && !settings.display.customPos) {
      $('selPosition').value = settings.display.position === 'custom' ? 'bottom' : settings.display.position;
      return;
    }
    if (value === settings.display.position) return;
    void updateDisplay({ position: value });
  });
  $('inpOffset').addEventListener('change', () => {
    let value = Number($('inpOffset').value);
    if (!Number.isFinite(value)) value = 0;
    value = Math.min(5000, Math.max(-5000, Math.round(value)));
    $('inpOffset').value = String(value);
    if (value !== settings.display.offsetMs) void updateDisplay({ offsetMs: value });
  });
  $('chkBilingual').addEventListener('change', () => {
    void updateDisplay({ bilingual: $('chkBilingual').checked });
  });
  $('chkOverlayVisible').addEventListener('change', () => {
    void updateDisplay({ visible: $('chkOverlayVisible').checked });
  });
  $('chkKeepYtCaptions').addEventListener('change', () => {
    void updateDisplay({ keepYoutubeCaptions: $('chkKeepYtCaptions').checked });
  });

  $('selScope').addEventListener('change', onScopeChanged);
  $('btnAddTerm').addEventListener('click', addGlossaryRow);
  $('btnSaveGlossary').addEventListener('click', () => { void saveScope(); });
  $('txtPrompt').addEventListener('input', () => {
    promptDirty = true;
    draftRevision += 1;
  });
  $('btnResetPrompt').addEventListener('click', () => {
    $('txtPrompt').value = '';
    promptDirty = true;
    void saveScope({ noteText: 'Đã đặt lại prompt về mặc định.' });
  });

  $('btnSaveModel').addEventListener('click', () => { void saveModel(); });
  $('inpModel').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void saveModel(); }
  });
  $('btnClearCache').addEventListener('click', () => { void clearVideoCache(); });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!message || message.type !== 'YTCS_STATE_PUSH') return;
    if (!sender || !sender.tab || sender.tab.id !== currentTabId) return;
    if (message.state) applyState(message.state);
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STORAGE_KEYS.SETTINGS]) return;
    const next = normalizeSettings(changes[STORAGE_KEYS.SETTINGS].newValue);
    settings = next;
    if (Date.now() - lastLocalWriteAt < 400) return; // thay đổi do chính popup vừa ghi
    syncFromExternalSettings();
  });
}

function syncFromExternalSettings() {
  updateModeUI();
  $('chkAutoResume').checked = Boolean(settings.autoResume);
  if ($('inpApiKey') !== document.activeElement) $('inpApiKey').value = settings.apiKey;
  if ($('inpModel') !== document.activeElement) $('inpModel').value = settings.model;
  updateKeyStatus();
  syncDisplayControls();
  if (!glossaryDirty && !promptDirty) loadScopeDraft();
}

/* ============================== Khởi tạo ============================== */

async function init() {
  bindEvents();
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    settings = normalizeSettings(stored[STORAGE_KEYS.SETTINGS]);
  } catch (err) {
    settings = normalizeSettings(null);
    showBannerError(`Không đọc được cài đặt: ${friendlyMessage(err)}`);
  }
  syncStaticForm();
  updateScopeOptions();
  loadScopeDraft();
  await connectToActiveTab();
}

void init();
