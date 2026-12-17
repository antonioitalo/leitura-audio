import { escapeHTML as e } from './utils.js';
import { fetchChapterText, fetchChapterAnnotations, chapterShortLabel } from './notebooklm-catalog.js';
import { computePosition, flip, shift, offset } from './vendor/floating-ui-dom.mjs';
import { haptics } from './haptics.js';

const THEME_BAR = {
  paper: '#F7F6F2',
  sepia: '#F4ECD8',
  amoled: '#000000',
};

const FONT_SIZES = [17, 18.5, 20, 22];

function normalizeSpaces(str) {
  return String(str || '').replace(/[\u00A0\s]+/g, ' ');
}

function findNormalizedMatch(text, query) {
  if (!query) return null;
  let start = text.indexOf(query);
  if (start >= 0) return { start, end: start + query.length };
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  start = lower.indexOf(qLower);
  if (start >= 0) return { start, end: start + query.length };

  // Normalized whitespace fallback (handles NBSP or double spaces in source text)
  const normChars = [];
  const origIdx = [];
  let prevSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const isSp = /[\u00A0\s]/.test(ch);
    if (isSp) {
      if (!prevSpace) {
        normChars.push(' ');
        origIdx.push(i);
      }
      prevSpace = true;
    } else {
      normChars.push(ch.toLowerCase());
      origIdx.push(i);
      prevSpace = false;
    }
  }
  const normStr = normChars.join('');
  const normQ = normalizeSpaces(qLower).trim();
  const hit = normStr.indexOf(normQ);
  if (hit < 0) return null;
  const origStart = origIdx[hit];
  const lastNormPos = Math.min(origIdx.length - 1, hit + normQ.length - 1);
  const origEnd = Math.min(text.length, origIdx[lastNormPos] + 1);
  return origEnd > origStart ? { start: origStart, end: origEnd } : null;
}

function findRanges(text, items, getPhrase, { allowOverlap = false } = {}) {
  const out = [];
  for (const item of items) {
    const q = String(getPhrase(item) || '').trim();
    if (!q) continue;

    // 1. Prefer exact stored character offsets when present and matching
    if (Number.isInteger(item?.startOffset) && Number.isInteger(item?.endOffset)) {
      const s = Math.max(0, Math.min(text.length, item.startOffset));
      const en = Math.max(s, Math.min(text.length, item.endOffset));
      if (en > s) {
        const slice = normalizeSpaces(text.slice(s, en)).trim().toLowerCase();
        const qNorm = normalizeSpaces(q).trim().toLowerCase();
        if (slice === qNorm || slice.includes(qNorm) || qNorm.includes(slice)) {
          out.push({ start: s, end: en, item });
          continue;
        }
      }
    }

    // 2. Fallback to exact/case-insensitive/whitespace-normalized substring search
    const match = findNormalizedMatch(text, q);
    if (match) out.push({ start: match.start, end: match.end, item });
  }

  out.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  if (allowOverlap) return out;

  const nonOverlapping = [];
  let cursor = 0;
  for (const r of out) {
    if (r.start < cursor) continue;
    nonOverlapping.push(r);
    cursor = r.end;
  }
  return nonOverlapping;
}

