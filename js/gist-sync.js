const STORAGE_KEY = 'leitura.sync.config.v1';
const STATE_KEY = 'leitura.study.state.v1';
const DIRTY_KEY = 'leitura.sync.dirty.v1';
const DEVICE_KEY = 'leitura.device.id.v1';
const ETAG_KEY = 'leitura.sync.etag.v1';
const CHANNEL_NAME = 'leitura-sync-v1';

const POLL_INTERVAL_MS = 25_000;
const MIN_FOCUS_SYNC_GAP_MS = 4_000;
const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000];
const HISTORY_LIMIT = 100;

export const SYNCED_PREF_KEYS = [
  'readerTheme',
  'readerFontSize',
  'readerLineHeight',
  'readerWidth',
  'readerGuides',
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

function httpErrorMessage(status) {
  if (status === 401) return 'Token GitHub inválido ou expirado.';
  if (status === 403) return 'Sem permissão ou limite da API do GitHub atingido.';
  if (status === 404) return 'Gist não encontrado. Verifique o ID configurado.';
  if (status === 422) return 'Conteúdo rejeitado pelo GitHub Gist.';
  if (status === 429) return 'Limite de requisições atingido. Tentando novamente em breve.';
  return `Erro de sincronização (HTTP ${status}).`;
}

function isFatalHttpStatus(status, res) {
  if (status === 401 || status === 404 || status === 422) return true;
  if (status === 403) {
    const rem = res?.headers?.get?.('x-ratelimit-remaining');
    if (rem === '0') return false;
    return true;
  }
  return false;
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
    this.retryTimer = null;
    this.pollTimer = null;
    this.activeSync = null;
    this.followUpSync = null;
    this.syncing = false;
    this.retryAttempt = 0;
    this.nextRetryAt = 0;
    this.fatalError = false;
    this.lastSyncAt = 0;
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
        this.retryAttempt = 0;
        clearTimeout(this.retryTimer);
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
    else if (this.lastError && this.retryTimer) status = 'offline';
    else if (this.dirty) status = 'pending';
    return {
      status,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      dirty: this.dirty,
      fatalError: this.fatalError,
      nextRetryAt: this.nextRetryAt,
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
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (Date.now() - Math.max(this.lastSyncAt, this.lastCrossTabSyncAt) < 20_000) return;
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
      this.scheduleSync(600);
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
    this.scheduleSync(500);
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
    this.scheduleSync(3000);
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
    this.scheduleSync(3500);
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
    this.scheduleSync(1000);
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
    this.scheduleSync(1000);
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
    this.scheduleSync(1000);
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
    this.scheduleSync(600);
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
    this.scheduleSync(6000);
  }

  clearHistory() {
    const now = new Date().toISOString();
    this.state.history = [];
    this.state.historyClearedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['history'] });
    this.scheduleSync(600);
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
    this.scheduleSync(800);
    return this.state.highlights[hlId];
  }

  markHighlightAiSeen(hlId) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted || !h.ai || h.aiSeen) return;
    h.aiSeen = true;
    h.aiSeenAt = new Date().toISOString();
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['highlights'] });
    this.scheduleSync(2000);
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
    this.scheduleSync(800);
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
    this.scheduleSync(800);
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
    this.scheduleSync(800);
  }

  // LingQ-style Concept Knowledge Base (new -> learning | known)
  getConceptRecord(conceptId) {
    return this.state.concepts?.[conceptId] || null;
  }

  getConceptState(conceptId) {
    return this.state.concepts?.[conceptId]?.status || 'new';
  }

  listConceptRecords() {
    return Object.values(this.state.concepts || {}).filter(Boolean);
  }

  saveConceptState(conceptId, { status = 'learning', isCard = false, source = 'explicit', bookId = '' } = {}) {
    if (!conceptId) return null;
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    const existing = this.state.concepts[conceptId];
    const books = new Set(existing?.books || []);
    if (bookId) books.add(bookId);
    this.state.concepts[conceptId] = {
      id: conceptId,
      status: status === 'known' ? 'known' : 'learning',
      isCard: Boolean(isCard),
      source,
      books: [...books],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(800);
    return this.state.concepts[conceptId];
  }

  // Vocabulary words saved explicitly by the user. Stored in the concepts map with id "vocab:<word>".
  // A server agent may append richer cards to `cards` ([{type:'qa', front, back, detail}]).
  static vocabId(word) {
    return `vocab:${String(word || '').trim().toLowerCase()}`;
  }

  saveVocabWord(word, { definition = '', bookId = '', chapterCode = '' } = {}) {
    const clean = String(word || '').trim();
    if (!clean) return null;
    const id = GistSync.vocabId(clean);
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    const existing = this.state.concepts[id];
    const books = new Set(existing?.books || []);
    if (bookId) books.add(bookId);
    this.state.concepts[id] = {
      ...(existing || {}),
      id,
      kind: 'vocab',
      word: clean,
      definition: definition || existing?.definition || '',
      chapterCode: chapterCode || existing?.chapterCode || '',
      status: 'learning',
      isCard: true,
      source: 'explicit',
      books: [...books],
      cards: existing?.cards || [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
    this.scheduleSync(800);
    return this.state.concepts[id];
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
    this.scheduleSync(800);
  }

  markConceptsPassed(conceptIds = [], bookId = '') {
    if (!conceptIds.length) return 0;
    const now = new Date().toISOString();
    this.state.concepts ||= {};
    let changed = 0;
    for (const cid of conceptIds) {
      if (!cid) continue;
      const existing = this.state.concepts[cid];
      if (existing) {
        if (bookId && !(existing.books || []).includes(bookId)) {
          existing.books = [...(existing.books || []), bookId];
          existing.updatedAt = now;
          changed++;
        }
        continue;
      }
      this.state.concepts[cid] = {
        id: cid,
        status: 'known',
        isCard: false,
        source: 'implicit',
        books: bookId ? [bookId] : [],
        createdAt: now,
        updatedAt: now,
      };
      changed++;
    }
    if (changed > 0) {
      this.state.updatedAt = now;
      this._saveState();
      this._markDirty();
      this._broadcast({ type: 'state-mutated', state: this.state, keys: ['concepts'] });
      this.scheduleSync(1500);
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
      this.scheduleSync(8000);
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
    this.scheduleSync(6000);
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
    this.scheduleSync(1500);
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
      else if (lHl?.ai) base.ai = lHl.ai;
      const latestAiTs = Date.parse(base.ai?.updatedAt || '') || 0;
      const bestSeenTs = Math.max(Date.parse(lHl.aiSeenAt || '') || 0, Date.parse(rHl.aiSeenAt || '') || 0);
      if (bestSeenTs > 0) {
        base.aiSeenAt = new Date(bestSeenTs).toISOString();
        base.aiSeen = bestSeenTs >= latestAiTs;
      } else {
        base.aiSeen = Boolean(lHl.aiSeen || rHl.aiSeen);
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

  scheduleSync(delayMs = 800) {
    if (!this.isConfigured() || this.fatalError) return;
    let effective = delayMs;
    if (this.retryAttempt > 0 && this.nextRetryAt > Date.now()) {
      effective = Math.max(delayMs, this.nextRetryAt - Date.now());
    }
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => { void this.sync({ reason: 'mutation' }); }, effective);
  }

  async pull({ bypassEtag = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) {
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

      // Zero-quota 304 Not Modified: cloud state unchanged
      if (res.status === 304) {
        this.lastSyncAt = Date.now();
        this.lastError = '';
        this.fatalError = false;
        this.retryAttempt = 0;
        this._broadcast({ type: 'sync-heartbeat', at: this.lastSyncAt, etag: this.etag });
        return { ok: true, modified: false, changedKeys: [] };
      }

      if (!res.ok) {
        const fatal = isFatalHttpStatus(res.status, res);
        this.fatalError = fatal;
        this.lastError = httpErrorMessage(res.status);
        const retryAfterSec = Number(res.headers?.get?.('retry-after') || 0);
        if (!fatal) this._scheduleBackoffRetry(retryAfterSec * 1000);
        return { ok: false, modified: false, changedKeys: [], fatal };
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
      this.lastError = '';
      this.fatalError = false;
      this.retryAttempt = 0;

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

  async push({ keepalive = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) {
      this._markDirty();
      return false;
    }
    const revAtStart = this.localRevision;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const fileName = this.config.gistFile || 'leitura-progress.json';
      // Compact JSON cuts payload ~40% so keepalive (< 64KB) succeeds reliably on tab close
      const bodyStr = JSON.stringify({ files: { [fileName]: { content: JSON.stringify(this.state) } } });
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
      if (keepalive && bodyStr.length < 60_000) opts.keepalive = true;
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, opts);
      clearTimeout(timer);
      if (!res.ok) {
        const fatal = isFatalHttpStatus(res.status, res);
        this.fatalError = fatal;
        this.lastError = httpErrorMessage(res.status);
        this._markDirty();
        if (!fatal) this._scheduleBackoffRetry();
        return false;
      }

      const nextEtag = res.headers?.get?.('etag') || '';
      if (nextEtag && this.localRevision === revAtStart) {
        this.etag = nextEtag;
        safeSetItem(ETAG_KEY, nextEtag);
      }

      this._clearDirty(revAtStart);
      this.lastSyncAt = Date.now();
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
    clearTimeout(this.pushTimer);
    void this.push({ keepalive: true });
  }

  async sync({ forcePush = false, bypassEtag = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) return false;
    if (this.activeSync) {
      this.followUpSync = {
        forcePush: Boolean(this.followUpSync?.forcePush || forcePush),
        bypassEtag: Boolean(this.followUpSync?.bypassEtag || bypassEtag),
      };
      return this.activeSync;
    }
    this.syncing = true;
    this._emitStatus();
    this.activeSync = (async () => {
      const pulled = await this.pull({ bypassEtag });
      if (!pulled.ok) return false;
      if (this.dirty || forcePush) return await this.push();
      return true;
    })().finally(() => {
      this.syncing = false;
      this.activeSync = null;
      this._emitStatus();
      if (this.followUpSync && !this.fatalError && this.retryAttempt === 0 && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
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
