const PRON_CACHE_KEY = 'leitura.pron.cache.v1';
const PRON_CACHE_MAX = 300;
const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NEGATIVE_URL_TTL_MS = 30 * 60 * 1000;
const WIKTIONARY_TIMEOUT_MS = 2600;
const FAST_AUDIO_TIMEOUT_MS = 1200;
const BRIDGE_MAX_CHARS = 180;
const DECODED_CACHE_MAX = 80;
const PREWARM_AUDIO_POOL_MAX = 24;

const SINGLE_WORD_RE = /^\p{L}[\p{L}'\u2019-]*\p{L}$/u;
const DOUBLE_PUNCT_RE = /--|['\u2019]{2}/;
const AUDIO_EXT_RE = /\.(?:ogg|oga|mp3|wav)$/i;

const EN_AUDIO_RULES = [
  { re: /^(?:File:)?En-us-/i, rank: 0 },
  { re: /^(?:File:)?LL-Q1860\s*\(eng\)/i, rank: 1 },
  { re: /^(?:File:)?En-uk-/i, rank: 2 },
  { re: /^(?:File:)?En-au-/i, rank: 3 },
];

const PT_AUDIO_RULES = [
  { re: /^(?:File:)?Pt-br-/i, rank: 0 },
  { re: /^(?:File:)?LL-Q5146\s*\(por\)/i, rank: 1 },
  { re: /^(?:File:)?Pt-pt-/i, rank: 2 },
];

let activeAudio = null;
let activeBufferSource = null;
let activePlayToken = 0;
let activeAbortResolve = null;
let sharedAudioCtx = null;

export function isDictionaryAudioPlaying() {
  return Boolean((activeAudio && !activeAudio.paused && !activeAudio.ended) || activeBufferSource);
}

// In-memory LRU caches for instant zero-lag dictionary pronunciation
const decodedBufferCache = new Map(); // wordKey -> { buffer, url, startOffset, duration }
const prewarmAudioPool = new Map();   // url -> HTMLAudioElement
const resolvedUrlCache = new Map();   // wordKey -> url
const negativeUrlCache = new Map();   // url -> ts
const inflightPrewarm = new Map();    // wordKey -> Promise<object|null>
let pronMemCache = null;

function getSharedAudioContext() {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    try { sharedAudioCtx = new Ctx(); } catch { return null; }
  }
  return sharedAudioCtx;
}

function touchLru(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function isNegativeUrl(url) {
  const ts = negativeUrlCache.get(url);
  if (!ts) return false;
  if (Date.now() - ts < NEGATIVE_URL_TTL_MS) return true;
  negativeUrlCache.delete(url);
  return false;
}

/**
 * Pure helper: computes start/end offsets in seconds that trim dead leading
 * and trailing silence below threshold (default ~-38 dBFS) while preserving
 * natural attack and release margins.
 */
export function computeTrimOffsets(samples, sampleRate, { threshold = 0.0125, leadKeepMs = 8, tailKeepMs = 45 } = {}) {
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 24000;
  const len = samples && typeof samples.length === 'number' ? samples.length : 0;
  if (len === 0) return { startOffset: 0, duration: 0, trimmedLeadMs: 0, trimmedTailMs: 0 };

  let first = -1;
  let last = -1;
  for (let i = 0; i < len; i += 1) {
    if (Math.abs(samples[i]) >= threshold) {
      first = i;
      break;
    }
  }
  if (first < 0) {
    return { startOffset: 0, duration: len / sr, trimmedLeadMs: 0, trimmedTailMs: 0 };
  }
  for (let i = len - 1; i >= first; i -= 1) {
    if (Math.abs(samples[i]) >= threshold) {
      last = i;
      break;
    }
  }
  const leadSamples = Math.round(sr * (Math.max(0, leadKeepMs) / 1000));
  const tailSamples = Math.round(sr * (Math.max(0, tailKeepMs) / 1000));
  const startIdx = Math.max(0, first - leadSamples);
  const endIdx = Math.min(len, last + tailSamples + 1);
  return {
    startOffset: startIdx / sr,
    duration: Math.max(0.02, (endIdx - startIdx) / sr),
    trimmedLeadMs: Math.round((startIdx / sr) * 1000),
    trimmedTailMs: Math.round(((len - endIdx) / sr) * 1000),
  };
}

function normalizeLangBase(lang = 'en') {
  const raw = String(lang || 'en').trim().toLowerCase();
  if (!raw) return 'en';
  const base = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : 'en';
}

function normalizeBridgeLang(lang = 'en') {
  const raw = String(lang || 'en').trim().replace(/_/g, '-');
  if (!raw) return 'en';
  const lower = raw.toLowerCase();
  if (lower === 'pt' || lower === 'pt-br') return 'pt-BR';
  if (lower === 'pt-pt') return 'pt-PT';
  if (lower === 'en' || lower === 'en-us') return 'en';
  if (lower === 'en-gb' || lower === 'en-uk') return 'en-GB';
  const parts = lower.split('-');
  if (parts.length >= 2 && /^[a-z]{2,3}$/.test(parts[0]) && /^[a-z]{2}$/.test(parts[1])) {
    return `${parts[0]}-${parts[1].toUpperCase()}`;
  }
  return normalizeLangBase(raw);
}

function isValidHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function isPlayableUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:audio/')
  );
}

