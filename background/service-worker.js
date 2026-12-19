/**
 * MV3 Service Worker: điều phối player YouTube, caption, dịch Gemini/Google Translate,
 * cache, học glossary, STT bằng Gemini audio.
 *
 * - Hàng đợi FIFO toàn cục, tối đa 2 request nặng chạy đồng thời.
 * - Mỗi tab có thể hủy toàn bộ job (đang chờ + đang chạy) bằng YTCS_CANCEL_TAB.
 * - Không lưu API key ở bất kỳ đâu ngoài chrome.storage.local.
 */
import {
  AppError,  GEMINI_MODEL,
  MAX_AUDIO_BASE64_BYTES,
  STORAGE_KEYS,
  TARGET_LANG,
  createAbortError,
  extractFirstJsonObject,
  fetchText,
  hashString,
  isAbortError,
  makeErrorPayload,
  normalizeSettings,
  normalizeSpace,
  truncate,
  withRetry
} from '../lib/utils.js';
import {
  learnGlossary,
  normalizeChannelKey,
  resolveEffectiveGlossary,
  resolveStylePrompt
} from '../lib/glossary.js';
import { buildCacheKey, buildConfigSignature, cache } from '../lib/cache.js';
import {
  analyzeContextWithGemini,
  transcribeAudioWithGemini,
  translateBatchWithGemini
} from '../lib/gemini.js';
import { translateBatchWithGoogle } from '../lib/gtranslate.js';

/* ============================== Hàng đợi job ============================== */

const MAX_CONCURRENT_JOBS = 2;
const jobQueue = [];
const runningJobs = new Map();
let activeJobs = 0;
let jobSeq = 0;

function enqueueJob(tabKey, task) {
  return new Promise((resolve, reject) => {
    const job = {
      id: ++jobSeq,
      tabKey,
      task,
      resolve,
      reject,
      controller: new AbortController()
    };
    jobQueue.push(job);
    pumpQueue();
  });
}

function pumpQueue() {
  while (activeJobs < MAX_CONCURRENT_JOBS && jobQueue.length > 0) {
    const job = jobQueue.shift();
    activeJobs += 1;
    runningJobs.set(job.id, job);
    Promise.resolve()
      .then(() => job.task(job.controller.signal))
      .then((result) => job.resolve(result), (err) => job.reject(err))
      .finally(() => {
        runningJobs.delete(job.id);
        activeJobs -= 1;
        pumpQueue();
      });
  }
}

/** Hủy mọi job (queued + running) của một tab. */
function cancelTabJobs(tabKey) {
  for (let i = jobQueue.length - 1; i >= 0; i -= 1) {
    if (jobQueue[i].tabKey === tabKey) {
      const [job] = jobQueue.splice(i, 1);
      job.reject(createAbortError('Đã hủy yêu cầu đang chờ'));
    }
  }
  for (const job of runningJobs.values()) {
    if (job.tabKey === tabKey) job.controller.abort(createAbortError('Đã hủy yêu cầu'));
  }
}

function tabKeyFor(sender) {
  return typeof sender?.tab?.id === 'number' ? `tab:${sender.tab.id}` : 'extension';
}

/* ============================== Cài đặt & cooldown ============================== */

let settingsLock = Promise.resolve();

async function readSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return normalizeSettings(stored[STORAGE_KEYS.SETTINGS]);
}

/** Đọc-sửa-ghi cài đặt tuần tự để không đè mất thay đổi từ popup. */
function mutateSettings(mutator) {
  const run = settingsLock.then(async () => {
    const current = await readSettings();
    const outcome = mutator(current);
    if (!outcome || outcome.changed === false) return { settings: current, result: outcome?.result };
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: outcome.settings });
    return { settings: outcome.settings, result: outcome.result };
  });
  settingsLock = run.then(() => undefined, () => undefined);
  return run;
}

/** Cooldown Gemini trong bộ nhớ SW: key = hash(apiKey|model) → {until, reason}. */
const geminiCooldowns = new Map();
const profileSkipKeys = new Set();

function cooldownKey(apiKey, model) {
  return hashString(`${apiKey}|${model}`);
}

function getActiveCooldown(apiKey, model) {
  const key = cooldownKey(apiKey, model);
  const entry = geminiCooldowns.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    geminiCooldowns.delete(key);
    return null;
  }
  return entry;
}