function computeBlockSelection(range, blockEl, blockText) {
  if (!range || !blockEl || !blockText) return null;
  // Walk all text nodes inside blockEl, skipping interactive .reader-fn superscript buttons
  const walker = document.createTreeWalker(
    blockEl,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.parentElement?.closest('.reader-fn')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  let offsetCursor = 0;
  let startOffset = null;
  let endOffset = null;

  let node;
  while ((node = walker.nextNode())) {
    const len = node.nodeValue?.length || 0;
    if (startOffset === null) {
      if (node === range.startContainer) {
        startOffset = offsetCursor + Math.max(0, Math.min(len, range.startOffset));
      } else if (range.intersectsNode(node)) {
        // Selection started before this node (e.g., whitespace or element boundary)
        startOffset = offsetCursor;
      }
    }
    if (node === range.endContainer) {
      endOffset = offsetCursor + Math.max(0, Math.min(len, range.endOffset));
      break;
    }
    offsetCursor += len;
  }

  if (startOffset === null) return null;
  if (endOffset === null) {
    // Selection extended past this paragraph into the next block: clamp cleanly to paragraph end
    endOffset = offsetCursor;
  }

  startOffset = Math.max(0, Math.min(blockText.length, startOffset));
  endOffset = Math.max(startOffset, Math.min(blockText.length, endOffset));

  // Trim leading/trailing whitespace on offsets so exact quote matches cleanly
  while (startOffset < endOffset && /\s/.test(blockText[startOffset])) startOffset++;
  while (endOffset > startOffset && /\s/.test(blockText[endOffset - 1])) endOffset--;

  if (endOffset - startOffset > 600) endOffset = startOffset + 600;
  const quote = blockText.slice(startOffset, endOffset).trim();
  if (quote.length < 2 || !/[A-Za-zÀ-ÿ0-9]{2}/.test(quote)) return null;
  return { startOffset, endOffset, quote };
}

export function renderRichText(rawText, { spans = [], fnRefs = [], highlights = [], annotations = [], getConceptState = null } = {}) {
  const text = String(rawText || '');
  if (!text) return '';

  // Support overlapping & nested highlights instead of silently dropping them
  const hlRanges = findRanges(text, highlights, h => h.quote, { allowOverlap: true });
  const rawAnnRanges = findRanges(text, annotations, a => a.anchor, { allowOverlap: false });
  const annRanges = rawAnnRanges.filter(ar => !hlRanges.some(hr => ar.start < hr.end && ar.end > hr.start));

  const validSpans = (spans || []).filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
  const fnByOffset = new Map();
  for (const fn of (fnRefs || [])) {
    const off = Math.max(0, Math.min(text.length, Number(fn.offset) || 0));
    if (!fnByOffset.has(off)) fnByOffset.set(off, []);
    fnByOffset.get(off).push(fn);
  }

  const pts = new Set([0, text.length]);
  for (const sp of validSpans) {
    pts.add(Math.max(0, Math.min(text.length, sp.start)));
    pts.add(Math.max(0, Math.min(text.length, sp.end)));
  }
  for (const r of hlRanges) { pts.add(r.start); pts.add(r.end); }
  for (const r of annRanges) { pts.add(r.start); pts.add(r.end); }
  for (const off of fnByOffset.keys()) pts.add(off);

  const sorted = [...pts].sort((a, b) => a - b);
  const emitFn = off => {
    const list = fnByOffset.get(off);
    if (!list) return '';
    return list.map(f => `<button type="button" class="reader-fn" data-fn-id="${e(f.id)}" aria-label="Nota ${e(f.marker)}">${e(f.marker)}</button>`).join('');
  };

  let out = '';
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    out += emitFn(a);
    if (b <= a) continue;

    let chunk = e(text.slice(a, b));
    const sp = validSpans.find(s => s.start <= a && s.end >= b);
    if (sp) {
      if (sp.mark === 'bold-italic') chunk = `<strong><em>${chunk}</em></strong>`;
      else if (sp.mark === 'bold') chunk = `<strong>${chunk}</strong>`;
      else if (sp.mark === 'italic') chunk = `<em>${chunk}</em>`;
    }

    const coveringHls = hlRanges.filter(r => r.start <= a && r.end >= b);
    if (coveringHls.length) {
      // Prefer card highlight, then shortest/most specific nested highlight, then newest
      coveringHls.sort((x, y) =>
        (Number(Boolean(y.item.isCard)) - Number(Boolean(x.item.isCard)))
        || ((x.end - x.start) - (y.end - y.start))
        || ((Date.parse(y.item.createdAt || '') || 0) - (Date.parse(x.item.createdAt || '') || 0))
      );
      const hl = coveringHls[0];
      const h = hl.item;
      const isFirstSlice = hl.start === a;
      const isLastSlice = hl.end === b;
      const cls = [
        'reader-hl',
        h.isCard ? 'is-card' : '',
        isFirstSlice ? 'is-first' : 'is-mid-left',
        isLastSlice ? 'is-last' : 'is-mid-right',
        isLastSlice && h.ai && !h.aiSeen ? 'has-new-ai' : '',
      ].filter(Boolean).join(' ');
      chunk = `<mark class="${cls}" data-hl-id="${e(h.id)}">${chunk}</mark>`;
    } else {
      const ann = annRanges.find(r => r.start <= a && r.end >= b);
      if (ann) {
        const cid = ann.item.conceptId || ann.item.id;
        const st = getConceptState ? getConceptState(cid) : 'new';
        const stateCls = st === 'known' ? 'is-known' : st === 'learning' ? 'is-learning' : 'is-new';
        chunk = `<span class="reader-term ${stateCls}" data-term-id="${e(ann.item.id)}">${chunk}</span>`;
      }
    }
    out += chunk;
  }
  out += emitFn(text.length);
  return out;
}

