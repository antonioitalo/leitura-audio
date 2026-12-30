import { escapeHTML as e } from './utils.js';
import { fetchChapterText, fetchChapterAnnotations, fetchBookGlossary, fetchChapterSync, peekCachedJson, chapterShortLabel, chapterBadge } from './notebooklm-catalog.js';
import { isSyncUsable, findActiveSyncSegment, findBlockTimestamp, hasWordSync, findActiveSyncSentence, findActiveSyncWord, findOffsetTimestamp } from './audio-sync.js';
import { computePosition, flip, shift, offset } from './vendor/floating-ui-dom.mjs';
import { haptics } from './haptics.js';
import { soundscape } from './soundscape.js';
import { buildChapterConceptIndex, cleanTermText } from './concept-engine.js';
import { extractContextSentence, isForeignLang, normalizeLang, translateText, peekTranslatedText } from './dictionary.js';

const THEME_BAR = {
  paper: '#F7F6F2',
  sepia: '#F4ECD8',
  amoled: '#000000',
};

const FONT_SIZES = [17, 18.5, 20, 22];

const COLUMN_WIDTHS = {
  narrow: 600,
  standard: 690,
  wide: 780,
};

const CATEGORY_SHORT = {
  vocabulario: 'Vocabulário',
  historico: 'História',
  referencia: 'Referência',
  conceito: 'Conceito',
  pessoa: 'Pessoa',
  lugar: 'Lugar',
};

const STATUS_SHORT = {
  new: 'Novo',
  learning: 'Aprendendo',
  known: 'Conhecido',
  ignored: 'Ignorado',
};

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
  let lastIntersectEnd = null;

  let node;
  while ((node = walker.nextNode())) {
    const len = node.nodeValue?.length || 0;
    const intersects = (() => {
      try { return range.intersectsNode(node); } catch { return false; }
    })();

    if (startOffset === null) {
      if (node === range.startContainer) {
        startOffset = offsetCursor + Math.max(0, Math.min(len, range.startOffset));
      } else if (intersects) {
        startOffset = offsetCursor;
      }
    }

    if (node === range.endContainer) {
      endOffset = offsetCursor + Math.max(0, Math.min(len, range.endOffset));
      break;
    }

    if (intersects && len > 0) {
      // Handle Element endContainer accurately (e.g. triple-click or ending at element boundary)
      let afterEnd = false;
      try {
        afterEnd = range.comparePoint(node, 0) === 1;
      } catch {}
      if (afterEnd && startOffset !== null) {
        break;
      }
      lastIntersectEnd = offsetCursor + len;
    } else if (startOffset !== null && lastIntersectEnd !== null) {
      break;
    }
    offsetCursor += len;
  }

  if (startOffset === null) return null;
  if (endOffset === null) endOffset = lastIntersectEnd != null ? lastIntersectEnd : offsetCursor;

  startOffset = Math.max(0, Math.min(blockText.length, startOffset));
  endOffset = Math.max(startOffset, Math.min(blockText.length, endOffset));

  while (startOffset < endOffset && /\s/.test(blockText[startOffset])) startOffset++;
  while (endOffset > startOffset && /\s/.test(blockText[endOffset - 1])) endOffset--;

  if (endOffset - startOffset > 600) endOffset = startOffset + 600;
  const quote = blockText.slice(startOffset, endOffset).trim();
  if (quote.length < 2 || !/[\p{L}\p{N}]{2}/u.test(quote)) return null;
  return { startOffset, endOffset, quote };
}

function conceptStateClass(st) {
  if (st === 'known') return 'is-known';
  if (st === 'learning') return 'is-learning';
  if (st === 'ignored') return 'is-ignored';
  return 'is-new';
}

