import { escapeHTML as e } from './utils.js';
import { fetchChapterText, chapterShortLabel } from './notebooklm-catalog.js';

const THEME_BAR = {
  paper: '#F7F6F2',
  sepia: '#F4ECD8',
  amoled: '#000000',
};

const FONT_SIZES = [17, 18.5, 20, 22];

export class BookReader {
  constructor({ rootEl, icon, gistSync, getSettings, saveSettings, onOpenAudio, onOpenStudy, onOpenChapters, onClose, onToggleDone, onOpenNextChapter }) {
    this.root = rootEl;
    this.icon = icon;
    this.gistSync = gistSync;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.onOpenAudio = onOpenAudio;
    this.onOpenStudy = onOpenStudy;
    this.onOpenChapters = onOpenChapters;
    this.onClose = onClose;
    this.onToggleDone = onToggleDone;
    this.onOpenNextChapter = onOpenNextChapter;

    this.book = null;
    this.chapter = null;
    this.textData = null;
    this.cache = new Map();
    this.openVersion = 0;
    this.lastScrollTop = 0;
    this.saveTimer = null;
    this.scrollEl = null;
    this.isOpen = false;
    this.loaded = false;
  }

  get prefs() {
    const s = this.getSettings() || {};
    return {
      theme: s.readerTheme || (s.darkMode ? 'amoled' : 'paper'),
      fontSize: Number(s.readerFontSize) || 18.5,
      lineHeight: Number(s.readerLineHeight) || 1.72,
    };
  }

  applyAppearance() {
    const p = this.prefs;
    this.root.dataset.readerTheme = p.theme;
    this.root.style.setProperty('--reader-font-size', `${p.fontSize}px`);
    this.root.style.setProperty('--reader-line-height', String(p.lineHeight));
    if (this.isOpen) {
      window.FolioTheme?.setStatusBar(THEME_BAR[p.theme] || THEME_BAR.paper);
    }
  }

  async open(book, chapterCode) {
    const chapter = (book?.chapters || []).find(c => c.code === chapterCode) || (book?.chapters || []).find(c => c.textUrl);
    if (!chapter?.textUrl) throw new Error('Texto indisponível para este capítulo.');

    const version = ++this.openVersion;
    this.book = book;
    this.chapter = chapter;
    this.isOpen = true;
    this.loaded = false;
    document.body.classList.add('is-reading');
    this.root.hidden = false;
    this.root.classList.remove('chrome-hidden');
    this.applyAppearance();

    const cacheKey = `${book.id}:${chapter.code}`;
    if (!this.cache.has(cacheKey)) {
      this.renderShell('<p class="loading">Carregando capítulo...</p>');
      try {
        const data = await fetchChapterText(chapter.textUrl);
        if (version !== this.openVersion || !this.isOpen) return;
        this.cache.set(cacheKey, data);
      } catch (err) {
        if (version === this.openVersion) this.close();
        throw err;
      }
    }
    this.textData = this.cache.get(cacheKey);
    this.renderArticle();
    this._restoreScroll();
  }

  close() {
    if (!this.isOpen) return;
    if (this.loaded) this._persistNow();
    this.isOpen = false;
    this.loaded = false;
    this.root.hidden = true;
    this.root.classList.remove('chrome-hidden');
    document.body.classList.remove('is-reading');
    window.FolioTheme?.restoreAppBar();
  }

  refreshAudioIndicator(isPlaying) {
    const btn = this.root.querySelector('[data-reader-act="audio"]');
    if (btn) btn.classList.toggle('is-playing', Boolean(isPlaying));
  }

  refreshDoneButton() {
    const btn = this.root.querySelector('[data-reader-act="done"]');
    if (!btn || !this.book || !this.chapter) return;
    const done = this.gistSync.isChapterCompleted(this.book.id, this.chapter.code);
    btn.innerHTML = `${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}`;
  }