function loadPronCache() {
  if (pronMemCache) return pronMemCache;
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(PRON_CACHE_KEY);
    if (!raw) {
      pronMemCache = {};
      return pronMemCache;
    }
    const parsed = JSON.parse(raw);
    pronMemCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return pronMemCache;
  } catch {
    pronMemCache = {};
    return pronMemCache;
  }
}

function savePronCache(cache) {
  pronMemCache = cache;
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = Object.entries(cache);
    if (entries.length > PRON_CACHE_MAX) {
      entries.sort((a, b) => (Number(a[1]?.ts) || 0) - (Number(b[1]?.ts) || 0));
      const trimmed = Object.fromEntries(entries.slice(-PRON_CACHE_MAX));
      pronMemCache = trimmed;
      localStorage.setItem(PRON_CACHE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(PRON_CACHE_KEY, JSON.stringify(cache));
  } catch {}
}

function getExtensionRank(title) {
  const lower = String(title || '').toLowerCase();
  if (lower.endsWith('.mp3')) return 0;
  if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 1;
  if (lower.endsWith('.wav')) return 2;
  return 9;
}

async function fetchJsonWithTimeout(url, timeoutMs = WIKTIONARY_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
    if (!res.ok) return null;
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function capBridgeText(text, maxChars = BRIDGE_MAX_CHARS) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars * 0.6)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

export function isSingleLookupWord(text) {
  const clean = String(text || '').trim();
  if (clean.length < 2 || clean.length > 32) return false;
  if (/\s/.test(clean)) return false;
  if (DOUBLE_PUNCT_RE.test(clean)) return false;
  return SINGLE_WORD_RE.test(clean);
}

export function buildDictionaryAudioCandidates(word, lang = 'en', existingUrl = '') {
  const out = [];
  const seen = new Set();

  const add = (url) => {
    const trimmed = String(url || '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (isValidHttpsUrl(existingUrl)) {
    add(existingUrl);
  }

  const langBase = normalizeLangBase(lang);
  if (langBase === 'en' && isSingleLookupWord(word)) {
    const clean = String(word || '').trim().toLowerCase().replace(/[^a-z-]/g, '');
    if (clean.length >= 2) {
      add(`https://ssl.gstatic.com/dictionary/static/sounds/oxford/${clean}--_us_1.mp3`);
      add(`https://ssl.gstatic.com/dictionary/static/sounds/20200429/${clean}--_us_1.mp3`);
      add(`https://ssl.gstatic.com/dictionary/static/sounds/oxford/${clean}--_gb_1.mp3`);
    }
  }

  return out;
}

export function selectBestWiktionaryAudioFile(fileTitles, lang = 'en') {
  if (!Array.isArray(fileTitles) || fileTitles.length === 0) return '';
  const langBase = normalizeLangBase(lang);
  const rules = langBase === 'en' ? EN_AUDIO_RULES : langBase === 'pt' ? PT_AUDIO_RULES : null;
  if (!rules) return '';

  let bestTitle = '';
  let bestRank = Infinity;
  let bestExtRank = Infinity;

  for (const raw of fileTitles) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !AUDIO_EXT_RE.test(trimmed)) continue;

    let matchedRank = Infinity;
    for (const rule of rules) {
      if (rule.re.test(trimmed)) {
        matchedRank = rule.rank;
        break;
      }
    }
    if (matchedRank === Infinity) continue;

    const extRank = getExtensionRank(trimmed);
    if (matchedRank < bestRank || (matchedRank === bestRank && extRank < bestExtRank)) {
      bestRank = matchedRank;
      bestExtRank = extRank;
      bestTitle = /^File:/i.test(trimmed) ? trimmed : `File:${trimmed}`;
    }
  }

  return bestTitle;
}

