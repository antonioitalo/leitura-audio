// Zero-Wait Predictive Preloader: idle warmup, hover intent, neighbors N+1/N-1, glossary, sync, concept visuals & mind-maps
import {
  fetchChapterText,
  fetchChapterAnnotations,
  fetchChapterCards,
  fetchConceptsCatalog,
  fetchBookGlossary,
  fetchChapterSync,
} from './notebooklm-catalog.js';

function scheduleIdle(fn, timeout = 2500) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(fn, { timeout });
  } else {
    setTimeout(fn, 140);
  }
}

export class PredictivePreloader {
  constructor({ rootUrl, onCardsLoaded, maxDecodedImages = 48 } = {}) {
    this.rootUrl = rootUrl || new URL('../', import.meta.url).href;
    this.onCardsLoaded = onCardsLoaded;
    this.maxDecodedImages = maxDecodedImages;

    this.decodedImages = new Map();   // url -> HTMLImageElement (bounded LRU)
    this.inflightImages = new Map();  // url -> Promise<void>
    this.warmedChapters = new Set();
    this.warmedCards = new Set();
    this.warmedGlossaries = new Set();
    this.warmedSyncs = new Set();
    this.startupRun = false;

    this.highRunning = 0;
    this.idleRunning = 0;
    this.highQueue = [];
    this.idleQueue = [];
  }

  isDataSaver() {
    if (typeof navigator === 'undefined') return false;
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return Boolean(conn?.saveData || conn?.effectiveType === '2g' || conn?.effectiveType === 'slow-2g');
  }

  _enqueue(task, priority = 'low') {
    if (priority === 'high') {
      this.highQueue.push(task);
      this._drainHigh();
    } else {
      this.idleQueue.push(task);
      this._drainIdle();
    }
  }

  _drainHigh() {
    while (this.highRunning < 3 && this.highQueue.length) {
      const fn = this.highQueue.shift();
      this.highRunning++;
      Promise.resolve().then(fn).catch(() => {}).finally(() => {
        this.highRunning--;
        this._drainHigh();
      });
    }
  }

  _drainIdle() {
    while (this.idleRunning < 2 && this.idleQueue.length) {
      const fn = this.idleQueue.shift();
      this.idleRunning++;
      Promise.resolve().then(fn).catch(() => {}).finally(() => {
        this.idleRunning--;
        this._drainIdle();
      });
    }
  }

  warmImage(relUrl, { priority = 'low' } = {}) {
    if (!relUrl || typeof Image === 'undefined') return Promise.resolve();
    if (this.isDataSaver() && priority !== 'immediate') return Promise.resolve();
    let url;
    try { url = new URL(relUrl, this.rootUrl).href; } catch { return Promise.resolve(); }

    if (this.decodedImages.has(url)) {
      const existing = this.decodedImages.get(url);
      this.decodedImages.delete(url);
      this.decodedImages.set(url, existing);
      return Promise.resolve();
    }
    if (this.inflightImages.has(url)) return this.inflightImages.get(url);

    const p = new Promise(resolve => {
      this._enqueue(async () => {
        try {
          const img = new Image();
          img.decoding = 'async';
          if ('fetchPriority' in img) img.fetchPriority = (priority === 'high' || priority === 'immediate') ? 'high' : 'low';
          img.src = url;
          let decoded = true;
          if (typeof img.decode === 'function') {
            decoded = await img.decode().then(() => true).catch(() => false);
          }
          if (decoded && img.naturalWidth > 0) {
            this.decodedImages.set(url, img);
            if (this.decodedImages.size > this.maxDecodedImages) {
              const oldestKey = this.decodedImages.keys().next().value;
              this.decodedImages.delete(oldestKey);
            }
          }
        } catch {} finally {
          this.inflightImages.delete(url);
          resolve();
        }
      }, priority === 'immediate' ? 'high' : priority);
    });

    this.inflightImages.set(url, p);
    return p;
  }

  warmGlossary(book, { priority = 'low' } = {}) {
    if (!book?.glossaryUrl || this.warmedGlossaries.has(book.id)) return;
    this.warmedGlossaries.add(book.id);
    this._enqueue(async () => {
      const gl = await fetchBookGlossary(book.glossaryUrl).catch(() => null);
      if (!gl) this.warmedGlossaries.delete(book.id);
      return gl;
    }, priority);
  }

