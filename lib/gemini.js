/**
 * Wrapper Google Gemini API (Google AI Studio) qua REST v1beta.
 * Không hardcode API key; key do người dùng nhập và truyền vào từ service worker.
 */
import {
  AppError,
  GEMINI_API_BASE,
  GEMINI_MODEL,
  TARGET_LANG,
  fetchText,
  isAbortError,
  throwIfAborted,
  withRetry,
  parseJsonFromModel,
  parseRetryAfterMs,
  normalizeSpace,
  truncate
} from './utils.js';
import { formatGlossaryForPrompt } from './glossary.js';

function parseGeminiModelVersion(model) {
  const match = /^gemini-(\d+)(?:\.(\d+))?/i.exec(String(model || '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: match[2] === undefined ? 0 : Number(match[2]) };
}

/**
 * Dòng model mới (3.5 Flash-Lite, 3.6 Flash trở lên, Gemini 4, alias *-latest)
 * không còn nhận thinkingBudget: 0 (400 INVALID_ARGUMENT) và bỏ qua temperature.
 */
function usesNewGenerationRules(model) {
  const name = String(model || '').trim();
  if (!/^gemini-/i.test(name)) return false;
  const version = parseGeminiModelVersion(name);
  if (!version) return true; // alias kiểu gemini-flash-latest: chỉ gửi tham số an toàn
  return version.major >= 3;
}

export function buildGenerationConfig({ model, temperature = 0.25, maxOutputTokens = 4096, responseMimeType = 'application/json' }) {
  const name = String(model || '').trim();
  const config = { maxOutputTokens, responseMimeType };
  if (usesNewGenerationRules(name)) {
    // Gemini 3 trở lên: chỉ gửi tham số tối thiểu để tương thích (không gửi temperature
    // hay thinkingBudget vì các dòng này dùng thinkingLevel và mặc định đã đủ nhanh).
    return config;
  }
  config.temperature = temperature;
  // Gemini 2.5 Flash / Flash-Lite: tắt thinking để giảm latency/chi phí cho dịch phụ đề.
  const version = parseGeminiModelVersion(name);
  if (version && version.major === 2 && version.minor >= 5 && /flash/i.test(name) && !/pro/i.test(name)) {
    config.thinkingConfig = { thinkingBudget: 0 };
  }
  return config;
}

/** Gọi generateContent, retry cho lỗi mạng/5xx, ném AppError đã phân loại. */
async function callGemini({
  apiKey,
  model = GEMINI_MODEL,
  body,
  timeoutMs = 45000,
  signal,
  retries = 2
}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new AppError('Chưa có Gemini API key', { code: 'NO_API_KEY' });
  }
  const modelName = String(model || GEMINI_MODEL).replace(/^models\//, '').trim();
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent`;

  return withRetry(async () => {
    throwIfAborted(signal);
    const res = await fetchText(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim()
      },
      body: JSON.stringify(body),
      timeoutMs,
      signal,
      timeoutMessage: 'Gemini không phản hồi kịp'
    });

    if (!res.ok) {
      throw classifyGeminiHttpError(res);
    }

    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      throw new AppError('Gemini trả về dữ liệu không phải JSON', { code: 'BAD_RESPONSE' });
    }

    const blockReason = json?.promptFeedback?.blockReason;
    if (blockReason) {
      throw new AppError(`Gemini đã chặn nội dung (${blockReason})`, { code: 'BLOCKED' });
    }
    const candidate = json?.candidates?.[0];
    if (!candidate) {
      throw new AppError('Gemini không trả về kết quả', { code: 'EMPTY_RESPONSE' });
    }
    if (candidate.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
      throw new AppError(`Gemini dừng bởi lý do: ${candidate.finishReason}`, { code: 'BLOCKED' });
    }
    const text = (candidate.content?.parts || [])
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    if (!text) {
      throw new AppError('Gemini trả về nội dung rỗng', { code: 'EMPTY_RESPONSE' });
    }
    return { text, finishReason: candidate.finishReason || 'STOP', raw: json };
  }, { retries, baseDelayMs: 600, maxDelayMs: 5000, signal });
}

function classifyGeminiHttpError(res) {
  let payload = null;
  try { payload = JSON.parse(res.body); } catch { /* ignore */ }
  const apiMessage = payload?.error?.message || res.body || '';
  const statusText = payload?.error?.status || '';
  const retryAfterMs = parseRetryAfterMs(res.headers);
  const upper = `${statusText} ${apiMessage}`.toLowerCase();

  if (res.status === 429) {
    return new AppError('Gemini đã hết quota (429)', {
      code: 'QUOTA', status: 429, retryable: false, retryAfterMs
    });
  }
  if (res.status === 401 || /api_key_invalid|api key not valid|invalid api key|api key expired/.test(upper)) {
    return new AppError('Gemini API key không hợp lệ hoặc đã hết hạn', { code: 'AUTH', status: res.status });
  }
  if (res.status === 403) {
    if (/quota|billing|rate limit/.test(upper)) {
      return new AppError('Gemini hết quota hoặc hạn mức (403)', {
        code: 'QUOTA', status: 403, retryable: false, retryAfterMs
      });
    }
    return new AppError('Gemini từ chối API key hoặc quyền truy cập (403)', { code: 'AUTH', status: 403 });
  }
  if (res.status === 404) {
    const detail = truncate(String(apiMessage || '').trim(), 240);
    if (!detail) {
      // Một số đợt sự cố phía Google trả 404 rỗng cho mọi model → coi là lỗi tạm thời, retry rồi fallback.
      return new AppError('Gemini trả về 404 rỗng (có thể lỗi tạm thời phía Google)', {
        code: 'SERVER', status: 404, retryable: true
      });
    }
    return new AppError(`Không tìm thấy model Gemini đã chọn (404): ${detail}`, {
      code: 'MODEL_NOT_FOUND', status: 404
    });
  }
  if (res.status === 408 || res.status >= 500) {
    return new AppError(`Gemini tạm thời lỗi máy chủ (${res.status})`, {
      code: res.status >= 500 ? 'SERVER' : 'TIMEOUT', status: res.status, retryable: true
    });
  }
  if (res.status === 400) {
    return new AppError(`Yêu cầu Gemini không hợp lệ: ${truncate(apiMessage, 180)}`, { code: 'BAD_REQUEST', status: 400 });
  }
  return new AppError(`Lỗi Gemini (${res.status}): ${truncate(apiMessage, 180)}`, { code: 'HTTP', status: res.status });
}

/* ----------------------------- Dịch batch ----------------------------- */

function buildTranslationSystemPrompt({
  stylePrompt,
  glossary,
  contextProfile,
  previousContext,
  sourceLang
}) {
  const profileText = contextProfile && typeof contextProfile === 'object'
    ? JSON.stringify(contextProfile)
    : '(không có)';

  const prevLines = Array.isArray(previousContext) && previousContext.length
    ? previousContext.map((item, idx) => {
      const translated = item.translation ? ` → ${item.translation}` : '';
      return `${idx + 1}. ${item.text}${translated}`;
    }).join('\n')
    : '(không có)';

  return `Bạn là dịch giả phụ đề chuyên nghiệp, dịch sang tiếng Việt tự nhiên.

Nhiệm vụ: Dịch các câu phụ đề trong JSON người dùng gửi sang tiếng Việt, giữ nguyên id và không thêm timestamp.

PHONG CÁCH / YÊU CẦU CỦA NGƯỜI DÙNG:
${stylePrompt}

Quy tắc bắt buộc:
- Dịch sát nghĩa nhưng tự nhiên như phụ đề phim; giữ phong cách khẩu ngữ phù hợp bối cảnh (anime, phim, tin tức, tutorial, vlog...).
- Tự suy luận cách xưng hô (anh/em, ta/ngươi, tôi/bạn, mày/tao...) dựa trên CONTEXT PROFILE, PREVIOUS CONTEXT và quan hệ nhân vật; giữ nhất quán trong cả batch và với các câu trước.
- Tuân thủ tuyệt đối GLOSSARY nếu có; giữ nguyên tên riêng theo glossary.
- Không thêm giải thích, không bịa thêm nội dung, không bỏ sót câu. Mỗi câu đầu vào phải có đúng một câu đầu ra cùng id.
- Chỉ trả về JSON hợp lệ dạng:
  {"translations":[{"id":"...","text":"..."}],"learned_terms":[{"source":"...","target":"...","type":"name|term|xung_ho"}]}
- learned_terms chỉ gồm tối đa 5 mục mới, thật sự quan trọng (tên riêng, thuật ngữ, cách xưng hô đã chọn) trong batch này; không lặp lại mục đã có trong GLOSSARY; không có thì trả mảng rỗng.

NGÔN NGỮ NGUỒN: ${sourceLang || 'auto'}
NGÔN NGỮ ĐÍCH: Tiếng Việt (vi)

CONTEXT PROFILE:
${profileText}

GLOSSARY (source = target [type]):
${formatGlossaryForPrompt(glossary)}

PREVIOUS CONTEXT (nguồn → bản dịch nếu đã có):
${prevLines}`;
}

/**
 * Dịch một batch bằng Gemini.
 * @param {object} payload {batch, previousContext, sourceLang, contextProfile, stylePrompt, glossary}
 * @param {{apiKey:string, model:string, signal?:AbortSignal}} options
 * @returns {Promise<{translations:Array<{id:string,text:string}>, learnedTerms:Array<object>, finishReason:string}>}
 */
export async function translateBatchWithGemini(payload, { apiKey, model, signal }) {
  const batch = Array.isArray(payload.batch) ? payload.batch : [];
  if (!batch.length) return { translations: [], learnedTerms: [], finishReason: 'STOP' };

  const systemText = buildTranslationSystemPrompt({
    stylePrompt: payload.stylePrompt,
    glossary: payload.glossary,
    contextProfile: payload.contextProfile,
    previousContext: payload.previousContext,
    sourceLang: payload.sourceLang
  });

  const userText = `CÂU CẦN DỊCH (JSON):\n${JSON.stringify({ target_lang: TARGET_LANG, items: batch })}`;

  const { text, finishReason } = await callGemini({
    apiKey,
    model,
    signal,
    timeoutMs: 50000,
    body: {
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: buildGenerationConfig({
        model, temperature: 0.25, maxOutputTokens: 8192, responseMimeType: 'application/json'
      })
    }
  });

  let parsed;
  try {
    parsed = parseJsonFromModel(text);
  } catch {
    throw new AppError('Gemini trả về JSON không hợp lệ cho batch dịch', { code: 'BAD_RESPONSE' });
  }

  const requestedIds = new Set(batch.map((item) => item.id));
  const byId = new Map();
  const rawTranslations = Array.isArray(parsed.translations) ? parsed.translations : [];
  rawTranslations.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    let id = typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id) : '';
    if (!requestedIds.has(id)) {
      // Fallback: model đôi khi bỏ id nhưng giữ đúng thứ tự.
      const orderedId = batch[index]?.id;
      if (orderedId && rawTranslations.length === batch.length) id = orderedId;
    }
    const textValue = normalizeSpace(typeof item.text === 'string' ? item.text : item.translation);
    if (requestedIds.has(id) && textValue && !byId.has(id)) {
      byId.set(id, textValue);
    }
  });

  if (!byId.size) {
    throw new AppError('Gemini không trả về câu dịch hợp lệ nào', { code: 'BAD_RESPONSE' });
  }

  const translations = batch
    .filter((item) => byId.has(item.id))
    .map((item) => ({ id: item.id, text: byId.get(item.id) }));

  const learnedTerms = Array.isArray(parsed.learned_terms)
    ? parsed.learned_terms.slice(0, 8).map((term) => ({
      source: normalizeSpace(term?.source || '').slice(0, 120),
      target: normalizeSpace(term?.target || '').slice(0, 120),
      type: ['name', 'term', 'xung_ho'].includes(term?.type) ? term.type : 'term'
    })).filter((term) => term.source && term.target)
    : [];

  return { translations, learnedTerms, finishReason };
}

/* ----------------------------- Context profile ----------------------------- */

/**
 * Phân tích metadata + 10–15 câu mẫu để tạo context profile (chế độ Chất lượng cao).
 * @returns {Promise<object>} profile đã chuẩn hóa
 */
export async function analyzeContextWithGemini(meta, { apiKey, model, stylePrompt, signal }) {
  const systemText = `Bạn là chuyên gia phân tích phim/nội dung để chuẩn bị dịch phụ đề sang tiếng Việt.

Nhiệm vụ: Dựa trên metadata video và các câu transcript mẫu, xác định bối cảnh để dịch nhất quán:
- thể loại (genre), tóm tắt ngắn nội dung,
- nhân vật chính, vai trò, mối quan hệ giữa họ,
- phong cách xưng hô phù hợp (ví dụ anh/em, tôi/bạn, ta/ngươi, mày/tao...),
- giọng điệu, thuật ngữ/tên riêng quan trọng và cách dịch đề xuất.

Yêu cầu phong cách dịch của người dùng: ${stylePrompt}
Chỉ trả về JSON hợp lệ, không giải thích, đúng cấu trúc:
{"genre":"...","summary":"...","characters":[{"name":"...","role":"..."}],"relationships":"...","address_style":"...","tone":"...","key_terms":[{"source":"...","target":"...","type":"name|term|xung_ho"}]}`;

  const sampleLines = (meta.sampleCues || []).map((text, idx) => `${idx + 1}. ${text}`).join('\n');
  const userText = `METADATA:
- Tiêu đề: ${meta.title || '(không rõ)'}
- Kênh: ${meta.author || '(không rõ)'}
- Danh mục: ${meta.category || '(không rõ)'}
- Từ khóa: ${Array.isArray(meta.keywords) ? meta.keywords.slice(0, 12).join(', ') : (meta.keywords || '(không rõ)')}
- Mô tả ngắn: ${truncate(normalizeSpace(meta.description || ''), 700) || '(không có)'}
- Ngôn ngữ nguồn: ${meta.sourceLang || 'auto'}

TRANSCRIPT MẪU (10–15 câu đầu/câu tiêu biểu):
${sampleLines || '(không có)'}`;

  const { text } = await callGemini({
    apiKey,
    model,
    signal,
    timeoutMs: 40000,
    body: {
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: buildGenerationConfig({
        model, temperature: 0.3, maxOutputTokens: 2048, responseMimeType: 'application/json'
      })
    }
  });

  let parsed;
  try {
    parsed = parseJsonFromModel(text);
  } catch {
    throw new AppError('Gemini trả về context profile không hợp lệ', { code: 'BAD_RESPONSE' });
  }

  return normalizeProfile(parsed);
}

function normalizeProfile(raw) {
  const profile = raw && typeof raw === 'object' ? raw : {};
  const characters = Array.isArray(profile.characters)
    ? profile.characters.slice(0, 12).map((item) => {
      if (typeof item === 'string') return { name: truncate(normalizeSpace(item), 80), role: '' };
      return {
        name: truncate(normalizeSpace(item?.name || ''), 80),
        role: truncate(normalizeSpace(item?.role || ''), 160)
      };
    }).filter((item) => item.name)
    : [];
  const keyTerms = Array.isArray(profile.key_terms)
    ? profile.key_terms.slice(0, 20).map((item) => ({
      source: truncate(normalizeSpace(item?.source || ''), 120),
      target: truncate(normalizeSpace(item?.target || ''), 120),
      type: ['name', 'term', 'xung_ho'].includes(item?.type) ? item.type : 'term'
    })).filter((item) => item.source && item.target)
    : [];

  const addressStyle = typeof profile.address_style === 'string'
    ? profile.address_style
    : JSON.stringify(profile.address_style || '');

  return {
    genre: truncate(normalizeSpace(profile.genre || ''), 160),
    summary: truncate(normalizeSpace(profile.summary || ''), 600),
    characters,
    relationships: truncate(normalizeSpace(profile.relationships || ''), 600),
    address_style: truncate(normalizeSpace(addressStyle), 400),
    tone: truncate(normalizeSpace(profile.tone || ''), 200),
    key_terms: keyTerms
  };
}

/* ----------------------------- STT (Gemini audio) ----------------------------- */

/**
 * Chuyển audio clip thành phụ đề (đã dịch sang tiếng Việt kèm lời gốc nếu có).
 * @param {{audioBase64:string, mimeType:string, durationSec:number, offsetSec?:number}} audio
 * @returns {Promise<Array<{start:number,end:number,text:string,source:string}>>} mốc thời gian tính từ đầu clip (giây)
 */
export async function transcribeAudioWithGemini(audio, { apiKey, model, signal }) {
  if (!audio?.audioBase64) throw new AppError('Thiếu dữ liệu âm thanh', { code: 'BAD_REQUEST' });
  const duration = Math.max(1, Math.min(300, Number(audio.durationSec) || 60));
  const mime = String(audio.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';

  const systemText = `Bạn là công cụ tạo phụ đề chuyên nghiệp. Nghe đoạn âm thanh và tạo phụ đề tiếng Việt tự nhiên, đầy đủ, không bỏ sót ý.

Quy tắc:
- Chia thành các câu/phụ đề ngắn, mỗi câu dài khoảng 1.5–7 giây, không chồng thời gian lên nhau.
- start/end là giây tính từ ĐẦU đoạn âm thanh này (không phải mốc của cả video), nằm trong khoảng 0..${duration.toFixed(1)}.
- "text" là bản dịch tiếng Việt tự nhiên (nếu lời nói đã là tiếng Việt thì ghi đúng lời nói).
- "source" là lời nói nguyên văn nghe được (nếu là tiếng Việt thì giống "text").
- Không thêm chú thích, không bịa nội dung, chỉ trả về JSON hợp lệ:
  {"cues":[{"start":0.0,"end":3.2,"text":"...","source":"..."}]}
- Nếu đoạn audio chỉ có nhạc/im lặng, trả {"cues":[]}.`;

  const { text } = await callGemini({
    apiKey,
    model,
    signal,
    timeoutMs: 90000,
    retries: 1,
    body: {
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{
        role: 'user',
        parts: [
          { text: `Tạo phụ đề cho đoạn audio dài khoảng ${duration.toFixed(1)} giây.` },
          { inlineData: { mimeType: mime, data: audio.audioBase64 } }
        ]
      }],
      generationConfig: buildGenerationConfig({
        model, temperature: 0.2, maxOutputTokens: 8192, responseMimeType: 'application/json'
      })
    }
  });

  let parsed;
  try {
    parsed = parseJsonFromModel(text);
  } catch {
    throw new AppError('Gemini trả về phụ đề audio không hợp lệ', { code: 'BAD_RESPONSE' });
  }

  const cues = [];
  for (const item of Array.isArray(parsed.cues) ? parsed.cues : []) {
    let start = Number(item?.start);
    let end = Number(item?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    start = Math.max(0, Math.min(duration + 5, start));
    end = Math.max(0, Math.min(duration + 5, end));
    if (end - start < 0.2) end = start + 0.8;
    const vi = normalizeSpace(item?.text || '');
    const src = normalizeSpace(item?.source || '');
    if (!vi && !src) continue;
    cues.push({ start, end, text: vi || src, source: src || vi });
    if (cues.length >= 120) break;
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function isGeminiQuotaError(err) {
  return err?.code === 'QUOTA' || err?.status === 429;
}

export function isGeminiAuthError(err) {
  return err?.code === 'AUTH' || err?.status === 401 || err?.status === 403;
}
