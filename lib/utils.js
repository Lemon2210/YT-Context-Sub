/**
 * Tiện ích dùng chung cho service worker, popup và lib.
 * Không import bất kỳ thứ gì từ DOM để module dùng được ở mọi context.
 */

export const TARGET_LANG = 'vi';
// Model mặc định: dòng Flash-Lite mới, rẻ/nhanh, được Google khuyến nghị cho project mới (12/2026).
// (gemini-2.5-flash đã deprecated và bị 404 với project mới.)
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const GT_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';

export const STORAGE_KEYS = {
  SETTINGS: 'ytcs_settings_v1',
  CACHE_INDEX: 'ytcs_cache_index_v1',
  CACHE_PREFIX: 'ytcs_cache_v1_'
};

export const CACHE_LIMITS = {
  MAX_VIDEOS: 20,
  MAX_TOTAL_BYTES: 4 * 1024 * 1024,
  MAX_CUES_PER_VIDEO: 4000
};

export const MAX_GLOSSARY_PROMPT_ITEMS = 50;
export const MAX_GLOSSARY_PER_SCOPE = 50;
export const MAX_AUDIO_BASE64_BYTES = 8 * 1024 * 1024;

/** Prompt phong cách mặc định, người dùng có thể ghi đè trong popup. */
export const DEFAULT_STYLE_PROMPT =
  'Dịch tự nhiên, giữ phong cách khẩu ngữ phù hợp bối cảnh video, ưu tiên xưng hô tự nhiên theo quan hệ nhân vật.';

export const DEFAULT_DISPLAY = {
  visible: true,
  fontSize: 22,
  textColor: '#ffffff',
  bgColor: '#000000',
  bgOpacity: 0.65,
  position: 'bottom', // 'bottom' | 'top' | 'custom'
  bilingual: true,
  offsetMs: 0,
  keepYoutubeCaptions: false,
  customPos: null // { xPct: 0..100, yPct: 0..100 } khi người dùng kéo overlay
};

export const DEFAULT_SETTINGS = {
  apiKey: '',
  model: GEMINI_MODEL,
  mode: 'fast', // 'fast' | 'quality'
  autoResume: false,
  display: { ...DEFAULT_DISPLAY },
  prompt: { global: '', channels: {} },
  glossary: { global: [], channels: {} }
};

export const MODE_CONFIG = {
  fast: {
    label: 'Nhanh',
    batchSize: 10,
    lookaheadBatches: 3,
    previousContextCount: 4,
    sampleCues: 0
  },
  quality: {
    label: 'Chất lượng cao',
    batchSize: 18,
    lookaheadBatches: 2,
    previousContextCount: 6,
    sampleCues: 12
  }
};

export const FALLBACK_TEXT = {
  quota: 'Đang dùng Google Translate (Gemini hết quota)',
  auth: 'Đang dùng Google Translate (Gemini từ chối API key hoặc quyền truy cập)',
  network: 'Đang dùng Google Translate (không kết nối được Gemini)',
  no_key: 'Chưa có API key Gemini — đang dùng Google Translate',
  cooldown: 'Đang dùng Google Translate (Gemini tạm nghỉ, sẽ tự thử lại)',
  model: 'Đang dùng Google Translate (không tìm thấy model Gemini khả dụng)',
  error: 'Đang dùng Google Translate (Gemini gặp lỗi tạm thời)'
};

/** Model cũ đã ngừng/không còn dùng được với project mới → tự chuyển về model mặc định. */
const LEGACY_GEMINI_MODELS = {
  'gemini-2.5-flash': GEMINI_MODEL,
  'gemini-2.5-flash-preview-09-2025': GEMINI_MODEL,
  'gemini-2.5-flash-preview-05-20': GEMINI_MODEL,
  'gemini-1.5-flash': GEMINI_MODEL,
  'gemini-1.5-flash-8b': GEMINI_MODEL,
  'gemini-1.5-flash-latest': GEMINI_MODEL,
  'gemini-1.5-pro': GEMINI_MODEL,
  'gemini-1.0-pro': GEMINI_MODEL,
  'gemini-pro': GEMINI_MODEL,
  'gemini-2.0-flash': GEMINI_MODEL,
  'gemini-2.0-flash-lite': GEMINI_MODEL,
  'gemini-2.0-flash-exp': GEMINI_MODEL
};

/** Chuẩn hóa tên model người dùng nhập (bỏ tiền tố models/, map model cũ đã chết về mặc định). */
export function normalizeModelName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/^models\//i, '').trim() : '';
  if (!name) return GEMINI_MODEL;
  return LEGACY_GEMINI_MODELS[name.toLowerCase()] || name;
}

