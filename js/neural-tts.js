import { buildInstantBridgeUrl, stopDictionaryAudio } from './pronunciation.js';

export const NEURAL_VOICES = {
  en: [
    { id: 'en_US-lessac-medium', label: 'Lessac (EUA)', engine: 'piper' },
    { id: 'en_US-ryan-medium', label: 'Ryan (EUA)', engine: 'piper' },
    { id: 'en_US-hfc_female-medium', label: 'Clara (EUA)', engine: 'piper' },
    { id: 'en_GB-cori-medium', label: 'Cori (UK)', engine: 'piper' },
    { id: 'en_GB-alan-medium', label: 'Alan (UK)', engine: 'piper' },
    { id: 'af_heart', label: 'Heart · Estúdio', engine: 'kokoro' },
    { id: 'am_michael', label: 'Michael · Estúdio', engine: 'kokoro' },
  ],
  pt: [
    { id: 'pt_BR-faber-medium', label: 'Faber (PT-BR)', engine: 'piper' },
    { id: 'pt_BR-edresson-low', label: 'Edresson (PT-BR)', engine: 'piper' },
  ],
};

export const DEFAULT_VOICES = {
  en: 'en_US-lessac-medium',
  pt: 'pt_BR-faber-medium',
};

export const TTS_SPEEDS = [0.85, 1, 1.15, 1.3];

const MAX_BLOB_CACHE = 40;
const ABBR_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Sra|St|Jr|Jr\.|Inc|Ltd|Co|No|Fig|Vol|vs|etc|e\.g|i\.e|U\.S|U\.K|p|pp)\.$/i;

function normalizeLangCode(lang) {
  const raw = String(lang || 'pt-BR').trim().toLowerCase();
  if (!raw) return 'pt';
  const base = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : 'pt';
}

export function pickEngineAndVoice(lang, prefs = {}) {
  const norm = normalizeLangCode(lang);
  if (norm === 'pt') {
    const allowed = NEURAL_VOICES.pt;
    const saved = prefs.ttsVoicePt || DEFAULT_VOICES.pt;
    const hit = allowed.find(v => v.id === saved) || allowed[0];
    return { engine: hit.engine, voiceId: hit.id, langCode: 'pt', label: hit.label };
  }
  // English and fallback foreign Latin texts use Kokoro-82M
  const allowed = NEURAL_VOICES.en;
  const saved = prefs.ttsVoiceEn || DEFAULT_VOICES.en;
  const hit = allowed.find(v => v.id === saved) || allowed[0];
  return { engine: hit.engine, voiceId: hit.id, langCode: 'en', label: hit.label };
}