export function renderBlockWithHighlights(rawText, highlights = []) {
  return renderRichText(rawText, { highlights });
}

export class BookReader {
  constructor({ rootEl, icon, gistSync, getSettings, saveSettings, getConceptMap, onHighlightTap, onAnnotationTap, onFootnoteTap, onDefineWord }) {
    this.root = rootEl;
    this.icon = icon;
    this.gistSync = gistSync;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.getConceptMap = getConceptMap || (() => new Map());
    this.onHighlightTap = onHighlightTap;
    this.onAnnotationTap = onAnnotationTap;
    this.onFootnoteTap = onFootnoteTap;
    this.onDefineWord = onDefineWord;

    this.book = null;
    this.chapter = null;
    this.textData = null;
    this.annotations = [];
    this.cache = new Map();
    this.annCache = new Map();
    this.openVersion = 0;
    this.lastScrollTop = 0;
    this.maxReadBlock = 0;
    this.saveTimer = null;
    this.selTimer = null;
    this.tapTimer = null;
    this.lastTapAt = 0;
    this.lastTapPos = { x: 0, y: 0 };
    this.pointerInHlBar = false;
    this.scrollEl = null;
    this.isOpen = false;
    this.loaded = false;
    this.pendingJumpBlock = null;
    this.pendingSelection = null;

    this._onSelectionChange = () => {
      if (!this.isOpen || !this.loaded || this.pointerInHlBar) return;
      clearTimeout(this.selTimer);
      this.selTimer = setTimeout(() => this._syncSelectionBar(), 90);
    };
    document.addEventListener('selectionchange', this._onSelectionChange);
  }

  get prefs() {
    const s = this.getSettings() || {};
    return {
      theme: s.readerTheme || (s.darkMode ? 'amoled' : 'paper'),
      fontSize: Number(s.readerFontSize) || 18.5,
      lineHeight: Number(s.readerLineHeight) || 1.72,
      guides: s.readerGuides !== false,
    };
  }

  _isDesktopPointer() {
    return typeof window !== 'undefined' && window.matchMedia?.('(min-width: 900px) and (pointer: fine)')?.matches;
  }

  applyAppearance() {
    const p = this.prefs;
    this.root.dataset.readerTheme = p.theme;
    this.root.dataset.guides = p.guides ? 'on' : 'off';
    this.root.style.setProperty('--reader-font-size', `${p.fontSize}px`);
    this.root.style.setProperty('--reader-line-height', String(p.lineHeight));
    document.body.dataset.readerTheme = this.isOpen ? p.theme : '';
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
    const needText = !this.cache.has(cacheKey);
    const needAnn = Boolean(chapter.annotationsUrl) && !this.annCache.has(cacheKey);

    if (needText || needAnn) {
      if (needText) this.renderShell('<p class="loading">Carregando capítulo...</p>');
      try {
        const [textData, annData] = await Promise.all([
          needText ? fetchChapterText(chapter.textUrl) : Promise.resolve(this.cache.get(cacheKey)),
          needAnn ? fetchChapterAnnotations(chapter.annotationsUrl).catch(() => null) : Promise.resolve(this.annCache.get(cacheKey) || null),
        ]);
        if (version !== this.openVersion || !this.isOpen) return;
        this.cache.set(cacheKey, textData);
        this.annCache.set(cacheKey, annData?.annotations || []);
      } catch (err) {
        if (version === this.openVersion) this.close();
        throw err;
      }
    }
    this.textData = this.cache.get(cacheKey);
    this.annotations = this._resolveChapterAnnotations(this.annCache.get(cacheKey) || []);
    this.maxReadBlock = 0;
    this.renderArticle();
    await this._restoreScroll();
    // Focus scrollable reader container on Desktop so ArrowDown/PageDown/Space work immediately
    if (this._isDesktopPointer()) {
      try { this.scrollEl?.focus({ preventScroll: true }); } catch {}
    }
  }