  renderShell(articleInnerHtml) {
    const ch = this.chapter;
    const hasAudio = Boolean(this.book?.tracks?.some(t => t.chapterCode === ch?.code));
    const hasStudy = Boolean(ch?.studyUrl);

    this.root.innerHTML = `
      <div class="reader-progress-track"><div class="reader-progress-bar" id="reader-progress-bar"></div></div>
      <header class="reader-topbar">
        <button class="icon-button" data-reader-act="back" aria-label="Voltar">${this.icon('chevron-left')}</button>
        <span class="reader-top-title">${e(ch?.title || '')}</span>
        <button class="reader-aa-btn" data-reader-act="appearance" aria-label="Aparência">Aa</button>
        ${hasAudio ? `<button class="icon-button" data-reader-act="audio" aria-label="Ouvir capítulo">${this.icon('headphones')}</button>` : ''}
      </header>
      <div class="reader-scroll" id="reader-scroll">
        <article class="reader-article" id="reader-article">${articleInnerHtml}</article>
      </div>
      <footer class="reader-bottombar">
        <div class="reader-bottom-left">
          <button class="icon-button" data-reader-act="chapters" aria-label="Capítulos">${this.icon('list')}</button>
          <span class="reader-pct" id="reader-pct">0%</span>
        </div>
        <div class="reader-bottom-right">
          ${hasAudio ? `<button class="reader-pill-btn" data-reader-act="audio">${this.icon('headphones')} Ouvir</button>` : ''}
          ${hasStudy ? `<button class="reader-pill-btn" data-reader-act="study">${this.icon('study')} Estudo</button>` : ''}
        </div>
      </footer>
    `;

    this.scrollEl = this.root.querySelector('#reader-scroll');
    this.lastScrollTop = 0;
    this.scrollEl?.addEventListener('scroll', () => this._onScroll(), { passive: true });
    this.root.querySelector('#reader-article')?.addEventListener('click', ev => {
      if (ev.target.closest('button, a')) return;
      const sel = window.getSelection?.()?.toString();
      if (sel) return;
      this.root.classList.toggle('chrome-hidden');
    });
  }

  renderArticle() {
    const d = this.textData;
    const ch = this.chapter;
    const done = this.gistSync.isChapterCompleted(this.book.id, ch.code);
    const chapters = (this.book.chapters || []).filter(c => c.textUrl);
    const curIdx = chapters.findIndex(c => c.code === ch.code);
    const nextCh = curIdx >= 0 ? chapters[curIdx + 1] : null;
    const hasStudy = Boolean(ch.studyUrl);

    const blocksHtml = (d?.blocks || []).map((b, idx) => {
      if (b.type === 'heading') return `<h2 data-block="${idx}">${e(b.text)}</h2>`;
      if (b.type === 'quote') return `<blockquote data-block="${idx}">${e(b.text)}</blockquote>`;
      return `<p data-block="${idx}">${e(b.text)}</p>`;
    }).join('');

    const metaLine = [
      chapterShortLabel(ch),
      d?.readingMinutes ? `${d.readingMinutes} min` : '',
      d?.wordCount ? `${d.wordCount.toLocaleString('pt-BR')} palavras` : '',
    ].filter(Boolean).join(' · ');

    const html = `
      <h1 class="reader-chapter-title">${e(ch.title)}</h1>
      <p class="reader-chapter-meta">${e(metaLine)}</p>
      <div class="reader-rule"></div>
      ${blocksHtml}
      <div class="reader-end">
        ${hasStudy ? `<button class="reader-end-primary" data-reader-act="quiz">${this.icon('study')} Ir para Quiz</button>` : ''}
        <div class="reader-end-row">
          <button class="reader-end-secondary" data-reader-act="done">${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}</button>
          ${nextCh ? `<button class="reader-end-secondary" data-reader-act="next" data-chapter="${e(nextCh.code)}">Próximo ${this.icon('chevron-right')}</button>` : `<button class="reader-end-secondary" data-reader-act="back">Biblioteca</button>`}
        </div>
      </div>
    `;
    this.renderShell(html);
  }