function splitLongClause(clause, maxChars) {
  const out = [];
  let rest = clause.trim();
  while (rest.length > maxChars) {
    let cut = -1;
    // Prefer natural pause punctuation before maxChars
    for (const sep of ['; ', ': ', ', ', ' ']) {
      const idx = rest.lastIndexOf(sep, sep === ' ' ? maxChars : maxChars - 1);
      if (idx >= Math.floor(maxChars * 0.4)) {
        cut = idx + (sep === ' ' ? 0 : 1);
        break;
      }
    }
    if (cut <= 0) cut = maxChars;
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function splitIntoChunks(rawText, maxChars = 190, { firstMaxChars = 0 } = {}) {
  const text = String(rawText || '')
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return [];
  const cap0 = firstMaxChars > 0 ? Math.min(maxChars, firstMaxChars) : maxChars;
  if (text.length <= cap0) return [text];

  const sentences = [];
  let buf = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    buf += ch;
    const isEndPunct = ch === '.' || ch === '!' || ch === '?';
    if (isEndPunct) {
      let j = i + 1;
      // Consume trailing closing quotes/parens
      while (j < text.length && /["”’')\]»]/.test(text[j])) {
        buf += text[j];
        j += 1;
      }
      const nextChar = text[j] || '';
      const prevChar = i > 0 ? text[i - 1] : '';
      const isDecimal = ch === '.' && /\d/.test(prevChar) && /\d/.test(nextChar);
      const isEllipsis = ch === '.' && (nextChar === '.' || prevChar === '.');
      const trimmedBuf = buf.trim().replace(/["”’')\]»]+$/, '');
      const isAbbr = ch === '.' && ABBR_RE.test(trimmedBuf);
      const atBoundary = !nextChar || /\s/.test(nextChar);

      if (atBoundary && !isDecimal && !isEllipsis && !isAbbr) {
        const s = buf.trim();
        if (s) sentences.push(s);
        buf = '';
        i = j;
        while (i < text.length && /\s/.test(text[i])) i += 1;
        continue;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  const tail = buf.trim();
  if (tail) sentences.push(tail);

  const chunks = [];
  let acc = '';
  const pushFirstPiece = sentence => {
    const pieces = splitLongClause(sentence, cap0);
    if (pieces.length) {
      chunks.push(pieces[0]);
      const rem = pieces.slice(1).join(' ').trim();
      if (rem) {
        if (rem.length > maxChars) chunks.push(...splitLongClause(rem, maxChars));
        else acc = rem;
      }
    }
  };
  for (const s of sentences) {
    if (chunks.length === 0 && !acc && firstMaxChars > 0 && s.length > cap0) {
      pushFirstPiece(s);
      continue;
    }
    if (s.length > maxChars) {
      if (acc) {
        chunks.push(acc);
        acc = '';
      }
      chunks.push(...splitLongClause(s, maxChars));
      continue;
    }
    const limit = chunks.length === 0 ? cap0 : maxChars;
    const candidate = acc ? `${acc} ${s}` : s;
    if (candidate.length <= limit) {
      acc = candidate;
    } else {
      if (acc) chunks.push(acc);
      acc = s;
    }
  }
  if (acc) chunks.push(acc);
  return chunks;
}

export function buildChapterSpeechQueue(blocks = [], startBlockIndex = 0) {
  const queue = [];
  const start = Math.max(0, Number(startBlockIndex) || 0);
  for (let bi = start; bi < blocks.length; bi += 1) {
    const b = blocks[bi];
    if (!b) continue;
    if (b.type === 'figure' || b.type === 'table' || b.type === 'divider' || b.type === 'synopsis') continue;
    let raw = '';
    if (b.type === 'list' && Array.isArray(b.items)) {
      raw = b.items
        .map(it => (typeof it === 'string' ? it : (it?.text || '')))
        .filter(Boolean)
        .join('. ');
    } else {
      raw = b.text || '';
    }
    const pieces = splitIntoChunks(raw, 190, queue.length === 0 ? { firstMaxChars: 75 } : {});
    pieces.forEach((piece, chunkIndex) => {
      queue.push({ blockIndex: bi, chunkIndex, text: piece });
    });
  }
  return queue;
}

export function speakWithSystemFallback(text, lang = 'en-US', speed = 1) {
  const clean = String(text || '').trim();
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !clean) return false;
  try {
    window.speechSynthesis.cancel();
    const utt = new SpeechSynthesisUtterance(clean);
    const norm = normalizeLangCode(lang);
    const targetTag = norm === 'en' ? 'en-US' : norm === 'pt' ? 'pt-BR' : String(lang || 'en-US');
    utt.lang = targetTag;
    utt.rate = Math.max(0.6, Math.min(1.6, Number(speed) || (norm === 'en' ? 0.94 : 1.0)));
    const voices = window.speechSynthesis.getVoices?.() || [];
    const rank = v => {
      const n = String(v?.name || '');
      let s = 0;
      if (/natural|neural|online/i.test(n)) s += 4;
      if (/google/i.test(n)) s += 3;
      if (/microsoft/i.test(n)) s += 1;
      if (String(v?.lang || '').toLowerCase() === targetTag.toLowerCase()) s += 2;
      return s;
    };
    const matching = voices
      .filter(v => String(v?.lang || '').toLowerCase().startsWith(norm))
      .sort((a, b) => rank(b) - rank(a));
    if (matching[0]) utt.voice = matching[0];
    window.speechSynthesis.speak(utt);
    return true;
  } catch {
    return false;
  }
}

export class NeuralTTS {
  constructor() {
    this.worker = null;
    this.reqId = 1;
    this.pending = new Map();
    this.jobGen = 1;

    this.cache = new Map(); // key -> blobUrl
    this.inflight = new Map(); // key -> Promise<blobUrl>

    this.onceAudio = null;
    this.chapterAudio = null;

    this.stateListeners = new Set();
    this.progressListeners = new Set();
    this.prefsGetter = () => ({});

    this.active = false;
    this.playing = false;
    this.loading = false;
    this.loadingText = '';
    this.percent = 0;
    this.paused = false;

    this.queue = [];
    this.queueIndex = 0;
    this.blocks = [];
    this.currentMeta = null;
    this.speed = 1;
    this.engine = 'piper';
    this.voiceId = DEFAULT_VOICES.en;
    this.langCode = 'en';
    this.langRaw = 'en';
    this.blockIndex = null;
    this._mediaBound = false;
    this._sessionToken = 0;
    this._onceToken = 0;
    this._chapterAudioIsBridge = false;
    this._warmedKeys = new Set();
    this._warmingKeys = new Set();
  }

  setPrefsGetter(fn) {
    if (typeof fn === 'function') this.prefsGetter = fn;
  }

  onStateChange(fn) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  onProgress(fn) {
    this.progressListeners.add(fn);
    return () => this.progressListeners.delete(fn);
  }

  getState() {
    return {
      active: this.active,
      playing: this.playing,
      paused: this.paused,
      loading: this.loading,
      loadingText: this.loadingText,
      percent: this.percent,
      blockIndex: this.blockIndex,
      speed: this.speed,
      voiceId: this.voiceId,
      engine: this.engine,
      langCode: this.langCode,
      voiceLabel: this._currentVoiceLabel(),
    };
  }

  _currentVoiceLabel() {
    const list = NEURAL_VOICES[this.langCode] || NEURAL_VOICES.en;
    const hit = list.find(v => v.id === this.voiceId);
    return hit ? hit.label.split(' ')[0] : this.voiceId;
  }

  _emit() {
    const snap = this.getState();
    for (const fn of this.stateListeners) {
      try { fn(snap); } catch {}
    }
    this._updateMediaSessionPlayback();
  }

  _ensureWorker() {
    if (typeof Worker === 'undefined') {
      throw new Error('Web Worker indisponível');
    }
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./tts-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ev => {
      const msg = ev.data || {};
      if (msg.type === 'progress') {
        const pct = Number(msg.percent) || 0;
        const label = msg.engine === 'kokoro' ? 'Baixando voz EN' : 'Baixando voz PT';
        for (const fn of this.progressListeners) {
          try { fn({ engine: msg.engine, percent: pct, status: msg.status, label }); } catch {}
        }
        if (this.active && !this.playing) {
          if (msg.status === 'downloading' && pct < 100) {
            this.loading = true;
            this.percent = pct;
            this.loadingText = `${label} ${pct}%`;
            this._emit();
          } else if (msg.status === 'ready' || pct >= 100) {
            this.loading = true;
            this.percent = 0;
            this.loadingText = 'Iniciando voz...';
            this._emit();
          }
        }
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg);
      } else {
        const err = new Error(msg.error || (msg.cancelled ? 'cancelled' : 'Erro na síntese'));
        err.cancelled = Boolean(msg.cancelled);
        entry.reject(err);
      }
    };
    w.onerror = ev => {
      const err = new Error(ev?.message || 'Falha no worker de voz');
      for (const entry of this.pending.values()) entry.reject(err);
      this.pending.clear();
      this.worker = null;
    };
    this.worker = w;
    return w;
  }

  _callWorker(cmd, payload = {}) {
    const w = this._ensureWorker();
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ id, cmd, ...payload });
    });
  }

  _cacheKey(engine, voiceId, speed, text) {
    const effSpeed = engine === 'kokoro' ? Number(speed || 1).toFixed(2) : '1.00';
    return `${engine}|${voiceId}|${effSpeed}|${text}`;
  }

  _touchCache(key, url) {
    if (this.cache.has(key)) {
      this.cache.delete(key);
      this.cache.set(key, url);
      return;
    }
    this.cache.set(key, url);
    while (this.cache.size > MAX_BLOB_CACHE) {
      const oldestKey = this.cache.keys().next().value;
      const oldestUrl = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      try { URL.revokeObjectURL(oldestUrl); } catch {}
    }
  }

  async synthesizeToUrl(text, { engine, voiceId, speed = 1, gen } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('Texto vazio');
    const key = this._cacheKey(engine, voiceId, speed, clean);
    if (this.cache.has(key)) {
      const url = this.cache.get(key);
      this._touchCache(key, url);
      return url;
    }
    if (this.inflight.has(key)) {
      return this.inflight.get(key);
    }
    const p = this._callWorker('synthesize', {
      engine,
      text: clean,
      voiceId,
      speed,
      gen: gen ?? this.jobGen,
    }).then(msg => {
      this._warmedKeys.add(`${engine}:${voiceId}`);
      const blob = new Blob([msg.wav], { type: msg.mime || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      this._touchCache(key, url);
      return url;
    }).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }

  _stopOnceAudio() {
    if (this.onceAudio) {
      try {
        this.onceAudio.pause();
        this.onceAudio.onended = null;
        this.onceAudio.onerror = null;
        this.onceAudio.oncanplay = null;
        this.onceAudio.onloadedmetadata = null;
      } catch {}
      this.onceAudio = null;
    }
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {}
  }

  stopOnce() {
    this._onceToken += 1;
    this._stopOnceAudio();
  }

  _startBackgroundWarmup(lang, prefs, warmKey) {
    if (typeof Worker === 'undefined' || this._warmedKeys.has(warmKey) || this._warmingKeys.has(warmKey)) return;
    this._warmingKeys.add(warmKey);
    void this.preloadLanguage(lang, prefs)
      .catch(() => {})
      .finally(() => {
        this._warmingKeys.delete(warmKey);
      });
  }

  _playBridgeAudio(url, { speed = 1, timeoutMs = 3500, isStale = () => false, onPlaying = null, onEnded = null, onAudio = null } = {}) {
    return new Promise(resolve => {
      if (!url || typeof Audio === 'undefined' || isStale()) {
        resolve({ ok: false });
        return;
      }
      const audio = new Audio();
      audio.preload = 'auto';
      audio.preservesPitch = true;
      audio.playbackRate = Math.max(0.6, Math.min(1.6, Number(speed) || 1));
      onAudio?.(audio);

      let settled = false;
      let started = false;
      const cleanup = () => {
        audio.oncanplay = null;
        audio.onloadedmetadata = null;
        audio.onerror = null;
        audio.onended = null;
        try {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        } catch {}
      };
      const timer = setTimeout(() => {
        if (!started && !settled) {
          settled = true;
          cleanup();
          resolve({ ok: false, error: 'timeout' });
        }
      }, timeoutMs);

      const fail = reason => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve({ ok: false, error: reason });
      };

      const startPlay = () => {
        if (settled || started) return;
        if (isStale()) {
          fail('stale');
          return;
        }
        started = true;
        const markPlaying = () => {
          if (settled || isStale()) {
            fail('stale');
            return;
          }
          settled = true;
          clearTimeout(timer);
          audio.oncanplay = null;
          audio.onloadedmetadata = null;
          audio.onended = () => {
            if (!isStale()) onEnded?.();
          };
          audio.onerror = () => {
            if (!isStale()) onEnded?.();
          };
          onPlaying?.(audio);
          resolve({ ok: true, audio });
        };
        try {
          const playPromise = audio.play();
          if (playPromise && typeof playPromise.then === 'function') {
            playPromise.then(markPlaying).catch(err => fail(err?.name || 'PlayError'));
          } else {
            markPlaying();
          }
        } catch (err) {
          fail(err?.name || 'PlayError');
        }
      };

      audio.onloadedmetadata = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) startPlay();
      };
      audio.oncanplay = () => startPlay();
      audio.onerror = () => fail('media_error');
      audio.src = url;
      try { audio.load(); } catch {}
    });
  }

  async speakOnce(text, { lang = 'en-US', voiceId = '', speed = null, audioUrl = '', onStatus = null } = {}) {
    const clean = String(text || '').trim();
    if (!clean && !audioUrl) return false;
    stopDictionaryAudio();
    this._onceToken += 1;
    const myToken = this._onceToken;
    this._stopOnceAudio();

    if (audioUrl && typeof Audio !== 'undefined') {
      try {
        const audio = new Audio(audioUrl);
        this.onceAudio = audio;
        onStatus?.({ state: 'playing', source: 'dictionary' });
        audio.onended = () => {
          if (this.onceAudio === audio) this.onceAudio = null;
          if (myToken === this._onceToken) onStatus?.({ state: 'idle', source: 'dictionary' });
        };
        await audio.play();
        return true;
      } catch {
        this._stopOnceAudio();
      }
    }

    const prefs = this.prefsGetter() || {};
    const targetSpeed = Number(speed ?? prefs.ttsSpeed ?? 1) || 1;
    const picked = pickEngineAndVoice(lang, {
      ...prefs,
      ...(voiceId && normalizeLangCode(lang) === 'pt' ? { ttsVoicePt: voiceId } : {}),
      ...(voiceId && normalizeLangCode(lang) !== 'pt' ? { ttsVoiceEn: voiceId } : {}),
    });

    if (typeof Audio === 'undefined') {
      const ok = speakWithSystemFallback(clean, lang, targetSpeed);
      onStatus?.({ state: ok ? 'playing' : 'error', fallback: true });
      return ok;
    }

    const warmKey = `${picked.engine}:${picked.voiceId}`;
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!this._warmedKeys.has(warmKey) && online && clean.length <= 180) {
      const bridgeUrl = buildInstantBridgeUrl(clean, picked.langCode);
      if (bridgeUrl) {
        this._startBackgroundWarmup(lang, prefs, warmKey);
        onStatus?.({ state: 'loading', source: 'bridge', engine: picked.engine });
        const res = await this._playBridgeAudio(bridgeUrl, {
          speed: targetSpeed,
          timeoutMs: 3500,
          isStale: () => myToken !== this._onceToken,
          onAudio: a => { this.onceAudio = a; },
          onPlaying: () => onStatus?.({ state: 'playing', source: 'bridge', engine: picked.engine }),
          onEnded: () => {
            if (myToken === this._onceToken) this.onceAudio = null;
            onStatus?.({ state: 'idle', source: 'bridge', engine: picked.engine });
          },
        });
        if (myToken !== this._onceToken) return false;
        if (res.ok) return true;
        if (res.error === 'NotAllowedError') {
          this.onceAudio = null;
          onStatus?.({ state: 'error', source: 'bridge', engine: picked.engine });
          return false;
        }
        this.onceAudio = null;
      }
    }

    if (typeof Worker === 'undefined') {
      const ok = speakWithSystemFallback(clean, lang, targetSpeed);
      onStatus?.({ state: ok ? 'playing' : 'error', fallback: true });
      return ok;
    }

    const unsub = this.onProgress(p => {
      if (p.engine === picked.engine && p.status === 'downloading') {
        onStatus?.({ state: 'downloading', percent: p.percent, label: p.label, engine: p.engine });
      }
    });

    try {
      onStatus?.({ state: 'loading', engine: picked.engine });
      const url = await this.synthesizeToUrl(clean, {
        engine: picked.engine,
        voiceId: picked.voiceId,
        speed: targetSpeed,
      });
      unsub();
      if (myToken !== this._onceToken) return false;
      if (this.onceAudio) this._stopOnceAudio();
      const audio = new Audio(url);
      audio.preservesPitch = true;
      audio.playbackRate = picked.engine === 'piper' ? Math.max(0.6, Math.min(1.6, targetSpeed)) : 1;
      this.onceAudio = audio;
      onStatus?.({ state: 'playing', engine: picked.engine, source: 'neural' });
      audio.onended = () => {
        if (this.onceAudio === audio) this.onceAudio = null;
        if (myToken === this._onceToken) onStatus?.({ state: 'idle', engine: picked.engine, source: 'neural' });
      };
      audio.onerror = () => {
        if (this.onceAudio === audio) this.onceAudio = null;
        if (myToken === this._onceToken) onStatus?.({ state: 'error', engine: picked.engine });
      };
      await audio.play();
      return true;
    } catch (err) {
      unsub();
      if (err?.cancelled || myToken !== this._onceToken) return false;
      const ok = speakWithSystemFallback(clean, lang, targetSpeed);
      onStatus?.({ state: ok ? 'playing' : 'error', fallback: true, error: err?.message || String(err) });
      return ok;
    }
  }

  async preloadLanguage(lang = 'en', prefs = null, onProgress = null) {
    const p = prefs || this.prefsGetter() || {};
    const picked = pickEngineAndVoice(lang, p);
    const unsub = onProgress ? this.onProgress(ev => {
      if (ev.engine === picked.engine) onProgress(ev);
    }) : () => {};
    try {
      await this._callWorker('preload', { engine: picked.engine, voiceId: picked.voiceId });
      this._warmedKeys.add(`${picked.engine}:${picked.voiceId}`);
      return { ok: true, ...picked };
    } finally {
      unsub();
    }
  }

  async warmForContext({ lang = 'pt-BR', previewText = '' } = {}) {
    if (typeof Worker === 'undefined') return false;
    const prefs = this.prefsGetter() || {};
    const picked = pickEngineAndVoice(lang, prefs);
    const warmKey = `${picked.engine}:${picked.voiceId}`;
    try {
      const st = await this.getCacheStatus(prefs);
      const isCached = picked.langCode === 'pt' ? st.ptReady : st.enReady;
      if (!isCached) return false;
      if (!this._warmedKeys.has(warmKey) && !this._warmingKeys.has(warmKey)) {
        this._warmingKeys.add(warmKey);
        try {
          await this._callWorker('preload', { engine: picked.engine, voiceId: picked.voiceId });
          this._warmedKeys.add(warmKey);
        } finally {
          this._warmingKeys.delete(warmKey);
        }
      }
      const preview = String(previewText || '').trim();
      if (preview && preview.length <= 140 && this._warmedKeys.has(warmKey)) {
        const speed = Number(prefs.ttsSpeed ?? 1) || 1;
        void this.synthesizeToUrl(preview, {
          engine: picked.engine,
          voiceId: picked.voiceId,
          speed,
        }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  async autoPrepareForBook({ lang = 'pt-BR', previewText = '' } = {}) {
    if (typeof Worker === 'undefined') return false;
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    const saveData = Boolean(typeof navigator !== 'undefined' && navigator.connection?.saveData);
    if (!online || saveData) {
      return this.warmForContext({ lang, previewText });
    }
    const prefs = this.prefsGetter() || {};
    const picked = pickEngineAndVoice(lang, prefs);
    const warmKey = `${picked.engine}:${picked.voiceId}`;
    try {
      if (!this._warmedKeys.has(warmKey) && !this._warmingKeys.has(warmKey)) {
        this._warmingKeys.add(warmKey);
        try {
          await this._callWorker('preload', { engine: picked.engine, voiceId: picked.voiceId });
          this._warmedKeys.add(warmKey);
        } finally {
          this._warmingKeys.delete(warmKey);
        }
      }
      const preview = String(previewText || '').trim();
      if (preview && preview.length <= 140 && this._warmedKeys.has(warmKey)) {
        const speed = Number(prefs.ttsSpeed ?? 1) || 1;
        void this.synthesizeToUrl(preview, {
          engine: picked.engine,
          voiceId: picked.voiceId,
          speed,
        }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  prewarmWord(text, lang = 'en-US') {
    const clean = String(text || '').trim();
    if (!clean || clean.length > 140 || typeof Worker === 'undefined') return false;
    const prefs = this.prefsGetter() || {};
    const picked = pickEngineAndVoice(lang, prefs);
    const warmKey = `${picked.engine}:${picked.voiceId}`;
    if (!this._warmedKeys.has(warmKey)) return false;
    const speed = Number(prefs.ttsSpeed ?? 1) || 1;
    void this.synthesizeToUrl(clean, {
      engine: picked.engine,
      voiceId: picked.voiceId,
      speed,
    }).catch(() => {});
    return true;
  }

  async getCacheStatus(prefs = null) {
    const p = prefs || this.prefsGetter() || {};
    const enPicked = pickEngineAndVoice('en', p);
    const ptPicked = pickEngineAndVoice('pt', p);
    let kokoroCached = false;
    let piperStored = [];
    if (typeof caches !== 'undefined') {
      try {
        const keys = await caches.keys();
        for (const k of keys) {
          if (/transformers/i.test(k)) {
            const c = await caches.open(k);
            const reqs = await c.keys();
            if (reqs.some(r => /kokoro.*onnx/i.test(r.url))) {
              kokoroCached = true;
              break;
            }
          }
        }
      } catch {}
    }
    try {
      if (this.worker) {
        const st = await this._callWorker('status');
        if (Array.isArray(st.piperStored)) piperStored = st.piperStored;
        if (st.kokoroLoaded) kokoroCached = true;
      } else if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        for await (const [name] of root.entries()) {
          if (name === 'piper') {
            const dir = await root.getDirectoryHandle('piper');
            for await (const [fn] of dir.entries()) {
              if (fn.endsWith('.onnx')) piperStored.push(fn.replace(/\.onnx$/, ''));
            }
          } else if (name.endsWith('.onnx')) {
            piperStored.push(name.replace(/\.onnx$/, ''));
          }
        }
      }
    } catch {}
    const enReady = enPicked.engine === 'kokoro'
      ? kokoroCached
      : piperStored.includes(enPicked.voiceId);
    const ptReady = piperStored.includes(ptPicked.voiceId);
    return {
      enReady,
      ptReady,
      kokoroReady: kokoroCached,
      piperReady: piperStored.some(v => v.startsWith('pt_BR')),
      piperStored,
    };
  }

  async clearOfflineModels() {
    this.stop();
    this._warmedKeys.clear();
    this._warmingKeys.clear();
    for (const url of this.cache.values()) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    this.cache.clear();
    if (this.worker) {
      try { await this._callWorker('clear'); } catch {}
    } else if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry('piper', { recursive: true }).catch(() => {});
      } catch {}
    }
    if (typeof caches !== 'undefined') {
      try {
        const keys = await caches.keys();
        for (const k of keys) {
          if (/transformers/i.test(k)) {
            const c = await caches.open(k);
            const reqs = await c.keys();
            for (const r of reqs) {
              if (/kokoro/i.test(r.url)) await c.delete(r);
            }
          }
        }
      } catch {}
    }
    return true;
  }

  _bindMediaSession() {
    if (this._mediaBound || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    this._mediaBound = true;
    try {
      navigator.mediaSession.setActionHandler('play', () => {
        if (this.active && this.paused) this.togglePause();
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (this.active && this.playing) this.togglePause();
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (this.active) this.nextBlock();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (this.active) this.prevBlock();
      });
      navigator.mediaSession.setActionHandler('stop', () => {
        if (this.active) this.stop();
      });
    } catch {}
  }

  _updateMediaSessionMetadata() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !this.currentMeta) return;
    try {
      const m = this.currentMeta;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: m.chapterTitle || 'Leitura',
        artist: m.bookTitle || 'Leitura',
        album: `${this._currentVoiceLabel()} (Neural)`,
        artwork: m.coverUrl ? [{ src: m.coverUrl }] : [],
      });
    } catch {}
  }

  _updateMediaSessionPlayback() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = !this.active ? 'none' : (this.playing ? 'playing' : 'paused');
    } catch {}
  }

  _cancelChapterAudio() {
    if (this.chapterAudio) {
      try {
        this.chapterAudio.pause();
        this.chapterAudio.onended = null;
        this.chapterAudio.onerror = null;
        this.chapterAudio.oncanplay = null;
        this.chapterAudio.onloadedmetadata = null;
      } catch {}
      this.chapterAudio = null;
    }
    this._chapterAudioIsBridge = false;
  }

  _cancelWorkerQueue() {
    this.jobGen += 1;
    if (this.worker) {
      try { this.worker.postMessage({ cmd: 'cancel-queue', gen: this.jobGen }); } catch {}
    }
  }

  async startChapter({ blocks = [], startBlockIndex = 0, lang = 'pt-BR', bookTitle = '', chapterTitle = '', coverUrl = '', prefs = null } = {}) {
    const p = prefs || this.prefsGetter() || {};
    const picked = pickEngineAndVoice(lang, p);
    const q = buildChapterSpeechQueue(blocks, startBlockIndex);
    if (!q.length) return false;

    this._stopOnceAudio();
    this._cancelChapterAudio();
    this._cancelWorkerQueue();

    this._sessionToken += 1;
    const token = this._sessionToken;

    this.blocks = blocks;
    this.queue = q;
    this.queueIndex = 0;
    this.langRaw = lang;
    this.langCode = picked.langCode;
    this.engine = picked.engine;
    this.voiceId = picked.voiceId;
    this.speed = Math.max(0.75, Math.min(1.5, Number(p.ttsSpeed) || 1));
    this.currentMeta = { bookTitle, chapterTitle, coverUrl };
    this.active = true;
    this.paused = false;
    this.playing = false;
    this.loading = true;
    this.percent = 0;
    this.loadingText = 'Preparando voz...';
    this.blockIndex = q[0].blockIndex;

    this._bindMediaSession();
    this._updateMediaSessionMetadata();
    this._emit();

    this._playAt(0, token);
    return true;
  }

  _prefetchAround(idx) {
    const gen = this.jobGen;
    for (let k = 1; k <= 3; k += 1) {
      const item = this.queue[idx + k];
      if (!item) break;
      void this.synthesizeToUrl(item.text, {
        engine: this.engine,
        voiceId: this.voiceId,
        speed: this.speed,
        gen,
      }).catch(() => {});
    }
  }

  async _playAt(idx, token) {
    if (token !== this._sessionToken || !this.active) return;
    if (idx < 0 || idx >= this.queue.length) {
      this.stop();
      return;
    }
    this.queueIndex = idx;
    const item = this.queue[idx];
    this.blockIndex = item.blockIndex;
    this.loading = true;
    this.loadingText = this.percent > 0 && this.percent < 100
      ? `Baixando voz ${this.langCode.toUpperCase()} ${this.percent}%`
      : 'Preparando voz...';
    this._emit();

    const warmKey = `${this.engine}:${this.voiceId}`;
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!this._warmedKeys.has(warmKey) && online && item.text.length <= 180 && typeof Audio !== 'undefined') {
      const bridgeUrl = buildInstantBridgeUrl(item.text, this.langCode);
      if (bridgeUrl) {
        this._startBackgroundWarmup(this.langRaw, this.prefsGetter() || {}, warmKey);
        this._cancelChapterAudio();
        const bridgeRes = await this._playBridgeAudio(bridgeUrl, {
          speed: this.speed,
          timeoutMs: 3500,
          isStale: () => token !== this._sessionToken || !this.active || this.paused,
          onAudio: a => {
            this.chapterAudio = a;
            this._chapterAudioIsBridge = true;
          },
          onPlaying: () => {
            this.loading = false;
            this.playing = true;
            this.loadingText = '';
            this._emit();
          },
          onEnded: () => {
            this._chapterAudioIsBridge = false;
            this._playAt(idx + 1, token);
          },
        });
        if (token !== this._sessionToken || !this.active || this.paused) return;
        if (bridgeRes.ok) return;
        this._cancelChapterAudio();
      }
    }

    try {
      const url = await this.synthesizeToUrl(item.text, {
        engine: this.engine,
        voiceId: this.voiceId,
        speed: this.speed,
        gen: this.jobGen,
      });
      if (token !== this._sessionToken || !this.active || this.paused) return;

      this._cancelChapterAudio();
      const audio = new Audio(url);
      audio.preservesPitch = true;
      audio.playbackRate = this.engine === 'piper' ? this.speed : 1;
      this.chapterAudio = audio;
      this._chapterAudioIsBridge = false;
      this.loading = false;
      this.playing = true;
      this.loadingText = '';
      this.percent = 100;
      this._emit();

      // Synthesize next 2 sentences while current one plays
      this._prefetchAround(idx);

      audio.onended = () => {
        if (token !== this._sessionToken || !this.active || this.paused) return;
        this._playAt(idx + 1, token);
      };
      audio.onerror = () => {
        if (token !== this._sessionToken || !this.active) return;
        this._playAt(idx + 1, token);
      };
      await audio.play();
    } catch (err) {
      if (token !== this._sessionToken || !this.active || err?.cancelled) return;
      this.stop();
      speakWithSystemFallback(item.text, this.langRaw, this.speed);
    }
  }

  togglePause() {
    if (!this.active) return false;
    if (this.playing && this.chapterAudio) {
      this.paused = true;
      this.playing = false;
      try { this.chapterAudio.pause(); } catch {}
      this._emit();
      return false;
    }
    if (this.paused) {
      this.paused = false;
      if (this.chapterAudio) {
        this.playing = true;
        this.loading = false;
        this._emit();
        this.chapterAudio.play().catch(() => {
          this._playAt(this.queueIndex, this._sessionToken);
        });
        return true;
      }
      this._playAt(this.queueIndex, this._sessionToken);
      return true;
    }
    return false;
  }

  nextBlock() {
    if (!this.active || !this.queue.length) return;
    const curBlock = this.queue[this.queueIndex]?.blockIndex;
    let nextIdx = this.queueIndex + 1;
    while (nextIdx < this.queue.length && this.queue[nextIdx].blockIndex === curBlock) {
      nextIdx += 1;
    }
    if (nextIdx >= this.queue.length) {
      this.stop();
      return;
    }
    this.paused = false;
    this._cancelChapterAudio();
    this._cancelWorkerQueue();
    this._sessionToken += 1;
    this._playAt(nextIdx, this._sessionToken);
  }

  prevBlock() {
    if (!this.active || !this.queue.length) return;
    const curBlock = this.queue[this.queueIndex]?.blockIndex;
    let idx = this.queueIndex - 1;
    while (idx > 0 && this.queue[idx].blockIndex === curBlock) idx -= 1;
    const targetBlock = idx >= 0 ? this.queue[idx].blockIndex : curBlock;
    while (idx > 0 && this.queue[idx - 1].blockIndex === targetBlock) idx -= 1;
    this.paused = false;
    this._cancelChapterAudio();
    this._cancelWorkerQueue();
    this._sessionToken += 1;
    this._playAt(Math.max(0, idx), this._sessionToken);
  }

  setSpeed(nextSpeed) {
    const val = Math.max(0.75, Math.min(1.5, Number(nextSpeed) || 1));
    this.speed = val;
    if (this.active) {
      if ((this.engine === 'piper' || this._chapterAudioIsBridge) && this.chapterAudio) {
        this.chapterAudio.playbackRate = val;
      } else if (this.engine === 'kokoro') {
        this._cancelWorkerQueue();
        this._prefetchAround(this.queueIndex);
      }
      this._emit();
    }
    return val;
  }

  cycleVoice() {
    if (!this.active) return this.voiceId;
    const list = NEURAL_VOICES[this.langCode] || NEURAL_VOICES.en;
    const curIdx = list.findIndex(v => v.id === this.voiceId);
    const next = list[(curIdx + 1) % list.length];
    this.voiceId = next.id;
    this.engine = next.engine;
    this.paused = false;
    this._cancelChapterAudio();
    this._cancelWorkerQueue();
    this._sessionToken += 1;
    this._updateMediaSessionMetadata();
    this._playAt(this.queueIndex, this._sessionToken);
    return next.id;
  }

  stop() {
    this._sessionToken += 1;
    this._cancelChapterAudio();
    this._cancelWorkerQueue();
    const wasActive = this.active;
    this.active = false;
    this.playing = false;
    this.paused = false;
    this.loading = false;
    this.loadingText = '';
    this.percent = 0;
    this.blockIndex = null;
    this.queue = [];
    this.queueIndex = 0;
    if (wasActive) this._emit();
  }
}

export const neuralTTS = new NeuralTTS();
