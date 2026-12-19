/**
 * Quản lý glossary & custom prompt theo phạm vi global / channel.
 * Mọi hàm nhận `settings` đã được normalizeSettings().
 */
import {
  DEFAULT_STYLE_PROMPT,
  MAX_GLOSSARY_PER_SCOPE,
  MAX_GLOSSARY_PROMPT_ITEMS,
  normalizeSpace,
  sanitizeGlossaryArray
} from './utils.js';

/** Khóa channel an toàn để dùng làm key object. */
export function normalizeChannelKey(channelKey) {
  const key = String(channelKey ?? '').trim().slice(0, 160);
  return key || '';
}

/** Prompt hiệu lực: prompt riêng của kênh → prompt global → mặc định. */
export function resolveStylePrompt(settings, channelKey) {
  const key = normalizeChannelKey(channelKey);
  const channelPrompt = key ? settings?.prompt?.channels?.[key] : '';
  if (typeof channelPrompt === 'string' && channelPrompt.trim()) return channelPrompt.trim();
  const globalPrompt = settings?.prompt?.global;
  if (typeof globalPrompt === 'string' && globalPrompt.trim()) return globalPrompt.trim();
  return DEFAULT_STYLE_PROMPT;
}

/**
 * Glossary hiệu lực để đưa vào prompt: ưu tiên mục của kênh, sau đó tới global.
 * Khử trùng theo source (không phân biệt hoa thường), giới hạn 50 mục để prompt gọn.
 */
export function resolveEffectiveGlossary(settings, channelKey) {
  const key = normalizeChannelKey(channelKey);
  const channelList = key ? sanitizeGlossaryArray(settings?.glossary?.channels?.[key]) : [];
  const globalList = sanitizeGlossaryArray(settings?.glossary?.global);
  const seen = new Set();
  const merged = [];

  for (const item of [...channelList, ...globalList]) {
    const dedupeKey = item.source.toLocaleLowerCase('vi');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    merged.push(item);
    if (merged.length >= MAX_GLOSSARY_PROMPT_ITEMS) break;
  }
  return merged;
}

/** Danh sách glossary đang sửa trong popup theo scope. */
export function getScopedGlossary(settings, scope, channelKey) {
  const key = normalizeChannelKey(channelKey);
  if (scope === 'channel' && key) {
    return sanitizeGlossaryArray(settings?.glossary?.channels?.[key]).map((item) => ({ ...item }));
  }
  return sanitizeGlossaryArray(settings?.glossary?.global).map((item) => ({ ...item }));
}

/**
 * Học các cặp thuật ngữ/cách xưng hô mới do Gemini trả về.
 * - Không ghi đè mục đã có (người dùng hoặc batch trước đã chốt).
 * - Có channelKey → lưu vào bucket của kênh; không có → lưu global.
 * - Trả về bản settings mới (không mutate đầu vào) và danh sách mục đã thêm.
 */
export function learnGlossary(settings, channelKey, learnedTerms) {
  const key = normalizeChannelKey(channelKey);
  const scope = key ? 'channel' : 'global';
  const current = key
    ? sanitizeGlossaryArray(settings?.glossary?.channels?.[key])
    : sanitizeGlossaryArray(settings?.glossary?.global);

  const seen = new Set(current.map((item) => item.source.toLocaleLowerCase('vi')));
  const next = current.map((item) => ({ ...item }));
  const added = [];

  if (Array.isArray(learnedTerms)) {
    for (const raw of learnedTerms) {
      if (next.length >= MAX_GLOSSARY_PER_SCOPE) break;
      if (!raw || typeof raw !== 'object') continue;
      const source = normalizeSpace(raw.source).slice(0, 120);
      const target = normalizeSpace(raw.target).slice(0, 120);
      if (!source || !target) continue;
      const dedupeKey = source.toLocaleLowerCase('vi');
      if (seen.has(dedupeKey)) continue;
      // Bỏ qua cặp "dịch y hệt" không phải tên riêng để tránh glossary rác.
      if (normalizeSpace(source).toLocaleLowerCase('vi') === normalizeSpace(target).toLocaleLowerCase('vi') && raw.type !== 'name') continue;
      const type = ['name', 'term', 'xung_ho'].includes(raw.type) ? raw.type : 'term';
      const entry = { source, target, type, auto: true };
      seen.add(dedupeKey);
      next.push(entry);
      added.push(entry);
    }
  }

  if (!added.length) return { settings, added: [] };

  const nextSettings = {
    ...settings,
    glossary: {
      global: settings.glossary.global.map((item) => ({ ...item })),
      channels: { ...settings.glossary.channels }
    }
  };
  if (key) nextSettings.glossary.channels[key] = next;
  else nextSettings.glossary.global = next;
  return { settings: nextSettings, added };
}

/**
 * Gộp glossary học được vào một object glossary (dùng khi chưa có settings đầy đủ).
 * Trả về object glossary mới + số mục thêm.
 */
export function addLearnedTermsToBucket(glossary, bucketKey, learnedTerms) {
  const base = {
    global: sanitizeGlossaryArray(glossary?.global),
    channels: { ...(glossary?.channels || {}) }
  };
  const result = learnGlossary({ glossary: base }, bucketKey, learnedTerms);
  return { glossary: result.settings.glossary, added: result.added };
}

/** Tạo text glossary gọn cho prompt: `source = target (type)`. */
export function formatGlossaryForPrompt(glossaryList) {
  if (!Array.isArray(glossaryList) || !glossaryList.length) return '(không có)';
  return glossaryList
    .map((item) => `- ${item.source} = ${item.target} [${item.type}]`)
    .join('\n');
}

/** Trả về glossary rỗng đúng cấu trúc. */
export function emptyGlossary() {
  return { global: [], channels: {} };
}