function setGeminiCooldown(apiKey, model, reason, err) {
  const retryAfter = Number(err?.retryAfterMs) || 0;
  let ms = 0;
  if (reason === 'quota') ms = Math.min(120000, Math.max(retryAfter || 15000, 5000));
  else if (reason === 'auth') ms = Math.min(300000, Math.max(retryAfter || 180000, 30000));
  else if (reason === 'model') ms = Math.min(300000, Math.max(retryAfter || 300000, 30000));
  else if (reason === 'network') ms = Math.min(60000, Math.max(retryAfter || 10000, 3000));
  if (ms > 0) {
    geminiCooldowns.set(cooldownKey(apiKey, model), { until: Date.now() + ms, reason });
  }
}

function clearGeminiCooldown(apiKey, model) {
  geminiCooldowns.delete(cooldownKey(apiKey, model));
}

/** Phân loại lỗi Gemini thành lý do fallback hiển thị ở popup. */
function reasonForGeminiError(err) {
  if (err?.code === 'QUOTA') return 'quota';
  if (err?.code === 'AUTH') return 'auth';
  if (err?.code === 'MODEL_NOT_FOUND') return 'model';
  if (['NETWORK', 'SERVER', 'TIMEOUT', 'RATE_LIMIT'].includes(err?.code)) return 'network';
  return 'error';
}

function learnTermsToStorage(channelKey, terms) {
  let added = [];
  return mutateSettings((settings) => {
    const learned = learnGlossary(settings, channelKey, terms);
    added = learned.added;
    return { settings: learned.settings, changed: learned.added.length > 0 };
  }).then(() => added);
}

function resolveTranslationConfig(settings, channelKey) {
  const mode = settings.mode === 'quality' ? 'quality' : 'fast';
  const key = normalizeChannelKey(channelKey);
  const stylePrompt = resolveStylePrompt(settings, key);
  const glossary = resolveEffectiveGlossary(settings, key);
  const model = settings.model || GEMINI_MODEL;
  const signature = buildConfigSignature({ mode, model, glossary, prompt: stylePrompt });
  return { mode, channelKey: key, stylePrompt, glossary, model, signature };
}

function cacheKeyFor(settings, channelKey, videoId) {
  const cfg = resolveTranslationConfig(settings, channelKey);
  return buildCacheKey({ videoId, targetLang: TARGET_LANG, mode: cfg.mode, signature: cfg.signature });
}

/* ============================== Player YouTube ============================== */

/** Hàm này được inject vào MAIN world; phải tự chứa, không tham chiếu biến ngoài. */
function readPlayerFromMainWorld(desiredVideoId) {
  function extractName(name) {
    if (!name) return '';
    if (typeof name === 'string') return name;
    if (typeof name.simpleText === 'string') return name.simpleText;
    if (Array.isArray(name.runs)) return name.runs.map((run) => run?.text || '').join('');
    return '';
  }
  function reducePlayerResponse(pr) {
    if (!pr || typeof pr !== 'object') return null;
    const vd = pr.videoDetails || {};
    const mf = pr.microformat?.playerMicroformatRenderer || {};
    const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    const videoId = String(vd.videoId || '');
    if (!videoId && !tracks.length) return null;
    return {
      videoId,
      title: String(vd.title || ''),
      author: String(vd.author || ''),
      channelId: String(vd.channelId || ''),
      lengthSeconds: Number(vd.lengthSeconds) || 0,
      shortDescription: String(vd.shortDescription || ''),
      keywords: Array.isArray(vd.keywords) ? vd.keywords.slice(0, 20).map(String) : [],
      defaultAudioLanguage: String(vd.defaultAudioLanguage || ''),
      category: String(mf.category || ''),
      tracks: tracks.slice(0, 40).map((track) => ({
        baseUrl: String(track?.baseUrl || ''),
        languageCode: String(track?.languageCode || ''),
        kind: String(track?.kind || ''),
        name: extractName(track?.name),
        isTranslatable: Boolean(track?.isTranslatable),
        vssId: String(track?.vssId || '')
      })).filter((track) => track.baseUrl)
    };
  }
  try {
    const player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
    let response = null;
    if (player && typeof player.getPlayerResponse === 'function') {
      response = player.getPlayerResponse();
    }
    if (!response) response = window.ytInitialPlayerResponse || null;
    const reduced = reducePlayerResponse(response);
    if (!reduced) return null;
    if (desiredVideoId && reduced.videoId && reduced.videoId !== desiredVideoId) return null;
    return reduced;
  } catch (err) {
    return null;
  }
}

