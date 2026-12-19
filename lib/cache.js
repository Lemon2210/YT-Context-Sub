/**
 * Cache bản dịch trong chrome.storage.local.
 *
 * Khóa logic: videoId + targetLang + mode + hash(glossary, prompt, model).
 * Mỗi record lưu:
 *   cues: { [cueId]: [translatedText, 'gemini' | 'gt'] }
 *   profile: context profile (chế độ Chất lượng cao) hoặc null
 *
 * LRU: tối đa 20 video gần nhất và tổng dung lượng ước tính ≤ 4MB.
 * Mọi thao tác ghi được tuần tự hóa bằng promise lock để tránh race giữa 2 job.
 */
import {
  CACHE_LIMITS,
  STORAGE_KEYS,
  hashString,
  normalizeSpace,
  truncate
} from './utils.js';

const encoder = new TextEncoder();

function byteSize(value) {
  try {
    return encoder.encode(JSON.stringify(value)).length;
  } catch {
    return 0;
  }
}

function storageKeyFor(cacheKey) {
  return `${STORAGE_KEYS.CACHE_PREFIX}${hashString(cacheKey)}`;
}

function isValidRecord(record, expectedKey) {
  return Boolean(
    record && typeof record === 'object' &&
    record.version === 1 &&
    record.cacheKey === expectedKey &&
    record.cues && typeof record.cues === 'object' && !Array.isArray(record.cues)
  );
}

/**
 * Tạo chữ ký cấu hình dịch. Glossary được sort theo source để đổi thứ tự không tạo cache mới.
 * Chỉ tính các mục người dùng tự nhập/sửa (không có auto:true); mục extension tự học vẫn được
 * đưa vào prompt nhưng không làm đổi cache key giữa các batch.
 */
export function buildConfigSignature({ mode, model, glossary, prompt }) {
  const normalizedGlossary = (Array.isArray(glossary) ? glossary : [])
    .filter((item) => item && item.auto !== true)
    .map((item) => ({
      s: normalizeSpace(item.source).toLocaleLowerCase('vi'),
      t: normalizeSpace(item.target),
      k: item.type || 'term'
    }))
    .sort((a, b) => a.s.localeCompare(b.s));
  return hashString(JSON.stringify({
    mode: mode === 'quality' ? 'quality' : 'fast',
    model: String(model || ''),
    prompt: normalizeSpace(prompt),
    glossary: normalizedGlossary
  }));
}

/** Khóa cache theo đúng công thức: videoId + lang + mode + hash cấu hình. */
export function buildCacheKey({ videoId, targetLang, mode, signature }) {
  return `v1:${videoId}:${targetLang}:${mode === 'quality' ? 'quality' : 'fast'}:${signature}`;
}

class TranslationCache {
  constructor() {
    this._lock = Promise.resolve();
  }

  _withLock(task) {
    const run = this._lock.then(task, task);
    this._lock = run.then(() => undefined, () => undefined);
    return run;
  }

