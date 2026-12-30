import { cleanTermText, slugifyTerm } from './concept-engine.js';

const STORAGE_KEY = 'leitura.sync.config.v1';
const STATE_KEY = 'leitura.study.state.v1';
const DIRTY_KEY = 'leitura.sync.dirty.v1';
const DEVICE_KEY = 'leitura.device.id.v1';
const ETAG_KEY = 'leitura.sync.etag.v1';
const CHANNEL_NAME = 'leitura-sync-v1';

const POLL_INTERVAL_MS = 45_000;
const MIN_FOCUS_SYNC_GAP_MS = 4_000;
const MIN_PUSH_GAP_MS = 15_000;
const PASSIVE_SYNC_DELAY_MS = 45_000;
const RATE_LIMIT_BACKOFF_MS = [60_000, 180_000, 360_000, 600_000];

function normalizeConceptStatus(status) {
  if (status === 'known' || status === 'learning' || status === 'ignored' || status === 'new') return status;
  return 'learning';
}

function updateSeenIn(existingSeenIn, { bookId, chapterCode, chapterNumber, blockIndex } = {}) {
  const out = existingSeenIn && typeof existingSeenIn === 'object'
    ? JSON.parse(JSON.stringify(existingSeenIn))
    : {};
  if (!bookId || !chapterCode) return out;
  const cur = out[bookId] || { chapters: [], firstChapter: chapterCode, firstChapterNumber: chapterNumber ?? 0, firstBlock: blockIndex ?? null };
  const chapters = new Set(cur.chapters || []);
  chapters.add(chapterCode);
  out[bookId] = {
    chapters: [...chapters],
    firstChapter: cur.firstChapter || chapterCode,
    firstChapterNumber: cur.firstChapterNumber ?? (chapterNumber ?? 0),
    firstBlock: cur.firstBlock != null ? cur.firstBlock : (blockIndex != null ? Number(blockIndex) : null),
  };
  return out;
}

function mergeSeenIn(a, b) {
  const out = {};
  const allBooks = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const bid of allBooks) {
    const la = a?.[bid] || {};
    const rb = b?.[bid] || {};
    const chapters = [...new Set([...(la.chapters || []), ...(rb.chapters || [])])];
    const firstBlock = la.firstBlock != null ? la.firstBlock : (rb.firstBlock != null ? rb.firstBlock : null);
    out[bid] = {
      chapters,
      firstChapter: la.firstChapter || rb.firstChapter || chapters[0] || '',
      firstChapterNumber: la.firstChapterNumber ?? rb.firstChapterNumber ?? 0,
      firstBlock,
    };
  }
  return out;
}
const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000];
const HISTORY_LIMIT = 100;

export const SYNCED_PREF_KEYS = [
  'readerTheme',
  'readerFontSize',
  'readerLineHeight',
  'readerWidth',
  'readerGuides',
  'autoTranslate',
  'ttsSpeed',
  'darkMode',
  'speed',
  'haptics',
  'uiSounds',
  'smartRewind',
  'rewindSeconds',
];

const defaultState = () => ({
  version: 7,
  updatedAt: '',
  books: {},
  positions: {},
  readerPositions: {},
  fsrs: {},
  highlights: {},
  concepts: {},
  bookmarks: {},
  stats: {
    totalReadSec: 0,
    totalListenSec: 0,
    totalWordsRead: 0,
    avgWpm: 0,
    wpmSamples: 0,
    totalCardsReviewed: 0,
    daily: {},
    updatedAt: '',
  },
  preferences: {
    values: {},
    updatedAt: '',
  },
  history: [],
  historyClearedAt: '',
});

function safeSetItem(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

function safeRemoveItem(key) {
  try { localStorage.removeItem(key); } catch {}
}

function safeGetItem(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function getDeviceId() {
  let id = safeGetItem(DEVICE_KEY);
  if (!id) {
    id = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    safeSetItem(DEVICE_KEY, id);
  }
  return id;
}

function localDayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 0;
  const raw = String(headerVal).trim();
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) return Math.round(num * 1000);
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) return Math.max(0, ts - Date.now());
  return 0;
}

function classifyHttpError(res, bodyText = '') {
  const status = res?.status || 0;
  const rem = res?.headers?.get?.('x-ratelimit-remaining');
  const resetSec = Number(res?.headers?.get?.('x-ratelimit-reset') || 0);
  const retryAfterMs = parseRetryAfterMs(res?.headers?.get?.('retry-after'));
  const resetDeltaMs = resetSec > 0 ? Math.max(0, resetSec * 1000 - Date.now()) : 0;

  let msg = '';
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      msg = String(parsed?.message || '');
    } catch {
      msg = String(bodyText);
    }
  }

  const rateLimited = status === 429 || (
    status === 403 && (
      rem === '0'
      || retryAfterMs > 0
      || /rate limit|secondary|abuse|too many|slow down/i.test(msg)
    )
  );

  if (rateLimited) {
    const waitMs = Math.max(retryAfterMs, rem === '0' ? resetDeltaMs : 0, 60_000);
    const mins = Math.max(1, Math.ceil(waitMs / 60_000));
    return {
      fatal: false,
      rateLimited: true,
      retryAfterMs: waitMs,
      message: `Limite temporário do GitHub. Retomando automaticamente em ${mins} min.`,
    };
  }
  if (status === 403) {
    return {
      fatal: true,
      rateLimited: false,
      retryAfterMs: 0,
      message: 'Token sem permissão de Gist. Verifique o escopo do token.',
    };
  }
  if (status === 401) {
    return { fatal: true, rateLimited: false, retryAfterMs: 0, message: 'Token GitHub inválido ou expirado.' };
  }
  if (status === 404) {
    return { fatal: true, rateLimited: false, retryAfterMs: 0, message: 'Gist não encontrado. Verifique o ID configurado.' };
  }
  if (status === 422) {
    return { fatal: true, rateLimited: false, retryAfterMs: 0, message: 'Conteúdo rejeitado pelo GitHub Gist.' };
  }
  return {
    fatal: false,
    rateLimited: false,
    retryAfterMs,
    message: `Erro de sincronização (HTTP ${status}).`,
  };
}

function sumDeviceTotals(byDevice = {}, legacy = {}) {
  const entries = Object.values(byDevice || {});
  if (!entries.length) {
    return {
      readSec: Number(legacy.readSec) || 0,
      listenSec: Number(legacy.listenSec) || 0,
      wordsRead: Number(legacy.wordsRead) || 0,
      cardsReviewed: Number(legacy.cardsReviewed) || 0,
    };
  }
  const sum = { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0 };
  for (const d of entries) {
    sum.readSec += Number(d?.readSec) || 0;
    sum.listenSec += Number(d?.listenSec) || 0;
    sum.wordsRead += Number(d?.wordsRead) || 0;
    sum.cardsReviewed += Number(d?.cardsReviewed) || 0;
  }
  return {
    readSec: Math.max(sum.readSec, Number(legacy.readSec) || 0),
    listenSec: Math.max(sum.listenSec, Number(legacy.listenSec) || 0),
    wordsRead: Math.max(sum.wordsRead, Number(legacy.wordsRead) || 0),
    cardsReviewed: Math.max(sum.cardsReviewed, Number(legacy.cardsReviewed) || 0),
  };
}

export class GistSync extends EventTarget {
  constructor() {
    super();
    this.deviceId = getDeviceId();
    this.tabId = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.config = this._loadConfig();
    this.state = this._loadState();
    this.dirty = safeGetItem(DIRTY_KEY) === '1';
    this.etag = safeGetItem(ETAG_KEY) || '';
    this.localRevision = this.dirty ? 1 : 0;
    this.syncedRevision = 0;
    this.pushTimer = null;
    this.pushDueAt = 0;
    this.retryTimer = null;
    this.pollTimer = null;
    this.activeSync = null;
    this.followUpSync = null;
    this.syncing = false;
    this.retryAttempt = 0;
    this.nextRetryAt = 0;
    this.fatalError = false;
    this.lastSyncAt = 0;
    this.lastPushAt = 0;
    this.lastPushedStateJson = '';
    this.pushCooldownUntil = 0;
    this.rateLimitAttempt = 0;
    this.lastCrossTabSyncAt = 0;
    this.lastFocusTriggerAt = 0;
    this.lastError = '';
    this._liveBound = false;

    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
    if (typeof this.channel?.unref === 'function') this.channel.unref();
    this._bindBroadcastChannel();
  }

  _emitStatus() {
    try {
      this.dispatchEvent(new CustomEvent('status', { detail: this.getStatus() }));
    } catch {}
  }

  _emitSyncChange(source, changedKeys) {
    if (!changedKeys?.length) return;
    try {
      this.dispatchEvent(new CustomEvent('syncchange', {
        detail: { source, changedKeys: [...changedKeys], state: this.state },
      }));
    } catch {}
  }

  _broadcast(payload) {
    if (!this.channel) return;
    try {
      this.channel.postMessage({ ...payload, tabId: this.tabId });
    } catch {}
  }

