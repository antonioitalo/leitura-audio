const STORAGE_KEY = 'leitura.sync.config.v1';
const STATE_KEY = 'leitura.study.state.v1';
const DIRTY_KEY = 'leitura.sync.dirty.v1';
const DEVICE_KEY = 'leitura.device.id.v1';

const defaultState = () => ({
  version: 6,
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
});

function safeSetItem(key, value) {
  try { localStorage.setItem(key, value); } catch {}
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
  if (status === 403) return 'Sem permissão para acessar este Gist. Verifique o escopo Gists.';
  if (status === 404) return 'Gist não encontrado. Verifique o ID configurado.';
  return `Erro de sincronização (HTTP ${status}).`;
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

export class GistSync {
  constructor() {
    this.deviceId = getDeviceId();
    this.config = this._loadConfig();
    this.state = this._loadState();
    this.dirty = safeGetItem(DIRTY_KEY) === '1';
    this.localRevision = this.dirty ? 1 : 0;
    this.syncedRevision = 0;
    this.pushTimer = null;
    this.activeSync = null;
    this.lastSyncAt = 0;
    this.lastError = '';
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
  }

  _clearDirty(expectedRevision = this.localRevision) {
    this.syncedRevision = Math.max(this.syncedRevision, expectedRevision);
    if (this.localRevision > expectedRevision) {
      // A mutation arrived mid-flight: stay dirty and schedule follow-up push
      this.dirty = true;
      safeSetItem(DIRTY_KEY, '1');
      this.scheduleSync(600);
      return;
    }
    this.dirty = false;
    safeSetItem(DIRTY_KEY, '0');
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
    if (globalThis.history?.replaceState && globalThis.location) {
      history.replaceState(null, '', location.pathname + location.search + '#library');
    }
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
  }

  clearToken() {
    delete this.config.token;
    this._saveConfig();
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
    this.scheduleSync(4000);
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
    this.scheduleSync(1200);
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
    this.scheduleSync(1000);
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
    this.scheduleSync(800);
    return this.state.highlights[hlId];
  }

  markHighlightAiSeen(hlId) {
    const h = this.state.highlights?.[hlId];
    if (!h || h.deleted || !h.ai || h.aiSeen) return;
    // Do NOT bump h.updatedAt so merely viewing an AI note can never resurrect a deleted highlight
    h.aiSeen = true;
    h.aiSeenAt = new Date().toISOString();
    this._saveState();
    this._markDirty();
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
    this.scheduleSync(800);
    return this.state.concepts[conceptId];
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
      // Seed legacy counter once if no devices were tracked on this day yet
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
    if (!deferPush) this.scheduleSync(8000);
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
    this.scheduleSync(2000);
  }

  _mergeRemote(remote) {
    if (!remote || typeof remote !== 'object') return;
    let localAheadOfRemote = false;

    const merged = {
      version: 6,
      updatedAt: this.state.updatedAt || remote.updatedAt || new Date().toISOString(),
      books: {},
      positions: { ...(this.state.positions || {}) },
      readerPositions: JSON.parse(JSON.stringify(this.state.readerPositions || {})),
      fsrs: { ...(this.state.fsrs || {}) },
      highlights: { ...(this.state.highlights || {}) },
      concepts: { ...(this.state.concepts || {}) },
      bookmarks: { ...(this.state.bookmarks || {}) },
      stats: JSON.parse(JSON.stringify(this._ensureStats())),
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
        if (!l) combined[code] = r;
        else if (!r) { combined[code] = l; localAheadOfRemote = true; }
        else {
          const rTs = Date.parse(r.updatedAt || '') || 0;
          const lTs = Date.parse(l.updatedAt || '') || 0;
          if (rTs > lTs) combined[code] = r;
          else {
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
      if (!lPos || rTs > lTs) merged.positions[bookId] = rPos;
      else if (lTs > rTs) localAheadOfRemote = true;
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
        if (!lPos || rTs > lTs) merged.readerPositions[bookId][code] = rPos;
        else if (lTs > rTs) localAheadOfRemote = true;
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
      if (!lFsrs || rt > lt) merged.fsrs[cardId] = rFsrs;
      else if (lt > rt) localAheadOfRemote = true;
    }
    for (const cardId of Object.keys(this.state.fsrs || {})) {
      if (!remote.fsrs?.[cardId]) localAheadOfRemote = true;
    }

    for (const [hlId, rHl] of Object.entries(remote.highlights || {})) {
      const lHl = merged.highlights[hlId];
      if (!lHl) {
        merged.highlights[hlId] = rHl;
        continue;
      }
      const rt = Date.parse(rHl?.updatedAt || rHl?.createdAt || '') || 0;
      const lt = Date.parse(lHl?.updatedAt || lHl?.createdAt || '') || 0;
      if (lt > rt) localAheadOfRemote = true;
      const base = rt > lt ? { ...lHl, ...rHl } : { ...rHl, ...lHl };
      const rAiTs = Date.parse(rHl?.ai?.updatedAt || '') || 0;
      const lAiTs = Date.parse(lHl?.ai?.updatedAt || '') || 0;
      if (rHl?.ai && rAiTs >= lAiTs) base.ai = rHl.ai;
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
      if (!lBm || rt > lt) merged.bookmarks[bmId] = rBm;
      else if (lt > rt) localAheadOfRemote = true;
    }
    for (const bmId of Object.keys(this.state.bookmarks || {})) {
      if (!remote.bookmarks?.[bmId]) localAheadOfRemote = true;
    }

    for (const [cid, rCon] of Object.entries(remote.concepts || {})) {
      const lCon = merged.concepts[cid];
      if (!lCon) {
        merged.concepts[cid] = rCon;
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
      } else {
        const rt = Date.parse(rCon?.updatedAt || rCon?.createdAt || '') || 0;
        const lt = Date.parse(lCon?.updatedAt || lCon?.createdAt || '') || 0;
        if (lt > rt) localAheadOfRemote = true;
        base = rt > lt ? { ...lCon, ...rCon } : { ...rCon, ...lCon };
      }
      base.books = [...new Set([...(lCon.books || []), ...(rCon.books || [])])];
      merged.concepts[cid] = base;
    }
    for (const cid of Object.keys(this.state.concepts || {})) {
      if (!remote.concepts?.[cid]) localAheadOfRemote = true;
    }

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
        }
        const legacy = {
          readSec: Math.max(Number(ld.readSec) || 0, Number(rd.readSec) || 0),
          listenSec: Math.max(Number(ld.listenSec) || 0, Number(rd.listenSec) || 0),
          wordsRead: Math.max(Number(ld.wordsRead) || 0, Number(rd.wordsRead) || 0),
          cardsReviewed: Math.max(Number(ld.cardsReviewed) || 0, Number(rd.cardsReviewed) || 0),
        };
        const totals = sumDeviceTotals(byDevice, legacy);
        daily[dk] = allDevs.size ? { ...totals, byDevice } : totals;
        if (totals.readSec > (Number(rd.readSec) || 0) || totals.listenSec > (Number(rd.listenSec) || 0)) {
          localAheadOfRemote = true;
        }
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
    if (localAheadOfRemote) this._markDirty();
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
    if (!this.isConfigured()) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => { void this.sync(); }, delayMs);
  }

  async pull() {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.config.token}` },
        cache: 'no-store',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(httpErrorMessage(res.status));
      const gist = await res.json();
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const file = gist.files?.[fileName] || Object.values(gist.files || {})[0];
      let content = file?.content || '';
      if (file?.truncated && file?.raw_url) {
        const rawRes = await fetch(file.raw_url, { cache: 'no-store' });
        if (rawRes.ok) content = await rawRes.text();
      }
      if (content) this._mergeRemote(JSON.parse(content.replace(/^\uFEFF/, '')));
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      clearTimeout(timer);
      this.lastError = err.name === 'AbortError' ? 'Tempo esgotado ao ler progresso.' : (err.message || 'Erro ao ler progresso.');
      return false;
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
      const bodyStr = JSON.stringify({ files: { [fileName]: { content: JSON.stringify(this.state, null, 2) } } });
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
      if (!res.ok) throw new Error(httpErrorMessage(res.status));
      this._clearDirty(revAtStart);
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      clearTimeout(timer);
      this._markDirty();
      this.lastError = err.name === 'AbortError' ? 'Tempo esgotado ao salvar progresso.' : (err.message || 'Erro ao salvar progresso.');
      return false;
    }
  }

  flushKeepalive() {
    if (!this.dirty || !this.isConfigured()) return;
    clearTimeout(this.pushTimer);
    void this.push({ keepalive: true });
  }

  async sync({ forcePush = false } = {}) {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) return false;
    if (this.activeSync) return this.activeSync;
    this.activeSync = (async () => {
      const pulled = await this.pull();
      if (!pulled) return false;
      if (this.dirty || forcePush) return await this.push();
      return true;
    })().finally(() => { this.activeSync = null; });
    return this.activeSync;
  }
}
