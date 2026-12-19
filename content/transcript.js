/**
 * YT Context Sub — Transcript loader (classic content script).
 * Chia sẻ namespace globalThis.YTCS với content.js (content script không khai báo ES module
 * trực tiếp trong manifest MV3 được).
 *
 * Nguồn ưu tiên: caption có sẵn của YouTube (player response → timedtext, không cần API key).
 * Không tải video, không gọi dịch vụ ngoài.
 */
(function initTranscript(global) {
  'use strict';

  const YTCS = global.YTCS = global.YTCS || {};
  const MAX_CUES = 4000;

  function abortError(message) {
    const err = new Error(message || 'Đã hủy');
    err.name = 'AbortError';
    return err;
  }

  function isAbort(err) {
    return err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
  }

  function normalizeSpace(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            reject(new Error(lastError.message || 'Không gửi được tin nhắn tới background'));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Chọn track caption tốt nhất:
   * - Ưu tiên caption thủ công (không phải ASR).
   * - Ưu tiên ngôn ngữ gốc của video (defaultAudioLanguage); nếu không có thì track thủ công đầu tiên.
   * - Không có thủ công mới dùng ASR.
   */
  function chooseTrack(tracks, defaultAudioLanguage) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const valid = tracks.filter((track) => track && track.baseUrl);
    if (!valid.length) return null;

    const base = String(defaultAudioLanguage || '').toLowerCase().split('-')[0];
    const matchesBase = (track) => base && String(track.languageCode || '').toLowerCase().split('-')[0] === base;

    const manual = valid.filter((track) => track.kind !== 'asr');
    if (manual.length) {
      const manualOriginal = manual.find(matchesBase);
      if (manualOriginal) return manualOriginal;
      // Nếu không rõ ngôn ngữ gốc, tránh chọn bản dịch tiếng Việt sẵn có làm nguồn.
      const manualNonVi = manual.find((track) => !String(track.languageCode || '').toLowerCase().startsWith('vi'));
      return manualNonVi || manual[0];
    }

    const asr = valid.filter((track) => track.kind === 'asr');
    if (asr.length) {
      return asr.find(matchesBase) || asr[0];
    }
    return valid[0];
  }

  /** Tạo URL timedtext chuẩn json3: bỏ tlang, đặt fmt=json3. */
  function buildCaptionUrl(baseUrl, format) {
    const raw = String(baseUrl || '').trim();
    if (!raw) return '';
    const absolute = raw.startsWith('//') ? `https:${raw}` : raw;
    const url = new URL(absolute, 'https://www.youtube.com');
    url.searchParams.delete('tlang');
    if (format === 'xml') url.searchParams.delete('fmt');
    else url.searchParams.set('fmt', format || 'json3');
    return url.toString();
  }

  function makeCue(startMs, endMs, text, index) {
    return {
      id: `c${index}`,
      startMs: Math.max(0, Math.round(startMs)),
      endMs: Math.max(Math.round(startMs) + 120, Math.round(endMs)),
      text
    };
  }

  /** Parse timedtext JSON3 (events[].segs[].utf8). */
  function parseJson3(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [];
    }
    const events = Array.isArray(data && data.events) ? data.events : [];
    const cues = [];
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      const segs = Array.isArray(event.segs) ? event.segs : null;
      if (!segs || !segs.length) continue;
      const raw = segs.map((seg) => (seg && typeof seg.utf8 === 'string' ? seg.utf8 : '')).join('');
      const cleaned = normalizeSpace(raw).replace(/^\-?\s*>>\s*/, '');
      if (!cleaned) continue;

      const start = Number(event.tStartMs);
      if (!Number.isFinite(start) || start < 0) continue;
      let duration = Number(event.dDurationMs);
      if (!Number.isFinite(duration) || duration <= 0) duration = 1500;

      const prev = cues[cues.length - 1];
      // Event kiểu "append" (ASR đôi khi tách mảnh câu): gộp vào cue trước nếu sát nhau.
      if (event.aAppend === 1 && prev && Math.abs(start - prev.startMs) < 500) {
        if (!prev.text.includes(cleaned)) prev.text = normalizeSpace(`${prev.text} ${cleaned}`);
        prev.endMs = Math.max(prev.endMs, start + duration);
        continue;
      }

      if (prev && prev.text === cleaned && Math.abs(prev.startMs - start) < 1500) {
        prev.endMs = Math.max(prev.endMs, start + duration);
        continue;
      }

      cues.push(makeCue(start, start + duration, cleaned, cues.length));
      if (cues.length >= MAX_CUES) break;
    }
    return sanitizeCueSequence(cues);
  }

  /** Parse timedtext XML (srv1 <text start dur>, hoặc srv3 <p t d>). */
  function parseXmlCaptions(text) {
    let doc;
    try {
      doc = new DOMParser().parseFromString(text, 'text/xml');
    } catch {
      return [];
    }
    if (!doc || doc.getElementsByTagName('parsererror').length) return [];
    const cues = [];

    const textNodes = doc.getElementsByTagName('text');
    if (textNodes.length) {
      for (let i = 0; i < textNodes.length; i += 1) {
        const node = textNodes[i];
        const startSec = Number(node.getAttribute('start'));
        let durSec = Number(node.getAttribute('dur'));
        if (!Number.isFinite(startSec) || startSec < 0) continue;
        if (!Number.isFinite(durSec) || durSec <= 0) durSec = 1.5;
        const value = normalizeSpace(node.textContent || '');
        if (!value) continue;
        cues.push(makeCue(startSec * 1000, (startSec + durSec) * 1000, value, cues.length));
        if (cues.length >= MAX_CUES) break;
      }
      return sanitizeCueSequence(cues);
    }

    // srv3: <p t="ms" d="ms">…<s>word</s>…</p>
    const pNodes = doc.getElementsByTagName('p');
    for (let i = 0; i < pNodes.length; i += 1) {
      const node = pNodes[i];
      const start = Number(node.getAttribute('t'));
      let dur = Number(node.getAttribute('d'));
      if (!Number.isFinite(start) || start < 0) continue;
      if (!Number.isFinite(dur) || dur <= 0) dur = 1500;
      const value = normalizeSpace(node.textContent || '');
      if (!value) continue;
      cues.push(makeCue(start, start + dur, value, cues.length));
      if (cues.length >= MAX_CUES) break;
    }
    return sanitizeCueSequence(cues);
  }

  /** Sắp xếp, bỏ cue rỗng/trùng thời gian, đảm bảo start/end hợp lệ. */
  function sanitizeCueSequence(cues) {
    const sorted = cues
      .filter((cue) => cue && cue.text && Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs))
      .sort((a, b) => a.startMs - b.startMs);
    const out = [];
    for (const cue of sorted) {
      const previous = out[out.length - 1];
      if (previous && cue.startMs < previous.endMs) {
        // Caption YouTube đôi khi chồng nhau vài ms → cắt bớt để mỗi thời điểm có 1 cue.
        previous.endMs = Math.max(previous.startMs + 120, cue.startMs);
      }
      if (cue.endMs <= cue.startMs) cue.endMs = cue.startMs + 800;
      cue.id = `c${out.length}`;
      out.push(cue);
      if (out.length >= MAX_CUES) break;
    }
    return out;
  }

  function parseCaptionBody(body) {
    const text = String(body || '').trim();
    if (!text) return [];
    if (text.startsWith('{') || text.startsWith('[')) {
      const cues = parseJson3(text);
      if (cues.length) return cues;
    }
    return parseXmlCaptions(text);
  }

  function fetchDirect(url, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortError());
        return;
      }
      const controller = new AbortController();
      let settled = false;
      const onAbort = () => controller.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 25000);
      fetch(url, { method: 'GET', credentials: 'include', signal: controller.signal, cache: 'no-store' })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        })
        .then((body) => {
          if (!settled) { settled = true; resolve(body); }
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          reject(signal && signal.aborted ? abortError() : err);
        })
        .finally(() => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        });
    });
  }

  function formatTimedText(url, format) {
    try {
      return buildCaptionUrl(url, format);
    } catch {
      return '';
    }
  }

  /**
   * Tải một URL timedtext: thử background trước (host permission), nếu lỗi/rỗng thì thử fetch trực tiếp
   * từ content script (cùng origin youtube.com, có cookie).
   */
  async function fetchCaptionBody(url, signal) {
    if (signal && signal.aborted) throw abortError();
    let lastError = null;
    try {
      const response = await sendMessage({ type: 'YTCS_FETCH_TIMEDTEXT', url });
      if (signal && signal.aborted) throw abortError();
      if (response && response.ok && response.body) {
        return response.body;
      }
      lastError = new Error(response && response.error ? response.error.message : 'Background không tải được caption');
    } catch (err) {
      if (isAbort(err)) throw err;
      lastError = err;
    }

    if (signal && signal.aborted) throw abortError();
    try {
      const body = await fetchDirect(url, signal);
      if (body) return body;
      lastError = new Error('Caption rỗng');
    } catch (err) {
      if (isAbort(err)) throw err;
      lastError = err;
    }
    throw lastError || new Error('Không tải được caption');
  }

  /**
   * Lấy transcript caption cho player hiện tại.
   * @returns {Promise<{ok:boolean, cues?:Array, track?:object, languageCode?:string, kind?:string, source?:string, reason?:string, message?:string}>}
   */
  async function fetchTranscript(player, { signal } = {}) {
    if (!player) return { ok: false, reason: 'no_player', message: 'Không có thông tin player' };
    const track = chooseTrack(player.tracks, player.defaultAudioLanguage);
    if (!track) {
      return { ok: false, reason: 'no_captions', message: 'Video không có caption có sẵn', track: null };
    }

    const json3Url = formatTimedText(track.baseUrl, 'json3');
    const xmlUrl = formatTimedText(track.baseUrl, 'xml');
    const attempts = [];
    if (json3Url) attempts.push(json3Url);
    if (xmlUrl && xmlUrl !== json3Url) attempts.push(xmlUrl);

    let lastError = null;
    for (const url of attempts) {
      if (signal && signal.aborted) throw abortError();
      try {
        const body = await fetchCaptionBody(url, signal);
        const cues = parseCaptionBody(body);
        if (cues.length) {
          return {
            ok: true,
            cues,
            track,
            languageCode: track.languageCode || 'auto',
            kind: track.kind === 'asr' ? 'asr' : 'manual',
            source: 'captions'
          };
        }
        lastError = new Error('YouTube trả về caption rỗng');
      } catch (err) {
        if (isAbort(err) || (signal && signal.aborted)) throw abortError();
        lastError = err;
      }
    }

    return {
      ok: false,
      reason: 'caption_failed',
      message: lastError ? (lastError.message || 'Không tải được caption') : 'Không tải được caption',
      track
    };
  }

  /** Tìm cue đang phát tại thời điểm t (ms), binary search. */
  function findCueIndexAt(cues, timeMs) {
    if (!Array.isArray(cues) || !cues.length) return -1;
    let lo = 0;
    let hi = cues.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].startMs <= timeMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans >= 0 && timeMs < cues[ans].endMs) return ans;
    return -1;
  }

  /** Chỉ số cue đầu tiên có startMs >= timeMs (dùng khi đang ở khoảng lặng). */
  function findNextCueIndex(cues, timeMs) {
    if (!Array.isArray(cues) || !cues.length) return -1;
    let lo = 0;
    let hi = cues.length - 1;
    let ans = cues.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].startMs >= timeMs) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans < cues.length ? ans : -1;
  }

  YTCS.transcript = {
    MAX_CUES,
    chooseTrack,
    buildCaptionUrl,
    parseJson3,
    parseXmlCaptions,
    parseCaptionBody,
    fetchTranscript,
    findCueIndexAt,
    findNextCueIndex,
    sanitizeCueSequence,
    sendMessage
  };
})(globalThis);
