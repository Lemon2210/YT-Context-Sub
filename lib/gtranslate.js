/**
 * Fallback dịch bằng endpoint miễn phí của Google Translate (không cần API key).
 * Endpoint: https://translate.googleapis.com/translate_a/single
 *
 * Tối ưu: gộp nhiều câu thành một request bằng cách nối bằng '\n'.
 * Nếu bản dịch trả về không giữ đúng số dòng, tự động dịch lại từng câu.
 */
import {
  AppError,
  GT_ENDPOINT,
  TARGET_LANG,
  fetchText,
  normalizeSpace,
  parseRetryAfterMs,
  throwIfAborted,
  withRetry
} from './utils.js';

const MAX_JOINED_CHARS = 600; // giữ URL GET gọn, tránh 414
const MAX_CUES_PER_GT_CHUNK = 8;

function normalizeSourceLang(lang) {
  const value = String(lang || '').trim();
  if (!value || /^(auto|und|unknown)$/i.test(value)) return 'auto';
  return value;
}

function parseGoogleResponse(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new AppError('Google Translate trả về dữ liệu không hợp lệ', { code: 'BAD_RESPONSE' });
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new AppError('Google Translate trả về cấu trúc lạ', { code: 'BAD_RESPONSE' });
  }
  const text = data[0]
    .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
    .join('');
  return text;
}

async function requestGoogle(text, sourceLang, signal) {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: normalizeSourceLang(sourceLang),
    tl: TARGET_LANG,
    dt: 't',
    q: text
  });
  const url = `${GT_ENDPOINT}?${params.toString()}`;

  return withRetry(async () => {
    throwIfAborted(signal);
    const res = await fetchText(url, {
      timeoutMs: 20000,
      signal,
      timeoutMessage: 'Google Translate không phản hồi kịp'
    });
    if (!res.ok) {
      const retryAfterMs = parseRetryAfterMs(res.headers);
      const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
      throw new AppError(
        res.status === 429
          ? 'Google Translate tạm giới hạn tần suất (429)'
          : `Google Translate lỗi (${res.status})`,
        { code: res.status === 429 ? 'GT_RATE_LIMIT' : 'GT_HTTP', status: res.status, retryable, retryAfterMs }
      );
    }
    const translated = normalizeSpace(parseGoogleResponse(res.body));
    if (!translated) throw new AppError('Google Translate trả về bản dịch rỗng', { code: 'BAD_RESPONSE' });
    return translated;
  }, { retries: 2, baseDelayMs: 700, maxDelayMs: 6000, signal });
}

function splitIntoChunks(texts) {
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const text of texts) {
    const nextChars = currentChars + text.length + 1;
    if (current.length && (current.length >= MAX_CUES_PER_GT_CHUNK || nextChars > MAX_JOINED_CHARS)) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(text);
    currentChars += text.length + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/**
 * Dịch danh sách câu bằng Google Translate.
 * @param {string[]} texts
 * @param {string} sourceLang
 * @param {AbortSignal} signal
 * @returns {Promise<string[]>} cùng thứ tự với texts
 */
export async function translateTextsWithGoogle(texts, sourceLang, signal) {
  const out = new Array(texts.length).fill('');
  const indexed = texts.map((text, index) => ({ text: normalizeSpace(text), index })).filter((item) => item.text);
  if (!indexed.length) return out;

  let cursor = 0;
  while (cursor < indexed.length) {
    throwIfAborted(signal);
    // Gom các câu liên tiếp thành chunk vừa giới hạn ký tự/số câu.
    const probe = splitIntoChunks(indexed.slice(cursor).map((item) => item.text))[0];
    const chunk = indexed.slice(cursor, cursor + probe.length);
    cursor += chunk.length;

    if (chunk.length === 1) {
      out[chunk[0].index] = await requestGoogle(chunk[0].text, sourceLang, signal);
      continue;
    }

    const joined = chunk.map((item) => item.text).join('\n');
    let lines = null;
    try {
      const joinedResult = await requestGoogle(joined, sourceLang, signal);
      const parts = joinedResult.split(/\r?\n/).map((line) => normalizeSpace(line));
      if (parts.length === chunk.length) lines = parts;
    } catch (err) {
      // Lỗi mạng/quota thật sự thì ném luôn; chỉ fallback từng câu khi lệch số dòng.
      if (err?.code !== 'BAD_RESPONSE') throw err;
    }

    if (lines) {
      chunk.forEach((item, i) => { out[item.index] = lines[i]; });
    } else {
      // Không ghép được chính xác → dịch từng câu để đảm bảo ánh xạ đúng.
      for (const item of chunk) {
        throwIfAborted(signal);
        out[item.index] = await requestGoogle(item.text, sourceLang, signal);
      }
    }
  }
  return out;
}

/**
 * Dịch batch phụ đề bằng Google Translate.
 * @param {{batch:Array<{id:string,text:string}>, sourceLang?:string}} payload
 * @param {{signal?:AbortSignal}} options
 * @returns {Promise<{translations:Array<{id:string,text:string}>}>}
 */
export async function translateBatchWithGoogle(payload, { signal } = {}) {
  const batch = Array.isArray(payload.batch) ? payload.batch : [];
  if (!batch.length) return { translations: [] };
  const results = await translateTextsWithGoogle(batch.map((item) => item.text), payload.sourceLang, signal);
  const translations = [];
  batch.forEach((item, index) => {
    const text = results[index];
    if (text) translations.push({ id: item.id, text });
  });
  return { translations };
}

/** Dịch một đoạn đơn (dùng cho test hoặc tiện ích khác). */
export async function translateSingleWithGoogle(text, sourceLang = 'auto', signal) {
  return requestGoogle(normalizeSpace(text), sourceLang, signal);
}