  _restoreScroll() {
    if (!this.scrollEl || !this.book || !this.chapter) return;
    const saved = this.gistSync.getReaderPosition(this.book.id, this.chapter.code);
    requestAnimationFrame(() => {
      if (!this.scrollEl) return;
      if (saved?.blockIndex > 0) {
        const el = this.scrollEl.querySelector(`[data-block="${saved.blockIndex}"]`);
        if (el) {
          this.scrollEl.scrollTop = Math.max(0, el.offsetTop - 88);
          this.lastScrollTop = this.scrollEl.scrollTop;
          this._updateProgressUI();
          this.loaded = true;
          return;
        }
      }
      if (saved?.ratio > 0) {
        const max = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
        this.scrollEl.scrollTop = Math.round(max * saved.ratio);
      } else {
        this.scrollEl.scrollTop = 0;
      }
      this.lastScrollTop = this.scrollEl.scrollTop;
      this._updateProgressUI();
      this.loaded = true;
    });
  }

  _updateProgressUI() {
    if (!this.scrollEl) return 0;
    const max = Math.max(1, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
    const ratio = Math.max(0, Math.min(1, this.scrollEl.scrollTop / max));
    const pct = Math.round(ratio * 100);
    const bar = this.root.querySelector('#reader-progress-bar');
    const lbl = this.root.querySelector('#reader-pct');
    if (bar) bar.style.width = `${pct}%`;
    if (lbl) lbl.textContent = `${pct}%`;
    return ratio;
  }

  _currentBlockIndex() {
    if (!this.scrollEl) return 0;
    const top = this.scrollEl.scrollTop + 96;
    const nodes = this.scrollEl.querySelectorAll('[data-block]');
    let last = 0;
    for (const node of nodes) {
      if (node.offsetTop <= top) last = Number(node.dataset.block) || 0;
      else break;
    }
    return last;
  }

  _onScroll() {
    if (!this.scrollEl || !this.loaded) return;
    const st = this.scrollEl.scrollTop;
    const delta = st - this.lastScrollTop;
    if (st < 40) this.root.classList.remove('chrome-hidden');
    else if (delta > 18) this.root.classList.add('chrome-hidden');
    else if (delta < -14) this.root.classList.remove('chrome-hidden');
    this.lastScrollTop = st;

    this._updateProgressUI();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._persistNow(), 450);
  }

  _persistNow() {
    if (!this.isOpen || !this.loaded || !this.scrollEl || !this.book || !this.chapter) return;
    clearTimeout(this.saveTimer);
    const ratio = this._updateProgressUI();
    const blockIndex = this._currentBlockIndex();
    this.gistSync.saveReaderPosition(this.book.id, this.chapter.code, { ratio, blockIndex });
  }

  renderAppearanceHTML() {
    const p = this.prefs;
    return `
      <div class="aa-sheet-group">
        <span class="aa-label">Tamanho</span>
        <div class="aa-size-grid">
          ${FONT_SIZES.map((sz, i) => `<button class="${Math.abs(p.fontSize - sz) < 0.2 ? 'active' : ''}" data-act="reader-font" data-value="${sz}">${['P', 'M', 'G', 'GG'][i]}</button>`).join('')}
        </div>
      </div>
      <div class="aa-sheet-group">
        <span class="aa-label">Tema</span>
        <div class="aa-theme-grid">
          <button class="aa-swatch paper ${p.theme === 'paper' ? 'active' : ''}" data-act="reader-theme" data-value="paper">Papel</button>
          <button class="aa-swatch sepia ${p.theme === 'sepia' ? 'active' : ''}" data-act="reader-theme" data-value="sepia">Sépia</button>
          <button class="aa-swatch amoled ${p.theme === 'amoled' ? 'active' : ''}" data-act="reader-theme" data-value="amoled">AMOLED</button>
        </div>
      </div>
      <div class="aa-sheet-group">
        <span class="aa-label">Espaçamento</span>
        <div class="aa-spacing-grid">
          <button class="${p.lineHeight <= 1.75 ? 'active' : ''}" data-act="reader-spacing" data-value="1.72">Padrão</button>
          <button class="${p.lineHeight > 1.75 ? 'active' : ''}" data-act="reader-spacing" data-value="1.88">Amplo</button>
        </div>
      </div>
    `;
  }
}
