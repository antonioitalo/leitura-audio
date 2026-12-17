import { escapeHTML as e } from './utils.js';
import { fetchChapterText, chapterShortLabel } from './notebooklm-catalog.js';

const THEME_BAR = {
  paper: '#F7F6F2',
  sepia: '#F4ECD8',
  amoled: '#000000',
};

const FONT_SIZES = [17, 18.5, 20, 22];

export function renderBlockWithHighlights(rawText, highlights = []) {
  const text = String(rawText || '');
  if (!highlights.length || !text) return e(text);

  const lower = text.toLowerCase();
  const ranges = [];
  for (const hl of highlights) {
    const q = String(hl.quote || '').trim();
    if (!q) continue;
    let start = text.indexOf(q);
    if (start < 0) start = lower.indexOf(q.toLowerCase());
    if (start >= 0) ranges.push({ start, end: start + q.length, hl });
  }
  if (!ranges.length) return e(text);

  ranges.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) out += e(text.slice(cursor, r.start));
    const cls = r.hl.isCard ? 'reader-hl is-card' : 'reader-hl';
    out += `<mark class="${cls}" data-hl-id="${e(r.hl.id)}">${e(text.slice(r.start, r.end))}</mark>`;
    cursor = r.end;
  }
  if (cursor < text.length) out += e(text.slice(cursor));
  return out;
}