function normalizePlayerResponse(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const vd = raw.videoDetails || {};
  const mf = raw.microformat?.playerMicroformatRenderer || {};
  const rawTracks = raw.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const nameOf = (name) => {
    if (!name) return '';
    if (typeof name === 'string') return name;
    if (typeof name.simpleText === 'string') return name.simpleText;
    if (Array.isArray(name.runs)) return name.runs.map((run) => run?.text || '').join('');
    return '';
  };
  const player = {
    videoId: String(vd.videoId || ''),
    title: String(vd.title || ''),
    author: String(vd.author || ''),
    channelId: String(vd.channelId || ''),
    lengthSeconds: Number(vd.lengthSeconds) || 0,
    shortDescription: String(vd.shortDescription || ''),
    keywords: Array.isArray(vd.keywords) ? vd.keywords.slice(0, 20).map(String) : [],
    defaultAudioLanguage: String(vd.defaultAudioLanguage || ''),
    category: String(mf.category || ''),
    tracks: Array.isArray(rawTracks) ? rawTracks.slice(0, 40).map((track) => ({
      baseUrl: String(track?.baseUrl || ''),
      languageCode: String(track?.languageCode || ''),
      kind: String(track?.kind || ''),
      name: nameOf(track?.name),
      isTranslatable: Boolean(track?.isTranslatable),
      vssId: String(track?.vssId || '')
    })).filter((track) => track.baseUrl) : []
  };
  if (!player.videoId && !player.tracks.length) return null;
  return player;
}

function extractPlayerResponseFromHtml(html) {
  const marker = 'ytInitialPlayerResponse';
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const idx = html.indexOf(marker, searchFrom);
    if (idx < 0) return null;
    const brace = html.indexOf('{', idx + marker.length);
    if (brace < 0) return null;
    if (brace - idx < 500) {
      const jsonText = extractFirstJsonObject(html.slice(brace));
      if (jsonText) {
        try {
          const parsed = JSON.parse(jsonText);
          if (parsed?.videoDetails || parsed?.captions) return parsed;
        } catch { /* thử lần xuất hiện tiếp theo */ }
      }
    }
    searchFrom = idx + marker.length;
  }
  return null;
}

async function handleGetPlayer(message, sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== 'number') throw new AppError('Không xác định được tab YouTube hiện tại', { code: 'NO_TAB' });
  const wanted = typeof message.videoId === 'string' ? message.videoId.trim() : '';

  // Ưu tiên đọc trực tiếp từ player API trong MAIN world (không tốn request mạng).
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: readPlayerFromMainWorld,
      args: [wanted]
    });
    const player = normalizePlayerResponse(results?.[0]?.result);
    if (player && (!wanted || player.videoId === wanted)) {
      return { player, source: 'main_world' };
    }
  } catch (err) {
    console.warn('[YT Context Sub] Không đọc được player từ MAIN world:', err?.message || err);
  }

  // Fallback: tải HTML watch page và đọc ytInitialPlayerResponse.
  if (!wanted) throw new AppError('Không lấy được thông tin player của video', { code: 'NO_PLAYER' });
  const htmlRes = await withRetry(() => fetchText(`https://www.youtube.com/watch?v=${encodeURIComponent(wanted)}&hl=vi`, {
    timeoutMs: 10000,
    timeoutMessage: 'Tải trang watch YouTube quá lâu'
  }), { retries: 0, baseDelayMs: 700 });
  if (!htmlRes.ok) throw new AppError(`Không tải được trang watch (${htmlRes.status})`, { code: 'WATCH_HTTP', status: htmlRes.status });
  const parsed = extractPlayerResponseFromHtml(htmlRes.body);
  const player = normalizePlayerResponse(parsed);
  if (!player || player.videoId !== wanted) {
    throw new AppError('Không đọc được player response của video (YouTube có thể đã đổi cấu trúc)', { code: 'NO_PLAYER' });
  }
  return { player, source: 'watch_html' };
}

