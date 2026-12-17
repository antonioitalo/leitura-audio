const STORAGE_KEY = 'leitura.sync.config.v1';
const STATE_KEY = 'leitura.study.state.v1';

const defaultState = () => ({
  version: 1,
  updatedAt: '',
  books: {},
  positions: {},
  quizScores: {},
});

export class GistSync {
  constructor() {
    this.config = this._loadConfig();
    this.state = this._loadState();
    this.pushTimer = null;
    this.lastSyncAt = 0;
    this.lastError = '';
  }

  _loadConfig() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; }
  }

  _saveConfig() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.config));
  }

  _loadState() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
      return parsed && typeof parsed === 'object' ? { ...defaultState(), ...parsed } : defaultState();
    } catch { return defaultState(); }
  }

  _saveState() {
    localStorage.setItem(STATE_KEY, JSON.stringify(this.state));
  }

  applyDefaults({ gistId, gistFile }) {
    let changed = false;
    if (gistId && !this.config.gistId) { this.config.gistId = gistId; changed = true; }
    if (gistFile && !this.config.gistFile) { this.config.gistFile = gistFile; changed = true; }
    if (changed) this._saveConfig();
  }

  checkPairingHash() {
    const hash = location.hash || '';
    const match = hash.match(/pair=([A-Za-z0-9_.\-]+)/);
    if (!match) return false;
    const token = decodeURIComponent(match[1]).trim();
    if (!token) return false;
    this.config.token = token;
    this._saveConfig();
    history.replaceState(null, '', location.pathname + location.search + '#library');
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

  completedChapters(bookId) {
    return new Set(this.state.books?.[bookId]?.completedChapters || []);
  }

  isChapterCompleted(bookId, chapterCode) {
    return this.completedChapters(bookId).has(chapterCode);
  }

  setChapterCompleted(bookId, chapterCode, completed = true) {
    this.state.books ||= {};
    this.state.books[bookId] ||= { completedChapters: [], updatedAt: '' };
    const set = new Set(this.state.books[bookId].completedChapters || []);
    if (completed) set.add(chapterCode);
    else set.delete(chapterCode);
    this.state.books[bookId].completedChapters = [...set];
    this.state.books[bookId].updatedAt = new Date().toISOString();
    this.state.updatedAt = new Date().toISOString();
    this._saveState();
    this.schedulePush();
  }

  savePosition(bookId, { trackIndex, chapterCode, position, duration }) {
    this.state.positions ||= {};
    this.state.positions[bookId] = {
      trackIndex: Number(trackIndex) || 0,
      chapterCode: chapterCode || '',
      position: Math.round((Number(position) || 0) * 10) / 10,
      duration: Math.round((Number(duration) || 0) * 10) / 10,
      updatedAt: new Date().toISOString(),
    };
    this.state.updatedAt = new Date().toISOString();
    this._saveState();
    this.schedulePush(2500);
  }

  getQuizScore(bookId, chapterCode) {
    return this.state.quizScores?.[bookId]?.[chapterCode] || null;
  }

  saveQuizScore(bookId, chapterCode, { score, total }) {
    this.state.quizScores ||= {};
    this.state.quizScores[bookId] ||= {};
    this.state.quizScores[bookId][chapterCode] = {
      score,
      total,
      completedAt: new Date().toISOString(),
    };
    this.state.updatedAt = new Date().toISOString();
    this._saveState();
    this.schedulePush(800);
  }

  _mergeRemote(remote) {
    if (!remote || typeof remote !== 'object') return;
    const merged = {
      version: 1,
      updatedAt: remote.updatedAt || this.state.updatedAt || new Date().toISOString(),
      books: { ...(this.state.books || {}) },
      positions: { ...(this.state.positions || {}) },
      quizScores: { ...(this.state.quizScores || {}) },
    };
    for (const [bookId, rBook] of Object.entries(remote.books || {})) {
      const lBook = merged.books[bookId] || { completedChapters: [], updatedAt: '' };
      const rTime = Date.parse(rBook.updatedAt || '') || 0;
      const lTime = Date.parse(lBook.updatedAt || '') || 0;
      if (rTime > lTime) {
        merged.books[bookId] = { ...rBook, completedChapters: [...new Set(rBook.completedChapters || [])] };
      } else {
        const union = [...new Set([...(lBook.completedChapters || []), ...(rBook.completedChapters || [])])];
        merged.books[bookId] = { ...lBook, completedChapters: union };
      }
    }
    for (const [bookId, rPos] of Object.entries(remote.positions || {})) {
      const lPos = merged.positions[bookId];
      if (!lPos || (Date.parse(rPos.updatedAt || '') || 0) > (Date.parse(lPos.updatedAt || '') || 0)) {
        merged.positions[bookId] = rPos;
      }
    }
    for (const [bookId, rScores] of Object.entries(remote.quizScores || {})) {
      merged.quizScores[bookId] ||= {};
      for (const [code, rScore] of Object.entries(rScores || {})) {
        const lScore = merged.quizScores[bookId][code];
        if (!lScore || (Date.parse(rScore.completedAt || '') || 0) > (Date.parse(lScore.completedAt || '') || 0)) {
          merged.quizScores[bookId][code] = rScore;
        }
      }
    }
    this.state = merged;
    this._saveState();
  }

  async pull() {
    if (!this.isConfigured() || !navigator.onLine) return false;
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.config.token}`,
        },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`GitHub Gist HTTP ${res.status}`);
      const gist = await res.json();
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const file = gist.files?.[fileName] || Object.values(gist.files || {})[0];
      if (file?.content) {
        this._mergeRemote(JSON.parse(file.content));
      }
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      this.lastError = err.message || 'Erro ao ler progresso do Gist.';
      return false;
    }
  }

  schedulePush(delayMs = 500) {
    if (!this.isConfigured()) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => { void this.push(); }, delayMs);
  }

  async push() {
    if (!this.isConfigured() || !navigator.onLine) return false;
    try {
      const fileName = this.config.gistFile || 'leitura-progress.json';
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(this.config.gistId)}`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: {
            [fileName]: {
              content: JSON.stringify(this.state, null, 2),
            },
          },
        }),
      });
      if (!res.ok) throw new Error(`GitHub Gist HTTP ${res.status}`);
      this.lastSyncAt = Date.now();
      this.lastError = '';
      return true;
    } catch (err) {
      this.lastError = err.message || 'Erro ao salvar progresso no Gist.';
      return false;
    }
  }
}
