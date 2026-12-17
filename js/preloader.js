// Zero-Wait Predictive Preloader: idle warmup, hover intent, review & mind-map image decode
import {
  fetchChapterText,
  fetchChapterAnnotations,
  fetchChapterCards,
  fetchConceptsCatalog,
} from './notebooklm-catalog.js';

function scheduleIdle(fn, timeout = 2500) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(fn, { timeout });
  } else {
    setTimeout(fn, 140);
  }
}

export class PredictivePreloader {
  constructor({ rootUrl, onCardsLoaded, maxDecodedImages = 40 } = {}) {
    this.rootUrl = rootUrl || new URL('../', import.meta.url).href;
    this.onCardsLoaded = onCardsLoaded;
    this.maxDecodedImages = maxDecodedImages;

    this.decodedImages = new Map();   // url -> HTMLImageElement (bounded LRU)
    this.inflightImages = new Map();  // url -> Promise<void>
    this.warmedChapters = new Set();
    this.warmedCards = new Set();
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
          if ('fetchPriority' in img) img.fetchPriority = priority === 'high' ? 'high' : 'low';
          img.src = url;
          if (typeof img.decode === 'function') await img.decode().catch(() => {});
          this.decodedImages.set(url, img);
          if (this.decodedImages.size > this.maxDecodedImages) {
            const oldestKey = this.decodedImages.keys().next().value;
            this.decodedImages.delete(oldestKey);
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

  warmChapter(book, chapter, { includeVisuals = true, priority = 'high' } = {}) {
    if (!book || !chapter) return;
    const key = `${book.id}:${chapter.code}:${includeVisuals ? 'v' : 'j'}`;
    if (this.warmedChapters.has(key)) return;
    this.warmedChapters.add(key);

    if (chapter.textUrl) {
      this._enqueue(() => fetchChapterText(chapter.textUrl).catch(() => null), priority);
    }
    if (chapter.annotationsUrl) {
      this._enqueue(() => fetchChapterAnnotations(chapter.annotationsUrl).catch(() => null), priority);
    }
    if (chapter.cardsUrl && !this.warmedCards.has(`${book.id}:${chapter.code}`)) {
      this.warmedCards.add(`${book.id}:${chapter.code}`);
      this._enqueue(async () => {
        const data = await fetchChapterCards(chapter.cardsUrl).catch(() => null);
        if (data) this.onCardsLoaded?.(book.id, chapter.code, data);
      }, priority);
    }
    if (includeVisuals && !this.isDataSaver() && chapter.visualSummary?.length) {
      chapter.visualSummary.forEach((slide, i) => {
        if (slide?.src) this.warmImage(slide.src, { priority: i < 2 ? priority : 'low' });
      });
    }
  }

  warmBook(book, { getActiveChapter, priority = 'high' } = {}) {
    if (!book) return;
    const ch = getActiveChapter?.(book) || (book.chapters || []).find(c => c.textUrl);
    if (ch) this.warmChapter(book, ch, { includeVisuals: true, priority });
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

      // 2. Warm ALL chapter review cards so tapping Revisão is 0ms instant
      this.warmAllReviewCards(books, { priority: 'low' });

      // 3. Warm active chapter + next chapter for latest book
      const latest = getLatestBook?.() || books[0];
      if (latest) {
        const readable = (latest.chapters || []).filter(c => c.textUrl);
        const activeCh = getActiveChapter?.(latest) || readable[0];
        if (activeCh) {
          this.warmChapter(latest, activeCh, { includeVisuals: true, priority: 'low' });
          const idx = readable.findIndex(c => c.code === activeCh.code);
          const nextCh = idx >= 0 ? readable[idx + 1] : null;
          if (nextCh) this.warmChapter(latest, nextCh, { includeVisuals: false, priority: 'low' });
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
        '[data-act="detail"][data-id], [data-act="play-book"][data-id], [data-act="open-reader"], [data-act="open-chapter-review"], [data-view="review"], [data-reader-act="next"], [data-reader-act="visual-summary"], [data-reader-act="jump-chapter"]'
      );
      if (!target || target === hoveredEl) return;
      clearHover();
      hoveredEl = target;
      hoverTimer = setTimeout(() => {
        const books = getBooks?.() || [];
        const act = target.dataset.act;
        const rAct = target.dataset.readerAct;
        if (target.dataset.view === 'review') {
          this.warmAllReviewCards(books, { priority: 'high' });
        } else if (act === 'detail' || act === 'play-book') {
          const b = books.find(x => x.id === target.dataset.id);
          if (b) this.warmBook(b, { getActiveChapter, priority: 'high' });
        } else if (act === 'open-reader' || act === 'open-chapter-review') {
          const b = books.find(x => x.id === target.dataset.bookId);
          const ch = b?.chapters?.find(c => c.code === target.dataset.chapter);
          if (b && ch) this.warmChapter(b, ch, { includeVisuals: act === 'open-reader', priority: 'high' });
        } else if (rAct === 'next' || rAct === 'jump-chapter') {
          const st = getReaderState?.();
          const ch = st?.book?.chapters?.find(c => c.code === target.dataset.chapter);
          if (st?.book && ch) this.warmChapter(st.book, ch, { includeVisuals: true, priority: 'high' });
        } else if (rAct === 'visual-summary') {
          const st = getReaderState?.();
          if (st?.chapter?.visualSummary?.length) this.warmSummaryLookahead(st.chapter.visualSummary, -1);
        }
      }, 65);
    }, { passive: true });

    rootEl.addEventListener('pointerout', ev => {
      if (hoveredEl && ev.target === hoveredEl) clearHover();
    }, { passive: true });
  }
}