/* ============================== Timedtext ============================== */

function isAllowedTimedTextUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    const allowedHost = host === 'youtube.com' || host.endsWith('.youtube.com');
    return allowedHost && url.pathname.includes('/api/timedtext');
  } catch {
    return false;
  }
}

async function handleFetchTimedText(message) {
  const rawUrl = typeof message.url === 'string' ? message.url : '';
  if (!isAllowedTimedTextUrl(rawUrl)) {
    throw new AppError('URL timedtext không hợp lệ', { code: 'BAD_URL', status: 400 });
  }
  const url = new URL(rawUrl);
  url.searchParams.set('fmt', 'json3');
  const res = await fetchText(url.toString(), {
    timeoutMs: 25000,
    timeoutMessage: 'Tải caption YouTube quá lâu'
  });
  if (!res.ok) {
    throw new AppError(`YouTube timedtext trả về lỗi ${res.status}`, { code: 'CAPTION_HTTP', status: res.status });
  }
  if (res.body.length > 8 * 1024 * 1024) {
    throw new AppError('Phụ đề quá lớn để xử lý', { code: 'CAPTION_TOO_LARGE' });
  }
  return { body: res.body, status: res.status };
}

/* ============================== Dịch batch ============================== */

function sanitizeTranslateRequest(message) {
  const videoId = String(message?.videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(videoId)) {
    throw new AppError('videoId không hợp lệ', { code: 'BAD_REQUEST' });
  }
  const batch = (Array.isArray(message.batch) ? message.batch : [])
    .slice(0, 24)
    .map((item, idx) => ({
      id: String(item?.id ?? `c${idx}`).slice(0, 32),
      text: truncate(normalizeSpace(item?.text || ''), 1200)
    }))
    .filter((item) => item.text);
  if (!batch.length) throw new AppError('Batch rỗng', { code: 'BAD_REQUEST' });

  const previousContext = (Array.isArray(message.previousContext) ? message.previousContext : [])
    .slice(-6)
    .map((item) => ({
      text: truncate(normalizeSpace(item?.text || ''), 600),
      translation: item?.translation ? truncate(normalizeSpace(item.translation), 600) : ''
    }))
    .filter((item) => item.text);

  const sampleCues = (Array.isArray(message.sampleCues) ? message.sampleCues : [])
    .slice(0, 15)
    .map((text) => truncate(normalizeSpace(text || ''), 500))
    .filter(Boolean);

  const meta = message.videoMeta && typeof message.videoMeta === 'object' ? message.videoMeta : {};
  const videoMeta = {
    title: truncate(normalizeSpace(meta.title || ''), 200),
    author: truncate(normalizeSpace(meta.author || ''), 120),
    channelId: truncate(normalizeSpace(meta.channelId || ''), 80),
    category: truncate(normalizeSpace(meta.category || ''), 80),
    description: truncate(normalizeSpace(meta.description || ''), 1500),
    keywords: truncate(normalizeSpace(Array.isArray(meta.keywords) ? meta.keywords.join(', ') : (meta.keywords || '')), 500)
  };

  const rawLang = String(message.sourceLang || 'auto').trim();
  const sourceLang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(rawLang) ? rawLang : 'auto';

  return {
    videoId,
    channelKey: normalizeChannelKey(message.channelKey),
    sourceLang,
    batch,
    previousContext,
    sampleCues,
    videoMeta
  };
}

function profileIsUsable(profile) {
  return Boolean(profile && typeof profile === 'object' && (
    profile.genre || profile.summary || profile.relationships || profile.address_style ||
    profile.tone || (Array.isArray(profile.characters) && profile.characters.length) ||
    (Array.isArray(profile.key_terms) && profile.key_terms.length)
  ));
}