  warmChapter(book, chapter, { includeVisuals = true, includeConceptVisuals = false, priority = 'high' } = {}) {
    if (!book || !chapter) return;
    const key = `${book.id}:${chapter.code}:${includeVisuals ? 'v' : 'j'}${includeConceptVisuals ? 'c' : ''}`;
    if (this.warmedChapters.has(key)) return;
    this.warmedChapters.add(key);

    this.warmGlossary(book, { priority });

    if (chapter.textUrl) {
      this._enqueue(async () => {
        const textData = await fetchChapterText(chapter.textUrl).catch(() => null);
        if (!textData) {
          this.warmedChapters.delete(key);
          return null;
        }
        if (includeConceptVisuals && !this.isDataSaver() && Array.isArray(textData?.blocks)) {
          let count = 0;
          for (const b of textData.blocks) {
            if (b?.type === 'figure' && b.src && count < 4) {
              this.warmImage(b.src, { priority: 'low' });
              count += 1;
            }
          }
        }
        return textData;
      }, priority);
    }
    if (chapter.annotationsUrl) {
      this._enqueue(async () => {
        const annData = await fetchChapterAnnotations(chapter.annotationsUrl).catch(() => null);
        if (includeConceptVisuals && !this.isDataSaver() && Array.isArray(annData?.annotations)) {
          let count = 0;
          for (const ann of annData.annotations) {
            const src = ann?.visual?.src;
            if (src && count < 6) {
              this.warmImage(src, { priority: 'low' });
              count += 1;
            }
          }
        }
        return annData;
      }, priority);
    }
    if (chapter.cardsUrl && !this.warmedCards.has(`${book.id}:${chapter.code}`)) {
      const cardKey = `${book.id}:${chapter.code}`;
      this.warmedCards.add(cardKey);
      this._enqueue(async () => {
        const data = await fetchChapterCards(chapter.cardsUrl).catch(() => null);
        if (data) this.onCardsLoaded?.(book.id, chapter.code, data);
        else this.warmedCards.delete(cardKey);
      }, priority);
    }
    if (chapter.syncUrl && !this.warmedSyncs.has(`${book.id}:${chapter.code}`)) {
      const syncKey = `${book.id}:${chapter.code}`;
      this.warmedSyncs.add(syncKey);
      this._enqueue(async () => {
        const sd = await fetchChapterSync(chapter.syncUrl).catch(() => null);
        if (!sd) this.warmedSyncs.delete(syncKey);
        return sd;
      }, priority);
    }
    if (includeVisuals && !this.isDataSaver() && chapter.visualSummary?.length) {
      chapter.visualSummary.forEach((slide, i) => {
        if (slide?.src) this.warmImage(slide.src, { priority: i < 2 ? priority : 'low' });
      });
    }
  }

  warmChapterNeighbors(book, chapter, { priority = 'low' } = {}) {
    if (!book || !chapter) return;
    const readable = (book.chapters || []).filter(c => c.textUrl);
    const idx = readable.findIndex(c => c.code === chapter.code);
    if (idx < 0) return;

    this.warmGlossary(book, { priority });
    const nextCh = readable[idx + 1] || null;
    const prevCh = readable[idx - 1] || null;
    if (nextCh) {
      this.warmChapter(book, nextCh, { includeVisuals: true, includeConceptVisuals: true, priority });
    }
    if (prevCh) {
      this.warmChapter(book, prevCh, { includeVisuals: true, includeConceptVisuals: false, priority: 'low' });
    }
  }

  warmBook(book, { getActiveChapter, priority = 'high' } = {}) {
    if (!book) return;
    this.warmGlossary(book, { priority });
    const ch = getActiveChapter?.(book) || (book.chapters || []).find(c => c.textUrl);
    if (ch) {
      this.warmChapter(book, ch, { includeVisuals: true, includeConceptVisuals: true, priority });
    }
  }

  warmAllReviewCards(books = [], { priority = 'low' } = {}) {
    for (const book of books) {
      for (const ch of (book.chapters || [])) {
        if (!ch.cardsUrl) continue;
        const key = `${book.id}:${ch.code}`;
        if (this.warmedCards.has(key)) continue;
        this.warmedCards.add(key);
        this._enqueue(async () => {
          const data = await fetchChapterCards(ch.cardsUrl).catch(() => null);
          if (data) this.onCardsLoaded?.(book.id, ch.code, data);
        }, priority);
      }
    }
  }