export async function fetchWiktionaryAudioUrl(word, lang = 'en') {
  const cleanWord = String(word || '').trim();
  if (!isSingleLookupWord(cleanWord)) return '';

  const langCode = normalizeLangBase(lang) === 'pt' ? 'pt' : 'en';
  const cacheKey = `${langCode}:${cleanWord.toLowerCase()}`;
  const cache = loadPronCache();
  const cached = cache[cacheKey];

  if (cached && typeof cached === 'object') {
    if (typeof cached.url === 'string' && cached.url.startsWith('https://')) {
      return cached.url;
    }
    if (cached.url === '' && Number.isFinite(cached.ts) && Date.now() - cached.ts < NEGATIVE_TTL_MS) {
      return '';
    }
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) return '';

  const host = langCode === 'pt' ? 'pt.wiktionary.org' : 'en.wiktionary.org';
  const queryWord = cleanWord.toLowerCase();

  try {
    const pagesUrl =
      `https://${host}/w/api.php?action=query&titles=${encodeURIComponent(queryWord)}` +
      `&prop=images&imlimit=25&format=json&origin=*`;
    const pagesData = await fetchJsonWithTimeout(pagesUrl, WIKTIONARY_TIMEOUT_MS);
    if (!pagesData) return '';

    const pages = Object.values(pagesData?.query?.pages || {});
    const titles = [];
    for (const page of pages) {
      if (Array.isArray(page?.images)) {
        for (const img of page.images) {
          if (typeof img?.title === 'string') titles.push(img.title);
        }
      }
    }

    const bestTitle = selectBestWiktionaryAudioFile(titles, langCode);
    if (!bestTitle) {
      cache[cacheKey] = { url: '', ts: Date.now() };
      savePronCache(cache);
      return '';
    }

    const infoUrl =
      `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(bestTitle)}` +
      `&prop=imageinfo&iiprop=url&format=json&origin=*`;
    const infoData = await fetchJsonWithTimeout(infoUrl, WIKTIONARY_TIMEOUT_MS);
    if (!infoData) return '';

    const infoPages = Object.values(infoData?.query?.pages || {});
    let audioUrl = '';
    for (const page of infoPages) {
      const candidate = page?.imageinfo?.[0]?.url;
      if (typeof candidate === 'string' && isValidHttpsUrl(candidate)) {
        audioUrl = candidate;
        break;
      }
    }

    cache[cacheKey] = { url: audioUrl, ts: Date.now() };
    savePronCache(cache);
    return audioUrl;
  } catch {
    return '';
  }
}

function cleanupAudioElement(audio) {
  if (!audio) return;
  audio.onloadedmetadata = null;
  audio.oncanplay = null;
  audio.onerror = null;
  audio.onended = null;
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {}
}

export function stopDictionaryAudio() {
  activePlayToken += 1;
  if (activeAbortResolve) {
    const resolve = activeAbortResolve;
    activeAbortResolve = null;
    resolve({ ok: false, aborted: true });
  }
  if (activeBufferSource) {
    const src = activeBufferSource;
    activeBufferSource = null;
    src.onended = null;
    try { src.stop(0); } catch {}
    try { src.disconnect(); } catch {}
  }
  if (activeAudio) {
    const prev = activeAudio;
    activeAudio = null;
    // Keep prewarmed elements reusable when paused instead of nuking src
    if (prev._leituraPooled) {
      prev.onended = null;
      prev.onerror = null;
      try {
        prev.pause();
        prev.currentTime = 0;
      } catch {}
    } else {
      cleanupAudioElement(prev);
    }
  }
}

function supportsCorsFetch(url) {
  if (!url) return false;
  if (url.startsWith('blob:') || url.startsWith('data:')) return true;
  try {
    const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
    const u = new URL(url, base);
    if (typeof location !== 'undefined' && u.origin === location.origin) return true;
    const host = u.hostname.toLowerCase();
    if (host === 'ssl.gstatic.com' || host === 'translate.googleapis.com') return false;
    return true;
  } catch {
    return false;
  }
}