/** Thực thi một batch dịch: Gemini (kèm context/glossary) → fallback Google Translate. */
async function performTranslation(req, signal) {
  const settings = await readSettings();
  const cfg = resolveTranslationConfig(settings, req.channelKey);
  const cacheKey = buildCacheKey({
    videoId: req.videoId,
    targetLang: TARGET_LANG,
    mode: cfg.mode,
    signature: cfg.signature
  });
  const cacheMeta = {
    videoId: req.videoId,
    channelKey: cfg.channelKey,
    mode: cfg.mode,
    targetLang: TARGET_LANG
  };

  // Nguồn đã là tiếng Việt: không cần gọi API.
  if (req.sourceLang.toLowerCase().startsWith('vi')) {
    return {
      cacheKey,
      translations: req.batch.map((item) => ({ id: item.id, text: item.text })),
      learnedTerms: [],
      provider: 'source',
      fallbackReason: null
    };
  }

  const record = await cache.get(cacheKey);
  const existingCues = record?.cues || {};
  const cachedTranslations = [];
  const pending = [];
  for (const item of req.batch) {
    const hit = existingCues[item.id];
    if (Array.isArray(hit) && typeof hit[0] === 'string' && hit[0]) {
      cachedTranslations.push({ id: item.id, text: hit[0], engine: hit[1] === 'gt' ? 'gt' : 'gemini' });
    } else {
      pending.push(item);
    }
  }
  if (!pending.length) {
    return {
      cacheKey,
      translations: cachedTranslations,
      learnedTerms: [],
      provider: cachedTranslations.some((item) => item.engine === 'gt') ? 'gt' : 'gemini',
      fallbackReason: null,
      cached: true
    };
  }

  let profile = profileIsUsable(record?.profile) ? record.profile : null;
  let geminiReason = null;
  const apiKey = settings.apiKey.trim();

  if (!apiKey) {
    geminiReason = 'no_key';
  } else {
    const cooldown = getActiveCooldown(apiKey, cfg.model);
    if (cooldown) {
      geminiReason = cooldown.reason;
    } else {
      let newlyGeneratedProfile = false;

      // Chế độ Chất lượng cao: tạo context profile một lần cho mỗi cấu hình video.
      if (cfg.mode === 'quality' && !profile && !profileSkipKeys.has(cacheKey)) {
        try {
          profile = await analyzeContextWithGemini({
            title: req.videoMeta.title,
            author: req.videoMeta.author,
            category: req.videoMeta.category,
            keywords: req.videoMeta.keywords,
            description: req.videoMeta.description,
            sourceLang: req.sourceLang,
            sampleCues: req.sampleCues
          }, { apiKey, model: cfg.model, stylePrompt: cfg.stylePrompt, signal: signal });
          newlyGeneratedProfile = true;
          await cache.merge(cacheKey, cacheMeta, { profile });
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
          const reason = reasonForGeminiError(err);
          if (reason === 'quota' || reason === 'auth' || reason === 'model' || reason === 'network') {
            geminiReason = reason;
            setGeminiCooldown(apiKey, cfg.model, reason, err);
          } else {
            // Profile lỗi định dạng: vẫn dịch bình thường không kèm profile.
            profileSkipKeys.add(cacheKey);
            if (profileSkipKeys.size > 100) profileSkipKeys.clear();
            profile = null;
          }
        }
      }

      if (!geminiReason) {
        try {
          const prevContextWithCache = req.previousContext.map((item) => ({
            text: item.text,
            translation: item.translation || ''
          }));
          const result = await translateBatchWithGemini({
            batch: pending,
            previousContext: prevContextWithCache,
            sourceLang: req.sourceLang,
            contextProfile: profile,
            stylePrompt: cfg.stylePrompt,
            glossary: cfg.glossary
          }, { apiKey, model: cfg.model, signal: signal });

          clearGeminiCooldown(apiKey, cfg.model);

          // Vừa dịch vừa học glossary: key_terms từ profile mới + learned_terms của batch.
          const termsToLearn = [];
          if (newlyGeneratedProfile && Array.isArray(profile?.key_terms)) termsToLearn.push(...profile.key_terms);
          if (Array.isArray(result.learnedTerms)) termsToLearn.push(...result.learnedTerms);
          let added = [];
          if (termsToLearn.length) added = await learnTermsToStorage(cfg.channelKey, termsToLearn);

          await cache.merge(cacheKey, cacheMeta, {
            translations: result.translations.map((item) => ({ ...item, engine: 'gemini' }))
          });

          return {
            cacheKey,
            translations: [...cachedTranslations, ...result.translations],
            learnedTerms: added,
            provider: 'gemini',
            fallbackReason: null,
            profileCreated: newlyGeneratedProfile
          };
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
          geminiReason = reasonForGeminiError(err);
          setGeminiCooldown(apiKey, cfg.model, geminiReason, err);
        }
      }
    }
  }

  // Fallback Google Translate (miễn phí, không cần key).
  const fallbackReason = geminiReason || 'error';
  try {
    const gtResult = await translateBatchWithGoogle({
      batch: pending,
      sourceLang: req.sourceLang
    }, { signal: signal });
    if (!gtResult.translations.length) {
      throw new AppError('Google Translate không trả về bản dịch', { code: 'BAD_RESPONSE' });
    }
    await cache.merge(cacheKey, cacheMeta, {
      translations: gtResult.translations.map((item) => ({ ...item, engine: 'gt' }))
    });
    return {
      cacheKey,
      translations: [...cachedTranslations, ...gtResult.translations],
      learnedTerms: [],
      provider: 'gt',
      fallbackReason
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    const geminiLabel = fallbackReason === 'no_key'
      ? 'chưa có API key'
      : fallbackReason === 'quota'
        ? 'hết quota'
        : fallbackReason === 'auth'
          ? 'API key không hợp lệ'
          : fallbackReason === 'model'
            ? 'không tìm thấy model'
            : fallbackReason === 'network'
              ? 'lỗi kết nối'
              : 'gặp lỗi tạm thời';
    throw new AppError(
      `Không dịch được: Gemini ${geminiLabel}; Google Translate: ${err?.message || 'lỗi không rõ'}`,
      { code: err?.code || 'ALL_FAILED', status: err?.status || 0, retryAfterMs: err?.retryAfterMs || 0 }
    );
  }
}

async function handleTranslateBatch(message, sender) {
  const req = sanitizeTranslateRequest(message);
  return enqueueJob(tabKeyFor(sender), (jobSignal) => performTranslation(req, jobSignal));
}

/* ============================== Cache ============================== */

async function handleLoadCache(message) {
  const videoId = String(message?.videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(videoId)) {
    throw new AppError('videoId không hợp lệ', { code: 'BAD_REQUEST' });
  }
  const settings = await readSettings();
  const channelKey = normalizeChannelKey(message?.channelKey);
  const cfg = resolveTranslationConfig(settings, channelKey);
  const cacheKey = buildCacheKey({
    videoId,
    targetLang: TARGET_LANG,
    mode: cfg.mode,
    signature: cfg.signature
  });
  const record = await cache.get(cacheKey);
  if (!record) return { found: false, cacheKey, translations: [], profile: null };
  const translations = Object.entries(record.cues)
    .map(([id, value]) => (Array.isArray(value) && typeof value[0] === 'string'
      ? { id, text: value[0], engine: value[1] === 'gt' ? 'gt' : 'gemini' }
      : null))
    .filter((item) => item && item.text);
  return {
    found: translations.length > 0,
    cacheKey,
    translations,
    profile: record.profile && typeof record.profile === 'object' ? record.profile : null
  };
}

async function handleClearVideoCache(message) {
  const videoId = String(message?.videoId || '').trim();
  if (!videoId) throw new AppError('Thiếu videoId', { code: 'BAD_REQUEST' });
  const res = await cache.clearVideo(videoId);
  return { removed: res.removed };
}

/* ============================== STT (Gemini audio) ============================== */

async function handleTranscribeAudio(message, sender) {
  const audioBase64 = typeof message?.audioBase64 === 'string' ? message.audioBase64 : '';
  if (!audioBase64) throw new AppError('Thiếu dữ liệu âm thanh', { code: 'BAD_REQUEST' });
  if (audioBase64.length > MAX_AUDIO_BASE64_BYTES * 1.4) {
    throw new AppError('Đoạn âm thanh quá lớn để gửi Gemini', { code: 'AUDIO_TOO_LARGE' });
  }
  const mimeType = String(message?.mimeType || 'audio/webm').slice(0, 60);
  const durationSec = Math.max(0.5, Math.min(120, Number(message?.durationSec) || 45));

  return enqueueJob(tabKeyFor(sender), async (signal) => {
    const settings = await readSettings();
    const apiKey = settings.apiKey.trim();
    const model = settings.model || GEMINI_MODEL;
    if (!apiKey) {
      const err = new AppError('Cần nhập Gemini API key để nghe và dịch audio (không có fallback Google Translate cho âm thanh).', { code: 'NO_API_KEY' });
      err.fallbackReason = 'no_key';
      throw err;
    }
    const cooldown = getActiveCooldown(apiKey, model);
    if (cooldown) {
      const cooldownMessage = cooldown.reason === 'quota'
        ? 'Gemini đang tạm nghỉ vì hết quota. Vui lòng thử lại sau ít phút hoặc đổi API key.'
        : cooldown.reason === 'auth'
          ? 'Gemini API key không hợp lệ hoặc bị từ chối. Kiểm tra lại key trong popup.'
          : cooldown.reason === 'model'
            ? `Không tìm thấy model Gemini "${model}". Đổi model trong Nâng cao → Model Gemini (mặc định ${GEMINI_MODEL}) rồi thử lại.`
            : 'Gemini đang tạm nghỉ vì lỗi gần đây. Vui lòng thử lại sau ít phút hoặc đổi API key.';
      const cooldownCode = cooldown.reason === 'quota'
        ? 'QUOTA'
        : cooldown.reason === 'auth'
          ? 'AUTH'
          : cooldown.reason === 'model'
            ? 'MODEL_NOT_FOUND'
            : 'GEMINI_COOLDOWN';
      const err = new AppError(cooldownMessage, { code: cooldownCode });
      err.fallbackReason = cooldown.reason;
      throw err;
    }
    try {
      const result = await transcribeAudioWithGemini({
        audioBase64,
        mimeType,
        durationSec,
        offsetSec: Number(message?.offsetSec) || 0
      }, { apiKey, model, signal });
      clearGeminiCooldown(apiKey, model);
      return { cues: result.cues, provider: 'gemini', model };
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      const reason = reasonForGeminiError(err);
      setGeminiCooldown(apiKey, model, reason, err);
      err.fallbackReason = reason;
      throw err;
    }
  });
}

/* ============================== Router tin nhắn ============================== */

function handleCancelTab(message, sender) {
  cancelTabJobs(tabKeyFor(sender));
  return { cancelled: true };
}

const handlers = {
  YTCS_GET_PLAYER: handleGetPlayer,
  YTCS_FETCH_TIMEDTEXT: handleFetchTimedText,
  YTCS_TRANSLATE_BATCH: handleTranslateBatch,
  YTCS_LOAD_CACHE: handleLoadCache,
  YTCS_CANCEL_TAB: handleCancelTab,
  YTCS_TRANSCRIBE_AUDIO: handleTranscribeAudio,
  YTCS_CLEAR_VIDEO_CACHE: handleClearVideoCache,
  YTCS_STATE_PUSH: async () => ({ received: true }),
  YTCS_PING: async () => ({ pong: true, at: Date.now() })
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  const handler = handlers[message.type];
  if (!handler) return false; // YTCS_STATE_PUSH... không cần SW trả lời

  (async () => {
    try {
      const result = await handler(message, sender);
      sendResponse({ ok: true, ...(result && typeof result === 'object' ? result : {}) });
    } catch (err) {
      if (!isAbortError(err)) console.warn(`[YT Context Sub] ${message.type} lỗi:`, err?.message || err);
      const errorPayload = makeErrorPayload(err, 'Có lỗi không xác định');
      if (err?.fallbackReason) errorPayload.reason = err.fallbackReason;
      sendResponse({ ok: false, error: errorPayload });
    }
  })();
  return true; // giữ kênh phản hồi bất đồng bộ
});

/* ============================== Vòng đời SW ============================== */

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    if (!stored[STORAGE_KEYS.SETTINGS]) {
      await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: normalizeSettings(null) });
    }
  } catch (err) {
    console.warn('[YT Context Sub] Không khởi tạo được cài đặt mặc định:', err);
  }
});

// Đổi API key/model → xóa cooldown cũ để batch kế tiếp thử lại Gemini ngay.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEYS.SETTINGS]) return;
  const before = normalizeSettings(changes[STORAGE_KEYS.SETTINGS].oldValue);
  const after = normalizeSettings(changes[STORAGE_KEYS.SETTINGS].newValue);
  if (before.apiKey !== after.apiKey || before.model !== after.model) {
    geminiCooldowns.clear();
  }
});