  _bindBroadcastChannel() {
    if (!this.channel) return;
    this.channel.onmessage = ev => {
      const msg = ev.data;
      if (!msg || msg.tabId === this.tabId) return;
      if (msg.type === 'sync-heartbeat') {
        if (msg.etag) { this.etag = msg.etag; safeSetItem(ETAG_KEY, this.etag); }
        this.lastSyncAt = Math.max(this.lastSyncAt, Number(msg.at) || 0);
        this.lastCrossTabSyncAt = Date.now();
        this._emitStatus();
        return;
      }
      if (msg.type === 'config-updated') {
        this.config = this._loadConfig();
        this.etag = '';
        this.fatalError = false;
        this.pushCooldownUntil = 0;
        this.rateLimitAttempt = 0;
        this.retryAttempt = 0;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this._emitStatus();
        return;
      }
      if ((msg.type === 'state-mutated' || msg.type === 'sync-complete') && msg.state) {
        const res = this._mergeRemote(msg.state, { fromBroadcast: true });
        if (msg.etag) { this.etag = msg.etag; safeSetItem(ETAG_KEY, this.etag); }
        if (msg.lastSyncAt) this.lastSyncAt = Math.max(this.lastSyncAt, msg.lastSyncAt);
        this.lastCrossTabSyncAt = Date.now();
        if (msg.type === 'sync-complete' && !res.localAhead && msg.dirty === false) {
          this.dirty = false;
          safeSetItem(DIRTY_KEY, '0');
          clearTimeout(this.pushTimer);
          this.pushTimer = null;
          this.pushDueAt = 0;
        }
        if (res.changed) this._emitSyncChange('broadcast', res.changedKeys);
        this._emitStatus();
      }
    };
  }

  getStatus() {
    const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    let status = 'idle';
    if (!this.isConfigured()) status = 'local';
    else if (this.syncing) status = 'syncing';
    else if (!online) status = 'offline';
    else if (this.fatalError) status = 'error';
    else if (this.pushCooldownUntil > Date.now()) status = 'ratelimit';
    else if (this.lastError && this.retryTimer) status = 'offline';
    else if (this.dirty) status = 'pending';
    return {
      status,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      dirty: this.dirty,
      fatalError: this.fatalError,
      nextRetryAt: this.nextRetryAt,
      pushCooldownUntil: this.pushCooldownUntil,
    };
  }