  async _readIndex() {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.CACHE_INDEX);
    const index = stored[STORAGE_KEYS.CACHE_INDEX];
    if (index && typeof index === 'object' && index.version === 1 && index.entries && typeof index.entries === 'object') {
      return index;
    }
    return { version: 1, entries: {}, totalBytes: 0 };
  }

  async _writeIndex(index) {
    index.totalBytes = Object.values(index.entries).reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
    await chrome.storage.local.set({ [STORAGE_KEYS.CACHE_INDEX]: index });
  }

  /** Đọc record cache; trả về null nếu không có. Cập nhật lastAccess cho LRU. */
  get(cacheKey) {
    return this._withLock(async () => {
      try {
        const index = await this._readIndex();
        const meta = index.entries[cacheKey];
        if (!meta) return null;
        const sk = meta.storageKey || storageKeyFor(cacheKey);
        const stored = await chrome.storage.local.get(sk);
        const record = stored[sk];
        if (!isValidRecord(record, cacheKey)) {
          delete index.entries[cacheKey];
          await this._writeIndex(index);
          if (stored[sk] !== undefined) await chrome.storage.local.remove(sk);
          return null;
        }
        meta.lastAccess = Date.now();
        await this._writeIndex(index);
        return {
          cacheKey,
          cues: { ...record.cues },
          profile: record.profile && typeof record.profile === 'object' ? record.profile : null
        };
      } catch (err) {
        console.warn('[YT Context Sub] Không đọc được cache:', err);
        return null;
      }
    });
  }

  /**
   * Gộp kết quả dịch mới (và/hoặc profile) vào record rồi ghi xuống storage.
   * @param {string} cacheKey
   * @param {{videoId:string, channelKey?:string, mode:string, targetLang:string}} metaInfo
   * @param {{translations?: Array<{id:string,text:string,engine:string}>, profile?: object|null}} patch
   */
  merge(cacheKey, metaInfo, patch = {}) {
    return this._withLock(async () => {
      try {
        const index = await this._readIndex();
        const existingMeta = index.entries[cacheKey];
        const sk = existingMeta?.storageKey || storageKeyFor(cacheKey);
        const stored = await chrome.storage.local.get(sk);
        let record = stored[sk];

        if (!isValidRecord(record, cacheKey)) {
          record = {
            version: 1,
            cacheKey,
            videoId: metaInfo.videoId,
            channelKey: metaInfo.channelKey || '',
            mode: metaInfo.mode,
            targetLang: metaInfo.targetLang,
            savedAt: Date.now(),
            cues: {},
            profile: null
          };
        }

        let changed = false;
        if (patch.profile && typeof patch.profile === 'object') {
          record.profile = patch.profile;
          changed = true;
        }
        if (Array.isArray(patch.translations)) {
          for (const item of patch.translations) {
            if (!item || typeof item.id !== 'string') continue;
            const text = normalizeSpace(item.text);
            if (!text) continue;
            const engine = item.engine === 'gt' ? 'gt' : 'gemini';
            record.cues[item.id] = [truncate(text, 2000), engine];
            changed = true;
          }
          // Giới hạn số cue mỗi video để record không phình vô hạn.
          const allIds = Object.keys(record.cues);
          if (allIds.length > CACHE_LIMITS.MAX_CUES_PER_VIDEO) {
            for (const id of allIds.slice(0, allIds.length - CACHE_LIMITS.MAX_CUES_PER_VIDEO)) {
              delete record.cues[id];
            }
          }
        }
        if (!changed && existingMeta) return { stored: true, size: existingMeta.size };

        record.savedAt = Date.now();
        const size = byteSize(record);
        const entry = {
          storageKey: sk,
          videoId: metaInfo.videoId,
          channelKey: metaInfo.channelKey || '',
          mode: metaInfo.mode,
          targetLang: metaInfo.targetLang,
          lastAccess: Date.now(),
          size,
          cueCount: Object.keys(record.cues).length
        };
        index.entries[cacheKey] = entry;

        // Loại bỏ record quá lớn: bỏ bớt cue cũ nhất (theo thứ tự chèn) đến khi vừa giới hạn.
        if (size > CACHE_LIMITS.MAX_TOTAL_BYTES) {
          const ids = Object.keys(record.cues);
          while (ids.length > 0 && byteSize(record) > CACHE_LIMITS.MAX_TOTAL_BYTES) {
            delete record.cues[ids.shift()];
          }
          entry.size = byteSize(record);
          entry.cueCount = Object.keys(record.cues).length;
        }

        // LRU eviction: bỏ record ít dùng nhất, không bỏ record hiện tại nếu có thể.
        const evict = () => {
          const candidates = Object.entries(index.entries)
            .filter(([key]) => key !== cacheKey || Object.keys(index.entries).length === 1)
            .sort((a, b) => (a[1].lastAccess || 0) - (b[1].lastAccess || 0));
          const victim = candidates[0];
          if (!victim) return false;
          delete index.entries[victim[0]];
          return victim[1].storageKey || storageKeyFor(victim[0]);
        };

        const toRemove = [];
        const countEntries = () => Object.keys(index.entries).length;
        const totalBytes = () => Object.values(index.entries).reduce((sum, e) => sum + (Number(e.size) || 0), 0);
        while ((countEntries() > CACHE_LIMITS.MAX_VIDEOS || totalBytes() > CACHE_LIMITS.MAX_TOTAL_BYTES) && countEntries() > 1) {
          const victimKey = evict();
          if (!victimKey) break;
          toRemove.push(victimKey);
        }

        try {
          await chrome.storage.local.set({ [sk]: record });
        } catch (err) {
          // Hết quota storage: xóa bớt cache cũ rồi thử lại một lần.
          console.warn('[YT Context Sub] Ghi cache thất bại, đang dọn cache cũ:', err);
          for (const [key, item] of Object.entries(index.entries)) {
            if (key !== cacheKey) {
              toRemove.push(item.storageKey || storageKeyFor(key));
              delete index.entries[key];
            }
          }
          await chrome.storage.local.remove([...new Set(toRemove)]);
          toRemove.length = 0;
          await chrome.storage.local.set({ [sk]: record });
        }

        if (toRemove.length) await chrome.storage.local.remove([...new Set(toRemove)]);
        await this._writeIndex(index);
        return { stored: true, size: entry.size };
      } catch (err) {
        console.warn('[YT Context Sub] Không ghi được cache:', err);
        return { stored: false, error: err?.message || 'cache write failed' };
      }
    });
  }

  /** Xóa toàn bộ cache thuộc một video (mọi cấu hình/ngôn ngữ). */
  clearVideo(videoId) {
    return this._withLock(async () => {
      const index = await this._readIndex();
      const removeKeys = [];
      let removed = 0;
      for (const [key, meta] of Object.entries(index.entries)) {
        if (meta.videoId === videoId) {
          removeKeys.push(meta.storageKey || storageKeyFor(key));
          delete index.entries[key];
          removed += 1;
        }
      }
      if (removeKeys.length) await chrome.storage.local.remove([...new Set(removeKeys)]);
      if (removed) await this._writeIndex(index);
      return { removed };
    });
  }

  /** Xóa toàn bộ cache (dùng khi người dùng muốn giải phóng dung lượng). */
  clearAll() {
    return this._withLock(async () => {
      const index = await this._readIndex();
      const removeKeys = Object.values(index.entries).map((meta) => meta.storageKey || storageKeyFor(meta.cacheKey));
      if (removeKeys.length) await chrome.storage.local.remove([...new Set(removeKeys)]);
      await chrome.storage.local.remove(STORAGE_KEYS.CACHE_INDEX);
      return { removed: removeKeys.length };
    });
  }
}

export const cache = new TranslationCache();
