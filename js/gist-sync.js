const STORAGE_KEY = 'leitura.sync.config.v1';
const STATE_KEY = 'leitura.study.state.v1';
const DIRTY_KEY = 'leitura.sync.dirty.v1';

const defaultState = () => ({
  version: 5,
  updatedAt: '',
  books: {},
  positions: {},
  readerPositions: {},
  fsrs: {},
  highlights: {},
  concepts: {},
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

function httpErrorMessage(status) {
  if (status === 401) return 'Token GitHub inválido ou expirado.';
  if (status === 403) return 'Sem permissão para acessar este Gist. Verifique o escopo Gists.';
  if (status === 404) return 'Gist não encontrado. Verifique o ID configurado.';
  return `Erro de sincronização (HTTP ${status}).`;
}

export class GistSync {
  constructor() {
    this.config = this._loadConfig();
    this.state = this._loadState();
    this.dirty = safeGetItem(DIRTY_KEY) === '1';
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
    this.dirty = true;
    safeSetItem(DIRTY_KEY, '1');
  }

  _clearDirty() {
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

  // Reader highlights & user-created passage cards
  listHighlights(bookId = null, chapterCode = null) {
    const all = Object.values(this.state.highlights || {}).filter(h => h && !h.deleted);
    return all
      .filter(h => (!bookId || h.bookId === bookId) && (!chapterCode || h.chapterCode === chapterCode))
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
  }

  saveHighlight({ id, bookId, bookTitle, chapterCode, chapterNumber, section, blockIndex, quote, isCard = false, cardFront = '', cardBack = '', cardDetail = '' }) {
    const now = new Date().toISOString();
    const cleanQuote = String(quote || '').trim();
    const wordCount = cleanQuote ? cleanQuote.split(/\s+/).length : 0;
    const kind = wordCount <= 2 && !/[.!?]/.test(cleanQuote) ? 'word' : 'passage';
    const hlId = id || `hl:${bookId}:${chapterCode}:${Date.now().toString(36)}`;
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
      kind: existing?.kind || kind,
      isCard: Boolean(isCard),
      cardFront: cardFront || existing?.cardFront || '',
      cardBack: cardBack || existing?.cardBack || '',
      cardDetail: cardDetail || existing?.cardDetail || '',
      ai: existing?.ai || null,
      aiSeen: Boolean(existing?.aiSeen),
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
    h.aiSeen = true;
    h.updatedAt = new Date().toISOString();
    this._saveState();
    this._markDirty();
    this.scheduleSync(1500);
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

  // Smart Reading & Listening Telemetry Stats (synced across PC & mobile)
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

  getStats() {
    return this._ensureStats();
  }

  addStudyTime({ readSec = 0, listenSec = 0 } = {}, date = new Date()) {
    const r = Math.max(0, Math.round(Number(readSec) || 0));
    const l = Math.max(0, Math.round(Number(listenSec) || 0));
    if (!r && !l) return;
    const stats = this._ensureStats();
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const day = stats.daily[key] || { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0 };
    day.readSec = (Number(day.readSec) || 0) + r;
    day.listenSec = (Number(day.listenSec) || 0) + l;
    stats.daily[key] = day;
    stats.totalReadSec = (Number(stats.totalReadSec) || 0) + r;
    stats.totalListenSec = (Number(stats.totalListenSec) || 0) + l;
    const now = new Date().toISOString();
    stats.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this.scheduleSync(8000);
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
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const day = stats.daily[key] || { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0 };
    day.wordsRead = (Number(day.wordsRead) || 0) + w;
    stats.daily[key] = day;
    const now = new Date().toISOString();
    stats.updatedAt = now;
    this.state.updatedAt = now;
    this._saveState();
    this._markDirty();
    this.scheduleSync(6000);
  }

  recordCardReview(date = new Date()) {
    const stats = this._ensureStats();
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const day = stats.daily[key] || { readSec: 0, listenSec: 0, wordsRead: 0, cardsReviewed: 0 };
    day.cardsReviewed = (Number(day.cardsReviewed) || 0) + 1;
    stats.daily[key] = day;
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
    const merged = {
      version: 5,
      updatedAt: this.state.updatedAt || remote.updatedAt || new Date().toISOString(),
      books: {},
      positions: { ...(this.state.positions || {}) },
      readerPositions: JSON.parse(JSON.stringify(this.state.readerPositions || {})),
      fsrs: { ...(this.state.fsrs || {}) },
      highlights: { ...(this.state.highlights || {}) },
      concepts: { ...(this.state.concepts || {}) },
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
        else if (!r) combined[code] = l;
        else combined[code] = (Date.parse(r.updatedAt || '') || 0) > (Date.parse(l.updatedAt || '') || 0) ? r : l;
      }
      const maxTs = Math.max(Date.parse(localRec?.updatedAt || '') || 0, Date.parse(remoteRec?.updatedAt || '') || 0);
      const bookEntry = { chapterStates: combined, completedChapters: [], updatedAt: maxTs ? new Date(maxTs).toISOString() : '' };
      this._deriveCompleted(bookEntry);
      merged.books[bookId] = bookEntry;
    }

    for (const [bookId, rPos] of Object.entries(remote.positions || {})) {
      const lPos = merged.positions[bookId];
      if (!lPos || (Date.parse(rPos.updatedAt || '') || 0) > (Date.parse(lPos.updatedAt || '') || 0)) {
        merged.positions[bookId] = rPos;
      }
    }

    for (const [bookId, rChapters] of Object.entries(remote.readerPositions || {})) {
      merged.readerPositions[bookId] ||= {};
      for (const [code, rPos] of Object.entries(rChapters || {})) {
        const lPos = merged.readerPositions[bookId][code];
        if (!lPos || (Date.parse(rPos.updatedAt || '') || 0) > (Date.parse(lPos.updatedAt || '') || 0)) {
          merged.readerPositions[bookId][code] = rPos;
        }
      }
    }

    for (const [cardId, rFsrs] of Object.entries(remote.fsrs || {})) {
      const lFsrs = merged.fsrs[cardId];
      const rt = Date.parse(rFsrs?.updatedAt || rFsrs?.last_review || '') || 0;
      const lt = Date.parse(lFsrs?.updatedAt || lFsrs?.last_review || '') || 0;
      if (!lFsrs || rt > lt) merged.fsrs[cardId] = rFsrs;
    }

    for (const [hlId, rHl] of Object.entries(remote.highlights || {})) {
      const lHl = merged.highlights[hlId];
      if (!lHl) {
        merged.highlights[hlId] = rHl;
        continue;
      }
      const rt = Date.parse(rHl?.updatedAt || rHl?.createdAt || '') || 0;
      const lt = Date.parse(lHl?.updatedAt || lHl?.createdAt || '') || 0;
      const base = rt > lt ? { ...lHl, ...rHl } : { ...rHl, ...lHl };
      // Merge AI enrichment sub-object independently so phone edits never erase Windows NotebookLM notes
      const rAiTs = Date.parse(rHl?.ai?.updatedAt || '') || 0;
      const lAiTs = Date.parse(lHl?.ai?.updatedAt || '') || 0;
      if (rHl?.ai && rAiTs >= lAiTs) base.ai = rHl.ai;
      else if (lHl?.ai) base.ai = lHl.ai;
      base.aiSeen = Boolean(lHl.aiSeen || rHl.aiSeen);
      merged.highlights[hlId] = base;
    }

    for (const [cid, rCon] of Object.entries(remote.concepts || {})) {
      const lCon = merged.concepts[cid];
      if (!lCon) {
        merged.concepts[cid] = rCon;
        continue;
      }
      const rt = Date.parse(rCon?.updatedAt || rCon?.createdAt || '') || 0;
      const lt = Date.parse(lCon?.updatedAt || lCon?.createdAt || '') || 0;
      const base = rt > lt ? { ...lCon, ...rCon } : { ...rCon, ...lCon };
      base.books = [...new Set([...(lCon.books || []), ...(rCon.books || [])])];
      merged.concepts[cid] = base;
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
        daily[dk] = {
          readSec: Math.max(Number(ld.readSec) || 0, Number(rd.readSec) || 0),
          listenSec: Math.max(Number(ld.listenSec) || 0, Number(rd.listenSec) || 0),
          wordsRead: Math.max(Number(ld.wordsRead) || 0, Number(rd.wordsRead) || 0),
          cardsReviewed: Math.max(Number(ld.cardsReviewed) || 0, Number(rd.cardsReviewed) || 0),
        };
        sumRead += daily[dk].readSec;
        sumListen += daily[dk].listenSec;
        sumWords += daily[dk].wordsRead;
        sumCards += daily[dk].cardsReviewed;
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
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.config.token}` },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(httpErrorMessage(res.status));
      const gist = await res.json();
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const file = gist.files?.[fileName] || Object.values(gist.files || {})[0];
      if (file?.content) this._mergeRemote(JSON.parse(file.content.replace(/^\uFEFF/, '')));
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      this.lastError = err.message || 'Erro ao ler progresso.';
      return false;
    }
  }

  async push() {
    if (!this.isConfigured() || (globalThis.navigator && !navigator.onLine)) {
      this._markDirty();
      return false;
    }
    try {
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ files: { [fileName]: { content: JSON.stringify(this.state, null, 2) } } }),
      });
      if (!res.ok) throw new Error(httpErrorMessage(res.status));
      this._clearDirty();
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      this._markDirty();
      this.lastError = err.message || 'Erro ao salvar progresso.';
      return false;
    }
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
