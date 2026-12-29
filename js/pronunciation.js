const PRON_CACHE_KEY = 'leitura.pron.cache.v1';
const PRON_CACHE_MAX = 300;
const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WIKTIONARY_TIMEOUT_MS = 3500;
const BRIDGE_MAX_CHARS = 180;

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
let activePlayToken = 0;
let activeAbortResolve = null;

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
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(PRON_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function savePronCache(cache) {
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = Object.entries(cache);
    if (entries.length > PRON_CACHE_MAX) {
      entries.sort((a, b) => (Number(a[1]?.ts) || 0) - (Number(b[1]?.ts) || 0));
      const trimmed = Object.fromEntries(entries.slice(-PRON_CACHE_MAX));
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
  if (activeAudio) {
    const prev = activeAudio;
    activeAudio = null;
    cleanupAudioElement(prev);
  }
}

function trySingleAudioUrl(url, token, { timeoutMs, onPlaying, onEnded }, overallStart) {
  return new Promise((resolve) => {
    if (token !== activePlayToken) {
      resolve({ ok: false, aborted: true });
      return;
    }

    const audio = new Audio();
    audio.preload = 'auto';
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
        cleanupAudioElement(audio);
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
          if (activeAudio === audio) {
            activeAudio = null;
          }
          cleanupAudioElement(audio);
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

    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        attemptPlay();
      }
    };

    audio.oncanplay = () => {
      attemptPlay();
    };

    audio.onerror = () => {
      const code = audio.error ? audio.error.code : 0;
      finalize({ ok: false, error: `media_error_${code}` }, false);
    };

    audio.src = url;
    try {
      audio.load();
    } catch {}
  });
}

export async function playFirstWorkingAudio(urls, { timeoutMs = 2800, onPlaying, onEnded } = {}) {
  stopDictionaryAudio();
  if (!Array.isArray(urls) || urls.length === 0 || typeof Audio === 'undefined') {
    return { ok: false };
  }

  const uniqueUrls = [];
  const seen = new Set();
  for (const raw of urls) {
    const trimmed = String(raw || '').trim();
    if (!isPlayableUrl(trimmed) || seen.has(trimmed)) continue;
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
      return { ok: false };
    }
  }

  return { ok: false };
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