async function tryDecodeUrl(url, timeoutMs = 1800) {
  if (!supportsCorsFetch(url)) return null;
  const ctx = getSharedAudioContext();
  if (!ctx || typeof fetch !== 'function' || isNegativeUrl(url)) return null;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, { mode: 'cors', signal: ctrl ? ctrl.signal : undefined });
    if (!res.ok) {
      if (res.status === 404 || res.status === 403) negativeUrlCache.set(url, Date.now());
      return null;
    }
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 64) return null;
    const audioBuf = await ctx.decodeAudioData(buf);
    const channelData = audioBuf.getChannelData(0);
    const trim = computeTrimOffsets(channelData, audioBuf.sampleRate);
    return {
      buffer: audioBuf,
      url,
      startOffset: trim.startOffset,
      duration: trim.duration,
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function prewarmHtmlAudio(url) {
  if (typeof Audio === 'undefined' || !isPlayableUrl(url) || isNegativeUrl(url)) return null;
  if (prewarmAudioPool.has(url)) {
    const existing = prewarmAudioPool.get(url);
    prewarmAudioPool.delete(url);
    prewarmAudioPool.set(url, existing);
    return existing;
  }
  const el = new Audio();
  el._leituraPooled = true;
  el.preload = 'auto';
  el.onerror = () => {
    negativeUrlCache.set(url, Date.now());
    prewarmAudioPool.delete(url);
  };
  el.src = url;
  try { el.load(); } catch {}
  touchLru(prewarmAudioPool, url, el, PREWARM_AUDIO_POOL_MAX);
  return el;
}

export function prewarmPronunciation(word, lang = 'en', existingUrl = '') {
  const clean = String(word || '').trim();
  if (!clean || typeof Audio === 'undefined') return Promise.resolve(null);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(null);
  const langBase = normalizeLangBase(lang);
  const wordKey = `${langBase}:${clean.toLowerCase()}`;
  if (decodedBufferCache.has(wordKey)) {
    const entry = decodedBufferCache.get(wordKey);
    touchLru(decodedBufferCache, wordKey, entry, DECODED_CACHE_MAX);
    return Promise.resolve(entry);
  }
  if (inflightPrewarm.has(wordKey)) return inflightPrewarm.get(wordKey);

  const p = (async () => {
    const candidates = isSingleLookupWord(clean)
      ? buildDictionaryAudioCandidates(clean, lang, existingUrl)
      : (existingUrl ? [existingUrl] : []);
    for (const url of candidates) {
      if (isNegativeUrl(url)) continue;
      if (!supportsCorsFetch(url)) {
        const el = prewarmHtmlAudio(url);
        if (el) {
          if (el.readyState >= 2) {
            resolvedUrlCache.set(wordKey, url);
          } else {
            el.addEventListener('canplay', () => {
              if (!isNegativeUrl(url)) resolvedUrlCache.set(wordKey, url);
            }, { once: true });
          }
          return { buffer: null, url, startOffset: 0, duration: 0 };
        }
        continue;
      }
      const decoded = await tryDecodeUrl(url, 1600);
      if (decoded) {
        touchLru(decodedBufferCache, wordKey, decoded, DECODED_CACHE_MAX);
        resolvedUrlCache.set(wordKey, url);
        return decoded;
      }
      if (!isNegativeUrl(url)) {
        const el = prewarmHtmlAudio(url);
        if (el) {
          el.addEventListener('canplay', () => {
            if (!isNegativeUrl(url)) resolvedUrlCache.set(wordKey, url);
          }, { once: true });
        }
        return { buffer: null, url, startOffset: 0, duration: 0 };
      }
    }
    if (isSingleLookupWord(clean)) {
      const wikiUrl = await fetchWiktionaryAudioUrl(clean, lang);
      if (wikiUrl && !isNegativeUrl(wikiUrl)) {
        if (supportsCorsFetch(wikiUrl)) {
          const decoded = await tryDecodeUrl(wikiUrl, 1600);
          if (decoded) {
            touchLru(decodedBufferCache, wordKey, decoded, DECODED_CACHE_MAX);
            resolvedUrlCache.set(wordKey, wikiUrl);
            return decoded;
          }
        }
        const el = prewarmHtmlAudio(wikiUrl);
        if (el) {
          el.addEventListener('canplay', () => {
            if (!isNegativeUrl(wikiUrl)) resolvedUrlCache.set(wordKey, wikiUrl);
          }, { once: true });
        }
        return { buffer: null, url: wikiUrl, startOffset: 0, duration: 0 };
      }
    }
    return null;
  })().finally(() => {
    inflightPrewarm.delete(wordKey);
  });

  inflightPrewarm.set(wordKey, p);
  return p;
}

function playDecodedEntry(entry, token, { onPlaying, onEnded }, overallStart) {
  const ctx = getSharedAudioContext();
  if (!ctx || !entry?.buffer || token !== activePlayToken) return false;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(1.0, now + 0.008);
    src.connect(gain);
    gain.connect(ctx.destination);
    activeBufferSource = src;
    src.onended = () => {
      if (activeBufferSource === src) activeBufferSource = null;
      try { src.disconnect(); gain.disconnect(); } catch {}
      if (token === activePlayToken && typeof onEnded === 'function') {
        onEnded({ url: entry.url, duration: entry.duration });
      }
    };
    const startOffset = Math.max(0, Math.min(entry.buffer.duration - 0.01, entry.startOffset || 0));
    const playDur = Math.max(0.02, Math.min(entry.buffer.duration - startOffset, entry.duration || (entry.buffer.duration - startOffset)));
    src.start(0, startOffset, playDur);
    const latencyMs = Math.round(performance.now() - overallStart);
    if (typeof onPlaying === 'function') {
      onPlaying({ url: entry.url, duration: playDur, latencyMs, source: 'cache-buffer' });
    }
    return true;
  } catch {
    return false;
  }
}