  warmStartup({ books = [], mapCatalog = new Map(), getActiveChapter, getLatestBook } = {}) {
    if (this.startupRun || !books.length) return;
    this.startupRun = true;

    scheduleIdle(() => {
      // 1. Warm concepts catalog + regional map images
      this._enqueue(() => fetchConceptsCatalog().catch(() => null), 'low');
      if (!this.isDataSaver()) {
        for (const m of mapCatalog.values()) {
          if (m?.src) this.warmImage(m.src, { priority: 'low' });
        }
      }

      // 2. Warm active chapter + neighbors (N+1, N-1) + glossary for latest book
      const latest = getLatestBook?.() || books[0];
      if (latest) {
        this.warmGlossary(latest, { priority: 'low' });
        const readable = (latest.chapters || []).filter(c => c.textUrl);
        const activeCh = getActiveChapter?.(latest) || readable[0];
        if (activeCh) {
          this.warmChapter(latest, activeCh, { includeVisuals: true, includeConceptVisuals: true, priority: 'low' });
          this.warmChapterNeighbors(latest, activeCh, { priority: 'low' });
        }
      }
    });
  }

  warmReviewLookahead(pool = [], currentIndex = 0, mapCatalog = new Map()) {
    if (this.isDataSaver() || !pool?.length) return;
    for (const delta of [0, 1, 2]) {
      const card = pool[currentIndex + delta];
      if (!card?.drill) continue;
      const d = card.drill;
      const prio = delta <= 1 ? 'high' : 'low';
      if (delta === 0) {
        if (d.revealImage) this.warmImage(d.revealImage, { priority: 'high' });
        continue;
      }
      if (d.image) this.warmImage(d.image, { priority: prio });
      if (d.revealImage) this.warmImage(d.revealImage, { priority: prio });
      if (d.mapId) {
        const m = mapCatalog.get(d.mapId);
        if (m?.src) this.warmImage(m.src, { priority: prio });
      }
    }
  }

  warmSummaryLookahead(slides = [], currentIndex = 0) {
    if (this.isDataSaver() || !slides?.length) return;
    const targets = [
      { idx: currentIndex + 1, priority: 'high' },
      { idx: currentIndex + 2, priority: 'low' },
      { idx: currentIndex - 1, priority: 'low' },
    ];
    for (const t of targets) {
      const s = slides[t.idx];
      if (s?.src) this.warmImage(s.src, { priority: t.priority });
    }
  }

  bindIntentPreload(rootEl = document, { getBooks, getActiveChapter, getReaderState } = {}) {
    if (!rootEl) return;
    let hoverTimer = null;
    let hoveredEl = null;

    const clearHover = () => {
      clearTimeout(hoverTimer);
      hoverTimer = null;
      hoveredEl = null;
    };

    rootEl.addEventListener('pointerover', ev => {
      if (ev.pointerType !== 'mouse') return;
      const target = ev.target.closest?.(
        '[data-act="detail"][data-id], [data-act="play-book"][data-id], [data-act="open-reader"], [data-act="open-chapter-review"], [data-reader-act="next"], [data-reader-act="visual-summary"], [data-reader-act="jump-chapter"]'
      );
      if (!target || target === hoveredEl) return;
      clearHover();
      hoveredEl = target;
      hoverTimer = setTimeout(() => {
        const books = getBooks?.() || [];
        const act = target.dataset.act;
        const rAct = target.dataset.readerAct;
        if (act === 'detail' || act === 'play-book') {
          const b = books.find(x => x.id === target.dataset.id);
          if (b) this.warmBook(b, { getActiveChapter, priority: 'high' });
        } else if (act === 'open-reader' || act === 'open-chapter-review') {
          const b = books.find(x => x.id === target.dataset.bookId);
          const ch = b?.chapters?.find(c => c.code === target.dataset.chapter);
          if (b && ch) this.warmChapter(b, ch, { includeVisuals: act === 'open-reader', includeConceptVisuals: act === 'open-reader', priority: 'high' });
        } else if (rAct === 'next' || rAct === 'jump-chapter') {
          const st = getReaderState?.();
          const ch = st?.book?.chapters?.find(c => c.code === target.dataset.chapter);
          if (st?.book && ch) this.warmChapter(st.book, ch, { includeVisuals: true, includeConceptVisuals: true, priority: 'high' });
        } else if (rAct === 'visual-summary') {
          const st = getReaderState?.();
          if (st?.chapter?.visualSummary?.length) this.warmSummaryLookahead(st.chapter.visualSummary, -1);
        }
      }, 65);
    }, { passive: true });

    rootEl.addEventListener('pointerout', ev => {
      if (hoveredEl && (!ev.relatedTarget || !hoveredEl.contains(ev.relatedTarget))) clearHover();
    }, { passive: true });
  }
}