/* ----------------------------- Lỗi & abort ----------------------------- */

export class AppError extends Error {
  constructor(message, { code = 'ERROR', retryable = false, status = 0, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class TimeoutError extends AppError {
  constructor(message = 'Yêu cầu quá thời gian chờ') {
    super(message, { code: 'TIMEOUT', retryable: true });
    this.name = 'TimeoutError';
  }
}

export class AbortError extends AppError {
  constructor(message = 'Tác vụ đã bị hủy') {
    super(message, { code: 'ABORTED', retryable: false });
    this.name = 'AbortError';
  }
}

export function createAbortError(message) {
  return new AbortError(message);
}

export function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 'ABORT_ERR');
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

/** Ngủ có thể hủy bằng AbortSignal. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/* ----------------------------- Fetch an toàn ----------------------------- */

function linkAbort(externalSignal, timeoutMs, timeoutMessage) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort(createAbortError());
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new TimeoutError(timeoutMessage));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };
}

/**
 * fetch + timeout + đọc body dạng text. Không dùng `credentials: include` để tránh
 * gửi cookie ngoài ý muốn; các URL timedtext của YouTube đã có chữ ký sẵn.
 * @returns {Promise<{status:number, ok:boolean, body:string, headers:Headers}>}
 */
export async function fetchText(url, {
  method = 'GET',
  headers,
  body,
  timeoutMs = 30000,
  signal,
  timeoutMessage = 'Máy chủ không phản hồi'
} = {}) {
  throwIfAborted(signal);
  const linked = linkAbort(signal, timeoutMs, timeoutMessage);
  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: linked.signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow'
    });
    const text = await response.text();
    return { status: response.status, ok: response.ok, body: text, headers: response.headers };
  } catch (err) {
    if (signal?.aborted) throw createAbortError();
    if (linked.didTimeout() || isAbortError(err)) {
      throw new TimeoutError(timeoutMessage);
    }
    throw new AppError(`Lỗi mạng: ${err?.message || 'không rõ'}`, { code: 'NETWORK', retryable: true });
  } finally {
    linked.cleanup();
  }
}

/** Retry với exponential backoff; không retry lỗi abort và lỗi không được đánh dấu retryable. */
export async function withRetry(task, {
  retries = 2,
  baseDelayMs = 500,
  maxDelayMs = 5000,
  signal,
  shouldRetry = (err) => err?.retryable === true
} = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    throwIfAborted(signal);
    try {
      return await task(attempt);
    } catch (err) {
      lastError = err;
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      if (attempt >= retries || !shouldRetry(err)) throw err;
      const retryAfter = Number(err?.retryAfterMs) || 0;
      const delay = Math.min(maxDelayMs, Math.max(retryAfter, baseDelayMs * (2 ** attempt))) + Math.floor(Math.random() * 200);
      await sleep(delay, signal);
    }
  }
  throw lastError;
}

/** Retry-after: đọc header dạng giây hoặc HTTP date, giới hạn trong [1s, 120s]. */
export function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  let ms = 0;
  if (Number.isFinite(seconds)) ms = seconds * 1000;
  else {
    const at = Date.parse(raw);
    if (Number.isFinite(at)) ms = at - Date.now();
  }
  if (ms <= 0) return 0;
  return Math.min(Math.max(ms, 1000), 120000);
}

/* ----------------------------- Chuỗi & hash ----------------------------- */