export function renderRichText(rawText, { spans = [], fnRefs = [], highlights = [], annotations = [], occurrences = null, getConceptState = null } = {}) {
  const text = String(rawText || '');
  if (!text) return '';

  const hlRanges = findRanges(text, highlights, h => h.quote, { allowOverlap: true });
  let annRanges;
  if (Array.isArray(occurrences)) {
    annRanges = occurrences
      .map(o => ({
        start: Math.max(0, Math.min(text.length, Number(o.startOffset) || 0)),
        end: Math.max(0, Math.min(text.length, Number(o.endOffset) || 0)),
        item: o,
      }))
      .filter(r => r.end > r.start)
      .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const clean = [];
    let cursor = 0;
    for (const r of annRanges) {
      if (r.start < cursor) continue;
      clean.push(r);
      cursor = r.end;
    }
    annRanges = clean;
  } else {
    annRanges = findRanges(text, annotations, a => a.anchor, { allowOverlap: false });
  }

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

    // Wrap concept term INSIDE highlight so both remain interactive without erasing each other
    const ann = annRanges.find(r => r.start <= a && r.end >= b);
    if (ann) {
      const cid = ann.item.conceptId || ann.item.id;
      const st = getConceptState ? getConceptState(cid) : 'new';
      const stateCls = conceptStateClass(st);
      const isOcc = Array.isArray(occurrences) || Boolean(ann.item.occId);
      const conceptAttr = isOcc && ann.item.conceptId ? ` data-concept-id="${e(cid)}"` : '';
      const occAttr = ann.item.occId ? ` data-occ-id="${e(ann.item.occId)}"` : '';
      chunk = `<span class="reader-term ${stateCls}" data-term-id="${e(ann.item.id)}"${conceptAttr}${occAttr}>${chunk}</span>`;
    }

    const coveringHls = hlRanges.filter(r => r.start <= a && r.end >= b);
    if (coveringHls.length) {
      coveringHls.sort((x, y) =>
        ((x.end - x.start) - (y.end - y.start))
        || (Number(Boolean(y.item.isCard)) - Number(Boolean(x.item.isCard)))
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
  constructor({
    rootEl,
    icon,
    gistSync,
    getSettings,
    saveSettings,
    getConceptMap,
    onHighlightTap,
    onAnnotationTap,
    onConceptTap,
    onWordTap,
    onPhraseConcept,
    onFootnoteTap,
    onDefineWord,
    onChapterOpened,
    onToggleBookmark,
    isBlockBookmarked,
    onMarkRemainingKnown,
    onDrawerConceptAction,
    getAudioState,
    onViewportWarm,
    onSyncLoaded,
    onSelectionBarShow,
    onPopoverClose,
  }) {
    this.root = rootEl;
    this.icon = icon;
    this.gistSync = gistSync;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.getConceptMap = getConceptMap || (() => new Map());
    this.onHighlightTap = onHighlightTap;
    this.onAnnotationTap = onAnnotationTap;
    this.onConceptTap = onConceptTap;
    this.onWordTap = onWordTap;
    this.onPhraseConcept = onPhraseConcept;
    this.onFootnoteTap = onFootnoteTap;
    this.onDefineWord = onDefineWord;
    this.onChapterOpened = onChapterOpened;
    this.onToggleBookmark = onToggleBookmark;
    this.isBlockBookmarked = isBlockBookmarked || (() => false);
    this.onMarkRemainingKnown = onMarkRemainingKnown;
    this.onDrawerConceptAction = onDrawerConceptAction;
    this.getAudioState = getAudioState || (() => ({ playing: false, speed: 1, sameBook: false }));
    this.onViewportWarm = onViewportWarm || null;
    this.onSyncLoaded = onSyncLoaded || null;
    this.onSelectionBarShow = onSelectionBarShow || null;
    this.onPopoverClose = onPopoverClose || null;

    this.book = null;
    this.chapter = null;
    this.textData = null;
    this.rawAnnotations = [];
    this.annotations = [];
    this.conceptIndex = null;
    this.conceptIndexCache = new Map();
    this.cache = new Map();
    this.annCache = new Map();
    this.glossaryCache = new Map();
    this.bookGlossary = null;
    this.syncCache = new Map();
    this.syncData = null;
    this.audioFollow = true;
    this.activeAudioBlock = null;
    this.activeAudioKind = null;
    this.manualScrollPaused = false;
    this._programmaticScrollUntil = 0;
    this._lastAudioSyncState = null;
    this.openVersion = 0;
    this.lastScrollTop = 0;
    this.maxReadBlock = 0;
    this.saveTimer = null;
    this.selTimer = null;
    this.hlBarTimer = null;
    this.chromeIdleTimer = null;
    this._viewportObserver = null;
    this._viewportWarmTimer = null;
    this._visibleBlockSet = new Set();
    this.pointerInHlBar = false;
    this.hoverZoneActive = null;
    this.drawerOpen = false;
    this.drawerTab = 'chapters';
    this.drawerConceptFilter = 'all';
    this.aaOpen = false;
    this.popoverOpen = false;
    this.popoverAnchorEl = null;
    this.popoverVirtualRect = null;
    this.isScrubbing = false;
    this.pendingSyncRefresh = false;
    this.pendingConceptRebuild = false;
    this._fsOwned = false;
    this._tauriFullscreen = false;
    this.scrollEl = null;
    this.isOpen = false;
    this.loaded = false;
    this.pendingJumpBlock = null;
    this.pendingSelection = null;
    this._blockTextMapCache = new Map();
    this._activeSentenceKey = '';
    this._activeWordKey = '';
    this._lastWordScrollAt = 0;
    this._lastScrollCheckAt = 0;

    this._onSelectionChange = () => {
      if (!this.isOpen || !this.loaded || this.pointerInHlBar) return;
      clearTimeout(this.selTimer);
      this.selTimer = setTimeout(() => this._syncSelectionBar(), 90);
    };
    document.addEventListener('selectionchange', this._onSelectionChange);

    this._onPointerMove = ev => this._handleDesktopPointerMove(ev);
    this._onPointerLeaveDoc = () => {
      if (!this.isOpen || !this._isDesktopMode()) return;
      this.hoverZoneActive = null;
      this._scheduleAutoHide(2200);
    };
    this._onFullscreenChange = () => this.syncFullscreenUI();
    this._onResize = () => {
      if (!this.isOpen) return;
      if (!this._isDesktopMode()) {
        if (this.aaOpen) this.closeAppearancePopover();
      } else if (this.aaOpen) {
        const pop = this.root.querySelector('#reader-aa-popover');
        const btn = this.root.querySelector('#reader-aa-btn');
        if (pop && btn && !pop.hidden) this._positionAppearancePopover(btn, pop);
      }
      if (this.popoverOpen) {
        this._syncConceptPopoverMode();
      }
      const hlBar = this.root.querySelector('#reader-hl-bar');
      if (hlBar && !hlBar.hidden) {
        const sel = window.getSelection?.();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
          this._positionSelectionBar(hlBar, sel.getRangeAt(0));
        }
      }
    };
    this._onOutsidePointerDown = ev => {
      if (!this.isOpen) return;
      if (this.aaOpen) {
        const pop = this.root.querySelector('#reader-aa-popover');
        const btn = this.root.querySelector('#reader-aa-btn');
        if (pop && !pop.contains(ev.target) && !btn?.contains(ev.target)) {
          this.closeAppearancePopover();
        }
      }
      if (this.popoverOpen && this._isDesktopMode()) {
        const pop = this.root.querySelector('#reader-concept-popover');
        const inModal = Boolean(ev.target.closest?.('#modal'));
        const inToast = Boolean(ev.target.closest?.('#toasts'));
        const onTerm = this.prefs.guides && Boolean(ev.target.closest?.('.reader-term'));
        if (pop && !pop.contains(ev.target) && !inModal && !inToast && !onTerm) {
          this.closeConceptPopover({ restoreFocus: false });
        }
      }
    };

    this.root?.addEventListener('pointermove', this._onPointerMove, { passive: true });
    document.documentElement?.addEventListener('mouseleave', this._onPointerLeaveDoc);
    document.addEventListener('fullscreenchange', this._onFullscreenChange);
    document.addEventListener('pointerdown', this._onOutsidePointerDown, true);
    window.addEventListener('resize', this._onResize, { passive: true });
  }

  get prefs() {
    const s = this.getSettings() || {};
    return {
      theme: s.readerTheme || (s.darkMode ? 'amoled' : 'paper'),
      fontSize: Number(s.readerFontSize) || 18.5,
      lineHeight: Number(s.readerLineHeight) || 1.72,
      width: COLUMN_WIDTHS[s.readerWidth] ? s.readerWidth : 'standard',
      guides: s.readerGuides !== false,
      autoTranslate: s.autoTranslate !== false,
    };
  }

  _isDesktopMode() {
    return typeof window !== 'undefined' && window.matchMedia?.('(min-width: 900px)')?.matches;
  }

  _isDesktopPointer() {
    return typeof window !== 'undefined' && window.matchMedia?.('(min-width: 900px) and (pointer: fine)')?.matches;
  }

  _getTauriWindow() {
    return typeof window !== 'undefined' ? (window.__TAURI__?.window?.getCurrentWindow?.() || null) : null;
  }

  isFullscreenActive() {
    return Boolean(document.fullscreenElement || this._tauriFullscreen);
  }

  applyAppearance() {
    const p = this.prefs;
    const colPx = COLUMN_WIDTHS[p.width] || 690;
    this.root.dataset.readerTheme = p.theme;
    this.root.dataset.guides = p.guides ? 'on' : 'off';
    this.root.style.setProperty('--reader-font-size', `${p.fontSize}px`);
    this.root.style.setProperty('--reader-line-height', String(p.lineHeight));
    this.root.style.setProperty('--reader-col-width', `${colPx}px`);
    document.body.dataset.readerTheme = this.isOpen ? p.theme : '';
    if (this.isOpen) {
      window.FolioTheme?.setStatusBar(THEME_BAR[p.theme] || THEME_BAR.paper);
    }
  }

  _canAutoHideChrome() {
    if (!this.isOpen || !this._isDesktopMode()) return false;
    if (this.drawerOpen || this.aaOpen || this.popoverOpen || this.isScrubbing || this.hoverZoneActive) return false;
    if (document.querySelector('#modal')?.open) return false;
    const hlBar = this.root.querySelector('#reader-hl-bar');
    if (hlBar && !hlBar.hidden) return false;
    return true;
  }

  _scheduleAutoHide(delayMs = 2200) {
    clearTimeout(this.chromeIdleTimer);
    if (!this._isDesktopMode()) return;
    this.chromeIdleTimer = setTimeout(() => {
      if (this._canAutoHideChrome()) {
        this.root.classList.add('chrome-hidden');
      }
    }, delayMs);
  }

  _revealChrome({ autoHideMs = null } = {}) {
    clearTimeout(this.chromeIdleTimer);
    this.root.classList.remove('chrome-hidden');
    if (autoHideMs != null && this._isDesktopMode()) {
      this._scheduleAutoHide(autoHideMs);
    }
  }

  _restoreScrollFocus() {
    if (!this.isOpen || !this._isDesktopMode()) return;
    if (this.drawerOpen || this.aaOpen || this.popoverOpen || document.querySelector('#modal')?.open) return;
    try { this.scrollEl?.focus({ preventScroll: true }); } catch {}
  }

  toggleFocusMode() {
    if (!this.isOpen) return;
    const hidden = this.root.classList.contains('chrome-hidden');
    if (hidden) {
      this._revealChrome({ autoHideMs: 2600 });
    } else {
      this.closeOverlays();
      clearTimeout(this.chromeIdleTimer);
      this.hoverZoneActive = null;
      this.root.classList.add('chrome-hidden');
    }
  }

  _handleDesktopPointerMove(ev) {
    if (!this.isOpen || !this.loaded || !this._isDesktopMode()) return;
    if (ev.pointerType === 'touch') return;
    const inTopZone = ev.clientY <= 64 || Boolean(ev.target.closest?.('.reader-topbar, #reader-aa-popover'));
    const inBottomZone = ev.clientY >= (window.innerHeight - 72) || Boolean(ev.target.closest?.('.reader-bottombar'));
    const inDrawer = Boolean(ev.target.closest?.('#reader-toc-drawer'));
    const inConceptPop = Boolean(ev.target.closest?.('#reader-concept-popover'));

    if (inTopZone || inBottomZone || inDrawer || inConceptPop) {
      this.hoverZoneActive = inTopZone ? 'top' : inBottomZone ? 'bottom' : inDrawer ? 'drawer' : 'popover';
      clearTimeout(this.chromeIdleTimer);
      this.root.classList.remove('chrome-hidden');
    } else if (this.hoverZoneActive !== null || !this.root.classList.contains('chrome-hidden')) {
      this.hoverZoneActive = null;
      if (this._canAutoHideChrome()) this._scheduleAutoHide(2000);
    }
  }

  async toggleFullscreen() {
    const tauriWin = this._getTauriWindow();
    try {
      if (tauriWin?.isFullscreen && tauriWin?.setFullscreen) {
        const cur = await tauriWin.isFullscreen();
        await tauriWin.setFullscreen(!cur);
        this._tauriFullscreen = !cur;
        this._fsOwned = !cur;
      } else if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
          this._fsOwned = true;
        }
      } else if (document.exitFullscreen) {
        this._fsOwned = false;
        await document.exitFullscreen();
      }
    } catch {}
    this.syncFullscreenUI();
  }

  async exitFullscreen() {
    this._fsOwned = false;
    const tauriWin = this._getTauriWindow();
    try {
      if (tauriWin?.setFullscreen && this._tauriFullscreen) {
        this._tauriFullscreen = false;
        await tauriWin.setFullscreen(false);
      } else if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {}
    this.syncFullscreenUI();
  }

  async exitFullscreenIfOwned() {
    if (!this._fsOwned) return;
    await this.exitFullscreen();
  }

  syncFullscreenUI() {
    const isFs = this.isFullscreenActive();
    if (!isFs) this._fsOwned = false;
    this.root.classList.toggle('is-fullscreen', isFs);
    const btn = this.root.querySelector('#reader-fs-btn');
    if (btn) {
      btn.innerHTML = this.icon(isFs ? 'minimize' : 'maximize');
      btn.setAttribute('aria-label', isFs ? 'Sair da tela cheia' : 'Tela cheia');
      btn.setAttribute('aria-pressed', String(isFs));
      btn.title = isFs ? 'Sair da tela cheia (F11)' : 'Tela cheia (F11)';
    }
  }

  getConceptStats() {
    const unique = this.conceptIndex?.uniqueConcepts || [];
    let newCount = 0;
    let learningCount = 0;
    let knownCount = 0;
    let ignoredCount = 0;
    for (const c of unique) {
      const st = this.gistSync.getConceptState(c.conceptId);
      if (st === 'known') knownCount++;
      else if (st === 'learning') learningCount++;
      else if (st === 'ignored') ignoredCount++;
      else newCount++;
    }
    return { total: unique.length, newCount, learningCount, knownCount, ignoredCount };
  }

  _renderDrawerTabsHTML() {
    const stats = this.getConceptStats();
    const hlCount = this.book && this.chapter
      ? this.gistSync.listHighlights(this.book.id, this.chapter.code).length
      : 0;
    const tabs = [
      ['chapters', 'Capítulos'],
      ['concepts', `Conceitos${stats.total ? ` (${stats.total})` : ''}`],
      ['highlights', `Grifos${hlCount ? ` (${hlCount})` : ''}`],
    ];
    return `
      <div class="reader-drawer-tabs" role="tablist">
        ${tabs.map(([id, label]) => `
          <button type="button" role="tab" aria-selected="${this.drawerTab === id}" class="${this.drawerTab === id ? 'active' : ''}" data-reader-act="drawer-tab" data-tab="${id}">${e(label)}</button>
        `).join('')}
      </div>
    `;
  }

  _renderDrawerBodyChapters() {
    const book = this.book;
    if (!book) return '';
    const doneSet = this.gistSync.completedChapters(book.id);
    const allChapters = (book.chapters || []).filter(c => c.status !== 'skipped');
    let lastPart = '';
    const rows = [];

    for (const ch of allChapters) {
      if (ch.part && ch.part !== lastPart) {
        lastPart = ch.part;
        rows.push(`<div class="reader-toc-part">${e(ch.part)}</div>`);
      }
      const isCurrent = ch.code === this.chapter?.code;
      const isDone = doneSet.has(ch.code);
      const numLabel = chapterBadge(ch);
      const mins = ch.readingMinutes ? `${ch.readingMinutes} min` : '';
      const words = ch.wordCount ? `${ch.wordCount.toLocaleString('pt-BR')} palavras` : '';
      const meta = [mins, words].filter(Boolean).join(' · ');

      rows.push(`
        <button type="button"
          class="reader-toc-item ${isCurrent ? 'is-current' : ''} ${isDone ? 'is-done' : ''}"
          data-reader-act="jump-chapter"
          data-chapter="${e(ch.code)}"
          ${ch.textUrl ? '' : 'disabled'}
          aria-current="${isCurrent ? 'true' : 'false'}">
          <span class="reader-toc-num">${isDone ? this.icon('check') : numLabel}</span>
          <span class="reader-toc-body">
            <strong>${e(ch.title)}</strong>
            ${meta ? `<small>${e(meta)}</small>` : ''}
          </span>
        </button>
      `);
    }
    return `<div class="reader-toc-list">${rows.join('')}</div>`;
  }

  _renderDrawerBodyConcepts() {
    const stats = this.getConceptStats();
    const unique = this.conceptIndex?.uniqueConcepts || [];
    const filters = [
      ['all', `Todos (${stats.total})`],
      ['new', `Novos (${stats.newCount})`],
      ['learning', `Aprend. (${stats.learningCount})`],
      ['known', `Conhec. (${stats.knownCount})`],
    ];
    const list = unique.filter(c => {
      const st = this.gistSync.getConceptState(c.conceptId);
      if (this.drawerConceptFilter === 'new') return st === 'new';
      if (this.drawerConceptFilter === 'learning') return st === 'learning';
      if (this.drawerConceptFilter === 'known') return st === 'known';
      return true;
    });

    const rowsHtml = list.length ? list.map(c => {
      const rec = this.gistSync.getConceptRecord(c.conceptId);
      const st = rec?.status || 'new';
      const isCard = Boolean(rec?.isCard);
      const cat = CATEGORY_SHORT[c.category] || 'Conceito';
      return `
        <div class="reader-concept-row">
          <button type="button" class="reader-concept-main" data-reader-act="drawer-jump-occ" data-occ-id="${e(c.firstOccId)}" data-concept-id="${e(c.conceptId)}">
            <span class="reader-concept-dot ${conceptStateClass(st)}" aria-hidden="true"></span>
            <span class="reader-concept-text">
              <strong>${e(c.title)}</strong>
              <small>${e(cat)} · ${e(STATUS_SHORT[st] || 'Novo')}${c.count > 1 ? ` · ${c.count}×` : ''}${isCard ? ' · Card' : ''}</small>
            </span>
          </button>
          <div class="reader-concept-quick">
            <button type="button" class="icon-button ${isCard ? 'is-accent' : ''}" data-reader-act="drawer-toggle-card" data-concept-id="${e(c.conceptId)}" aria-label="${isCard ? 'Remover card' : 'Salvar como card'}" title="${isCard ? 'Remover card' : 'Salvar como card'}">${this.icon('review')}</button>
            <button type="button" class="icon-button ${st === 'known' ? 'is-accent' : ''}" data-reader-act="drawer-mark-known" data-concept-id="${e(c.conceptId)}" aria-label="Marcar como conhecido" title="Marcar como conhecido">${this.icon('check')}</button>
          </div>
        </div>
      `;
    }).join('') : '<p class="reader-drawer-empty">Nenhum conceito neste filtro.</p>';

    return `
      <div class="reader-drawer-filters">
        ${filters.map(([id, lbl]) => `
          <button type="button" class="${this.drawerConceptFilter === id ? 'active' : ''}" data-reader-act="drawer-concept-filter" data-filter="${id}">${e(lbl)}</button>
        `).join('')}
      </div>
      <div class="reader-toc-list">${rowsHtml}</div>
    `;
  }

  _renderDrawerBodyHighlights() {
    const hls = this.book && this.chapter
      ? this.gistSync.listHighlights(this.book.id, this.chapter.code)
      : [];
    if (!hls.length) {
      return '<div class="reader-toc-list"><p class="reader-drawer-empty">Nenhum grifo neste capítulo.</p></div>';
    }
    return `
      <div class="reader-toc-list">
        ${hls.map(h => `
          <button type="button" class="reader-hl-drawer-item" data-reader-act="drawer-jump-hl" data-hl-id="${e(h.id)}" data-block="${Number(h.blockIndex) || 0}">
            <span class="reader-hl-drawer-quote">${e(h.quote)}</span>
            <small>${h.isCard ? 'Card' : 'Grifo'}${h.userNote ? ' · Com nota' : ''}${h.ai?.explanation ? ' · Explicado' : ''}</small>
          </button>
        `).join('')}
      </div>
    `;
  }

  _renderDrawerHTML() {
    const book = this.book;
    if (!book) return '';
    const doneSet = this.gistSync.completedChapters(book.id);
    const allChapters = (book.chapters || []).filter(c => c.status !== 'skipped');
    const doneCount = allChapters.filter(c => doneSet.has(c.code)).length;
    const stats = this.getConceptStats();
    const subtitle = this.drawerTab === 'chapters'
      ? `${doneCount}/${allChapters.length}`
      : this.drawerTab === 'concepts'
        ? `${stats.newCount} novos · ${stats.learningCount} aprend.`
        : chapterShortLabel(this.chapter);

    const body = this.drawerTab === 'concepts'
      ? this._renderDrawerBodyConcepts()
      : this.drawerTab === 'highlights'
        ? this._renderDrawerBodyHighlights()
        : this._renderDrawerBodyChapters();

    return `
      <div class="reader-toc-head">
        <div class="reader-toc-head-text">
          <h2>${e(book.title)}</h2>
          <span>${e(subtitle)}</span>
        </div>
        <button type="button" class="icon-button" data-reader-act="close-overlays" aria-label="Fechar painel">${this.icon('close')}</button>
      </div>
      ${this._renderDrawerTabsHTML()}
      ${body}
    `;
  }

  refreshDrawer() {
    if (!this.drawerOpen) return;
    const drawer = this.root.querySelector('#reader-toc-drawer');
    if (drawer) drawer.innerHTML = this._renderDrawerHTML();
  }

  toggleChaptersDrawer(forceState = null, tab = null) {
    if (tab) this.drawerTab = tab;
    const next = forceState != null ? Boolean(forceState) : (!this.drawerOpen || (tab != null && !this.drawerOpen));
    if (next) {
      this.closeAppearancePopover();
      this.closeConceptPopover({ restoreFocus: false });
    }
    this.drawerOpen = next;
    const drawer = this.root.querySelector('#reader-toc-drawer');
    const backdrop = this.root.querySelector('#reader-toc-backdrop');
    if (!drawer) return;

    if (next) {
      drawer.innerHTML = this._renderDrawerHTML();
      this._revealChrome();
      if (backdrop) backdrop.hidden = false;
      drawer.classList.add('is-open');
      drawer.setAttribute('aria-hidden', 'false');
      requestAnimationFrame(() => {
        if (this.drawerTab === 'chapters') {
          drawer.querySelector('.reader-toc-item.is-current')?.scrollIntoView({ block: 'nearest' });
        }
        try { drawer.querySelector('button')?.focus({ preventScroll: true }); } catch {}
      });
    } else {
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
      if (backdrop) backdrop.hidden = true;
      this._scheduleAutoHide(2000);
      this._restoreScrollFocus();
    }
  }

  closeChaptersDrawer() {
    if (this.drawerOpen) this.toggleChaptersDrawer(false);
  }

  toggleAppearancePopover(forceState = null) {
    if (!this._isDesktopMode()) return;
    const next = forceState != null ? Boolean(forceState) : !this.aaOpen;
    if (next) {
      this.closeChaptersDrawer();
      this.closeConceptPopover({ restoreFocus: false });
    }
    this.aaOpen = next;
    const pop = this.root.querySelector('#reader-aa-popover');
    const btn = this.root.querySelector('#reader-aa-btn');
    if (!pop || !btn) return;

    btn.setAttribute('aria-expanded', String(next));
    if (next) {
      this._revealChrome();
      pop.innerHTML = this.renderAppearanceHTML({ includeWidth: true });
      pop.hidden = false;
      this._positionAppearancePopover(btn, pop);
    } else {
      pop.hidden = true;
      this._scheduleAutoHide(2000);
      this._restoreScrollFocus();
    }
  }

  closeAppearancePopover() {
    if (this.aaOpen) this.toggleAppearancePopover(false);
  }

  refreshAppearancePopover() {
    if (!this.aaOpen) return;
    const pop = this.root.querySelector('#reader-aa-popover');
    if (!pop) return;
    const p = this.prefs;
    pop.querySelectorAll('[data-act="reader-font"]').forEach(b => b.classList.toggle('active', Math.abs(p.fontSize - Number(b.dataset.value)) < 0.2));
    pop.querySelectorAll('[data-act="reader-theme"]').forEach(b => b.classList.toggle('active', p.theme === b.dataset.value));
    pop.querySelectorAll('[data-act="reader-width"]').forEach(b => b.classList.toggle('active', p.width === b.dataset.value));
    pop.querySelectorAll('[data-act="reader-spacing"]').forEach(b => b.classList.toggle('active', (Number(b.dataset.value) <= 1.75) === (p.lineHeight <= 1.75)));
    pop.querySelectorAll('[data-act="reader-guides"]').forEach(b => b.classList.toggle('active', (b.dataset.value === '1') === p.guides));
  }

  _positionAppearancePopover(btn, pop) {
    computePosition(btn, pop, {
      strategy: 'fixed',
      placement: 'bottom-end',
      middleware: [offset(10), flip({ fallbackPlacements: ['bottom-start', 'left-start'] }), shift({ padding: 16 })],
    }).then(({ x, y }) => {
      if (!pop.hidden) {
        pop.style.left = `${Math.round(x)}px`;
        pop.style.top = `${Math.round(y)}px`;
      }
    }).catch(() => {});
  }

  showConceptPopover(html, { anchorEl = null, rect = null } = {}) {
    const pop = this.root.querySelector('#reader-concept-popover');
    const backdrop = this.root.querySelector('#reader-concept-backdrop');
    if (!pop) return;
    this.closeAppearancePopover();
    this.closeChaptersDrawer();
    this.popoverAnchorEl = anchorEl;
    this.popoverVirtualRect = rect;
    this.popoverOpen = true;
    pop.innerHTML = html;
    pop.hidden = false;
    if (this._isDesktopMode()) {
      pop.classList.add('is-floating');
      pop.classList.remove('is-sheet');
      if (backdrop) backdrop.hidden = true;
      this._revealChrome();
      this._repositionConceptPopover();
    } else {
      pop.classList.add('is-sheet');
      pop.classList.remove('is-floating');
      pop.style.left = '';
      pop.style.top = '';
      if (backdrop) backdrop.hidden = false;
    }
  }

  updateConceptPopover(html) {
    if (!this.popoverOpen) return;
    const pop = this.root.querySelector('#reader-concept-popover');
    if (!pop) return;
    pop.innerHTML = html;
    if (this._isDesktopMode()) this._repositionConceptPopover();
  }

  _syncConceptPopoverMode() {
    if (!this.popoverOpen) return;
    const pop = this.root.querySelector('#reader-concept-popover');
    const backdrop = this.root.querySelector('#reader-concept-backdrop');
    if (!pop || pop.hidden) return;
    if (this._isDesktopMode()) {
      pop.classList.add('is-floating');
      pop.classList.remove('is-sheet');
      if (backdrop) backdrop.hidden = true;
      this._repositionConceptPopover();
    } else {
      pop.classList.add('is-sheet');
      pop.classList.remove('is-floating');
      pop.style.left = '';
      pop.style.top = '';
      if (backdrop) backdrop.hidden = false;
    }
  }

  _repositionConceptPopover() {
    if (!this.popoverOpen || !this._isDesktopMode()) return;
    const pop = this.root.querySelector('#reader-concept-popover');
    if (!pop || pop.hidden) return;
    let ref = null;
    if (this.popoverAnchorEl && this.popoverAnchorEl.isConnected) {
      ref = this.popoverAnchorEl;
      const r = this.popoverAnchorEl.getBoundingClientRect();
      if (r && (r.width || r.height)) {
        this.popoverVirtualRect = { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
    } else if (this.popoverVirtualRect) {
      const r = this.popoverVirtualRect;
      ref = { getBoundingClientRect: () => r };
    }
    if (!ref) {
      pop.style.left = `${Math.max(16, Math.round((window.innerWidth - 360) / 2))}px`;
      pop.style.top = '92px';
      return;
    }
    computePosition(ref, pop, {
      strategy: 'fixed',
      placement: 'bottom-start',
      middleware: [
        offset(10),
        flip({ fallbackPlacements: ['top-start', 'bottom-end', 'top-end', 'right-start'] }),
        shift({ padding: 16, crossAxis: true }),
      ],
    }).then(({ x, y }) => {
      if (this.popoverOpen && !pop.hidden && this._isDesktopMode()) {
        const clampedY = Math.max(12, Math.min(Math.round(y), window.innerHeight - pop.offsetHeight - 14));
        const clampedX = Math.max(12, Math.min(Math.round(x), window.innerWidth - pop.offsetWidth - 14));
        pop.style.left = `${clampedX}px`;
        pop.style.top = `${clampedY}px`;
      }
    }).catch(() => {});
  }

  closeConceptPopover({ restoreFocus = true } = {}) {
    if (!this.popoverOpen) return;
    this.popoverOpen = false;
    this.popoverAnchorEl = null;
    this.popoverVirtualRect = null;
    const pop = this.root.querySelector('#reader-concept-popover');
    const backdrop = this.root.querySelector('#reader-concept-backdrop');
    if (pop) {
      pop.hidden = true;
      pop.style.left = '';
      pop.style.top = '';
    }
    if (backdrop) backdrop.hidden = true;
    this.onPopoverClose?.();
    this._scheduleAutoHide(2000);
    if (restoreFocus) this._restoreScrollFocus();
  }

  closeOverlays() {
    this.closeConceptPopover({ restoreFocus: false });
    this.closeChaptersDrawer();
    this.closeAppearancePopover();
    this._restoreScrollFocus();
  }

  async open(book, chapterCode, { blockIndex = null } = {}) {
    const chapter = (book?.chapters || []).find(c => c.code === chapterCode) || (book?.chapters || []).find(c => c.textUrl);
    if (!chapter?.textUrl) throw new Error('Texto indisponível para este capítulo.');

    const hadPrevious = this.isOpen && this.loaded && Boolean(this.book && this.chapter && this.textData);
    const prev = hadPrevious ? {
      book: this.book,
      chapter: this.chapter,
      textData: this.textData,
      rawAnnotations: this.rawAnnotations,
      annotations: this.annotations,
      conceptIndex: this.conceptIndex,
    } : null;

    const version = ++this.openVersion;
    const cacheKey = `${book.id}:${chapter.code}`;
    if (!this.cache.has(cacheKey)) {
      const peekT = peekCachedJson(chapter.textUrl);
      if (peekT) this.cache.set(cacheKey, peekT);
    }
    if (chapter.annotationsUrl && !this.annCache.has(cacheKey)) {
      const peekA = peekCachedJson(chapter.annotationsUrl);
      if (peekA) this.annCache.set(cacheKey, peekA.annotations || []);
    }

    const needText = !this.cache.has(cacheKey);
    const needAnn = Boolean(chapter.annotationsUrl) && !this.annCache.has(cacheKey);

    if (needText || needAnn) {
      let finished = false;
      clearTimeout(this._spinnerTimer);
      this._spinnerTimer = needText && !hadPrevious ? setTimeout(() => {
        if (!finished && version === this.openVersion) {
          this.isOpen = true;
          document.body.classList.add('is-reading');
          this.root.hidden = false;
          this.book = book;
          this.chapter = chapter;
          this.applyAppearance();
          this.renderShell('<p class="loading">Carregando capítulo...</p>');
        }
      }, 80) : null;
      try {
        const [textData, annData] = await Promise.all([
          needText ? fetchChapterText(chapter.textUrl) : Promise.resolve(this.cache.get(cacheKey)),
          needAnn ? fetchChapterAnnotations(chapter.annotationsUrl).catch(() => null) : Promise.resolve(this.annCache.get(cacheKey) || null),
        ]);
        finished = true;
        clearTimeout(this._spinnerTimer);
        this._spinnerTimer = null;
        if (version !== this.openVersion) return false;
        this.cache.set(cacheKey, textData);
        if (needAnn && annData) {
          this.annCache.set(cacheKey, annData.annotations || []);
        }
      } catch (err) {
        finished = true;
        clearTimeout(this._spinnerTimer);
        this._spinnerTimer = null;
        if (version === this.openVersion) {
          if (prev) {
            this.book = prev.book;
            this.chapter = prev.chapter;
            this.textData = prev.textData;
            this.rawAnnotations = prev.rawAnnotations;
            this.annotations = prev.annotations;
            this.conceptIndex = prev.conceptIndex;
          } else {
            this.close();
          }
        }
        throw err;
      }
    }

    if (version !== this.openVersion) return false;
    this.book = book;
    this.chapter = chapter;
    this.pendingJumpBlock = blockIndex != null && Number.isFinite(Number(blockIndex)) ? Number(blockIndex) : null;
    this.pendingSelection = null;
    this._disconnectViewportWarmObserver();
    this.drawerOpen = false;
    this.aaOpen = false;
    this.popoverOpen = false;
    this.popoverAnchorEl = null;
    this.popoverVirtualRect = null;
    this.isScrubbing = false;
    this.isOpen = true;
    this.loaded = false;
    document.body.classList.add('is-reading');
    this.root.hidden = false;
    this.root.classList.remove('chrome-hidden');
    this.applyAppearance();

    this.textData = this.cache.get(cacheKey);
    this.rawAnnotations = this.annCache.get(cacheKey) || [];
    if (book.glossaryUrl) {
      if (this.glossaryCache.has(book.id)) {
        this.bookGlossary = this.glossaryCache.get(book.id);
      } else {
        this.bookGlossary = peekCachedJson(book.glossaryUrl) || null;
        if (this.bookGlossary) {
          this.glossaryCache.set(book.id, this.bookGlossary);
        } else {
          const targetBookId = book.id;
          void fetchBookGlossary(book.glossaryUrl).then(gl => {
            if (gl) {
              this.glossaryCache.set(targetBookId, gl);
              if (this.book?.id === targetBookId) this.bookGlossary = gl;
            }
          }).catch(() => {});
        }
      }
    } else {
      this.bookGlossary = null;
    }
    this.syncData = null;
    this.activeAudioBlock = null;
    this.activeAudioKind = null;
    this._blockTextMapCache.clear();
    this._clearWordHighlights();
    this._lastWordScrollAt = 0;
    this._lastScrollCheckAt = 0;
    this.manualScrollPaused = false;
    this.audioFollow = this.getSettings()?.readerAudioFollow !== false;
    if (chapter.syncUrl) {
      if (this.syncCache.has(cacheKey)) {
        this.syncData = this.syncCache.get(cacheKey);
      } else {
        const peekS = peekCachedJson(chapter.syncUrl) || null;
        if (peekS) {
          this.syncCache.set(cacheKey, peekS);
          this.syncData = peekS;
        } else {
          const targetKey = cacheKey;
          const targetVersion = version;
          const applySyncData = sd => {
            if (!sd) return;
            this.syncCache.set(targetKey, sd);
            if (this.openVersion === targetVersion && this.isOpen) {
              this.syncData = sd;
              if (this.loaded) {
                if (this.onSyncLoaded) this.onSyncLoaded();
                else if (this._lastAudioSyncState) this.updateAudioSync(this._lastAudioSyncState);
              }
            }
          };
          void fetchChapterSync(chapter.syncUrl, { onFresh: applySyncData }).then(applySyncData).catch(() => {});
        }
      }
    }
    this.rebuildConceptIndex({ rerender: false });
    this.maxReadBlock = 0;
    this.renderArticle();
    await this._restoreScroll(version);

    if (version !== this.openVersion || !this.isOpen) return false;
    if (this._isDesktopMode()) {
      this._restoreScrollFocus();
      this._scheduleAutoHide(2400);
    }
    this.onChapterOpened?.(book, chapter);
    return true;
  }

  _conceptIndexSignature(conceptMap, userRecords) {
    let recHash = 0;
    for (const r of (userRecords || [])) {
      const s = `${r.id || ''}:${r.status || ''}:${r.isCard ? 1 : 0}:${r.aliases?.length || 0}:${r.updatedAt || ''}`;
      for (let i = 0; i < s.length; i++) {
        recHash = ((recHash << 5) - recHash + s.charCodeAt(i)) | 0;
      }
    }
    return [
      this.textData?.blocks?.length || 0,
      this.textData?.footnotes?.length || 0,
      this.rawAnnotations?.length || 0,
      conceptMap?.size || 0,
      userRecords?.length || 0,
      recHash,
    ].join('|');
  }

  rebuildConceptIndex({ rerender = true } = {}) {
    if (!this.book || !this.chapter || !this.textData) return;
    const conceptMap = this.getConceptMap();
    const userRecords = this.gistSync.listConceptRecords();
    const cacheKey = `${this.book.id}:${this.chapter.code}`;
    const sig = this._conceptIndexSignature(conceptMap, userRecords);

    if (!rerender) {
      const cached = this.conceptIndexCache.get(cacheKey);
      if (cached && cached.sig === sig) {
        this.conceptIndexCache.delete(cacheKey);
        this.conceptIndexCache.set(cacheKey, cached);
        this.conceptIndex = cached.index;
        this.annotations = this.conceptIndex.allOccurrences;
        return;
      }
    }

    const built = buildChapterConceptIndex({
      blocks: this.textData.blocks || [],
      footnotes: this.textData.footnotes || [],
      rawAnnotations: this.rawAnnotations || [],
      conceptMap,
      userRecords,
      bookId: this.book.id,
      chapterCode: this.chapter.code,
    });
    this.conceptIndex = built;
    this.annotations = built.allOccurrences;
    this.conceptIndexCache.delete(cacheKey);
    this.conceptIndexCache.set(cacheKey, { sig, index: built });
    if (this.conceptIndexCache.size > 16) {
      const oldest = this.conceptIndexCache.keys().next().value;
      this.conceptIndexCache.delete(oldest);
    }

    if (rerender && this.isOpen && this.loaded) {
      this.refreshAllBlocks();
      this._refreshConceptBadges();
      if (this.drawerOpen) this.refreshDrawer();
    }
  }

  _refreshConceptBadges() {
    const stats = this.getConceptStats();
    const btn = this.root.querySelector('#reader-concepts-btn');
    if (btn) {
      const badge = btn.querySelector('.reader-concepts-count');
      if (badge) {
        badge.textContent = stats.newCount > 0 ? String(stats.newCount) : '';
        badge.hidden = stats.newCount <= 0;
      }
      btn.setAttribute('aria-label', stats.newCount > 0 ? `Conceitos (${stats.newCount} novos)` : 'Conceitos');
    }
    const endBtn = this.root.querySelector('[data-reader-act="mark-remaining-known"]');
    if (endBtn) {
      if (stats.newCount > 0) {
        endBtn.hidden = false;
        endBtn.innerHTML = `${this.icon('check')} Marcar ${stats.newCount} ${stats.newCount === 1 ? 'novo' : 'novos'} como conhecido${stats.newCount === 1 ? '' : 's'}`;
      } else {
        endBtn.hidden = true;
      }
    }
  }

  refreshConceptOccurrences(conceptId) {
    if (!this.isOpen || !conceptId) return;
    const st = this.gistSync.getConceptState(conceptId);
    const cls = conceptStateClass(st);
    const entry = this.conceptIndex?.lexicon?.byId.get(conceptId);
    const titleLabel = entry?.title ? `${entry.title} (${STATUS_SHORT[st] || 'Novo'})` : '';
    const esc = CSS.escape ? CSS.escape(conceptId) : conceptId.replace(/"/g, '\\"');
    const selector = `span.reader-term[data-concept-id="${esc}"]`;
    this.root.querySelectorAll(selector).forEach(el => {
      el.classList.remove('is-new', 'is-learning', 'is-known', 'is-ignored');
      el.classList.add(cls);
      if (titleLabel) el.title = titleLabel;
    });
    this._refreshConceptBadges();
    this.refreshReviewButton();
    if (this.drawerOpen && this.drawerTab === 'concepts') this.refreshDrawer();
  }

  refreshConceptState(conceptId) {
    this.refreshConceptOccurrences(conceptId);
  }

  jumpToOccurrence(occId) {
    if (!this.scrollEl || !occId) return false;
    const occ = this.conceptIndex?.byOccId.get(occId);
    const selector = `[data-occ-id="${CSS.escape ? CSS.escape(occId) : occId.replace(/"/g, '\\"')}"]`;
    let el = this.scrollEl.querySelector(selector);
    if (el) {
      const details = el.closest('details');
      if (details) details.open = true;
      const top = el.getBoundingClientRect().top - this.scrollEl.getBoundingClientRect().top + this.scrollEl.scrollTop;
      const targetScroll = Math.max(0, Math.round(top - this.scrollEl.clientHeight * 0.32));
      this.scrollEl.scrollTo({ top: targetScroll, behavior: 'smooth' });
      this.root.querySelectorAll('.reader-term-flash').forEach(n => n.classList.remove('reader-term-flash'));
      el.classList.add('reader-term-flash');
      setTimeout(() => el.classList.remove('reader-term-flash'), 1800);
      return true;
    }
    if (occ && occ.blockIndex >= 0) {
      const blockEl = this.scrollEl.querySelector(`[data-block="${occ.blockIndex}"]`);
      if (blockEl) {
        this.scrollEl.scrollTo({ top: Math.max(0, blockEl.offsetTop - 96), behavior: 'smooth' });
        blockEl.classList.add('reader-block-flash');
        setTimeout(() => blockEl.classList.remove('reader-block-flash'), 1800);
        return true;
      }
    }
    if (occ?.subKey && occ.subKey.startsWith('fn:')) {
      const fnId = occ.subKey.split(':')[1] || '';
      const fnBtn = fnId ? this.scrollEl.querySelector(`button.reader-fn[data-fn-id="${CSS.escape ? CSS.escape(fnId) : fnId.replace(/"/g, '\\"')}"]`) : null;
      if (fnBtn) {
        const top = fnBtn.getBoundingClientRect().top - this.scrollEl.getBoundingClientRect().top + this.scrollEl.scrollTop;
        this.scrollEl.scrollTo({ top: Math.max(0, Math.round(top - this.scrollEl.clientHeight * 0.32)), behavior: 'smooth' });
        fnBtn.classList.add('reader-term-flash');
        setTimeout(() => fnBtn.classList.remove('reader-term-flash'), 1800);
        return true;
      }
    }
    return false;
  }

  markAllChapterConceptsPassed() {
    if (!this.book || !this.conceptIndex?.uniqueConcepts?.length) return 0;
    const ids = this.conceptIndex.uniqueConcepts
      .map(c => c.conceptId)
      .filter(cid => this.gistSync.getConceptState(cid) === 'new');
    if (!ids.length) return 0;
    const count = this.gistSync.markConceptsPassed(ids, this.book.id, {
      source: 'explicit',
      chapterCode: this.chapter?.code || '',
      chapterNumber: this.chapter?.number || 0,
    });
    for (const cid of ids) this.refreshConceptState(cid);
    return count;
  }

  _flushPassedConcepts() {
    // Explicit LingQ model: scrolling past a concept never silently marks it known.
  }

  flushBeforeSwitch() {
    if (!this.isOpen || !this.loaded) return;
    this._persistNow();
  }

  _disconnectViewportWarmObserver() {
    clearTimeout(this._viewportWarmTimer);
    this._viewportWarmTimer = null;
    if (this._viewportObserver) {
      try { this._viewportObserver.disconnect(); } catch {}
      this._viewportObserver = null;
    }
    this._visibleBlockSet.clear();
  }

  _setupViewportWarmObserver() {
    this._disconnectViewportWarmObserver();
    if (!this.isOpen || !this.scrollEl || typeof this.onViewportWarm !== 'function') return;
    if (typeof IntersectionObserver === 'undefined') return;
    const blocks = this.scrollEl.querySelectorAll('[data-block]');
    if (!blocks.length) return;

    const emitWarm = () => {
      if (!this.isOpen || !this.loaded || !this.textData?.blocks?.length) return;
      const visible = [...this._visibleBlockSet].sort((a, b) => a - b);
      if (!visible.length) return;
      const topBlockIndex = visible[0];
      let topBlockText = '';
      for (const idx of visible) {
        const raw = String(this.textData.blocks[idx]?.text || '').trim();
        if (raw.length >= 20) {
          topBlockText = raw.slice(0, 180);
          break;
        }
      }
      const termSet = new Set();
      const visualSet = new Set();
      for (const idx of visible) {
        const occs = this.conceptIndex?.byBlock.get(idx) || [];
        for (const occ of occs) {
          const cid = occ.conceptId;
          const entry = cid ? this.conceptIndex?.lexicon?.byId.get(cid) : null;
          if (termSet.size < 4) {
            const label = String(entry?.title || occ.surface || '').trim();
            if (label && label.length >= 2) termSet.add(label);
          }
          if (visualSet.size < 4) {
            const src = occ.visual?.src || entry?.visual?.src || '';
            if (src) visualSet.add(src);
          }
          if (termSet.size >= 4 && visualSet.size >= 4) break;
        }
        if (termSet.size >= 4 && visualSet.size >= 4) break;
      }
      try {
        this.onViewportWarm({
          book: this.book,
          chapter: this.chapter,
          terms: [...termSet],
          visualSrcs: [...visualSet],
          topBlockIndex,
          topBlockText,
        });
      } catch {}
    };

    const obs = new IntersectionObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const idx = Number(entry.target.dataset.block);
        if (!Number.isFinite(idx)) continue;
        if (entry.isIntersecting) {
          if (!this._visibleBlockSet.has(idx)) {
            this._visibleBlockSet.add(idx);
            changed = true;
          }
        } else if (this._visibleBlockSet.has(idx)) {
          this._visibleBlockSet.delete(idx);
          changed = true;
        }
      }
      if (!changed) return;
      clearTimeout(this._viewportWarmTimer);
      this._viewportWarmTimer = setTimeout(emitWarm, 200);
    }, {
      root: this.scrollEl,
      rootMargin: '200px 0px 420px 0px',
      threshold: 0.01,
    });
    this._viewportObserver = obs;
    blocks.forEach(b => obs.observe(b));
  }

  close() {
    this.openVersion++;
    clearTimeout(this._spinnerTimer);
    this._spinnerTimer = null;
    if (!this.isOpen) return;
    clearTimeout(this.selTimer);
    clearTimeout(this.hlBarTimer);
    clearTimeout(this.chromeIdleTimer);
    this._disconnectViewportWarmObserver();
    this.hoverZoneActive = null;
    this.isScrubbing = false;
    this.pendingSyncRefresh = false;
    this.pendingConceptRebuild = false;
    this.closeOverlays();
    void this.exitFullscreenIfOwned();

    if (this.loaded) {
      this._persistNow();
    }
    this.isOpen = false;
    this.loaded = false;
    this.book = null;
    this.chapter = null;
    this.textData = null;
    this.rawAnnotations = [];
    this.annotations = [];
    this.conceptIndex = null;
    this.syncData = null;
    this.activeAudioBlock = null;
    this.activeAudioKind = null;
    this._blockTextMapCache.clear();
    this._clearWordHighlights();
    this._lastWordScrollAt = 0;
    this._lastScrollCheckAt = 0;
    this.manualScrollPaused = false;
    this._lastAudioSyncState = null;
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
      if (!b || b.type === 'synopsis' || b.type === 'figure') continue;
      if (b.type === 'table') {
        const flat = [b.caption || '', ...(b.headers || []), ...((b.rows || []).flat()), b.note || ''].join(' ');
        words += flat.split(/\s+/).filter(Boolean).length;
        continue;
      }
      words += (b.text || '').split(/\s+/).filter(Boolean).length;
    }
    return words;
  }

  getAnnotationById(annId) {
    return (this.annotations || []).find(a => a.id === annId || a.occId === annId) || null;
  }

  getOccurrenceById(occId) {
    return this.conceptIndex?.byOccId.get(occId) || null;
  }

  getFootnoteById(fnId) {
    return (this.textData?.footnotes || []).find(f => f.id === fnId) || null;
  }

  renderFootnotePara(fnId, paraIdx, para) {
    const occs = this.conceptIndex?.byFootnotePara.get(`${fnId}:${paraIdx}`) || [];
    return renderRichText(para?.text || '', {
      spans: para?.spans || [],
      occurrences: occs,
      getConceptState: cid => this.gistSync.getConceptState(cid),
    });
  }

  refreshAudioIndicator(isPlaying, { speed = null, sameBook = null } = {}) {
    const state = this.getAudioState();
    const activeSame = sameBook != null ? sameBook : state.sameBook;
    const sameChapter = Boolean(activeSame && state.chapterCode && state.chapterCode === this.chapter?.code);
    const playing = Boolean(isPlaying && sameChapter);
    for (const btn of this.root.querySelectorAll('[data-reader-act="audio"]')) {
      btn.classList.toggle('is-playing', playing);
    }
    const playBtn = this.root.querySelector('[data-reader-act="audio-toggle"]');
    if (playBtn) {
      playBtn.innerHTML = this.icon(playing ? 'pause' : 'play');
      playBtn.setAttribute('aria-label', playing ? 'Pausar áudio' : 'Reproduzir áudio');
    }
    const spdBtn = this.root.querySelector('[data-reader-act="audio-speed"]');
    if (spdBtn) {
      const spd = speed ?? state.speed ?? 1;
      spdBtn.textContent = `${spd}×`;
    }
    this._refreshFollowButton(playing);
  }

  _refreshFollowButton(sameChapter = false) {
    const btn = this.root.querySelector('[data-reader-act="audio-follow"]');
    if (!btn) return;
    const usable = Boolean(sameChapter && isSyncUsable(this.syncData));
    btn.hidden = !usable;
    btn.classList.toggle('is-active', usable && this.audioFollow);
    btn.setAttribute('aria-pressed', String(Boolean(usable && this.audioFollow)));
  }

  _clearWordHighlights() {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      CSS.highlights.delete('leitura-audio-sentence');
      CSS.highlights.delete('leitura-audio-word');
    }
    this._activeSentenceKey = '';
    this._activeWordKey = '';
  }

  _supportsCustomHighlights() {
    return typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';
  }

  hasActiveWordSync() {
    return Boolean(this.isOpen && this.loaded && isSyncUsable(this.syncData) && hasWordSync(this.syncData) && this._supportsCustomHighlights());
  }

  _hasActiveTextSelection() {
    if (this.pendingSelection) return true;
    const hlBar = this.root?.querySelector('#reader-hl-bar');
    if (hlBar && !hlBar.hidden) return true;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const art = this.root?.querySelector('#reader-article');
      if (art) {
        const node = sel.getRangeAt(0).startContainer;
        const el = node?.nodeType === 1 ? node : node?.parentElement;
        if (el && art.contains(el)) return true;
      }
    }
    return false;
  }

  _isAudioAutoScrollBlocked() {
    if (this.manualScrollPaused || this.isScrubbing || this.popoverOpen) return true;
    if (document.querySelector('#modal')?.open) return true;
    if (this._hasActiveTextSelection()) return true;
    return false;
  }

  _getBlockTextMap(blockIndex) {
    const key = Number(blockIndex);
    const cached = this._blockTextMapCache.get(key);
    if (cached) {
      const alive = cached.blockEl?.isConnected
        && (cached.runs.length === 0 || (cached.runs[0].node.isConnected && cached.blockEl.contains(cached.runs[0].node)));
      if (alive) return cached.runs;
      this._blockTextMapCache.delete(key);
    }
    const blockEl = this.root.querySelector(`[data-block="${key}"]`);
    if (!blockEl) return null;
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
    const runs = [];
    let cursor = 0;
    let node;
    while ((node = walker.nextNode())) {
      const len = node.nodeValue?.length || 0;
      if (len > 0) {
        runs.push({ node, start: cursor, end: cursor + len, gapBefore: false });
        cursor += len;
      }
    }
    // Mark runs separated by a .reader-fn button so highlight ranges skip footnote badges
    for (let i = 1; i < runs.length; i++) {
      try {
        const bridge = document.createRange();
        bridge.setStart(runs[i - 1].node, runs[i - 1].node.nodeValue.length);
        bridge.setEnd(runs[i].node, 0);
        const frag = bridge.cloneContents();
        if (frag.querySelector?.('.reader-fn')) {
          runs[i].gapBefore = true;
        }
      } catch {}
    }
    this._blockTextMapCache.set(key, { blockEl, runs });
    return runs;
  }

  _rangesForBlockOffsets(blockIndex, startOffset, endOffset) {
    const runs = this._getBlockTextMap(blockIndex);
    if (!runs || !runs.length) return [];
    const s = Math.max(0, Number(startOffset) || 0);
    const e = Math.max(s, Number(endOffset) || s);
    const nonEmpty = e > s;
    const segments = [];
    let cur = null;
    for (const run of runs) {
      if (nonEmpty ? run.end <= s : run.end < s) continue;
      if (nonEmpty ? run.start >= e : run.start > e) break;
      const segStart = Math.max(0, Math.min(run.node.nodeValue.length, s - run.start));
      const segEnd = Math.max(segStart, Math.min(run.node.nodeValue.length, e - run.start));
      if (nonEmpty && segEnd <= segStart) continue;
      if (!cur || run.gapBefore) {
        cur = { startNode: run.node, startPos: segStart, endNode: run.node, endPos: segEnd };
        segments.push(cur);
      } else {
        cur.endNode = run.node;
        cur.endPos = segEnd;
      }
    }
    const ranges = [];
    for (const seg of segments) {
      try {
        const range = document.createRange();
        range.setStart(seg.startNode, seg.startPos);
        range.setEnd(seg.endNode, seg.endPos);
        ranges.push(range);
      } catch {}
    }
    return ranges;
  }

  _rangeForBlockOffsets(blockIndex, startOffset, endOffset) {
    return this._rangesForBlockOffsets(blockIndex, startOffset, endOffset)[0] || null;
  }

  _clearAudioHighlight() {
    if (this.activeAudioBlock != null) {
      const prev = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
      prev?.classList.remove('is-audio-active', 'is-audio-commentary', 'is-audio-word-sync');
    }
    this.activeAudioBlock = null;
    this.activeAudioKind = null;
    this.manualScrollPaused = false;
    this._clearWordHighlights();
    const ret = this.root.querySelector('#reader-sync-return');
    if (ret) ret.hidden = true;
  }

  highlightReadAloudBlock(blockIndex) {
    if (!this.isOpen || !this.loaded || blockIndex == null) return;
    if (this.activeAudioBlock === blockIndex) return;
    if (this.activeAudioBlock != null) {
      const prev = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
      prev?.classList.remove('is-audio-active', 'is-audio-commentary', 'is-audio-word-sync');
    }
    const nextEl = this.root.querySelector(`[data-block="${blockIndex}"]`);
    if (nextEl) {
      nextEl.classList.add('is-audio-active');
      if (!this._isAudioAutoScrollBlocked() && this.scrollEl) {
        this._programmaticScrollUntil = performance.now() + 1400;
        const topTarget = Math.max(0, nextEl.offsetTop - Math.round(this.scrollEl.clientHeight * 0.30));
        this.scrollEl.scrollTo({ top: topTarget, behavior: 'smooth' });
      }
    }
    this.activeAudioBlock = blockIndex;
    this.activeAudioKind = 'text';
  }

  updateNeuralTTSUI(st = {}) {
    const bar = this.root.querySelector('#reader-tts-bar');
    const topBtn = this.root.querySelector('[data-reader-act="tts-toggle"]');
    if (topBtn) {
      topBtn.setAttribute('aria-pressed', st.active ? 'true' : 'false');
      topBtn.classList.toggle('is-active', Boolean(st.active));
    }
    if (!bar) return;
    if (!st.active) {
      bar.hidden = true;
      if (!this._lastAudioSyncState?.playing) this._clearAudioHighlight();
      return;
    }
    bar.hidden = false;
    const loadEl = bar.querySelector('#reader-tts-status');
    const fillEl = bar.querySelector('#reader-tts-fill');
    const playBtn = bar.querySelector('[data-reader-act="tts-play-pause"]');
    const speedBtn = bar.querySelector('[data-reader-act="tts-speed"]');
    if (loadEl) {
      const showStatus = Boolean(st.loading);
      loadEl.hidden = !showStatus;
      const txt = loadEl.querySelector('span');
      if (txt) txt.textContent = st.loadingText || 'Preparando voz...';
      if (fillEl) {
        fillEl.style.width = st.percent > 0 && st.percent < 100 ? `${st.percent}%` : '35%';
        fillEl.classList.toggle('is-indeterminate', !(st.percent > 0 && st.percent < 100));
      }
    }
    if (playBtn) {
      playBtn.innerHTML = this.icon(st.playing ? 'pause' : 'play');
      playBtn.setAttribute('aria-label', st.playing ? 'Pausar' : 'Reproduzir');
    }
    if (speedBtn) speedBtn.textContent = `${st.speed || 1}×`;
    if (st.blockIndex != null) this.highlightReadAloudBlock(st.blockIndex);
  }

  getBlockTimestamp(blockIndex) {
    if (!isSyncUsable(this.syncData)) return null;
    return findBlockTimestamp(this.syncData, blockIndex);
  }

  getOffsetTimestamp(blockIndex, charOffset) {
    if (!isSyncUsable(this.syncData)) return null;
    return findOffsetTimestamp(this.syncData, blockIndex, charOffset);
  }

  setAudioFollow(enabled) {
    this.audioFollow = Boolean(enabled);
    this.manualScrollPaused = false;
    this._refreshFollowButton(
      Boolean(this._lastAudioSyncState?.playing && this._lastAudioSyncState?.sameBook && this._lastAudioSyncState?.chapterCode === this.chapter?.code)
    );
    const ret = this.root.querySelector('#reader-sync-return');
    if (ret) ret.hidden = true;
    if (this.audioFollow && this.activeAudioBlock != null) {
      this.jumpToActiveAudioBlock();
    }
  }

  jumpToActiveAudioBlock() {
    if (this.activeAudioBlock == null || !this.scrollEl) return;
    const el = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
    if (!el) return;
    this.manualScrollPaused = false;
    const ret = this.root.querySelector('#reader-sync-return');
    if (ret) ret.hidden = true;
    this._programmaticScrollUntil = performance.now() + 1400;
    const topTarget = Math.max(0, el.offsetTop - Math.round(this.scrollEl.clientHeight * 0.30));
    this.scrollEl.scrollTo({ top: topTarget, behavior: 'smooth' });
  }

  updateAudioSync({ playing = false, sameBook = false, chapterCode = '', position = 0 } = {}) {
    this._lastAudioSyncState = { playing, sameBook, chapterCode, position };
    if (!this.isOpen || !this.loaded) return;
    const sameChapter = Boolean(sameBook && chapterCode && chapterCode === this.chapter?.code);
    this._refreshFollowButton(playing && sameChapter);
    if (!playing || !sameChapter || !isSyncUsable(this.syncData)) {
      this._clearAudioHighlight();
      return;
    }

    const seg = findActiveSyncSegment(this.syncData, position);
    if (!seg) {
      this._clearAudioHighlight();
      return;
    }

    const supportsHighlight = this._supportsCustomHighlights();
    const wordSync = hasWordSync(this.syncData) && supportsHighlight;
    const changed = seg.blockIndex !== this.activeAudioBlock || seg.kind !== this.activeAudioKind;
    let nextEl = null;
    if (changed) {
      if (this.activeAudioBlock != null) {
        const prevEl = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
        prevEl?.classList.remove('is-audio-active', 'is-audio-commentary', 'is-audio-word-sync');
      }
      nextEl = this.root.querySelector(`[data-block="${seg.blockIndex}"]`);
      if (nextEl) {
        nextEl.classList.add('is-audio-active');
        nextEl.classList.toggle('is-audio-commentary', seg.kind === 'commentary');
        nextEl.classList.toggle('is-audio-word-sync', wordSync);
      }
      this.activeAudioBlock = seg.blockIndex;
      this.activeAudioKind = seg.kind;

      if (!wordSync && this.audioFollow && !this._isAudioAutoScrollBlocked() && nextEl && this.scrollEl) {
        const targetTop = Math.max(0, nextEl.offsetTop - Math.round(this.scrollEl.clientHeight * 0.30));
        const dist = Math.abs(targetTop - this.scrollEl.scrollTop);
        const instant = dist > this.scrollEl.clientHeight * 1.8;
        this._programmaticScrollUntil = performance.now() + (instant ? 400 : 1400);
        this._lastWordScrollAt = performance.now();
        if (instant) nextEl.scrollIntoView({ block: 'center', behavior: 'auto' });
        else this.scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
      }
    } else if (wordSync && this.activeAudioBlock != null) {
      const curEl = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
      if (curEl) {
        if (!curEl.classList.contains('is-audio-active')) curEl.classList.add('is-audio-active');
        if (!curEl.classList.contains('is-audio-word-sync')) curEl.classList.add('is-audio-word-sync');
        nextEl = curEl;
      }
    }

    if (!wordSync) {
      if (this._activeSentenceKey || this._activeWordKey) this._clearWordHighlights();
      return;
    }

    const sentHit = findActiveSyncSentence(this.syncData, position, 2.0);
    const wordHit = findActiveSyncWord(this.syncData, position, 0.85);
    const sentKey = sentHit ? `${sentHit.blockIndex}:${sentHit.startOffset}:${sentHit.endOffset}` : '';
    const wordKey = wordHit ? `${wordHit.blockIndex}:${wordHit.startOffset}:${wordHit.endOffset}` : '';

    let sentRange = null;
    const sentChanged = sentKey !== this._activeSentenceKey;
    if (sentChanged) {
      this._activeSentenceKey = sentKey;
      const sentRanges = sentHit ? this._rangesForBlockOffsets(sentHit.blockIndex, sentHit.startOffset, sentHit.endOffset) : [];
      sentRange = sentRanges[0] || null;
      if (sentRanges.length) {
        const sentHl = new Highlight(...sentRanges);
        sentHl.priority = 1;
        CSS.highlights.set('leitura-audio-sentence', sentHl);
      } else {
        CSS.highlights.delete('leitura-audio-sentence');
      }
    }

    const now = performance.now();
    const canRecheckScroll = this.audioFollow
      && !this._isAudioAutoScrollBlocked()
      && this.scrollEl
      && (changed || sentChanged || (now > (this._programmaticScrollUntil || 0) && now - (this._lastScrollCheckAt || 0) > 350));
    if (canRecheckScroll) {
      this._lastScrollCheckAt = now;
      if (!sentRange && sentHit) {
        sentRange = this._rangesForBlockOffsets(sentHit.blockIndex, sentHit.startOffset, sentHit.endOffset)[0] || null;
      }
      const rect = sentRange ? sentRange.getBoundingClientRect() : null;
      const cRect = this.scrollEl.getBoundingClientRect();
      if (rect && rect.height > 0) {
        if (rect.bottom > cRect.bottom - cRect.height * 0.24 || rect.top < cRect.top + cRect.height * 0.16) {
          const targetTop = Math.max(0, this.scrollEl.scrollTop + (rect.top - cRect.top) - Math.round(cRect.height * 0.34));
          const dist = Math.abs(targetTop - this.scrollEl.scrollTop);
          const instant = dist > cRect.height * 1.8;
          this._programmaticScrollUntil = now + (instant ? 400 : 1400);
          this._lastWordScrollAt = now;
          if (instant && nextEl) nextEl.scrollIntoView({ block: 'center', behavior: 'auto' });
          else this.scrollEl.scrollTo({ top: targetTop, behavior: instant ? 'auto' : 'smooth' });
        }
      } else if (nextEl) {
        const elTop = nextEl.offsetTop;
        const elBot = elTop + nextEl.offsetHeight;
        const vTop = this.scrollEl.scrollTop;
        const vBot = vTop + this.scrollEl.clientHeight;
        if (elBot < vTop + 40 || elTop > vBot - 40) {
          const targetTop = Math.max(0, elTop - Math.round(this.scrollEl.clientHeight * 0.30));
          const dist = Math.abs(targetTop - this.scrollEl.scrollTop);
          const instant = dist > this.scrollEl.clientHeight * 1.8;
          this._programmaticScrollUntil = now + (instant ? 400 : 1400);
          this._lastWordScrollAt = now;
          if (instant) nextEl.scrollIntoView({ block: 'center', behavior: 'auto' });
          else this.scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
        }
      }
    }

    if (wordKey !== this._activeWordKey) {
      this._activeWordKey = wordKey;
      const wordRanges = wordHit ? this._rangesForBlockOffsets(wordHit.blockIndex, wordHit.startOffset, wordHit.endOffset) : [];
      if (wordRanges.length) {
        const wordHl = new Highlight(...wordRanges);
        wordHl.priority = 2;
        CSS.highlights.set('leitura-audio-word', wordHl);
      } else {
        CSS.highlights.delete('leitura-audio-word');
      }
    }
  }

  refreshBookmarkButton() {
    const btn = this.root.querySelector('#reader-bookmark-btn');
    if (!btn || !this.book || !this.chapter) return;
    const blockIdx = this._currentBlockIndex();
    const saved = Boolean(this.isBlockBookmarked(this.book.id, this.chapter.code, blockIdx));
    btn.classList.toggle('is-accent', saved);
    btn.setAttribute('aria-pressed', String(saved));
    btn.setAttribute('aria-label', saved ? 'Remover marcador' : 'Marcar posição');
  }

  refreshDoneButton() {
    const btn = this.root.querySelector('[data-reader-act="done"]');
    if (!btn || !this.book || !this.chapter) return;
    const done = this.gistSync.isChapterCompleted(this.book.id, this.chapter.code);
    btn.innerHTML = `${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}`;
  }

  refreshReviewButton() {
    const hasCards = this._hasChapterCards();
    const bottomBtn = this.root.querySelector('.reader-bottom-right [data-reader-act="review"]');
    if (bottomBtn) bottomBtn.hidden = !hasCards;
    const endBtn = this.root.querySelector('.reader-end [data-reader-act="review"]');
    if (endBtn) endBtn.hidden = !hasCards;
  }

  refreshAllBlocks() {
    if (!this.isOpen || !this.loaded || !this.textData?.blocks) return;
    this.pendingSyncRefresh = false;
    this._blockTextMapCache.clear();
    this._activeSentenceKey = '';
    this._activeWordKey = '';
    for (let i = 0; i < this.textData.blocks.length; i++) {
      this.refreshBlock(i, { skipSyncReapply: true });
    }
    this._refreshConceptBadges();
    this.refreshReviewButton();
    if (this.drawerOpen) this.refreshDrawer();
    if (this._lastAudioSyncState?.playing) {
      this.updateAudioSync(this._lastAudioSyncState);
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

  _sectionForBlock(blockIndex) {
    const blocks = this.textData?.blocks || [];
    for (let i = Math.min(blockIndex, blocks.length - 1); i >= 0; i--) {
      if (blocks[i]?.type === 'heading' && blocks[i].text) return blocks[i].text;
    }
    return '';
  }

  _renderTableInner(b, idx) {
    const getSt = cid => this.gistSync.getConceptState(cid);
    const capHtml = b.caption ? `<figcaption class="reader-table-cap">${e(b.caption)}</figcaption>` : '';
    const headHtml = (b.headers || []).length
      ? `<thead><tr>${b.headers.map((h, c) => `<th>${renderRichText(h, { occurrences: this.conceptIndex?.byTableCell.get(`${idx}:h:${c}`) || [], getConceptState: getSt })}</th>`).join('')}</tr></thead>`
      : '';
    const bodyHtml = (b.rows || []).length
      ? `<tbody>${b.rows.map((row, r) => `<tr>${row.map((cell, c) => `<td>${renderRichText(cell, { occurrences: this.conceptIndex?.byTableCell.get(`${idx}:r:${r}:${c}`) || [], getConceptState: getSt })}</td>`).join('')}</tr>`).join('')}</tbody>`
      : '';
    const noteHtml = b.note
      ? `<p class="reader-table-note">${renderRichText(b.note, { occurrences: this.conceptIndex?.byTableCell.get(`${idx}:note`) || [], getConceptState: getSt })}</p>`
      : '';
    return `${capHtml}<div class="reader-table-scroll"><table class="reader-table">${headHtml}${bodyHtml}</table></div>${noteHtml}`;
  }

  _renderSynopsisInner(b, idx) {
    const getSt = cid => this.gistSync.getConceptState(cid);
    const items = (b.items || []).map((it, i) => `<li>${renderRichText(it, { occurrences: this.conceptIndex?.bySynopsisItem.get(`${idx}:${i}`) || [], getConceptState: getSt })}</li>`).join('');
    return `<summary>Roteiro do capítulo</summary><ul>${items}</ul>`;
  }

  refreshBlock(blockIndex, { skipSyncReapply = false } = {}) {
    if (!this.isOpen || !this.textData) return;
    const idx = Number(blockIndex);
    const block = this.textData.blocks?.[idx];
    const el = this.root.querySelector(`[data-block="${idx}"]`);
    if (!block || !el) return;
    this._blockTextMapCache.delete(idx);
    if (block.type === 'synopsis') {
      const wasOpen = el.open;
      el.innerHTML = this._renderSynopsisInner(block, idx);
      el.open = wasOpen;
      return;
    }
    if (block.type === 'table') {
      el.innerHTML = this._renderTableInner(block, idx);
      return;
    }
    if (block.type === 'figure') return;
    const hls = this.gistSync.listHighlights(this.book.id, this.chapter.code)
      .filter(h => Number(h.blockIndex) === idx);
    const occs = this.conceptIndex?.byBlock.get(idx) || [];
    el.innerHTML = renderRichText(block.text, {
      spans: block.spans,
      fnRefs: block.fnRefs,
      highlights: hls,
      occurrences: occs,
      getConceptState: cid => this.gistSync.getConceptState(cid),
    });
    const affectsAudio = this.activeAudioBlock === idx
      || this._activeSentenceKey.startsWith(`${idx}:`)
      || this._activeWordKey.startsWith(`${idx}:`);
    if (!skipSyncReapply && affectsAudio) {
      this._activeSentenceKey = '';
      this._activeWordKey = '';
      if (this._lastAudioSyncState?.playing) {
        this.updateAudioSync(this._lastAudioSyncState);
      }
    }
  }

  savePendingHighlight({ isCard = false } = {}) {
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
    this.refreshReviewButton();
    if (this.drawerOpen && this.drawerTab === 'highlights') this.refreshDrawer();
    if (this.pendingSyncRefresh) this.refreshAllBlocks();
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
    const prev = this.root.querySelector('#reader-hl-preview');
    if (prev) {
      prev.hidden = true;
      prev.textContent = '';
    }
    this._previewSeq = (this._previewSeq || 0) + 1;
    if (this.pendingSyncRefresh && this.isOpen && this.loaded) {
      if (this.pendingConceptRebuild) {
        this.pendingConceptRebuild = false;
        this.rebuildConceptIndex({ rerender: true });
      } else {
        this.refreshAllBlocks();
      }
    }
    this.pendingSelection = null;
  }

  _positionSelectionBar(bar, range) {
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;

    if (this._isDesktopPointer()) {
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
          shift({ padding: 14, crossAxis: true }),
        ],
      }).then(({ x, y }) => {
        if (!bar.hidden) {
          const maxX = Math.max(12, window.innerWidth - bar.offsetWidth - 12);
          const maxY = Math.max(12, window.innerHeight - bar.offsetHeight - 12);
          const cx = Math.max(12, Math.min(Math.round(x), maxX));
          const cy = Math.max(12, Math.min(Math.round(y), maxY));
          bar.style.left = `${cx}px`;
          bar.style.top = `${cy}px`;
        }
      }).catch(() => {});
    } else {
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
    const blockObj = this.textData?.blocks?.[blockIndex];
    if (!blockObj || blockObj.type === 'table' || blockObj.type === 'figure' || !blockObj.text) {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }
    const exact = computeBlockSelection(range, blockEl, blockObj.text);
    if (!exact) {
      this.pendingSelection = null;
      this._hideSelectionBar();
      return;
    }

    const rect = range.getBoundingClientRect();
    this.pendingSelection = {
      blockIndex,
      section: this._sectionForBlock(blockIndex),
      quote: exact.quote,
      startOffset: exact.startOffset,
      endOffset: exact.endOffset,
      rect: rect ? { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
    };
    const wordCount = exact.quote.split(/\s+/).filter(Boolean).length;
    const foreignBook = isForeignLang(this.book?.language);
    const defBtn = this.root.querySelector('[data-reader-act="hl-define"]');
    if (defBtn) {
      defBtn.hidden = wordCount > 10;
      defBtn.innerHTML = `${this.icon('search')} ${wordCount <= 1 ? 'Conceito' : 'Termo'}`;
    }
    const trBtn = this.root.querySelector('[data-reader-act="hl-translate"]');
    if (trBtn) {
      trBtn.hidden = !(foreignBook || wordCount >= 2);
    }
    const listenBtn = this.root.querySelector('[data-reader-act="hl-listen"]');
    if (listenBtn) {
      const hasTrack = Boolean(this.book?.tracks?.some(t => t.chapterCode === this.chapter?.code));
      listenBtn.hidden = !(hasTrack && this.getBlockTimestamp(blockIndex));
    }
    const previewEl = this.root.querySelector('#reader-hl-preview');
    if (previewEl) {
      if (foreignBook && this.prefs.autoTranslate && wordCount >= 2 && wordCount <= 45) {
        const seq = (this._previewSeq = (this._previewSeq || 0) + 1);
        const cached = peekTranslatedText(exact.quote, { from: normalizeLang(this.book?.language), to: 'pt' });
        if (cached?.text) {
          previewEl.textContent = cached.text;
          previewEl.hidden = false;
        } else {
          previewEl.hidden = false;
          previewEl.textContent = 'Traduzindo...';
          void translateText(exact.quote, { from: normalizeLang(this.book?.language), to: 'pt' }).then(tr => {
            if (seq !== this._previewSeq || bar.hidden) return;
            if (tr?.text) {
              previewEl.textContent = tr.text;
              previewEl.hidden = false;
              this._positionSelectionBar(bar, range);
            } else {
              previewEl.hidden = true;
            }
          }).catch(() => {
            if (seq === this._previewSeq) previewEl.hidden = true;
          });
        }
      } else {
        previewEl.hidden = true;
        previewEl.textContent = '';
      }
    }
    const wasHidden = bar.hidden;
    bar.hidden = false;
    this._positionSelectionBar(bar, range);
    if (wasHidden) this.onSelectionBarShow?.();
  }

  _extractWordHitAtPoint(clientX, clientY) {
    let range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(clientX, clientY);
    } else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        range = document.createRange();
        try { range.setStart(pos.offsetNode, pos.offset); } catch { return null; }
      }
    }
    if (!range || range.startContainer?.nodeType !== 3) return null;
    const parentEl = range.startContainer.parentElement;
    if (!parentEl || parentEl.closest('.reader-fn, button, a, summary, .reader-end, .reader-chapter-meta, .reader-chapter-title')) return null;

    const text = range.startContainer.textContent || '';
    const isWordPart = ch => /[\p{L}\p{N}'\u2019-]/u.test(ch);
    let start = Math.max(0, Math.min(text.length, range.startOffset));
    let end = start;
    if (start > 0 && (start >= text.length || !isWordPart(text[start])) && isWordPart(text[start - 1])) {
      start--;
      end = start;
    }
    if (!isWordPart(text[start])) return null;
    while (start > 0 && isWordPart(text[start - 1])) start--;
    while (end < text.length && isWordPart(text[end])) end++;
    while (start < end && (text[start] === '-' || text[start] === "'" || text[start] === '\u2019')) start++;
    while (end > start && (text[end - 1] === '-' || text[end - 1] === "'" || text[end - 1] === '\u2019')) end--;
    if (end <= start) return null;

    const rawWord = text.slice(start, end);
    const cleaned = cleanTermText(rawWord);
    if (!cleaned || cleaned.length < 2) return null;

    // Verify actual hit box so clicks on empty right margins never trigger the last word on the line
    const wordRange = document.createRange();
    try {
      wordRange.setStart(range.startContainer, start);
      wordRange.setEnd(range.startContainer, end);
    } catch {
      return null;
    }
    const rects = [...wordRange.getClientRects()];
    if (!rects.length) return null;
    const hitRect = rects.find(r =>
      clientX >= r.left - 6 &&
      clientX <= r.right + 6 &&
      clientY >= r.top - 5 &&
      clientY <= r.bottom + 5
    );
    if (!hitRect) return null;

    const blockEl = parentEl.closest('[data-block]');
    const blockIndex = blockEl ? (Number(blockEl.dataset.block) || 0) : 0;
    const blockText = String(this.textData?.blocks?.[blockIndex]?.text || '');

    const SENT_START_STOPWORDS = new Set([
      'o', 'a', 'os', 'as', 'em', 'no', 'na', 'nos', 'nas', 'de', 'do', 'da',
      'dos', 'das', 'para', 'por', 'com', 'sem', 'que', 'mas', 'se', 'um',
      'uma', 'uns', 'umas', 'quando', 'como', 'onde', 'ao', 'à', 'aos', 'às',
      'entre', 'sobre', 'até', 'após', 'desde', 'durante', 'segundo', 'pelo',
      'pela', 'pelos', 'pelas', 'este', 'esta', 'esse', 'essa', 'aquele', 'aquela',
      'meu', 'minha', 'seu', 'sua', 'nosso', 'nossa', 'já', 'não', 'nem', 'e', 'ou',
    ]);
    const CONNECTORS = new Set(['de', 'da', 'do', 'dos', 'das', 'e', 'del', 'von', 'van', 'la', 'le']);
    const isCap = tok => tok && /^\p{Lu}/u.test(tok.replace(/^["'\u201c\u00ab(]+/, ''));
    const stripTok = tok => tok.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'-]+$/gu, '');
    const endsSentence = tok => /[.!?\u2026:\n]["'\u201d\u00bb)]*$/.test(tok);

    const isCapitalized = isCap(rawWord);
    // Compute exact offset via block text node map so repeated words after inline spans resolve accurately
    let textOffset = -1;
    const runs = this._getBlockTextMap(blockIndex);
    if (runs) {
      const hitRun = runs.find(r => r.node === range.startContainer);
      if (hitRun) textOffset = hitRun.start + start;
    }
    if (textOffset < 0 && blockText.indexOf(rawWord) >= 0) {
      const prefix = text.slice(Math.max(0, start - 20), start);
      const found = prefix ? blockText.indexOf(prefix + rawWord) : -1;
      textOffset = found >= 0 ? found + prefix.length : blockText.indexOf(rawWord);
    }

    let isSentenceStart = false;
    if (textOffset === 0) {
      isSentenceStart = true;
    } else if (textOffset > 0) {
      const before = blockText.slice(0, textOffset).trimEnd();
      isSentenceStart = !before || /[.!?\u2026:\n\u2014\u2013]["'\u201d\u00bb)\s]*$/.test(before);
    }

    let properPhrase = '';
    if (blockText && textOffset >= 0) {
      // Tokenize blockText with positions
      const tokens = [];
      const tokRe = /\S+/g;
      let tm;
      let curIdx = -1;
      while ((tm = tokRe.exec(blockText)) !== null) {
        const s = tm.index;
        const ePos = s + tm[0].length;
        tokens.push({ raw: tm[0], clean: stripTok(tm[0]), start: s, end: ePos });
        if (curIdx < 0 && textOffset >= s && textOffset < ePos) curIdx = tokens.length - 1;
      }
      if (curIdx >= 0) {
        const curTok = tokens[curIdx];
        const curIsCap = isCap(curTok.raw);
        const curIsConn = CONNECTORS.has(curTok.clean.toLowerCase());
        const prevIsCap = curIdx > 0 && !endsSentence(tokens[curIdx - 1].raw) && isCap(tokens[curIdx - 1].raw);
        const nextIsCap = curIdx + 1 < tokens.length && !endsSentence(curTok.raw) && isCap(tokens[curIdx + 1].raw);
        if (curIsCap || (curIsConn && prevIsCap && nextIsCap)) {
          let left = curIdx;
          let right = curIdx;
          let contentCount = curIsCap ? 1 : 0;
          // Expand left across capitalized words and internal connectors
          while (left > 0 && contentCount < 4) {
            const prev = tokens[left - 1];
            if (endsSentence(prev.raw)) break;
            const pClean = prev.clean;
            if (!pClean) break;
            if (isCap(prev.raw)) {
              left--;
              contentCount++;
            } else if (CONNECTORS.has(pClean.toLowerCase()) && left - 2 >= 0 && !endsSentence(tokens[left - 2].raw) && isCap(tokens[left - 2].raw)) {
              left -= 2;
              contentCount++;
            } else {
              break;
            }
          }
          // Expand right across capitalized words and internal connectors
          while (right + 1 < tokens.length && contentCount < 4) {
            if (endsSentence(tokens[right].raw)) break;
            const nxt = tokens[right + 1];
            const nClean = nxt.clean;
            if (!nClean) break;
            if (isCap(nxt.raw)) {
              right++;
              contentCount++;
            } else if (CONNECTORS.has(nClean.toLowerCase()) && right + 2 < tokens.length && !endsSentence(nxt.raw) && isCap(tokens[right + 2].raw)) {
              right += 2;
              contentCount++;
            } else {
              break;
            }
          }
          // Strip sentence-initial Portuguese stopwords from the left edge
          const slice = tokens.slice(left, right + 1);
          const spanStartsSentence = left === 0 || endsSentence(tokens[left - 1].raw);
          while (slice.length > 1 && spanStartsSentence && SENT_START_STOPWORDS.has(slice[0].clean.toLowerCase())) {
            slice.shift();
          }
          if (slice.length >= 2) {
            const phrase = cleanTermText(slice.map(t => t.clean).filter(Boolean).join(' '));
            if (phrase.includes(' ')) properPhrase = phrase;
          }
        }
      }
    }

    const contextSentence = blockText ? extractContextSentence(blockText, rawWord, textOffset) : '';
    return {
      word: cleaned,
      surface: rawWord,
      properPhrase,
      isCapitalized,
      isSentenceStart,
      contextSentence,
      blockIndex,
      rect: {
        top: hitRect.top,
        left: hitRect.left,
        right: hitRect.right,
        bottom: hitRect.bottom,
        width: hitRect.width,
        height: hitRect.height,
      },
    };
  }

  _hasChapterCards() {
    if (!this.book || !this.chapter) return false;
    const bookId = this.book.id;
    const code = this.chapter.code;
    const hlCard = this.gistSync.listHighlights(bookId, code).some(h => h.isCard);
    if (hlCard) return true;
    for (const rec of this.gistSync.listConceptRecords()) {
      if (!rec.isCard) continue;
      const inBook = !(rec.books?.length) || rec.books.includes(bookId);
      if (!inBook) continue;
      if (rec.seenIn?.[bookId]?.chapters?.includes(code)) return true;
      const hasAnySeenIn = rec.seenIn && Object.keys(rec.seenIn).length > 0;
      if ((!hasAnySeenIn || (!rec.seenIn[bookId] && (rec.books?.length || 0) <= 1)) && rec.chapterCode === code) {
        return true;
      }
    }
    return false;
  }

  renderShell(articleInnerHtml) {
    const ch = this.chapter;
    const hasAudio = Boolean(this.book?.tracks?.some(t => t.chapterCode === ch?.code));
    const hasCards = this._hasChapterCards();
    const hasSummary = Boolean(ch?.visualSummary?.length);
    const stats = this.getConceptStats();
    const audioState = this.getAudioState();
    const initialPlaying = Boolean(audioState.playing && audioState.sameBook && audioState.chapterCode === ch?.code);

    this.root.innerHTML = `
      <div class="reader-progress-track"><div class="reader-progress-bar" id="reader-progress-bar"></div></div>
      <header class="reader-topbar">
        <button class="icon-button" data-reader-act="back" aria-label="Voltar">${this.icon('chevron-left')}</button>
        <button class="icon-button" data-reader-act="chapters" aria-label="Capítulos" title="Capítulos (T)">${this.icon('list')}</button>
        <span class="reader-top-title">${e(ch?.title || '')}</span>
        <button class="icon-button reader-concepts-btn" id="reader-concepts-btn" data-reader-act="concepts-drawer" aria-label="${stats.newCount > 0 ? `Conceitos (${stats.newCount} novos)` : 'Conceitos'}" title="Conceitos (C)">
          ${this.icon('concepts')}
          <span class="reader-concepts-count" ${stats.newCount > 0 ? '' : 'hidden'}>${stats.newCount > 0 ? stats.newCount : ''}</span>
        </button>
        ${hasSummary ? `<button class="icon-button" data-reader-act="visual-summary" aria-label="Mapas mentais" title="Mapas mentais (M)">${this.icon('mindmap')}</button>` : ''}
        <button class="icon-button" id="reader-bookmark-btn" data-reader-act="bookmark" aria-label="Marcar posição" aria-pressed="false" title="Marcar">${this.icon('bookmark')}</button>
        <button class="reader-aa-btn" id="reader-aa-btn" data-reader-act="appearance" aria-label="Aparência" aria-expanded="false" title="Aparência (A)">Aa</button>
        <button class="icon-button reader-desktop-only" id="reader-fs-btn" data-reader-act="fullscreen" aria-label="Tela cheia" aria-pressed="false" title="Tela cheia (F11)">${this.icon(this.isFullscreenActive() ? 'minimize' : 'maximize')}</button>
        ${hasAudio
          ? `<button class="icon-button" data-reader-act="audio" aria-label="Ouvir capítulo">${this.icon('headphones')}</button>`
          : `<button class="icon-button" data-reader-act="tts-toggle" aria-label="Ler em voz alta" aria-pressed="false" title="Voz neural">${this.icon('volume')}</button>`}
      </header>
      <div class="reader-toc-backdrop" id="reader-toc-backdrop" data-reader-act="close-overlays" hidden></div>
      <aside class="reader-toc-drawer" id="reader-toc-drawer" aria-label="Capítulos e conceitos" aria-hidden="true"></aside>
      <div class="reader-aa-popover" id="reader-aa-popover" role="dialog" aria-label="Aparência" hidden></div>
      <div class="reader-concept-backdrop" id="reader-concept-backdrop" data-reader-act="close-concept-popover" hidden></div>
      <div class="reader-concept-popover" id="reader-concept-popover" role="dialog" aria-label="Conceito" hidden></div>
      <div class="reader-scroll" id="reader-scroll" tabindex="-1">
        <article class="reader-article" id="reader-article">${articleInnerHtml}</article>
      </div>
      <div class="reader-hl-bar" id="reader-hl-bar" hidden>
        <div class="reader-hl-preview" id="reader-hl-preview" hidden></div>
        <div class="reader-hl-actions">
          <button type="button" data-reader-act="hl-define">${this.icon('search')} Conceito</button>
          <button type="button" data-reader-act="hl-translate" hidden>${this.icon('languages')} Traduzir</button>
          <button type="button" data-reader-act="hl-listen" hidden>${this.icon('headphones')} Ouvir</button>
          <button type="button" data-reader-act="hl-save">${this.icon('highlighter')} Grifar</button>
          <button type="button" class="is-primary" data-reader-act="hl-card">${this.icon('review')} Card</button>
        </div>
      </div>
      <button type="button" class="reader-sync-return" id="reader-sync-return" data-reader-act="sync-return" hidden>${this.icon('headphones')} Ir para voz</button>
      <div class="reader-tts-bar" id="reader-tts-bar" role="region" aria-label="Leitura em voz alta" hidden>
        <div class="reader-tts-status" id="reader-tts-status" hidden>
          <span>Preparando voz...</span>
          <div class="reader-tts-track"><div class="reader-tts-fill is-indeterminate" id="reader-tts-fill"></div></div>
        </div>
        <div class="reader-tts-controls">
          <button type="button" class="icon-button" data-reader-act="tts-prev" aria-label="Parágrafo anterior">${this.icon('chevron-left')}</button>
          <button type="button" class="reader-tts-play" data-reader-act="tts-play-pause" aria-label="Reproduzir">${this.icon('play')}</button>
          <button type="button" class="icon-button" data-reader-act="tts-next" aria-label="Próximo parágrafo">${this.icon('chevron-right')}</button>
          <button type="button" class="reader-tts-pill" data-reader-act="tts-speed" aria-label="Velocidade">1×</button>
          <button type="button" class="icon-button" data-reader-act="tts-stop" aria-label="Encerrar leitura">${this.icon('close')}</button>
        </div>
      </div>
      <div class="reader-quiet-footer" id="reader-quiet-footer" aria-hidden="true"></div>
      <footer class="reader-bottombar">
        <div class="reader-bottom-left">
          <span class="reader-pct" id="reader-pct">0%</span>
        </div>
        <div class="reader-scrubber-wrap" id="reader-scrubber-wrap">
          <input type="range" class="reader-scrubber" id="reader-scrubber" min="0" max="1000" value="0" step="1" aria-label="Posição no capítulo">
          <span class="reader-remaining" id="reader-remaining"></span>
        </div>
        <div class="reader-bottom-right">
          ${hasAudio ? `
            <div class="reader-inline-audio" aria-label="Áudio">
              <button type="button" class="icon-button" data-reader-act="audio-back" aria-label="Voltar 15 segundos">${this.icon('back')}</button>
              <button type="button" class="icon-button" data-reader-act="audio-toggle" aria-label="${initialPlaying ? 'Pausar áudio' : 'Reproduzir áudio'}">${this.icon(initialPlaying ? 'pause' : 'play')}</button>
              <button type="button" class="icon-button" data-reader-act="audio-forward" aria-label="Avançar 30 segundos">${this.icon('forward')}</button>
              <button type="button" class="reader-speed-pill" data-reader-act="audio-speed" aria-label="Velocidade">${audioState.speed || 1}×</button>
              <button type="button" class="reader-follow-pill" data-reader-act="audio-follow" aria-pressed="${String(this.audioFollow)}" hidden>Seguir</button>
            </div>
          ` : ''}
          <button class="reader-pill-btn" data-reader-act="review" ${hasCards ? '' : 'hidden'}>${this.icon('review')} Revisar</button>
        </div>
      </footer>
    `;

    this.scrollEl = this.root.querySelector('#reader-scroll');
    this.lastScrollTop = 0;
    this.scrollEl?.addEventListener('scroll', () => this._onScroll(), { passive: true });
    this.scrollEl?.addEventListener('scrollend', () => {
      const floor = performance.now() + 180;
      if (this._programmaticScrollUntil > floor) this._programmaticScrollUntil = floor;
    }, { passive: true });

    const scrubber = this.root.querySelector('#reader-scrubber');
    if (scrubber) {
      const endScrub = () => {
        if (!this.isScrubbing) return;
        this.isScrubbing = false;
        window.removeEventListener('pointerup', endScrub);
        window.removeEventListener('pointercancel', endScrub);
        this._persistNow();
      };
      scrubber.addEventListener('pointerdown', ev => {
        this.isScrubbing = true;
        clearTimeout(this.chromeIdleTimer);
        try { scrubber.setPointerCapture?.(ev.pointerId); } catch {}
        window.addEventListener('pointerup', endScrub);
        window.addEventListener('pointercancel', endScrub);
      });
      scrubber.addEventListener('input', () => {
        if (!this.scrollEl) return;
        const ratio = Math.max(0, Math.min(1, Number(scrubber.value) / 1000));
        const max = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
        this.scrollEl.scrollTop = Math.round(max * ratio);
        this._updateProgressUI();
      });
      scrubber.addEventListener('change', endScrub);
    }
    this.syncFullscreenUI();
    this.refreshAudioIndicator(audioState.playing, { speed: audioState.speed, sameBook: audioState.sameBook });
    this.refreshBookmarkButton();

    const hlBar = this.root.querySelector('#reader-hl-bar');
    const guardBarDown = ev => {
      ev.preventDefault();
      this.pointerInHlBar = true;
      const sel = window.getSelection?.();
      if (!this.pendingSelection || (sel && !sel.isCollapsed)) this._syncSelectionBar();
      clearTimeout(this.hlBarTimer);
      this.hlBarTimer = setTimeout(() => { this.pointerInHlBar = false; }, 350);
    };
    hlBar?.addEventListener('pointerdown', guardBarDown);
    hlBar?.addEventListener('mousedown', guardBarDown);
    hlBar?.addEventListener('touchstart', () => {
      this.pointerInHlBar = true;
      const sel = window.getSelection?.();
      if (!this.pendingSelection || (sel && !sel.isCollapsed)) this._syncSelectionBar();
      clearTimeout(this.hlBarTimer);
      this.hlBarTimer = setTimeout(() => { this.pointerInHlBar = false; }, 450);
    }, { passive: true });

    const article = this.root.querySelector('#reader-article');
    article?.addEventListener('pointerup', () => this._onSelectionChange());

    article?.addEventListener('click', ev => {
      const fnBtn = ev.target.closest('button.reader-fn');
      if (fnBtn?.dataset.fnId) {
        ev.stopPropagation();
        haptics.select();
        soundscape.conceptOpen();
        this.onFootnoteTap?.(fnBtn.dataset.fnId);
        return;
      }
      if (ev.target.closest('button, a, summary')) return;

      const selText = window.getSelection?.()?.toString().trim();
      if (selText) return;

      const term = ev.target.closest('span.reader-term');
      if (term && this.prefs.guides) {
        const cid = term.dataset.conceptId || '';
        const occId = term.dataset.occId || '';
        const hlId = term.closest('mark.reader-hl')?.dataset.hlId || '';
        haptics.select();
        soundscape.conceptOpen();
        if (this.onConceptTap) {
          this.onConceptTap({ conceptId: cid, occId, termId: term.dataset.termId, hlId, anchorEl: term });
        } else {
          this.onAnnotationTap?.(term.dataset.termId);
        }
        return;
      }

      const mark = ev.target.closest('mark.reader-hl');
      if (mark?.dataset.hlId) {
        haptics.select();
        soundscape.conceptOpen();
        this.onHighlightTap?.(mark.dataset.hlId);
        return;
      }

      if (this.prefs.guides) {
        const hit = this._extractWordHitAtPoint(ev.clientX, ev.clientY);
        if (hit && hit.word) {
          this._hideSelectionBar();
          haptics.select();
          soundscape.conceptOpen();
          if (this.onWordTap) {
            this.onWordTap(hit);
          } else {
            this.onDefineWord?.(hit.word);
          }
          return;
        }
      }

      if (!this._isDesktopMode()) {
        this.root.classList.toggle('chrome-hidden');
      }
    });
  }

  renderArticle() {
    this._blockTextMapCache.clear();
    this.activeAudioBlock = null;
    this.activeAudioKind = null;
    this._clearWordHighlights();
    const d = this.textData;
    const ch = this.chapter;
    const done = this.gistSync.isChapterCompleted(this.book.id, ch.code);
    const chapters = (this.book.chapters || []).filter(c => c.textUrl);
    const curIdx = chapters.findIndex(c => c.code === ch.code);
    const nextCh = curIdx >= 0 ? chapters[curIdx + 1] : null;
    const hasCards = this._hasChapterCards();
    const hlMap = this._highlightsByBlock();
    const stats = this.getConceptStats();
    const getSt = cid => this.gistSync.getConceptState(cid);

    const blocksHtml = (d?.blocks || []).map((b, idx) => {
      if (b.type === 'synopsis') {
        return `<details class="reader-synopsis" data-block="${idx}">${this._renderSynopsisInner(b, idx)}</details>`;
      }
      if (b.type === 'table') {
        return `<figure class="reader-table-wrap" data-block="${idx}">${this._renderTableInner(b, idx)}</figure>`;
      }
      if (b.type === 'figure') {
        const cap = b.caption ? `<figcaption class="reader-figure-cap">${e(b.caption)}</figcaption>` : '';
        return `<figure class="reader-figure" data-block="${idx}"><img src="${e(b.src)}" alt="${e(b.alt || b.caption || '')}" loading="lazy" data-act="zoom-img" data-src="${e(b.src)}" data-title="${e(b.caption || b.alt || 'Figura')}">${cap}</figure>`;
      }
      const inner = renderRichText(b.text, {
        spans: b.spans,
        fnRefs: b.fnRefs,
        highlights: hlMap.get(idx) || [],
        occurrences: this.conceptIndex?.byBlock.get(idx) || [],
        getConceptState: getSt,
      });
      if (b.type === 'heading') return `<h2 data-block="${idx}">${inner}</h2>`;
      if (b.type === 'quote') return `<blockquote data-block="${idx}">${inner}</blockquote>`;
      if (b.type === 'list-item') return `<p class="reader-list-item" data-block="${idx}">${inner}</p>`;
      return `<p data-block="${idx}">${inner}</p>`;
    }).join('');

    const metaLine = [
      chapterShortLabel(ch),
      isForeignLang(this.book?.language) ? normalizeLang(this.book.language).toUpperCase() : '',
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
        <button class="reader-end-secondary" style="width:100%" data-reader-act="mark-remaining-known" ${stats.newCount > 0 ? '' : 'hidden'}>${this.icon('check')} Marcar ${stats.newCount} ${stats.newCount === 1 ? 'novo' : 'novos'} como conhecido${stats.newCount === 1 ? '' : 's'}</button>
        ${hasSummary ? `<button class="reader-end-primary" data-reader-act="visual-summary">${this.icon('mindmap')} Mapas mentais (${ch.visualSummary.length})</button>` : ''}
        <button class="${hasSummary ? 'reader-end-secondary' : 'reader-end-primary'}" style="width:100%" data-reader-act="review" ${hasCards ? '' : 'hidden'}>${this.icon('review')} Revisar capítulo</button>
        <div class="reader-end-row">
          <button class="reader-end-secondary" data-reader-act="done">${this.icon('check')} ${done ? 'Concluído' : 'Concluir'}</button>
          ${nextCh ? `<button class="reader-end-secondary" data-reader-act="next" data-chapter="${e(nextCh.code)}">Próximo ${this.icon('chevron-right')}</button>` : `<button class="reader-end-secondary" data-reader-act="back">Biblioteca</button>`}
        </div>
      </div>
    `;
    this.renderShell(html);
  }

  _restoreScroll(version) {
    if (!this.scrollEl || !this.book || !this.chapter) return Promise.resolve();
    const jumpBlock = this.pendingJumpBlock;
    this.pendingJumpBlock = null;
    const saved = this.gistSync.getReaderPosition(this.book.id, this.chapter.code);
    return new Promise(resolve => {
      requestAnimationFrame(() => {
        if (version !== this.openVersion || !this.isOpen || !this.scrollEl) {
          resolve();
          return;
        }
        if (jumpBlock != null) {
          const target = this.scrollEl.querySelector(`[data-block="${jumpBlock}"]`);
          if (target) {
            this.scrollEl.scrollTop = Math.max(0, target.offsetTop - 96);
            this.lastScrollTop = this.scrollEl.scrollTop;
            target.classList.add('reader-block-flash');
            setTimeout(() => target.classList.remove('reader-block-flash'), 1800);
            this._updateProgressUI();
            this.loaded = true;
            this.refreshBookmarkButton();
            this._setupViewportWarmObserver();
            resolve();
            return;
          }
        }
        const max = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
        if (saved?.ratio >= 0.94 && max > 0) {
          this.scrollEl.scrollTop = Math.round(max * saved.ratio);
        } else if (saved?.blockIndex > 0) {
          const el = this.scrollEl.querySelector(`[data-block="${saved.blockIndex}"]`);
          if (el) {
            this.scrollEl.scrollTop = Math.max(0, el.offsetTop - 88);
          } else if (saved?.ratio > 0) {
            this.scrollEl.scrollTop = Math.round(max * saved.ratio);
          }
        } else if (saved?.ratio > 0) {
          this.scrollEl.scrollTop = Math.round(max * saved.ratio);
        } else {
          this.scrollEl.scrollTop = 0;
        }
        this.lastScrollTop = this.scrollEl.scrollTop;
        this._updateProgressUI();
        this.loaded = true;
        this.refreshBookmarkButton();
        this._setupViewportWarmObserver();
        resolve();
      });
    });
  }

  _remainingLabel(ratio) {
    const totalMins = Number(this.textData?.readingMinutes || this.chapter?.readingMinutes || 0)
      || Math.max(1, Math.round((this.textData?.wordCount || 0) / 220));
    if (!totalMins) return '';
    if (ratio >= 0.99) return 'Fim';
    const rem = Math.max(1, Math.round(totalMins * (1 - ratio)));
    return `${rem} min restantes`;
  }

  _updateProgressUI() {
    if (!this.scrollEl) return 0;
    const max = Math.max(1, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
    const ratio = Math.max(0, Math.min(1, this.scrollEl.scrollTop / max));
    const pct = Math.round(ratio * 100);
    const bar = this.root.querySelector('#reader-progress-bar');
    const lbl = this.root.querySelector('#reader-pct');
    const scrubber = this.root.querySelector('#reader-scrubber');
    const remEl = this.root.querySelector('#reader-remaining');
    const quietEl = this.root.querySelector('#reader-quiet-footer');
    const remText = this._remainingLabel(ratio);

    if (bar) bar.style.width = `${pct}%`;
    if (lbl) lbl.textContent = `${pct}%`;
    if (scrubber) {
      if (!this.isScrubbing) scrubber.value = String(Math.round(ratio * 1000));
      scrubber.style.setProperty('--scrub-pct', `${(ratio * 100).toFixed(2)}%`);
    }
    if (remEl) remEl.textContent = remText;
    if (quietEl && this.chapter) {
      const chTag = chapterShortLabel(this.chapter);
      quietEl.textContent = [chTag, `${pct}%`, remText].filter(Boolean).join(' · ');
    }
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
    if (!this._isDesktopMode()) {
      if (st < 40 || ratio >= 0.94) this.root.classList.remove('chrome-hidden');
      else if (delta > 18) this.root.classList.add('chrome-hidden');
      else if (delta < -14) this.root.classList.remove('chrome-hidden');
    } else if (Math.abs(delta) > 24 && this._canAutoHideChrome()) {
      clearTimeout(this.chromeIdleTimer);
      this.root.classList.add('chrome-hidden');
    }
    this.lastScrollTop = st;

    const hlBar = this.root.querySelector('#reader-hl-bar');
    if (hlBar && !hlBar.hidden && this._isDesktopPointer()) {
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        this._positionSelectionBar(hlBar, sel.getRangeAt(0));
      }
    }

    if (
      this.audioFollow &&
      this.activeAudioBlock != null &&
      performance.now() > (this._programmaticScrollUntil || 0) &&
      Math.abs(delta) > 6
    ) {
      const activeEl = this.root.querySelector(`[data-block="${this.activeAudioBlock}"]`);
      if (activeEl) {
        const viewTop = st;
        const viewBot = st + this.scrollEl.clientHeight;
        const elTop = activeEl.offsetTop;
        const elBot = elTop + activeEl.offsetHeight;
        if (elBot < viewTop + 40 || elTop > viewBot - 40) {
          this.manualScrollPaused = true;
          const ret = this.root.querySelector('#reader-sync-return');
          if (ret) ret.hidden = false;
        }
      }
    }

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
    this.refreshBookmarkButton();
  }

  renderAppearanceHTML({ includeWidth = false } = {}) {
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
      ${includeWidth ? `
        <div class="aa-sheet-group">
          <span class="aa-label">Largura</span>
          <div class="aa-width-grid">
            <button class="${p.width === 'narrow' ? 'active' : ''}" data-act="reader-width" data-value="narrow">Estreita</button>
            <button class="${p.width === 'standard' ? 'active' : ''}" data-act="reader-width" data-value="standard">Padrão</button>
            <button class="${p.width === 'wide' ? 'active' : ''}" data-act="reader-width" data-value="wide">Ampla</button>
          </div>
        </div>
      ` : ''}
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
      <div class="aa-sheet-group">
        <span class="aa-label">Tradução automática</span>
        <div class="aa-spacing-grid">
          <button class="${p.autoTranslate ? 'active' : ''}" data-act="reader-auto-translate" data-value="1">Ativa</button>
          <button class="${!p.autoTranslate ? 'active' : ''}" data-act="reader-auto-translate" data-value="0">Manual</button>
        </div>
      </div>
    `;
  }
}