export class BookReader {
  constructor({ rootEl, icon, gistSync, getSettings, saveSettings, onHighlightTap }) {
    this.root = rootEl;
    this.icon = icon;
    this.gistSync = gistSync;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.onHighlightTap = onHighlightTap;

    this.book = null;
    this.chapter = null;
    this.textData = null;
    this.cache = new Map();
    this.openVersion = 0;
    this.lastScrollTop = 0;
    this.saveTimer = null;
    this.selTimer = null;
    this.scrollEl = null;
    this.isOpen = false;
    this.loaded = false;
    this.pendingJumpBlock = null;
    this.pendingSelection = null;

    this._onSelectionChange = () => {
      if (!this.isOpen || !this.loaded) return;
      clearTimeout(this.selTimer);
      this.selTimer = setTimeout(() => this._syncSelectionBar(), 120);
    };
    document.addEventListener('selectionchange', this._onSelectionChange);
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

  async open(book, chapterCode, { blockIndex = null } = {}) {
    const chapter = (book?.chapters || []).find(c => c.code === chapterCode) || (book?.chapters || []).find(c => c.textUrl);
    if (!chapter?.textUrl) throw new Error('Texto indisponível para este capítulo.');

    const version = ++this.openVersion;
    this.book = book;
    this.chapter = chapter;
    this.pendingJumpBlock = blockIndex != null && Number.isFinite(Number(blockIndex)) ? Number(blockIndex) : null;
    this.pendingSelection = null;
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
    this.pendingJumpBlock = null;
    this.pendingSelection = null;
    this._hideSelectionBar();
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

  _highlightsByBlock() {
    const map = new Map();
    if (!this.book || !this.chapter) return map;
    for (const h of this.gistSync.listHighlights(this.book.id, this.chapter.code)) {
      const idx = Number(h.blockIndex) || 0;
      if (!map.has(idx)) map.set(idx, []);
      map.get(idx).push(h);
    }
    return map;
  }

  _sectionForBlock(blockIndex) {
    const blocks = this.textData?.blocks || [];
    for (let i = Math.min(blockIndex, blocks.length - 1); i >= 0; i--) {
      if (blocks[i]?.type === 'heading' && blocks[i].text) return blocks[i].text;
    }
    return '';
  }

  refreshBlock(blockIndex) {
    if (!this.isOpen || !this.textData) return;
    const block = this.textData.blocks?.[blockIndex];
    const el = this.root.querySelector(`[data-block="${blockIndex}"]`);
    if (!block || !el) return;
    const hls = this.gistSync.listHighlights(this.book.id, this.chapter.code)
      .filter(h => Number(h.blockIndex) === Number(blockIndex));
    el.innerHTML = renderBlockWithHighlights(block.text, hls);
  }

  savePendingHighlight({ isCard = false } = {}) {
    const sel = this.pendingSelection;
    if (!sel || !this.book || !this.chapter) return null;
    const saved = this.gistSync.saveHighlight({
      bookId: this.book.id,
      bookTitle: this.book.title,
      chapterCode: this.chapter.code,
      chapterNumber: this.chapter.number,
      section: sel.section,
      blockIndex: sel.blockIndex,
      quote: sel.quote,
      isCard,
    });
    this.pendingSelection = null;
    try { window.getSelection?.()?.removeAllRanges(); } catch {}
    this._hideSelectionBar();
    this.refreshBlock(sel.blockIndex);
    return saved;
  }

  _hideSelectionBar() {
    const bar = this.root.querySelector('#reader-hl-bar');
    if (bar) bar.hidden = true;
  }

  _syncSelectionBar() {
    const bar = this.root.querySelector('#reader-hl-bar');
    const article = this.root.querySelector('#reader-article');
    if (!bar || !article) return;

    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      this.pendingSelection = null;
      bar.hidden = true;
      return;
    }

    const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (!anchorEl || !article.contains(anchorEl)) {
      this.pendingSelection = null;
      bar.hidden = true;
      return;
    }

    const blockEl = anchorEl.closest('[data-block]');
    if (!blockEl) {
      this.pendingSelection = null;
      bar.hidden = true;
      return;
    }

    const quote = sel.toString().replace(/\s+/g, ' ').trim();
    if (quote.length < 6) {
      this.pendingSelection = null;
      bar.hidden = true;
      return;
    }

    const blockIndex = Number(blockEl.dataset.block) || 0;
    const blockText = this.textData?.blocks?.[blockIndex]?.text || '';
    const clampedQuote = quote.length > 600 ? quote.slice(0, 600).trim() : quote;
    // If selection spans multiple paragraphs, trim to the portion inside the anchor block so mark highlights cleanly
    const finalQuote = blockText.toLowerCase().includes(clampedQuote.toLowerCase())
      ? clampedQuote
      : clampedQuote.split('\n')[0].trim();

    if (finalQuote.length < 6) {
      this.pendingSelection = null;
      bar.hidden = true;
      return;
    }

    this.pendingSelection = {
      blockIndex,
      section: this._sectionForBlock(blockIndex),
      quote: finalQuote,
    };
    bar.hidden = false;
  }

  _hasChapterCards() {
    if (!this.book || !this.chapter) return false;
    if (this.chapter.cardsUrl) return true;
    return this.gistSync.listHighlights(this.book.id, this.chapter.code).some(h => h.isCard);
  }

  renderShell(articleInnerHtml) {
    const ch = this.chapter;
    const hasAudio = Boolean(this.book?.tracks?.some(t => t.chapterCode === ch?.code));
    const hasCards = this._hasChapterCards();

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
      <div class="reader-hl-bar" id="reader-hl-bar" hidden>
        <button type="button" data-reader-act="hl-save">${this.icon('highlighter')} Grifar</button>
        <button type="button" class="is-primary" data-reader-act="hl-card">${this.icon('review')} Criar card</button>
      </div>
      <footer class="reader-bottombar">
        <div class="reader-bottom-left">
          <button class="icon-button" data-reader-act="chapters" aria-label="Capítulos">${this.icon('list')}</button>
          <span class="reader-pct" id="reader-pct">0%</span>
        </div>
        <div class="reader-bottom-right">
          ${hasAudio ? `<button class="reader-pill-btn" data-reader-act="audio">${this.icon('headphones')} Ouvir</button>` : ''}
          ${hasCards ? `<button class="reader-pill-btn" data-reader-act="review">${this.icon('review')} Revisar</button>` : ''}
        </div>
      </footer>
    `;

    this.scrollEl = this.root.querySelector('#reader-scroll');
    this.lastScrollTop = 0;
    this.scrollEl?.addEventListener('scroll', () => this._onScroll(), { passive: true });

    const hlBar = this.root.querySelector('#reader-hl-bar');
    hlBar?.addEventListener('pointerdown', ev => ev.preventDefault());

    const article = this.root.querySelector('#reader-article');
    article?.addEventListener('pointerup', () => this._onSelectionChange());
    article?.addEventListener('click', ev => {
      if (ev.target.closest('button, a')) return;
      const mark = ev.target.closest('mark.reader-hl');
      if (mark?.dataset.hlId) {
        const sel = window.getSelection?.()?.toString();
        if (!sel) {
          this.onHighlightTap?.(mark.dataset.hlId);
          return;
        }
      }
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
    const hasCards = this._hasChapterCards();
    const hlMap = this._highlightsByBlock();

    const blocksHtml = (d?.blocks || []).map((b, idx) => {
      const inner = renderBlockWithHighlights(b.text, hlMap.get(idx) || []);
      if (b.type === 'heading') return `<h2 data-block="${idx}">${inner}</h2>`;
      if (b.type === 'quote') return `<blockquote data-block="${idx}">${inner}</blockquote>`;
      return `<p data-block="${idx}">${inner}</p>`;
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
        ${hasCards ? `<button class="reader-end-primary" data-reader-act="review">${this.icon('review')} Revisar capítulo</button>` : ''}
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
    const jumpBlock = this.pendingJumpBlock;
    this.pendingJumpBlock = null;
    const saved = this.gistSync.getReaderPosition(this.book.id, this.chapter.code);
    requestAnimationFrame(() => {
      if (!this.scrollEl) return;
      if (jumpBlock != null) {
        const target = this.scrollEl.querySelector(`[data-block="${jumpBlock}"]`);
        if (target) {
          this.scrollEl.scrollTop = Math.max(0, target.offsetTop - 96);
          this.lastScrollTop = this.scrollEl.scrollTop;
          target.classList.add('reader-block-flash');
          setTimeout(() => target.classList.remove('reader-block-flash'), 1800);
          this._updateProgressUI();
          this.loaded = true;
          return;
        }
      }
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