/** Hash 64-bit (cyrb53) ổn định, đủ ngắn để làm cache key. */
export function hashString(input, seed = 0) {
  const str = String(input ?? '');
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function normalizeSpace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function truncate(text, maxLen) {
  const str = String(text ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** "#rrggbb" + alpha → "rgba(r,g,b,a)". */
export function hexToRgba(hex, alpha = 1) {
  let clean = String(hex || '#000000').replace('#', '').trim();
  if (clean.length === 3) clean = clean.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) clean = '000000';
  const num = parseInt(clean, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${clamp(Number(alpha) || 0, 0, 1)})`;
}

/* ----------------------------- JSON từ model ----------------------------- */

/** Tìm object JSON cân bằng ngoặc đầu tiên, bỏ qua ngoặc nằm trong chuỗi. */
export function extractFirstJsonObject(text) {
  const str = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const start = str.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < str.length; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

export function parseJsonFromModel(text) {
  if (text && typeof text === 'object') return text;
  const candidate = extractFirstJsonObject(text);
  if (!candidate) throw new AppError('Phản hồi AI không chứa JSON hợp lệ', { code: 'BAD_RESPONSE' });
  try {
    return JSON.parse(candidate);
  } catch {
    // Một số model trả trailing comma hoặc control char; thử làm sạch nhẹ.
    try {
      const cleaned = candidate.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(cleaned);
    } catch {
      throw new AppError('Không đọc được JSON từ phản hồi AI', { code: 'BAD_RESPONSE' });
    }
  }
}

/* ----------------------------- Cài đặt ----------------------------- */

/** Gộp cài đặt đã lưu với mặc định, loại bỏ giá trị sai kiểu. */
export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const displayRaw = src.display && typeof src.display === 'object' ? src.display : {};

  const fontSize = Number(displayRaw.fontSize);
  const bgOpacity = Number(displayRaw.bgOpacity);
  const offsetMs = Number(displayRaw.offsetMs);
  const position = ['bottom', 'top', 'custom'].includes(displayRaw.position) ? displayRaw.position : 'bottom';
  let customPos = null;
  if (displayRaw.customPos && Number.isFinite(Number(displayRaw.customPos.xPct)) && Number.isFinite(Number(displayRaw.customPos.yPct))) {
    customPos = {
      xPct: clamp(Number(displayRaw.customPos.xPct), 2, 98),
      yPct: clamp(Number(displayRaw.customPos.yPct), 2, 98)
    };
  }

  return {
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : '',
    model: normalizeModelName(src.model),
    mode: src.mode === 'quality' ? 'quality' : 'fast',
    autoResume: Boolean(src.autoResume),
    display: {
      visible: displayRaw.visible !== false,
      fontSize: Number.isFinite(fontSize) ? clamp(fontSize, 14, 48) : DEFAULT_DISPLAY.fontSize,
      textColor: /^#[0-9a-fA-F]{6}$/.test(displayRaw.textColor || '') ? displayRaw.textColor : DEFAULT_DISPLAY.textColor,
      bgColor: /^#[0-9a-fA-F]{6}$/.test(displayRaw.bgColor || '') ? displayRaw.bgColor : DEFAULT_DISPLAY.bgColor,
      bgOpacity: Number.isFinite(bgOpacity) ? clamp(bgOpacity, 0, 0.95) : DEFAULT_DISPLAY.bgOpacity,
      position: position === 'custom' && !customPos ? 'bottom' : position,
      bilingual: displayRaw.bilingual !== false,
      offsetMs: Number.isFinite(offsetMs) ? clamp(Math.round(offsetMs), -5000, 5000) : 0,
      keepYoutubeCaptions: Boolean(displayRaw.keepYoutubeCaptions),
      customPos
    },
    prompt: {
      global: typeof src.prompt?.global === 'string' ? src.prompt.global : '',
      channels: sanitizeChannelTextMap(src.prompt?.channels)
    },
    glossary: {
      global: sanitizeGlossaryArray(src.glossary?.global),
      channels: sanitizeChannelGlossaryMap(src.glossary?.channels)
    }
  };
}

function sanitizeChannelTextMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [key, value] of Object.entries(map)) {
    if (typeof key === 'string' && key && typeof value === 'string' && value.trim()) {
      out[key] = truncate(value, 4000);
    }
  }
  return out;
}

function sanitizeChannelGlossaryMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [key, value] of Object.entries(map)) {
    if (typeof key !== 'string' || !key) continue;
    const list = sanitizeGlossaryArray(value);
    if (list.length) out[key] = list;
  }
  return out;
}

/** Chuẩn hóa danh sách glossary, khử trùng theo source (không phân biệt hoa thường). */
export function sanitizeGlossaryArray(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const source = normalizeSpace(item.source).slice(0, 120);
    const target = normalizeSpace(item.target).slice(0, 120);
    if (!source || !target) continue;
    const key = source.toLocaleLowerCase('vi');
    if (seen.has(key)) continue;
    seen.add(key);
    const type = ['name', 'term', 'xung_ho'].includes(item.type) ? item.type : 'term';
    const entry = { source, target, type };
    // `auto: true` = do extension tự học; không tính vào hash cache để glossary học thêm không làm phân mảnh cache.
    if (item.auto === true) entry.auto = true;
    out.push(entry);
    if (out.length >= MAX_GLOSSARY_PER_SCOPE) break;
  }
  return out;
}

export function makeErrorPayload(err, fallbackMessage = 'Có lỗi xảy ra') {
  if (!err) return { code: 'ERROR', message: fallbackMessage };
  return {
    code: err.code || 'ERROR',
    message: err.message || fallbackMessage,
    status: err.status || 0
  };
}