  _resolveChapterAnnotations(rawChapterAnns) {
    const conceptMap = this.getConceptMap();
    const resolved = [];
    const seenConcepts = new Set();

    for (const raw of (rawChapterAnns || [])) {
      const globalCon = raw.conceptId ? conceptMap.get(raw.conceptId) : null;
      const cid = raw.conceptId || raw.id;
      seenConcepts.add(cid);
      resolved.push({
        id: raw.id,
        conceptId: cid,
        blockIndex: raw.blockIndex,
        anchor: raw.anchor,
        title: globalCon?.title || raw.title || raw.anchor,
        category: globalCon?.category || raw.category || 'conceito',
        personMeta: globalCon?.personMeta || '',
        general: globalCon?.general || raw.body || '',
        bookContext: raw.bookContext || raw.note || '',
        cardFront: globalCon?.cardFront || '',
        visual: raw.visual || globalCon?.visual || null,
      });
    }

    const blocks = this.textData?.blocks || [];
    for (const con of conceptMap.values()) {
      if (seenConcepts.has(con.id)) continue;
      const aliases = (con.aliases || [con.title]).filter(a => a && a.length >= 4);
      let found = false;
      for (let idx = 0; idx < blocks.length && !found; idx++) {
        const b = blocks[idx];
        if (!b || !['paragraph', 'list-item', 'quote'].includes(b.type)) continue;
        const lower = (b.text || '').toLowerCase();
        for (const alias of aliases) {
          const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(?<![A-Za-zÀ-ÿ0-9])${escaped}(?![A-Za-zÀ-ÿ0-9])`, 'i');
          const m = re.exec(b.text || '');
          if (m && lower.includes(alias.toLowerCase())) {
            seenConcepts.add(con.id);
            resolved.push({
              id: `auto:${con.id}:${idx}`,
              conceptId: con.id,
              blockIndex: idx,
              anchor: m[0],
              title: con.title,
              category: con.category || 'conceito',
              personMeta: con.personMeta || '',
              general: con.general || '',
              bookContext: '',
              cardFront: con.cardFront || '',
              visual: con.visual || null,
            });
            found = true;
            break;
          }
        }
      }
    }
    return resolved;
  }

  markAllChapterConceptsPassed() {
    if (!this.book || !this.annotations?.length) return 0;
    const ids = this.annotations.map(a => a.conceptId || a.id);
    return this.gistSync.markConceptsPassed(ids, this.book.id);
  }

  _flushPassedConcepts() {
    if (!this.book || !this.annotations?.length || this.maxReadBlock <= 0) return;
    const passed = this.annotations
      .filter(a => Number(a.blockIndex) < this.maxReadBlock)
      .map(a => a.conceptId || a.id);
    if (passed.length) this.gistSync.markConceptsPassed(passed, this.book.id);
  }

  flushBeforeSwitch() {
    if (!this.isOpen || !this.loaded) return;
    this._persistNow();
    this._flushPassedConcepts();
  }

  close() {
    if (!this.isOpen) return;
    clearTimeout(this.tapTimer);
    clearTimeout(this.selTimer);
    if (this.loaded) {
      // Persist FIRST so maxReadBlock is updated before flushing passed concepts
      this._persistNow();
      this._flushPassedConcepts();
    }
    this.isOpen = false;
    this.loaded = false;
    this.book = null;
    this.chapter = null;
    this.pendingJumpBlock = null;
    this.pendingSelection = null;
    this._hideSelectionBar();
    this.root.hidden = true;
    this.root.classList.remove('chrome-hidden');
    document.body.classList.remove('is-reading');
    document.body.dataset.readerTheme = '';
    window.FolioTheme?.restoreAppBar();
  }

  getReadWordsSoFar() {
    if (!this.isOpen || !this.loaded || !this.textData?.blocks?.length) return 0;
    const cur = this._bottomVisibleBlockIndex();
    let words = 0;
    for (let i = 0; i <= Math.min(cur, this.textData.blocks.length - 1); i++) {
      const b = this.textData.blocks[i];
      if (!b || b.type === 'synopsis') continue;
      words += (b.text || '').split(/\s+/).filter(Boolean).length;
    }
    return words;
  }

  getAnnotationById(annId) {
    return (this.annotations || []).find(a => a.id === annId) || null;
  }

  getFootnoteById(fnId) {
    return (this.textData?.footnotes || []).find(f => f.id === fnId) || null;
  }

  refreshAudioIndicator(isPlaying) {
    for (const btn of this.root.querySelectorAll('[data-reader-act="audio"]')) {
      btn.classList.toggle('is-playing', Boolean(isPlaying));
    }
  }

  refreshDoneButton() {
    const btn = this.root.querySelector('[data-reader-act="done"]');
    if (!btn || !this.book || !this.chapter) return;
    const done = this.gistSync.isChapterCompleted(this.book.id, this.chapter.code);
    btn.innerHTML = `${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}`;
  }

  refreshAllBlocks() {
    if (!this.isOpen || !this.loaded || !this.textData?.blocks) return;
    for (let i = 0; i < this.textData.blocks.length; i++) {
      const b = this.textData.blocks[i];
      if (b && b.type !== 'synopsis') this.refreshBlock(i);
    }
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

  _annotationsByBlock() {
    const map = new Map();
    for (const a of (this.annotations || [])) {
      const idx = Number(a.blockIndex);
      if (!Number.isFinite(idx)) continue;
      if (!map.has(idx)) map.set(idx, []);
      map.get(idx).push(a);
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
    if (!block || !el || block.type === 'synopsis') return;
    const hls = this.gistSync.listHighlights(this.book.id, this.chapter.code)
      .filter(h => Number(h.blockIndex) === Number(blockIndex));
    const anns = (this.annotations || []).filter(a => Number(a.blockIndex) === Number(blockIndex));
    el.innerHTML = renderRichText(block.text, {
      spans: block.spans,
      fnRefs: block.fnRefs,
      highlights: hls,
      annotations: anns,
      getConceptState: cid => this.gistSync.getConceptState(cid),
    });
  }

  savePendingHighlight({ isCard = false } = {}) {
    // Flush any debounced selection update synchronously before saving
    if (!this.pendingSelection) this._syncSelectionBar();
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
      startOffset: sel.startOffset,
      endOffset: sel.endOffset,
      isCard,
    });
    this.pendingSelection = null;
    try { window.getSelection?.()?.removeAllRanges(); } catch {}
    this._hideSelectionBar();
    this.refreshBlock(sel.blockIndex);
    return saved;
  }

  _hideSelectionBar() {
    clearTimeout(this.selTimer);
    clearTimeout(this.hlBarTimer);
    this.pointerInHlBar = false;
    const bar = this.root.querySelector('#reader-hl-bar');
    if (bar) {
      bar.hidden = true;
      bar.classList.remove('is-floating', 'is-top-dock');
      bar.style.left = '';
      bar.style.top = '';
    }
  }

  _positionSelectionBar(bar, range) {
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;

    if (this._isDesktopPointer()) {
      // Float right above/below the selected text Range via open-source @floating-ui/dom
      bar.classList.add('is-floating');
      bar.classList.remove('is-top-dock');
      const virtualEl = {
        getBoundingClientRect: () => range.getBoundingClientRect(),
        getClientRects: () => range.getClientRects(),
      };
      computePosition(virtualEl, bar, {
        strategy: 'fixed',
        placement: 'top',
        middleware: [
          offset(10),
          flip({ fallbackPlacements: ['bottom'] }),
          shift({ padding: 14 }),
        ],
      }).then(({ x, y }) => {
        if (!bar.hidden) {
          bar.style.left = `${Math.round(x)}px`;
          bar.style.top = `${Math.round(y)}px`;
        }
      }).catch(() => {});
    } else {
      // Mobile S20 FE: dock at top when selecting in bottom 35% so it clears Android native handles
      bar.classList.remove('is-floating');
      bar.style.left = '';
      bar.style.top = '';
      const inLowerThird = rect.bottom > window.innerHeight * 0.65;
      bar.classList.toggle('is-top-dock', inLowerThird);
    }
  }

  _syncSelectionBar() {
    const bar = this.root.querySelector('#reader-hl-bar');
    const article = this.root.querySelector('#reader-article');
    if (!bar || !article) return;

    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }

    const range = sel.getRangeAt(0);
    const startEl = range.startContainer?.nodeType === 1 ? range.startContainer : range.startContainer?.parentElement;
    if (!startEl || !article.contains(startEl)) {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }

    // Locate the first valid [data-block] containing or intersecting the range (handles backwards & gap drags)
    let blockEl = startEl.closest('[data-block]');
    if (!blockEl || blockEl.tagName === 'DETAILS') {
      const blocks = article.querySelectorAll('[data-block]');
      for (const cand of blocks) {
        if (cand.tagName !== 'DETAILS' && range.intersectsNode(cand)) {
          blockEl = cand;
          break;
        }
      }
    }
    if (!blockEl || blockEl.tagName === 'DETAILS') {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }

    const blockIndex = Number(blockEl.dataset.block) || 0;
    const blockText = this.textData?.blocks?.[blockIndex]?.text || '';
    const exact = computeBlockSelection(range, blockEl, blockText);
    if (!exact) {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }

    this.pendingSelection = {
      blockIndex,
      section: this._sectionForBlock(blockIndex),
      quote: exact.quote,
      startOffset: exact.startOffset,
      endOffset: exact.endOffset,
    };
    const isSingleWord = exact.quote.split(/\s+/).length === 1;
    const defBtn = this.root.querySelector('[data-reader-act="hl-define"]');
    if (defBtn) defBtn.hidden = !isSingleWord;
    bar.hidden = false;
    this._positionSelectionBar(bar, range);
  }

  _extractWordAtPoint(clientX, clientY) {
    let range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(clientX, clientY);
    } else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
      }
    }
    if (!range || range.startContainer?.nodeType !== 3) return '';
    if (range.startContainer.parentElement?.closest('.reader-fn')) return '';
    const text = range.startContainer.textContent || '';
    let start = range.startOffset;
    let end = range.startOffset;
    const isWordChar = ch => /[A-Za-zÀ-ÿ-]/.test(ch);
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    return text.slice(start, end).trim();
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
      <div class="reader-scroll" id="reader-scroll" tabindex="-1">
        <article class="reader-article" id="reader-article">${articleInnerHtml}</article>
      </div>
      <div class="reader-hl-bar" id="reader-hl-bar" hidden>
        <button type="button" data-reader-act="hl-define" hidden>${this.icon('search')} Definir</button>
        <button type="button" data-reader-act="hl-save">${this.icon('highlighter')} Grifar</button>
        <button type="button" class="is-primary" data-reader-act="hl-card">${this.icon('review')} Criar card</button>
      </div>
      <footer class="reader-bottombar">
        <div class="reader-bottom-left">
          <button class="icon-button" data-reader-act="chapters" aria-label="Capítulos">${this.icon('list')}</button>
          <span class="reader-pct" id="reader-pct">0%</span>
        </div>
        <div class="reader-bottom-right">
          ${hasAudio ? `<button class="reader-pill-btn reader-bottom-audio" data-reader-act="audio">${this.icon('headphones')} Ouvir</button>` : ''}
          ${hasCards ? `<button class="reader-pill-btn" data-reader-act="review">${this.icon('review')} Revisar</button>` : ''}
        </div>
      </footer>
    `;

    this.scrollEl = this.root.querySelector('#reader-scroll');
    this.lastScrollTop = 0;
    this.scrollEl?.addEventListener('scroll', () => this._onScroll(), { passive: true });

    const hlBar = this.root.querySelector('#reader-hl-bar');
    const guardBarDown = ev => {
      ev.preventDefault();
      this.pointerInHlBar = true;
      if (!this.pendingSelection) this._syncSelectionBar();
      clearTimeout(this.hlBarTimer);
      this.hlBarTimer = setTimeout(() => { this.pointerInHlBar = false; }, 350);
    };
    hlBar?.addEventListener('pointerdown', guardBarDown);
    hlBar?.addEventListener('mousedown', guardBarDown);
    hlBar?.addEventListener('touchstart', () => {
      this.pointerInHlBar = true;
      if (!this.pendingSelection) this._syncSelectionBar();
      clearTimeout(this.hlBarTimer);
      this.hlBarTimer = setTimeout(() => { this.pointerInHlBar = false; }, 450);
    }, { passive: true });

    const article = this.root.querySelector('#reader-article');
    article?.addEventListener('pointerup', () => this._onSelectionChange());

    article?.addEventListener('click', ev => {
      const fnBtn = ev.target.closest('button.reader-fn');
      if (fnBtn?.dataset.fnId) {
        ev.stopPropagation();
        clearTimeout(this.tapTimer);
        haptics.select();
        this.onFootnoteTap?.(fnBtn.dataset.fnId);
        return;
      }
      if (ev.target.closest('button, a, summary')) return;

      // Alt+click on desktop triggers instant dictionary lookup without interfering with normal selection
      if (ev.altKey && this._isDesktopPointer()) {
        const w = this._extractWordAtPoint(ev.clientX, ev.clientY);
        if (w && w.length >= 2) {
          this._hideSelectionBar();
          this.onDefineWord?.(w);
          return;
        }
      }

      const selText = window.getSelection?.()?.toString().trim();
      if (selText) return;

      const mark = ev.target.closest('mark.reader-hl');
      if (mark?.dataset.hlId) {
        clearTimeout(this.tapTimer);
        haptics.select();
        this.onHighlightTap?.(mark.dataset.hlId);
        return;
      }
      const term = ev.target.closest('span.reader-term');
      if (term?.dataset.termId && this.prefs.guides) {
        clearTimeout(this.tapTimer);
        haptics.select();
        this.onAnnotationTap?.(term.dataset.termId);
        return;
      }

      // Desktop mouse: do NOT toggle chrome on plain-text click (keeps selection clearing & focus calm)
      if (this._isDesktopPointer() && ev.pointerType !== 'touch') return;

      // Mobile touch: single-tap vs double-tap discriminator (240ms) so double-tap opens dictionary without flashing chrome
      const now = Date.now();
      const dist = Math.hypot(ev.clientX - this.lastTapPos.x, ev.clientY - this.lastTapPos.y);
      if (now - this.lastTapAt < 280 && dist < 36) {
        clearTimeout(this.tapTimer);
        this.lastTapAt = 0;
        const word = this._extractWordAtPoint(ev.clientX, ev.clientY);
        if (word && word.length >= 2) {
          try { window.getSelection?.()?.removeAllRanges(); } catch {}
          this._hideSelectionBar();
          this.onDefineWord?.(word);
        }
        return;
      }
      this.lastTapAt = now;
      this.lastTapPos = { x: ev.clientX, y: ev.clientY };
      clearTimeout(this.tapTimer);
      this.tapTimer = setTimeout(() => {
        if (!window.getSelection?.()?.toString().trim()) {
          this.root.classList.toggle('chrome-hidden');
        }
      }, 240);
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
    const annMap = this._annotationsByBlock();

    const blocksHtml = (d?.blocks || []).map((b, idx) => {
      if (b.type === 'synopsis') {
        const items = (b.items || []).map(it => `<li>${e(it)}</li>`).join('');
        return `<details class="reader-synopsis" data-block="${idx}"><summary>Roteiro do capítulo</summary><ul>${items}</ul></details>`;
      }
      const inner = renderRichText(b.text, {
        spans: b.spans,
        fnRefs: b.fnRefs,
        highlights: hlMap.get(idx) || [],
        annotations: annMap.get(idx) || [],
        getConceptState: cid => this.gistSync.getConceptState(cid),
      });
      if (b.type === 'heading') return `<h2 data-block="${idx}">${inner}</h2>`;
      if (b.type === 'quote') return `<blockquote data-block="${idx}">${inner}</blockquote>`;
      if (b.type === 'list-item') return `<p class="reader-list-item" data-block="${idx}">${inner}</p>`;
      return `<p data-block="${idx}">${inner}</p>`;
    }).join('');

    const metaLine = [
      chapterShortLabel(ch),
      d?.readingMinutes ? `${d.readingMinutes} min` : '',
      d?.wordCount ? `${d.wordCount.toLocaleString('pt-BR')} palavras` : '',
    ].filter(Boolean).join(' · ');

    const hasSummary = Boolean(ch.visualSummary?.length);
    const html = `
      <h1 class="reader-chapter-title">${e(ch.title)}</h1>
      <p class="reader-chapter-meta">${e(metaLine)}</p>
      <div class="reader-rule"></div>
      ${blocksHtml}
      <div class="reader-end">
        ${hasSummary ? `<button class="reader-end-primary" data-reader-act="visual-summary">${this.icon('layers')} Mapas mentais (${ch.visualSummary.length})</button>` : ''}
        ${hasCards ? `<button class="${hasSummary ? 'reader-end-secondary' : 'reader-end-primary'}" style="width:100%" data-reader-act="review">${this.icon('review')} Revisar capítulo</button>` : ''}
        <div class="reader-end-row">
          <button class="reader-end-secondary" data-reader-act="done">${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}</button>
          ${nextCh ? `<button class="reader-end-secondary" data-reader-act="next" data-chapter="${e(nextCh.code)}">Próximo ${this.icon('chevron-right')}</button>` : `<button class="reader-end-secondary" data-reader-act="back">Biblioteca</button>`}
        </div>
      </div>
    `;
    this.renderShell(html);
  }

  _restoreScroll() {
    if (!this.scrollEl || !this.book || !this.chapter) return Promise.resolve();
    const jumpBlock = this.pendingJumpBlock;
    this.pendingJumpBlock = null;
    const saved = this.gistSync.getReaderPosition(this.book.id, this.chapter.code);
    return new Promise(resolve => {
      requestAnimationFrame(() => {
        if (!this.scrollEl) { resolve(); return; }
        if (jumpBlock != null) {
          const target = this.scrollEl.querySelector(`[data-block="${jumpBlock}"]`);
          if (target) {
            this.scrollEl.scrollTop = Math.max(0, target.offsetTop - 96);
            this.lastScrollTop = this.scrollEl.scrollTop;
            target.classList.add('reader-block-flash');
            setTimeout(() => target.classList.remove('reader-block-flash'), 1800);
            this._updateProgressUI();
            this.loaded = true;
            resolve();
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
            resolve();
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
        resolve();
      });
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

  _bottomVisibleBlockIndex() {
    if (!this.scrollEl) return 0;
    const bottom = this.scrollEl.scrollTop + this.scrollEl.clientHeight - 48;
    const nodes = this.scrollEl.querySelectorAll('[data-block]');
    let last = 0;
    for (const node of nodes) {
      if (node.offsetTop <= bottom) last = Number(node.dataset.block) || 0;
      else break;
    }
    return last;
  }

  _onScroll() {
    if (!this.scrollEl || !this.loaded) return;
    const st = this.scrollEl.scrollTop;
    const delta = st - this.lastScrollTop;
    const ratio = this._updateProgressUI();
    if (!this._isDesktopPointer()) {
      // Always reveal topbar & bottombar at top OR end of chapter so Back/Chapters/Aa are 1 tap away
      if (st < 40 || ratio >= 0.94) this.root.classList.remove('chrome-hidden');
      else if (delta > 18) this.root.classList.add('chrome-hidden');
      else if (delta < -14) this.root.classList.remove('chrome-hidden');
    }
    this.lastScrollTop = st;

    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._persistNow(), 450);
  }

  _persistNow() {
    if (!this.isOpen || !this.loaded || !this.scrollEl || !this.book || !this.chapter) return;
    clearTimeout(this.saveTimer);
    const ratio = this._updateProgressUI();
    const blockIndex = this._currentBlockIndex();
    if (blockIndex > this.maxReadBlock) this.maxReadBlock = blockIndex;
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
      <div class="aa-sheet-group">
        <span class="aa-label">Anotações</span>
        <div class="aa-spacing-grid">
          <button class="${p.guides ? 'active' : ''}" data-act="reader-guides" data-value="1">Guiada</button>
          <button class="${!p.guides ? 'active' : ''}" data-act="reader-guides" data-value="0">Pura</button>
        </div>
      </div>
    `;
  }
}