  startLiveSync() {
    if (this._liveBound) return;
    this._liveBound = true;

    const triggerFg = () => {
      if (!this.isConfigured()) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const now = Date.now();
      if (now - this.lastFocusTriggerAt < MIN_FOCUS_SYNC_GAP_MS) return;
      this.lastFocusTriggerAt = now;
      void this.sync({ reason: 'foreground' });
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.flushKeepalive();
        else triggerFg();
      });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', triggerFg);
      window.addEventListener('online', () => {
        this.retryAttempt = 0;
        this.rateLimitAttempt = 0;
        this.pushCooldownUntil = 0;
        this.nextRetryAt = 0;
        this.fatalError = false;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this._emitStatus();
        void this.sync({ reason: 'online' });
      });
      window.addEventListener('offline', () => {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this._emitStatus();
      });
    }

    this.pollTimer = setInterval(() => {
      if (!this.isConfigured() || this.syncing || this.fatalError) return;
      if (Date.now() < this.pushCooldownUntil) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (Date.now() - Math.max(this.lastSyncAt, this.lastCrossTabSyncAt) < 40_000) return;
      void this.sync({ reason: 'poll' });
    }, POLL_INTERVAL_MS);
  }

  stopLiveSync() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  _loadConfig() {
    try { return JSON.parse(safeGetItem(STORAGE_KEY) || '{}'); } catch { return {}; }
  }

  _saveConfig() {
    safeSetItem(STORAGE_KEY, JSON.stringify(this.config));
  }

  _loadState() {
    try {
      const parsed = JSON.parse(safeGetItem(STATE_KEY) || 'null');
      return parsed && typeof parsed === 'object' ? { ...defaultState(), ...parsed } : defaultState();
    } catch { return defaultState(); }
  }

  _saveState() {
    safeSetItem(STATE_KEY, JSON.stringify(this.state));
  }

  _markDirty() {
    this.localRevision++;
    this.dirty = true;
    safeSetItem(DIRTY_KEY, '1');
    this._emitStatus();
  }

  _clearDirty(expectedRevision = this.localRevision) {
    this.syncedRevision = Math.max(this.syncedRevision, expectedRevision);
    if (this.localRevision > expectedRevision) {
      this.dirty = true;
      safeSetItem(DIRTY_KEY, '1');
      this.scheduleSync(2500);
      this._emitStatus();
      return;
    }
    this.dirty = false;
    safeSetItem(DIRTY_KEY, '0');
    this._emitStatus();
  }

  _scheduleBackoffRetry(retryAfterMs = 0) {
    if (this.fatalError) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const step = BACKOFF_STEPS_MS[Math.min(this.retryAttempt, BACKOFF_STEPS_MS.length - 1)];
    const delay = Math.max(step, Number(retryAfterMs) || 0);
    this.retryAttempt = Math.min(this.retryAttempt + 1, BACKOFF_STEPS_MS.length);
    this.nextRetryAt = Date.now() + delay;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.nextRetryAt = 0;
      void this.sync({ reason: 'retry' });
    }, delay);
    this._emitStatus();
  }

  applyDefaults({ gistId, gistFile }) {
    let changed = false;
    if (gistId && !this.config.gistId) { this.config.gistId = gistId; changed = true; }
    if (gistFile && !this.config.gistFile) { this.config.gistFile = gistFile; changed = true; }
    if (changed) this._saveConfig();
  }

  checkPairingHash(hashInput = globalThis.location?.hash || '') {
    const match = String(hashInput).match(/pair=([^&#]+)/);
    if (!match) return false;
    let token = '';
    try { token = decodeURIComponent(match[1]).trim(); } catch { token = match[1].trim(); }
    if (!token) return false;
    this.config.token = token;
    this._saveConfig();
    this.etag = '';
    safeRemoveItem(ETAG_KEY);
    this.fatalError = false;
    this.pushCooldownUntil = 0;
    this.rateLimitAttempt = 0;
    this.retryAttempt = 0;
    if (globalThis.history?.replaceState && globalThis.location) {
      history.replaceState(null, '', location.pathname + location.search + '#library');
    }
    this._broadcast({ type: 'config-updated' });
    this._emitStatus();
    return true;
  }

  getPairingUrl() {
    if (!this.config.token) return '';
    const base = 'https://antonioitalo.github.io/leitura-audio/';
    return `${base}#pair=${encodeURIComponent(this.config.token)}`;
  }

  isConfigured() {
    return Boolean(this.config.gistId && this.config.token);
  }

  setCredentials({ gistId, token, gistFile }) {
    if (gistId != null) this.config.gistId = String(gistId).trim();
    if (token != null) this.config.token = String(token).trim();
    if (gistFile != null) this.config.gistFile = String(gistFile).trim() || 'leitura-progress.json';
    this._saveConfig();
    this.etag = '';
    safeRemoveItem(ETAG_KEY);
    this.fatalError = false;
    this.pushCooldownUntil = 0;
    this.rateLimitAttempt = 0;
    this.retryAttempt = 0;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this._broadcast({ type: 'config-updated' });
    this._emitStatus();
  }

  clearToken() {
    delete this.config.token;
    this._saveConfig();
    this.etag = '';
    safeRemoveItem(ETAG_KEY);
    this.fatalError = false;
    this.pushCooldownUntil = 0;
    this.rateLimitAttempt = 0;
    this.retryAttempt = 0;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this._broadcast({ type: 'config-updated' });
    this._emitStatus();
  }

  _ensureBookRecord(bookId) {
    this.state.books ||= {};
    const rec = this.state.books[bookId] || { completedChapters: [], chapterStates: {}, updatedAt: '' };
    if (!rec.chapterStates) {
      rec.chapterStates = {};
      const fallbackTs = rec.updatedAt || '1970-01-01T00:00:00Z';
      for (const code of rec.completedChapters || []) {
        rec.chapterStates[code] = { completed: true, updatedAt: fallbackTs };
      }
    }
    this.state.books[bookId] = rec;
    return rec;
  }

  _deriveCompleted(rec) {
    rec.completedChapters = Object.entries(rec.chapterStates || {})
      .filter(([, v]) => v?.completed === true)
      .map(([code]) => code)
      .sort();
  }

  completedChapters(bookId) {
    const rec = this.state.books?.[bookId];
    if (!rec) return new Set();
    if (rec.chapterStates) {
      return new Set(Object.entries(rec.chapterStates).filter(([, v]) => v?.completed === true).map(([k]) => k));
    }
    return new Set(rec.completedChapters || []);
  }

  isChapterCompleted(bookId, chapterCode) {
    return this.completedChapters(bookId).has(chapterCode);
  }

  setChapterCompleted(bookId, chapterCode, completed = true) {
    const now = new Date().toISOString();
    const rec = this._ensureBookRecord(bookId);
    rec.chapterStates[chapterCode] = { completed: Boolean(completed), updatedAt: now };
    this._deriveCompleted(rec);
    rec.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['books'] });
    this.scheduleSync(2500);
  }

  savePosition(bookId, { trackIndex, chapterCode, position, duration }) {
    const now = new Date().toISOString();
    this.state.positions ||= {};
    this.state.positions[bookId] = {
      trackIndex: Number(trackIndex) || 0,
      chapterCode: chapterCode || '',
      position: Math.round((Number(position) || 0) * 10) / 10,
      duration: Math.round((Number(duration) || 0) * 10) / 10,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['positions'] });
    this.scheduleSync(PASSIVE_SYNC_DELAY_MS);
  }

  getReaderPosition(bookId, chapterCode) {
    return this.state.readerPositions?.[bookId]?.[chapterCode] || null;
  }

  saveReaderPosition(bookId, chapterCode, { ratio, blockIndex }) {
    const now = new Date().toISOString();
    this.state.readerPositions ||= {};
    this.state.readerPositions[bookId] ||= {};
    this.state.readerPositions[bookId][chapterCode] = {
      ratio: Math.max(0, Math.min(1, Math.round((Number(ratio) || 0) * 1000) / 1000)),
      blockIndex: Math.max(0, Math.floor(Number(blockIndex) || 0)),
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['readerPositions'] });
    this.scheduleSync(PASSIVE_SYNC_DELAY_MS);
  }

  // FSRS spaced repetition state per cardId
  getFsrsMap() {
    return this.state.fsrs || {};
  }

  saveFsrsCard(cardId, fsrsRecord) {
    const now = new Date().toISOString();
    this.state.fsrs ||= {};
    this.state.fsrs[cardId] = { ...fsrsRecord, updatedAt: now };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['fsrs'] });
    this.scheduleSync(2500);
  }

  // Synced audio bookmarks with deletion tombstones
  listBookmarks(bookId = null) {
    const all = Object.values(this.state.bookmarks || {}).filter(b => b && !b.deleted);
    return all
      .filter(b => !bookId || b.bookId === bookId)
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  }

  saveBookmark(bookmark) {
    if (!bookmark?.id) return null;
    const now = new Date().toISOString();
    this.state.bookmarks ||= {};
    this.state.bookmarks[bookmark.id] = {
      ...bookmark,
      deleted: false,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['bookmarks'] });
    this.scheduleSync(2500);
    return this.state.bookmarks[bookmark.id];
  }

  deleteBookmark(id) {
    if (!id) return;
    const now = new Date().toISOString();
    this.state.bookmarks ||= {};
    const existing = this.state.bookmarks[id] || { id };
    this.state.bookmarks[id] = { ...existing, deleted: true, updatedAt: now };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['bookmarks'] });
    this.scheduleSync(2500);
  }

  // Synced user preferences (cross-device theme, font, column width, speed, haptics)
  getPreferences() {
    const prefs = this.state.preferences;
    return prefs && typeof prefs === 'object'
      ? { values: { ...(prefs.values || {}) }, updatedAt: prefs.updatedAt || '' }
      : { values: {}, updatedAt: '' };
  }

  savePreferences(rawSettings) {
    if (!rawSettings || typeof rawSettings !== 'object') return;
    const clean = {};
    for (const k of SYNCED_PREF_KEYS) {
      if (rawSettings[k] !== undefined) clean[k] = rawSettings[k];
    }
    const now = new Date().toISOString();
    this.state.preferences = { values: clean, updatedAt: now };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['preferences'] });
    this.scheduleSync(2500);
  }

  // Synced listening history sessions (capped at 100, tombstone-aware)
  listHistory() {
    const clrTs = Date.parse(this.state.historyClearedAt || '') || 0;
    return (Array.isArray(this.state.history) ? this.state.history : [])
      .filter(h => h && h.id && (Number(h.listened) || 0) > 0.5 && (Number(h.updatedAt) || Number(h.startedAt) || 0) > clrTs)
      .sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
      .slice(0, HISTORY_LIMIT);
  }

  saveHistorySession(session) {
    if (!session?.id || (Number(session.listened) || 0) <= 0.5) return;
    const now = new Date().toISOString();
    const list = Array.isArray(this.state.history) ? [...this.state.history] : [];
    const idx = list.findIndex(x => x?.id === session.id);
    const entry = {
      id: session.id,
      bookId: session.bookId || '',
      title: session.title || '',
      author: session.author || '',
      startedAt: Number(session.startedAt) || Date.now(),
      updatedAt: Number(session.updatedAt) || Date.now(),
      listened: Math.round((Number(session.listened) || 0) * 10) / 10,
    };
    if (idx >= 0) {
      entry.listened = Math.max(Number(list[idx].listened) || 0, entry.listened);
      entry.updatedAt = Math.max(Number(list[idx].updatedAt) || 0, entry.updatedAt);
      list[idx] = { ...list[idx], ...entry };
    } else {
      list.push(entry);
    }
    this.state.history = list
      .sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
      .slice(0, HISTORY_LIMIT);
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['history'] });
    this.scheduleSync(PASSIVE_SYNC_DELAY_MS);
  }

  clearHistory() {
    const now = new Date().toISOString();
    this.state.history = [];
    this.state.historyClearedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['history'] });
    this.scheduleSync(2500);
  }

  // Reader highlights & user-created passage cards
  listHighlights(bookId = null, chapterCode = null) {
    const all = Object.values(this.state.highlights || {}).filter(h => h && !h.deleted);
    return all
      .filter(h => (!bookId || h.bookId === bookId) && (!chapterCode || h.chapterCode === chapterCode))
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
  }

  saveHighlight({ id, bookId, bookTitle, chapterCode, chapterNumber, section, blockIndex, quote, startOffset = null, endOffset = null, isCard = false, cardFront = '', cardBack = '', cardDetail = '' }) {
    const now = new Date().toISOString();
    const cleanQuote = String(quote || '').trim();
    const wordCount = cleanQuote ? cleanQuote.split(/\s+/).length : 0;
    const kind = wordCount <= 2 && !/[.!?]/.test(cleanQuote) ? 'word' : 'passage';
    const rand = Math.random().toString(36).slice(2, 6);
    const hlId = id || `hl:${bookId}:${chapterCode}:${Date.now().toString(36)}:${rand}`;
    this.state.highlights ||= {};
    const existing = this.state.highlights[hlId];
    this.state.highlights[hlId] = {
      id: hlId,
      bookId,
      bookTitle: bookTitle || existing?.bookTitle || '',
      chapterCode,
      chapterNumber: chapterNumber ?? existing?.chapterNumber ?? 0,
      section: section || existing?.section || '',
      blockIndex: Number(blockIndex) || 0,
      quote: cleanQuote,
      startOffset: Number.isInteger(startOffset) ? startOffset : (existing?.startOffset ?? null),
      endOffset: Number.isInteger(endOffset) ? endOffset : (existing?.endOffset ?? null),
      kind: existing?.kind || kind,
      isCard: Boolean(isCard),
      cardFront: cardFront || existing?.cardFront || '',
      cardBack: cardBack || existing?.cardBack || '',
      cardDetail: cardDetail || existing?.cardDetail || '',
      ai: existing?.ai || null,
      aiSeen: Boolean(existing?.aiSeen),
      aiSeenAt: existing?.aiSeenAt || '',
      deleted: false,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
    return this.state.highlights[hlId];
  }

  markHighlightAiSeen(hlId) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted || !h.ai || h.aiSeen) return;
    const now = new Date().toISOString();
    h.aiSeen = true;
    h.aiSeenAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
  }

  applyHighlightCard(hlId, { front, back, detail = '' }) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted) return;
    const now = new Date().toISOString();
    h.isCard = true;
    h.cardFront = String(front || '').trim();
    h.cardBack = String(back || '').trim();
    h.cardDetail = String(detail || '').trim();
    h.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
  }

  setHighlightCard(hlId, isCard) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted) return;
    const now = new Date().toISOString();
    h.isCard = Boolean(isCard);
    h.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
  }

  updateHighlightNote(hlId, note) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted) return null;
    const now = new Date().toISOString();
    h.userNote = String(note || '').trim();
    h.noteUpdatedAt = now;
    h.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
    return h;
  }

  deleteHighlight(hlId) {
    const h = this.state.highlights?.[hlId];
    if (!h) return;
    const now = new Date().toISOString();
    h.deleted = true;
    h.isCard = false;
    h.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
  }

  restoreHighlight(snapshot) {
    if (!snapshot?.id) return null;
    const now = new Date().toISOString();
    this.state.highlights ||= {};
    this.state.highlights[snapshot.id] = {
      ...snapshot,
      deleted: false,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2500);
    return this.state.highlights[snapshot.id];
  }

  // LingQ-style Concept Knowledge Base (new | learning | known | ignored)
  getConceptRecord(conceptId) {
    return this.state.concepts?.[conceptId] || null;
  }

  getConceptState(conceptId) {
    return this.state.concepts?.[conceptId]?.status || 'new';
  }

  listConceptRecords() {
    return Object.values(this.state.concepts || {}).filter(Boolean);
  }

  saveConceptState(conceptId, opts = {}) {
    if (!conceptId) return null;
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    const existing = this.state.concepts[conceptId] || null;
    const books = new Set(existing?.books || []);
    if (opts.bookId) books.add(opts.bookId);

    const nextStatus = opts.status !== undefined
      ? normalizeConceptStatus(opts.status)
      : (existing?.status ? normalizeConceptStatus(existing.status) : 'learning');
    const nextIsCard = opts.isCard !== undefined
      ? Boolean(opts.isCard)
      : Boolean(existing?.isCard);
    const nextLevel = opts.level !== undefined
      ? Math.max(0, Math.min(4, Number(opts.level) || 0))
      : (existing?.level != null ? existing.level : (nextStatus === 'known' ? 4 : nextStatus === 'learning' ? 1 : 0));
    const nextSource = opts.source !== undefined ? opts.source : (existing?.source || 'explicit');
    const seenIn = updateSeenIn(existing?.seenIn, {
      bookId: opts.bookId,
      chapterCode: opts.chapterCode,
      chapterNumber: opts.chapterNumber,
      blockIndex: opts.blockIndex,
    });

    const next = {
      ...(existing || {}),
      id: conceptId,
      status: nextStatus,
      level: nextLevel,
      isCard: nextIsCard,
      source: nextSource,
      books: [...books],
      seenIn,
      chapterCode: existing?.chapterCode || opts.chapterCode || '',
      chapterNumber: existing?.chapterNumber ?? (opts.chapterNumber ?? undefined),
      blockIndex: existing?.blockIndex != null ? existing.blockIndex : (opts.blockIndex != null ? Number(opts.blockIndex) : undefined),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (opts.userNote !== undefined) {
      next.userNote = String(opts.userNote || '').trim();
      next.userNoteUpdatedAt = now;
    }
    this.state.concepts[conceptId] = next;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(2500);
    return next;
  }

  restoreConceptSnapshot(conceptId, snapshot) {
    if (!conceptId) return;
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    if (snapshot) {
      this.state.concepts[conceptId] = { ...snapshot, updatedAt: now };
    } else {
      this.state.concepts[conceptId] = {
        id: conceptId,
        status: 'new',
        level: 0,
        isCard: false,
        source: 'explicit',
        books: [],
        seenIn: {},
        updatedAt: now,
      };
    }
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(2500);
  }

  updateConceptNote(conceptId, note, meta = {}) {
    if (!conceptId) return null;
    return this.saveConceptState(conceptId, { ...meta, source: 'explicit', userNote: note });
  }

  // Vocabulary words saved explicitly by the user. Stored in the concepts map with id "vocab:<word>".
  static vocabId(word) {
    const clean = cleanTermText(word) || String(word || '').trim();
    return `vocab:${clean.toLowerCase()}`;
  }

  static customConceptId(phrase) {
    const slug = slugifyTerm(phrase);
    return slug ? `custom:${slug}` : `custom:${Date.now().toString(36)}`;
  }

  _applyRichMeta(target, existing, opts = {}) {
    const pickStr = (val, fallback, maxLen) => {
      const s = val !== undefined && val !== '' ? String(val).trim() : (fallback ? String(fallback).trim() : '');
      return s ? (s.length > maxLen ? `${s.slice(0, maxLen - 3).trim()}...` : s) : '';
    };
    const cat = opts.category || existing?.category || '';
    if (cat) target.category = cat;
    const personMeta = pickStr(opts.personMeta, existing?.personMeta, 120);
    if (personMeta) target.personMeta = personMeta;
    const etym = pickStr(opts.etymology, existing?.etymology, 120);
    if (etym) target.etymology = etym;
    const translation = pickStr(opts.translation, existing?.translation, 160);
    if (translation) target.translation = translation;
    const phonetic = pickStr(opts.phonetic, existing?.phonetic, 64);
    if (phonetic) target.phonetic = phonetic;
    const lang = pickStr(opts.lang, existing?.lang, 16);
    if (lang) target.lang = lang;
    const ctx = pickStr(opts.contextSentence, existing?.contextSentence, 220);
    if (ctx) target.contextSentence = ctx;
    const syns = Array.isArray(opts.synonyms) && opts.synonyms.length
      ? opts.synonyms.slice(0, 4).map(s => String(s).trim()).filter(Boolean)
      : (Array.isArray(existing?.synonyms) ? existing.synonyms.slice(0, 4) : []);
    if (syns.length) target.synonyms = [...new Set(syns)];
    if (opts.visual?.src) {
      const src = String(opts.visual.src).trim();
      if (src.length <= 360) {
        target.visual = {
          src,
          caption: pickStr(opts.visual.caption, '', 110),
          credit: pickStr(opts.visual.credit, '', 48),
          kind: opts.visual.kind || 'photo',
        };
      }
    } else if (existing?.visual?.src) {
      target.visual = existing.visual;
    }
    if (opts.geo && Number.isFinite(Number(opts.geo.lat)) && Number.isFinite(Number(opts.geo.lon))) {
      target.geo = {
        lat: Math.round(Number(opts.geo.lat) * 10000) / 10000,
        lon: Math.round(Number(opts.geo.lon) * 10000) / 10000,
        zoom: Number(opts.geo.zoom) || 6,
        region: pickStr(opts.geo.region, '', 56),
      };
    } else if (existing?.geo) {
      target.geo = existing.geo;
    }
    if (opts.rootConcept?.title && opts.rootConcept?.summary) {
      target.rootConcept = {
        title: pickStr(opts.rootConcept.title, '', 64),
        summary: pickStr(opts.rootConcept.summary, '', 200),
      };
    } else if (existing?.rootConcept) {
      target.rootConcept = existing.rootConcept;
    }
    if (target.definition) target.definition = pickStr(target.definition, '', 340);
  }

  saveVocabWord(word, { definition = '', bookId = '', chapterCode = '', chapterNumber = 0, blockIndex = null, status = 'learning', isCard = true, userNote, aliases, category, personMeta, etymology, translation, phonetic, lang, synonyms, contextSentence, visual, geo, rootConcept } = {}) {
    const clean = cleanTermText(word);
    if (!clean) return null;
    const id = GistSync.vocabId(clean);
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    const existing = this.state.concepts[id];
    const books = new Set(existing?.books || []);
    if (bookId) books.add(bookId);
    const seenIn = updateSeenIn(existing?.seenIn, { bookId, chapterCode, chapterNumber, blockIndex });
    const mergedAliases = [...new Set([...(existing?.aliases || []), ...(aliases || []), clean])];
    const next = {
      ...(existing || {}),
      id,
      kind: 'vocab',
      word: clean,
      title: existing?.title || clean,
      definition: definition || existing?.definition || '',
      aliases: mergedAliases,
      chapterCode: chapterCode || existing?.chapterCode || '',
      chapterNumber: chapterNumber || existing?.chapterNumber || 0,
      blockIndex: existing?.blockIndex != null ? existing.blockIndex : (blockIndex != null ? Number(blockIndex) : null),
      status: normalizeConceptStatus(status),
      level: existing?.level ?? (status === 'known' ? 4 : 1),
      isCard: Boolean(isCard),
      source: 'explicit',
      books: [...books],
      seenIn,
      cards: existing?.cards || [],
      drills: existing?.drills || [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this._applyRichMeta(next, existing, { category: category || 'vocabulario', personMeta, etymology, translation, phonetic, lang, synonyms, contextSentence, visual, geo, rootConcept });
    if (userNote !== undefined) {
      next.userNote = String(userNote || '').trim();
      next.userNoteUpdatedAt = now;
    }
    this.state.concepts[id] = next;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(2500);
    return next;
  }

  saveCustomConcept({ id = '', title = '', definition = '', category = 'conceito', aliases = [], status = 'learning', isCard = true, bookId = '', chapterCode = '', chapterNumber = 0, blockIndex = null, userNote, personMeta, etymology, translation, phonetic, lang, synonyms, contextSentence, visual, geo, rootConcept } = {}) {
    const cleanTitle = cleanTermText(title) || String(title || '').trim();
    if (!cleanTitle) return null;
    const isSingle = !cleanTitle.includes(' ');
    const targetId = id || (isSingle ? GistSync.vocabId(cleanTitle) : GistSync.customConceptId(cleanTitle));
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    const existing = this.state.concepts[targetId];
    const books = new Set(existing?.books || []);
    if (bookId) books.add(bookId);
    const seenIn = updateSeenIn(existing?.seenIn, { bookId, chapterCode, chapterNumber, blockIndex });
    const mergedAliases = [...new Set([...(existing?.aliases || []), ...(aliases || []), cleanTitle])];
    const next = {
      ...(existing || {}),
      id: targetId,
      kind: isSingle && targetId.startsWith('vocab:') ? 'vocab' : 'custom',
      word: isSingle ? cleanTitle : (existing?.word || cleanTitle),
      title: cleanTitle,
      category: category || existing?.category || 'conceito',
      definition: definition !== '' ? String(definition).trim() : (existing?.definition || ''),
      aliases: mergedAliases,
      chapterCode: existing?.chapterCode || chapterCode || '',
      chapterNumber: existing?.chapterNumber || chapterNumber || 0,
      blockIndex: existing?.blockIndex != null ? existing.blockIndex : (blockIndex != null ? Number(blockIndex) : null),
      status: normalizeConceptStatus(status),
      level: existing?.level ?? (status === 'known' ? 4 : 1),
      isCard: Boolean(isCard),
      source: 'explicit',
      books: [...books],
      seenIn,
      cards: existing?.cards || [],
      drills: existing?.drills || [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this._applyRichMeta(next, existing, { category, personMeta, etymology, translation, phonetic, lang, synonyms, contextSentence, visual, geo, rootConcept });
    if (userNote !== undefined) {
      next.userNote = String(userNote || '').trim();
      next.userNoteUpdatedAt = now;
    }
    this.state.concepts[targetId] = next;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(2500);
    return next;
  }

  removeVocabWord(word) {
    const id = GistSync.vocabId(word);
    const rec = this.state.concepts?.[id];
    if (!rec) return;
    const now = new Date().toISOString();
    this.state.concepts[id] = { ...rec, isCard: false, updatedAt: now };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(2500);
  }

  markConceptsPassed(conceptIds = [], bookId = '', { source = 'implicit', chapterCode = '', chapterNumber = 0 } = {}) {
    if (!conceptIds.length) return 0;
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    let changed = 0;
    const updatedIds = [];
    for (const cid of conceptIds) {
      if (!cid) continue;
      const existing = this.state.concepts[cid];
      if (existing) {
        const needBook = bookId && !(existing.books || []).includes(bookId);
        const needStatus = source === 'explicit' && existing.status === 'new';
        if (needBook || needStatus) {
          existing.books = [...new Set([...(existing.books || []), ...(bookId ? [bookId] : [])])];
          if (chapterCode) existing.seenIn = updateSeenIn(existing.seenIn, { bookId, chapterCode, chapterNumber });
          if (needStatus) {
            existing.status = 'known';
            existing.source = 'explicit';
          }
          existing.updatedAt = now;
          updatedIds.push(cid);
          changed++;
        }
        continue;
      }
      this.state.concepts[cid] = {
        id: cid,
        status: 'known',
        level: 4,
        isCard: false,
        source,
        books: bookId ? [bookId] : [],
        seenIn: updateSeenIn({}, { bookId, chapterCode, chapterNumber }),
        createdAt: now,
        updatedAt: now,
      };
      updatedIds.push(cid);
      changed++;
    }
    if (changed > 0) {
      this.state.updatedAt = now;
      this._saveState();
      this._markDirty();
      this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
      this.scheduleSync(2500);
    }
    return changed;
  }

  // Smart Reading & Listening Telemetry Stats (per-device G-Counter synced across PC & mobile)
  _ensureStats() {
    this.state.stats ||= {
      totalReadSec: 0,
      totalListenSec: 0,
      totalWordsRead: 0,
      avgWpm: 0,
      wpmSamples: 0,
      totalCardsReviewed: 0,
      daily: {},
      updatedAt: '',
    };
    this.state.stats.daily ||= {};
    return this.state.stats;
  }

  _ensureDayBucket(stats, key) {
    const day = stats.daily[key] || { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0, byDevice: {} };
    day.byDevice ||= {};
    if (!day.byDevice[this.deviceId]) {
      const hasAnyDevice = Object.keys(day.byDevice).length > 0;
      day.byDevice[this.deviceId] = hasAnyDevice
        ? { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0 }
        : {
            readSec: Number(day.readSec) || 0,
            listenSec: Number(day.listenSec) || 0,
            wordsRead: Number(day.wordsRead) || 0,
            cardsReviewed: Number(day.cardsReviewed) || 0,
          };
    }
    stats.daily[key] = day;
    return day;
  }

  getStats() {
    return this._ensureStats();
  }

  addStudyTime({ readSec = 0, listenSec = 0 } = {}, date = new Date(), { deferPush = false } = {}) {
    const r = Math.max(0, Math.round(Number(readSec) || 0));
    const l = Math.max(0, Math.round(Number(listenSec) || 0));
    if (!r && !l) return;
    const stats = this._ensureStats();
    const key = localDayKey(date);
    const day = this._ensureDayBucket(stats, key);
    const dev = day.byDevice[this.deviceId];
    dev.readSec = (Number(dev.readSec) || 0) + r;
    dev.listenSec = (Number(dev.listenSec) || 0) + l;
    const totals = sumDeviceTotals(day.byDevice);
    day.readSec = totals.readSec;
    day.listenSec = totals.listenSec;
    stats.totalReadSec = (Number(stats.totalReadSec) || 0) + r;
    stats.totalListenSec = (Number(stats.totalListenSec) || 0) + l;
    const now = new Date().toISOString();
    stats.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    if (!deferPush) {
      this._broadcast({ type: 'state-mutated', state: this.state, keys: ['stats'] });
      this.scheduleSync(PASSIVE_SYNC_DELAY_MS);
    }
  }

  recordReadingSpeed(wpm, wordsRead = 0, date = new Date()) {
    const speed = Math.round(Number(wpm) || 0);
    if (speed < 60 || speed > 700) return;
    const stats = this._ensureStats();
    const samples = Number(stats.wpmSamples) || 0;
    stats.avgWpm = samples === 0 ? speed : Math.round(stats.avgWpm * 0.75 + speed * 0.25);
    stats.wpmSamples = samples + 1;
    const w = Math.max(0, Math.round(Number(wordsRead) || 0));
    stats.totalWordsRead = (Number(stats.totalWordsRead) || 0) + w;
    const key = localDayKey(date);
    const day = this._ensureDayBucket(stats, key);
    const dev = day.byDevice[this.deviceId];
    dev.wordsRead = (Number(dev.wordsRead) || 0) + w;
    day.wordsRead = sumDeviceTotals(day.byDevice).wordsRead;
    const now = new Date().toISOString();
    stats.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['stats'] });
    this.scheduleSync(PASSIVE_SYNC_DELAY_MS);
  }

  recordCardReview(date = new Date()) {
    const stats = this._ensureStats();
    const key = localDayKey(date);
    const day = this._ensureDayBucket(stats, key);
    const dev = day.byDevice[this.deviceId];
    dev.cardsReviewed = (Number(dev.cardsReviewed) || 0) + 1;
    day.cardsReviewed = sumDeviceTotals(day.byDevice).cardsReviewed;
    stats.totalCardsReviewed = (Number(stats.totalCardsReviewed) || 0) + 1;
    const now = new Date().toISOString();
    stats.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['stats'] });
    this.scheduleSync(2500);
  }

  _mergeRemote(remote, { fromBroadcast = false } = {}) {
    if (!remote || typeof remote !== 'object') return { changed: false, changedKeys: [], localAhead: false };
    let localAheadOfRemote = false;
    const changedKeys = new Set();

    const merged = {
      version: 7,
      updatedAt: this.state.updatedAt || remote.updatedAt || new Date().toISOString(),
      books: {},
      positions: { ...(this.state.positions || {}) },
      readerPositions: JSON.parse(JSON.stringify(this.state.readerPositions || {})),
      fsrs: { ...(this.state.fsrs || {}) },
      highlights: { ...(this.state.highlights || {}) },
      concepts: { ...(this.state.concepts || {}) },
      bookmarks: { ...(this.state.bookmarks || {}) },
      stats: JSON.parse(JSON.stringify(this._ensureStats())),
      preferences: { values: { ...(this.state.preferences?.values || {}) }, updatedAt: this.state.preferences?.updatedAt || '' },
      history: [],
      historyClearedAt: this.state.historyClearedAt || '',
    };

    const allBookIds = new Set([...Object.keys(this.state.books || {}), ...Object.keys(remote.books || {})]);
    for (const bookId of allBookIds) {
      const localRec = this.state.books?.[bookId];
      const remoteRec = remote.books?.[bookId];
      const localStates = this._normalizeChapterStates(localRec);
      const remoteStates = this._normalizeChapterStates(remoteRec);
      const combined = {};
      for (const code of new Set([...Object.keys(localStates), ...Object.keys(remoteStates)])) {
        const l = localStates[code];
        const r = remoteStates[code];
        if (!l) { combined[code] = r; changedKeys.add('books'); }
        else if (!r) { combined[code] = l; localAheadOfRemote = true; }
        else {
          const rTs = Date.parse(r.updatedAt || '') || 0;
          const lTs = Date.parse(l.updatedAt || '') || 0;
          if (rTs > lTs) {
            combined[code] = r;
            if (l.completed !== r.completed) changedKeys.add('books');
          } else {
            combined[code] = l;
            if (lTs > rTs) localAheadOfRemote = true;
          }
        }
      }
      const maxTs = Math.max(Date.parse(localRec?.updatedAt || '') || 0, Date.parse(remoteRec?.updatedAt || '') || 0);
      const bookEntry = { chapterStates: combined, completedChapters: [], updatedAt: maxTs ? new Date(maxTs).toISOString() : '' };
      this._deriveCompleted(bookEntry);
      merged.books[bookId] = bookEntry;
    }

    for (const [bookId, rPos] of Object.entries(remote.positions || {})) {
      const lPos = merged.positions[bookId];
      const rTs = Date.parse(rPos?.updatedAt || '') || 0;
      const lTs = Date.parse(lPos?.updatedAt || '') || 0;
      if (!lPos || rTs > lTs) {
        merged.positions[bookId] = rPos;
        changedKeys.add('positions');
      } else if (lTs > rTs) localAheadOfRemote = true;
    }
    for (const bookId of Object.keys(this.state.positions || {})) {
      if (!remote.positions?.[bookId]) localAheadOfRemote = true;
    }

    for (const [bookId, rChapters] of Object.entries(remote.readerPositions || {})) {
      merged.readerPositions[bookId] ||= {};
      for (const [code, rPos] of Object.entries(rChapters || {})) {
        const lPos = merged.readerPositions[bookId][code];
        const rTs = Date.parse(rPos?.updatedAt || '') || 0;
        const lTs = Date.parse(lPos?.updatedAt || '') || 0;
        if (!lPos || rTs > lTs) {
          merged.readerPositions[bookId][code] = rPos;
          changedKeys.add('readerPositions');
        } else if (lTs > rTs) localAheadOfRemote = true;
      }
    }
    for (const [bookId, lChapters] of Object.entries(this.state.readerPositions || {})) {
      for (const code of Object.keys(lChapters || {})) {
        if (!remote.readerPositions?.[bookId]?.[code]) localAheadOfRemote = true;
      }
    }

    for (const [cardId, rFsrs] of Object.entries(remote.fsrs || {})) {
      const lFsrs = merged.fsrs[cardId];
      const rt = Date.parse(rFsrs?.updatedAt || rFsrs?.last_review || '') || 0;
      const lt = Date.parse(lFsrs?.updatedAt || lFsrs?.last_review || '') || 0;
      if (!lFsrs || rt > lt) {
        merged.fsrs[cardId] = rFsrs;
        changedKeys.add('fsrs');
      } else if (lt > rt) localAheadOfRemote = true;
    }
    for (const cardId of Object.keys(this.state.fsrs || {})) {
      if (!remote.fsrs?.[cardId]) localAheadOfRemote = true;
    }

    for (const [hlId, rHl] of Object.entries(remote.highlights || {})) {
      const lHl = merged.highlights[hlId];
      if (!lHl) {
        merged.highlights[hlId] = rHl;
        changedKeys.add('highlights');
        continue;
      }
      const rt = Date.parse(rHl?.updatedAt || rHl?.createdAt || '') || 0;
      const lt = Date.parse(lHl?.updatedAt || lHl?.createdAt || '') || 0;
      if (lt > rt) localAheadOfRemote = true;
      if (rt > lt) changedKeys.add('highlights');
      const base = rt > lt ? { ...lHl, ...rHl } : { ...rHl, ...lHl };
      const rAiTs = Date.parse(rHl?.ai?.updatedAt || '') || 0;
      const lAiTs = Date.parse(lHl?.ai?.updatedAt || '') || 0;
      if (rHl?.ai && rAiTs > lAiTs) { base.ai = rHl.ai; changedKeys.add('highlights'); }
      else if (rHl?.ai && rAiTs >= lAiTs) base.ai = rHl.ai;
      else if (lHl?.ai) { base.ai = lHl.ai; if (lAiTs > rAiTs) localAheadOfRemote = true; }
      const latestAiTs = Date.parse(base.ai?.updatedAt || '') || 0;
      const lSeenTs = Date.parse(lHl.aiSeenAt || '') || 0;
      const rSeenTs = Date.parse(rHl.aiSeenAt || '') || 0;
      const bestSeenTs = Math.max(lSeenTs, rSeenTs);
      if (bestSeenTs > 0) {
        base.aiSeenAt = new Date(bestSeenTs).toISOString();
        const prevAiSeen = Boolean(lHl.aiSeen);
        base.aiSeen = bestSeenTs >= latestAiTs;
        if (rSeenTs > lSeenTs && base.aiSeen !== prevAiSeen) changedKeys.add('highlights');
        if (lSeenTs > rSeenTs) localAheadOfRemote = true;
      } else {
        base.aiSeen = Boolean(lHl.aiSeen || rHl.aiSeen);
      }
      const rNoteTs = Date.parse(rHl?.noteUpdatedAt || '') || 0;
      const lNoteTs = Date.parse(lHl?.noteUpdatedAt || '') || 0;
      if (rNoteTs > lNoteTs) {
        base.userNote = rHl.userNote || '';
        base.noteUpdatedAt = rHl.noteUpdatedAt;
        changedKeys.add('highlights');
      } else if (lNoteTs > rNoteTs) {
        base.userNote = lHl.userNote || '';
        base.noteUpdatedAt = lHl.noteUpdatedAt;
        localAheadOfRemote = true;
      } else if (rHl.userNote && !lHl.userNote) {
        base.userNote = rHl.userNote;
      }
      merged.highlights[hlId] = base;
    }
    for (const hlId of Object.keys(this.state.highlights || {})) {
      if (!remote.highlights?.[hlId]) localAheadOfRemote = true;
    }

    for (const [bmId, rBm] of Object.entries(remote.bookmarks || {})) {
      const lBm = merged.bookmarks[bmId];
      const rt = Date.parse(rBm?.updatedAt || '') || Number(rBm?.createdAt) || 0;
      const lt = Date.parse(lBm?.updatedAt || '') || Number(lBm?.createdAt) || 0;
      if (!lBm || rt > lt) {
        merged.bookmarks[bmId] = rBm;
        changedKeys.add('bookmarks');
      } else if (lt > rt) localAheadOfRemote = true;
    }
    for (const bmId of Object.keys(this.state.bookmarks || {})) {
      if (!remote.bookmarks?.[bmId]) localAheadOfRemote = true;
    }

    for (const [cid, rCon] of Object.entries(remote.concepts || {})) {
      const lCon = merged.concepts[cid];
      if (!lCon) {
        merged.concepts[cid] = rCon;
        changedKeys.add('concepts');
        continue;
      }
      const lExplicit = lCon.source === 'explicit';
      const rExplicit = rCon.source === 'explicit';
      let base;
      if (lExplicit && !rExplicit) {
        base = { ...rCon, ...lCon };
        localAheadOfRemote = true;
      } else if (rExplicit && !lExplicit) {
        base = { ...lCon, ...rCon };
        changedKeys.add('concepts');
      } else {
        const rt = Date.parse(rCon?.updatedAt || rCon?.createdAt || '') || 0;
        const lt = Date.parse(lCon?.updatedAt || lCon?.createdAt || '') || 0;
        if (lt > rt) localAheadOfRemote = true;
        if (rt > lt) changedKeys.add('concepts');
        base = rt > lt ? { ...lCon, ...rCon } : { ...rCon, ...lCon };
      }
      base.books = [...new Set([...(lCon.books || []), ...(rCon.books || [])])];
      base.seenIn = mergeSeenIn(lCon.seenIn, rCon.seenIn);
      if (lCon.aliases?.length || rCon.aliases?.length) {
        base.aliases = [...new Set([...(lCon.aliases || []), ...(rCon.aliases || [])])];
      }
      // Preserve independent userNote LWW
      const rNoteTs = Date.parse(rCon?.userNoteUpdatedAt || '') || 0;
      const lNoteTs = Date.parse(lCon?.userNoteUpdatedAt || '') || 0;
      if (rNoteTs > lNoteTs) {
        base.userNote = rCon.userNote || '';
        base.userNoteUpdatedAt = rCon.userNoteUpdatedAt;
        changedKeys.add('concepts');
      } else if (lNoteTs > rNoteTs) {
        base.userNote = lCon.userNote || '';
        base.userNoteUpdatedAt = lCon.userNoteUpdatedAt;
        localAheadOfRemote = true;
      }
      // Preserve server-agent enrichment (cards, drills, conceptId) independently
      const rEnrTs = Date.parse(rCon?.enrichmentUpdatedAt || '') || 0;
      const lEnrTs = Date.parse(lCon?.enrichmentUpdatedAt || '') || 0;
      if (rEnrTs > lEnrTs) {
        if (Array.isArray(rCon.cards) && rCon.cards.length) base.cards = rCon.cards;
        if (Array.isArray(rCon.drills) && rCon.drills.length) base.drills = rCon.drills;
        if (rCon.conceptId) base.conceptId = rCon.conceptId;
        base.enrichmentUpdatedAt = rCon.enrichmentUpdatedAt;
        changedKeys.add('concepts');
      } else if (lEnrTs > rEnrTs) {
        if (Array.isArray(lCon.cards) && lCon.cards.length) base.cards = lCon.cards;
        if (Array.isArray(lCon.drills) && lCon.drills.length) base.drills = lCon.drills;
        if (lCon.conceptId) base.conceptId = lCon.conceptId;
        base.enrichmentUpdatedAt = lCon.enrichmentUpdatedAt;
        localAheadOfRemote = true;
      } else {
        if ((!base.cards || !base.cards.length) && (rCon.cards?.length || lCon.cards?.length)) {
          base.cards = rCon.cards?.length ? rCon.cards : lCon.cards;
          if (rCon.cards?.length) changedKeys.add('concepts');
        }
        if ((!base.drills || !base.drills.length) && (rCon.drills?.length || lCon.drills?.length)) {
          base.drills = rCon.drills?.length ? rCon.drills : lCon.drills;
          if (rCon.drills?.length) changedKeys.add('concepts');
        }
        if (!base.conceptId && (rCon.conceptId || lCon.conceptId)) {
          base.conceptId = rCon.conceptId || lCon.conceptId;
        }
      }
      // Preserve rich dictionary metadata when either side has it
      for (const rk of ['category', 'personMeta', 'etymology', 'translation', 'phonetic', 'lang', 'contextSentence', 'visual', 'geo', 'rootConcept']) {
        if (base[rk] == null || base[rk] === '') {
          if (rCon[rk] != null && rCon[rk] !== '') {
            base[rk] = rCon[rk];
            changedKeys.add('concepts');
          } else if (lCon[rk] != null && lCon[rk] !== '') {
            base[rk] = lCon[rk];
          }
        }
      }
      if (lCon.synonyms?.length || rCon.synonyms?.length) {
        base.synonyms = [...new Set([...(base.synonyms || []), ...(lCon.synonyms || []), ...(rCon.synonyms || [])])].slice(0, 4);
      }
      merged.concepts[cid] = base;
    }
    for (const cid of Object.keys(this.state.concepts || {})) {
      if (!remote.concepts?.[cid]) localAheadOfRemote = true;
    }

    // Preferences LWW merge
    const lPrefs = this.state.preferences || { values: {}, updatedAt: '' };
    const rPrefs = remote.preferences || null;
    const lPrefTs = Date.parse(lPrefs.updatedAt || '') || 0;
    const rPrefTs = Date.parse(rPrefs?.updatedAt || '') || 0;
    if (rPrefs?.values && rPrefTs > lPrefTs) {
      const clean = {};
      for (const k of SYNCED_PREF_KEYS) {
        if (rPrefs.values[k] !== undefined) clean[k] = rPrefs.values[k];
      }
      merged.preferences = { values: { ...(lPrefs.values || {}), ...clean }, updatedAt: rPrefs.updatedAt };
      changedKeys.add('preferences');
    } else if (lPrefTs > rPrefTs && Object.keys(lPrefs.values || {}).length) {
      localAheadOfRemote = true;
    }

    // History merge (top 100, tombstone-aware)
    const lClr = Date.parse(this.state.historyClearedAt || '') || 0;
    const rClr = Date.parse(remote.historyClearedAt || '') || 0;
    const clrTs = Math.max(lClr, rClr);
    merged.historyClearedAt = clrTs ? new Date(clrTs).toISOString() : '';
    if (lClr > rClr) localAheadOfRemote = true;
    if (rClr > lClr) changedKeys.add('history');

    const byId = new Map();
    const localIds = new Set();
    for (const h of (Array.isArray(this.state.history) ? this.state.history : [])) {
      if (!h?.id) continue;
      const ts = Number(h.updatedAt) || Number(h.startedAt) || 0;
      if (ts <= clrTs) { changedKeys.add('history'); continue; }
      localIds.add(h.id);
      byId.set(h.id, { ...h });
    }
    const remoteHistory = Array.isArray(remote.history) ? remote.history : [];
    for (const h of remoteHistory) {
      if (!h?.id) continue;
      const ts = Number(h.updatedAt) || Number(h.startedAt) || 0;
      if (ts <= clrTs) continue;
      const cur = byId.get(h.id);
      if (!cur) {
        byId.set(h.id, { ...h });
        changedKeys.add('history');
      } else {
        const nextListened = Math.max(Number(cur.listened) || 0, Number(h.listened) || 0);
        const nextUpd = Math.max(Number(cur.updatedAt) || 0, Number(h.updatedAt) || 0);
        if (nextListened > (Number(cur.listened) || 0) || nextUpd > (Number(cur.updatedAt) || 0)) {
          byId.set(h.id, { ...cur, ...h, listened: nextListened, updatedAt: nextUpd });
          changedKeys.add('history');
        } else if ((Number(cur.listened) || 0) > (Number(h.listened) || 0)) {
          localAheadOfRemote = true;
        }
      }
    }
    for (const id of localIds) {
      if (!remoteHistory.some(r => r?.id === id)) localAheadOfRemote = true;
    }
    merged.history = [...byId.values()]
      .filter(h => (Number(h.listened) || 0) > 0.5)
      .sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
      .slice(0, HISTORY_LIMIT);

    // Stats per-device G-Counter merge
    if (remote.stats && typeof remote.stats === 'object') {
      const ls = merged.stats;
      const rs = remote.stats;
      const allDays = new Set([...Object.keys(ls.daily || {}), ...Object.keys(rs.daily || {})]);
      const daily = {};
      let sumRead = 0;
      let sumListen = 0;
      let sumWords = 0;
      let sumCards = 0;
      for (const dk of allDays) {
        const ld = ls.daily?.[dk] || {};
        const rd = rs.daily?.[dk] || {};
        const allDevs = new Set([...Object.keys(ld.byDevice || {}), ...Object.keys(rd.byDevice || {})]);
        const byDevice = {};
        for (const devId of allDevs) {
          const lDev = ld.byDevice?.[devId] || {};
          const rDev = rd.byDevice?.[devId] || {};
          byDevice[devId] = {
            readSec: Math.max(Number(lDev.readSec) || 0, Number(rDev.readSec) || 0),
            listenSec: Math.max(Number(lDev.listenSec) || 0, Number(rDev.listenSec) || 0),
            wordsRead: Math.max(Number(lDev.wordsRead) || 0, Number(rDev.wordsRead) || 0),
            cardsReviewed: Math.max(Number(lDev.cardsReviewed) || 0, Number(rDev.cardsReviewed) || 0),
          };
          if (byDevice[devId].readSec > (Number(rDev.readSec) || 0) || byDevice[devId].listenSec > (Number(rDev.listenSec) || 0)) {
            localAheadOfRemote = true;
          }
          if (byDevice[devId].readSec > (Number(lDev.readSec) || 0) || byDevice[devId].listenSec > (Number(lDev.listenSec) || 0) || byDevice[devId].cardsReviewed > (Number(lDev.cardsReviewed) || 0)) {
            changedKeys.add('stats');
          }
        }
        const legacy = {
          readSec: Math.max(Number(ld.readSec) || 0, Number(rd.readSec) || 0),
          listenSec: Math.max(Number(ld.listenSec) || 0, Number(rd.listenSec) || 0),
          wordsRead: Math.max(Number(ld.wordsRead) || 0, Number(rd.wordsRead) || 0),
          cardsReviewed: Math.max(Number(ld.cardsReviewed) || 0, Number(rd.cardsReviewed) || 0),
        };
        const totals = sumDeviceTotals(byDevice, legacy);
        daily[dk] = allDevs.size ? { ...totals, byDevice } : totals;
        if (totals.readSec > (Number(rd.readSec) || 0) || totals.listenSec > (Number(rd.listenSec) || 0)) localAheadOfRemote = true;
        if (totals.readSec > (Number(ld.readSec) || 0) || totals.listenSec > (Number(ld.listenSec) || 0) || totals.cardsReviewed > (Number(ld.cardsReviewed) || 0)) changedKeys.add('stats');
        sumRead += totals.readSec;
        sumListen += totals.listenSec;
        sumWords += totals.wordsRead;
        sumCards += totals.cardsReviewed;
      }
      const rTs = Date.parse(rs.updatedAt || '') || 0;
      const lTs = Date.parse(ls.updatedAt || '') || 0;
      merged.stats = {
        totalReadSec: Math.max(sumRead, Number(ls.totalReadSec) || 0, Number(rs.totalReadSec) || 0),
        totalListenSec: Math.max(sumListen, Number(ls.totalListenSec) || 0, Number(rs.totalListenSec) || 0),
        totalWordsRead: Math.max(sumWords, Number(ls.totalWordsRead) || 0, Number(rs.totalWordsRead) || 0),
        avgWpm: rTs > lTs ? (Number(rs.avgWpm) || Number(ls.avgWpm) || 0) : (Number(ls.avgWpm) || Number(rs.avgWpm) || 0),
        wpmSamples: Math.max(Number(ls.wpmSamples) || 0, Number(rs.wpmSamples) || 0),
        totalCardsReviewed: Math.max(sumCards, Number(ls.totalCardsReviewed) || 0, Number(rs.totalCardsReviewed) || 0),
        daily,
        updatedAt: rTs > lTs ? (rs.updatedAt || '') : (ls.updatedAt || ''),
      };
    }

    this.state = merged;
    this._saveState();
    if (localAheadOfRemote && !fromBroadcast) this._markDirty();
    return { changed: changedKeys.size > 0, changedKeys: [...changedKeys], localAhead: localAheadOfRemote };
  }

  _normalizeChapterStates(rec) {
    if (!rec) return {};
    if (rec.chapterStates && typeof rec.chapterStates === 'object') return { ...rec.chapterStates };
    const fallbackTs = rec.updatedAt || '1970-01-01T00:00:00Z';
    const out = {};
    for (const code of rec.completedChapters || []) out[code] = { completed: true, updatedAt: fallbackTs };
    return out;
  }

  scheduleSync(delayMs = 2500) {
    if (!this.isConfigured() || this.fatalError) return;
    const now = Date.now();
    let effective = Math.max(0, Number(delayMs) || 0);
    if (this.pushCooldownUntil > now) {
      effective = Math.max(effective, this.pushCooldownUntil - now);
    } else if (this.retryAttempt > 0 && this.nextRetryAt > now) {
      effective = Math.max(effective, this.nextRetryAt - now);
    }
    if (this.lastPushAt > 0) {
      const sincePush = now - this.lastPushAt;
      if (sincePush < MIN_PUSH_GAP_MS) {
        effective = Math.max(effective, MIN_PUSH_GAP_MS - sincePush);
      }
    }
    const targetDue = now + effective;
    if (this.pushTimer && this.pushDueAt > 0 && this.pushDueAt <= targetDue) return;
    clearTimeout(this.pushTimer);
    this.pushDueAt = targetDue;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.pushDueAt = 0;
      void this.sync({ reason: 'mutation' });
    }, effective);
  }

  async pull({ bypassEtag = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && navigator.onLine === false)) {
      return { ok: false, modified: false, changedKeys: [] };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.config.token}`,
      };
      if (!bypassEtag && this.etag && this.state.updatedAt) {
        headers['If-None-Match'] = this.etag;
      }
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        headers,
        cache: 'no-store',
        signal: ctrl.signal,
      });
      clearTimeout(timer);

      const inCooldown = this.pushCooldownUntil > Date.now();

      // Zero-quota 304 Not Modified: cloud state unchanged
      if (res.status === 304) {
        this.lastSyncAt = Date.now();
        this.fatalError = false;
        if (!inCooldown) {
          this.lastError = '';
          this.retryAttempt = 0;
        }
        this._broadcast({ type: 'sync-heartbeat', at: this.lastSyncAt, etag: this.etag });
        return { ok: true, modified: false, changedKeys: [] };
      }

      if (!res.ok) {
        const bodyText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        const info = classifyHttpError(res, bodyText);
        this.fatalError = info.fatal;
        this.lastError = info.message;
        if (info.rateLimited) {
          this.rateLimitAttempt = Math.min(this.rateLimitAttempt + 1, RATE_LIMIT_BACKOFF_MS.length);
          const waitMs = Math.max(info.retryAfterMs, RATE_LIMIT_BACKOFF_MS[this.rateLimitAttempt - 1]);
          this.pushCooldownUntil = Date.now() + waitMs;
          this._scheduleBackoffRetry(waitMs);
        } else if (!info.fatal) {
          this._scheduleBackoffRetry(info.retryAfterMs);
        }
        return { ok: false, modified: false, changedKeys: [], fatal: info.fatal, rateLimited: info.rateLimited };
      }

      const gist = await res.json();
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const file = gist.files?.[fileName] || Object.values(gist.files || {})[0];
      let content = file?.content || '';
      if (file?.truncated && file?.raw_url) {
        const rawRes = await fetch(file.raw_url, { cache: 'no-store' });
        if (rawRes.ok) content = await rawRes.text();
      }

      let mergeRes = { changed: false, changedKeys: [], localAhead: false };
      if (content) mergeRes = this._mergeRemote(JSON.parse(content.replace(/^\uFEFF/, '')));

      const nextEtag = res.headers?.get?.('etag') || '';
      if (nextEtag) {
        this.etag = nextEtag;
        safeSetItem(ETAG_KEY, nextEtag);
      }

      this.lastSyncAt = Date.now();
      this.fatalError = false;
      if (!inCooldown) {
        this.lastError = '';
        this.retryAttempt = 0;
      }

      if (mergeRes.changed) {
        this._emitSyncChange('remote', mergeRes.changedKeys);
        this._broadcast({ type: 'sync-complete', state: this.state, etag: this.etag, lastSyncAt: this.lastSyncAt, dirty: this.dirty });
      } else {
        this._broadcast({ type: 'sync-heartbeat', at: this.lastSyncAt, etag: this.etag });
      }
      return { ok: true, modified: mergeRes.changed, changedKeys: mergeRes.changedKeys };
    } catch (err) {
      clearTimeout(timer);
      this.lastError = err.name === 'AbortError' ? 'Tempo esgotado ao ler progresso.' : (err.message || 'Erro ao ler progresso.');
      this._scheduleBackoffRetry();
      return { ok: false, modified: false, changedKeys: [] };
    }
  }

  async push({ keepalive = false, force = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && navigator.onLine === false)) {
      this._markDirty();
      return false;
    }
    const now = Date.now();
    if (!force && this.pushCooldownUntil > now) {
      this._markDirty();
      this.scheduleSync(this.pushCooldownUntil - now);
      return false;
    }
    const revAtStart = this.localRevision;
    const stateJson = JSON.stringify(this.state);
    if (!force && this.lastPushAt > 0 && stateJson === this.lastPushedStateJson) {
      this._clearDirty(revAtStart);
      return true;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const fileName = this.config.gistFile || 'leitura-progress.json';
      // Compact JSON cuts payload ~40% so keepalive (< 64KB) succeeds reliably on tab close
      const bodyStr = JSON.stringify({ files: { [fileName]: { content: stateJson } } });
      const opts = {
        method: 'PATCH',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
        },
        body: bodyStr,
        signal: ctrl.signal,
      };
      const byteLen = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(bodyStr).length : bodyStr.length * 2;
      if (keepalive && byteLen < 60_000) opts.keepalive = true;
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, opts);
      clearTimeout(timer);
      if (!res.ok) {
        const bodyText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        const info = classifyHttpError(res, bodyText);
        this.fatalError = info.fatal;
        this.lastError = info.message;
        this._markDirty();
        if (info.rateLimited) {
          this.rateLimitAttempt = Math.min(this.rateLimitAttempt + 1, RATE_LIMIT_BACKOFF_MS.length);
          const waitMs = Math.max(info.retryAfterMs, RATE_LIMIT_BACKOFF_MS[this.rateLimitAttempt - 1]);
          this.pushCooldownUntil = Date.now() + waitMs;
          this._scheduleBackoffRetry(waitMs);
        } else if (!info.fatal) {
          this._scheduleBackoffRetry(info.retryAfterMs);
        }
        return false;
      }

      const nextEtag = res.headers?.get?.('etag') || '';
      if (nextEtag && this.localRevision === revAtStart) {
        this.etag = nextEtag;
        safeSetItem(ETAG_KEY, nextEtag);
      }

      this.lastPushAt = Date.now();
      this.lastPushedStateJson = stateJson;
      this.pushCooldownUntil = 0;
      this.rateLimitAttempt = 0;
      this._clearDirty(revAtStart);
      this.lastSyncAt = this.lastPushAt;
      this.lastError = '';
      this.fatalError = false;
      this.retryAttempt = 0;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this._broadcast({ type: 'sync-complete', state: this.state, etag: this.etag, lastSyncAt: this.lastSyncAt, dirty: this.dirty });
      return true;
    } catch (err) {
      clearTimeout(timer);
      this._markDirty();
      this.lastError = err.name === 'AbortError' ? 'Tempo esgotado ao salvar progresso.' : (err.message || 'Erro ao salvar progresso.');
      this._scheduleBackoffRetry();
      return false;
    }
  }

  flushKeepalive() {
    if (!this.dirty || !this.isConfigured() || this.fatalError) return;
    if (this.activeSync || !this.lastSyncAt || this.pushCooldownUntil > Date.now()) return;
    if (Date.now() - this.lastSyncAt > 45000) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = null;
    this.pushDueAt = 0;
    void this.push({ keepalive: true });
  }

  async sync({ forcePush = false, bypassEtag = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && navigator.onLine === false)) return false;
    if (this.activeSync) {
      this.followUpSync = {
        forcePush: Boolean(this.followUpSync?.forcePush || forcePush),
        bypassEtag: Boolean(this.followUpSync?.bypassEtag || bypassEtag),
      };
      return this.activeSync;
    }
    if (forcePush) {
      this.fatalError = false;
      this.pushCooldownUntil = 0;
      this.rateLimitAttempt = 0;
      this.retryAttempt = 0;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.syncing = true;
    this._emitStatus();
    this.activeSync = (async () => {
      const pulled = await this.pull({ bypassEtag });
      if (!pulled.ok) return false;
      if (this.dirty || forcePush) {
        if (!forcePush && Date.now() < this.pushCooldownUntil) {
          this.scheduleSync(this.pushCooldownUntil - Date.now());
          return false;
        }
        return await this.push({ force: forcePush });
      }
      return true;
    })().finally(() => {
      this.syncing = false;
      this.activeSync = null;
      this._emitStatus();
      if (this.followUpSync && !this.fatalError && this.retryAttempt === 0 && Date.now() >= this.pushCooldownUntil && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const next = this.followUpSync;
        this.followUpSync = null;
        void this.sync(next);
      } else {
        this.followUpSync = null;
      }
    });
    return this.activeSync;
  }
}