function trySingleAudioUrl(url, token, { timeoutMs, onPlaying, onEnded }, overallStart) {
  return new Promise((resolve) => {
    if (token !== activePlayToken || isNegativeUrl(url)) {
      resolve({ ok: false, aborted: token !== activePlayToken });
      return;
    }

    const pooled = prewarmAudioPool.get(url);
    const audio = pooled && pooled.paused ? pooled : new Audio();
    const isPooled = audio === pooled;
    if (!isPooled) audio.preload = 'auto';
    activeAudio = audio;

    let settled = false;
    let playStarted = false;

    const finalize = (result, keepActive = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeAbortResolve === onAbort) {
        activeAbortResolve = null;
      }
      audio.onloadedmetadata = null;
      audio.oncanplay = null;
      audio.onerror = null;
      if (!keepActive) {
        if (activeAudio === audio) activeAudio = null;
        if (isPooled) {
          try {
            audio.pause();
            audio.currentTime = 0;
          } catch {}
        } else {
          cleanupAudioElement(audio);
        }
      }
      resolve(result);
    };

    const onAbort = () => finalize({ ok: false, aborted: true }, false);
    activeAbortResolve = onAbort;

    const timer = setTimeout(() => {
      finalize({ ok: false, error: 'timeout' }, false);
    }, timeoutMs);

    const attemptPlay = () => {
      if (settled || playStarted) return;
      if (token !== activePlayToken) {
        finalize({ ok: false, aborted: true }, false);
        return;
      }
      playStarted = true;
      if (isPooled) {
        try { audio.currentTime = 0; } catch {}
      }
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;

      let playPromise;
      try {
        playPromise = audio.play();
      } catch (err) {
        const name = err?.name || 'PlayError';
        finalize({ ok: false, error: name }, false);
        return;
      }

      const handleSuccess = () => {
        if (settled || token !== activePlayToken) {
          finalize({ ok: false, aborted: true }, false);
          return;
        }
        const finalDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
        const latencyMs = Math.round(performance.now() - overallStart);
        audio.onended = () => {
          if (activeAudio === audio) activeAudio = null;
          if (!isPooled) cleanupAudioElement(audio);
          else {
            audio.onended = null;
            try { audio.currentTime = 0; } catch {}
          }
          if (typeof onEnded === 'function') {
            onEnded({ url, duration: finalDuration });
          }
        };
        if (typeof onPlaying === 'function') {
          onPlaying({ url, duration: finalDuration, latencyMs });
        }
        finalize({ ok: true, url, duration: finalDuration, latencyMs }, true);
      };

      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(handleSuccess).catch((err) => {
          const name = err?.name || 'PlayError';
          if (name === 'AbortError') {
            finalize({ ok: false, aborted: true }, false);
            return;
          }
          finalize({ ok: false, error: name }, false);
        });
      } else {
        handleSuccess();
      }
    };

    if (audio.readyState >= 2 && audio.currentSrc) {
      attemptPlay();
      return;
    }

    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        attemptPlay();
      }
    };

    audio.oncanplay = () => {
      attemptPlay();
    };

    audio.onerror = () => {
      negativeUrlCache.set(url, Date.now());
      if (isPooled) prewarmAudioPool.delete(url);
      const code = audio.error ? audio.error.code : 0;
      finalize({ ok: false, error: `media_error_${code}` }, false);
    };

    if (!isPooled || !audio.currentSrc) {
      audio.src = url;
      try { audio.load(); } catch {}
    }
  });
}

export async function playFirstWorkingAudio(urls, { timeoutMs = FAST_AUDIO_TIMEOUT_MS, onPlaying, onEnded } = {}) {
  stopDictionaryAudio();
  if (!Array.isArray(urls) || urls.length === 0 || typeof Audio === 'undefined') {
    return { ok: false };
  }

  const uniqueUrls = [];
  const seen = new Set();
  for (const raw of urls) {
    const trimmed = String(raw || '').trim();
    if (!isPlayableUrl(trimmed) || seen.has(trimmed) || isNegativeUrl(trimmed)) continue;
    seen.add(trimmed);
    uniqueUrls.push(trimmed);
  }
  if (uniqueUrls.length === 0) {
    return { ok: false };
  }

  const token = activePlayToken;
  const overallStart = performance.now();

  for (const url of uniqueUrls) {
    if (token !== activePlayToken) {
      return { ok: false, aborted: true };
    }
    const result = await trySingleAudioUrl(url, token, { timeoutMs, onPlaying, onEnded }, overallStart);
    if (result.ok) {
      return result;
    }
    if (result.aborted || result.error === 'NotAllowedError') {
      return { ok: false, aborted: Boolean(result.aborted) };
    }
  }

  return { ok: false };
}

export async function playCachedOrFetchPronunciation(word, lang = 'en', urls = [], opts = {}) {
  const clean = String(word || '').trim();
  const langBase = normalizeLangBase(lang);
  const wordKey = `${langBase}:${clean.toLowerCase()}`;
  const overallStart = performance.now();

  stopDictionaryAudio();
  const token = activePlayToken;

  const cached = decodedBufferCache.get(wordKey);
  if (cached?.buffer) {
    touchLru(decodedBufferCache, wordKey, cached, DECODED_CACHE_MAX);
    const ok = playDecodedEntry(cached, token, opts, overallStart);
    if (ok) {
      return { ok: true, url: cached.url, duration: cached.duration, cached: true };
    }
  }

  const knownUrl = resolvedUrlCache.get(wordKey);
  const prioritized = knownUrl && !isNegativeUrl(knownUrl)
    ? [knownUrl, ...urls.filter(u => u !== knownUrl)]
    : urls;

  const res = await playFirstWorkingAudio(prioritized, { timeoutMs: opts.timeoutMs ?? FAST_AUDIO_TIMEOUT_MS, ...opts });
  if (res.ok && res.url) {
    resolvedUrlCache.set(wordKey, res.url);
    // Decode in background so next tap trims leading silence and starts in <15ms
    void tryDecodeUrl(res.url, 2200).then(dec => {
      if (dec) touchLru(decodedBufferCache, wordKey, dec, DECODED_CACHE_MAX);
    });
  }
  return res;
}

/**
 * Builds a Google Translate TTS URL for short instant playback.
 * Verified playable in Chrome <audio> (HTTP 200 audio/mpeg) when the host
 * document sets <meta name="referrer" content="no-referrer"> (present in index.html).
 * Without no-referrer, Google returns HTTP 404.
 */
export function buildInstantBridgeUrl(text, lang = 'en') {
  const q = capBridgeText(text, BRIDGE_MAX_CHARS);
  if (!q) return '';
  const tl = normalizeBridgeLang(lang);
  return `https://translate.googleapis.com/translate_tts?ie=UTF-8&client=gtx&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(q)}`;
}
