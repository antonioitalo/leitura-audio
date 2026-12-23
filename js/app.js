import { ServerClient } from './servers.js';
import { db } from './db.js';
import { DownloadManager } from './downloads.js';
import { Player } from './player.js';
import { bindBookSheet } from './book-sheet.js';
import { bindPortraitMode } from './portrait.js';
import { escapeHTML as e, clock, duration, bytes, sumDuration, playbackChapter } from './utils.js';
import { CATALOG_SERVER, fetchLibraryCatalog, fetchConceptsCatalog, catalogToFolioBooks, fetchChapterCards, peekCachedJson, cacheBookExtras, removeBookExtras, chapterShortLabel } from './notebooklm-catalog.js';
import { GistSync, SYNCED_PREF_KEYS } from './gist-sync.js';
import { renderReviewDeck, gradeCard, isCardDue, pickConceptDrill } from './review.js';
import { BookReader, renderRichText } from './reader.js';
import { lookupWord } from './dictionary.js';
import { ReadingTelemetry, formatStudyTime, computeStreak, last7DaysActivity, todayKey } from './telemetry.js';
import { haptics } from './haptics.js';
import { soundscape } from './soundscape.js';
import { PredictivePreloader } from './preloader.js';
import Panzoom from './vendor/panzoom.mjs';
import { tinykeys } from './vendor/tinykeys.mjs';

function foldSearch(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// Uniform Lucide outline SVG paths (stroke-width 1.75, fill none)
const paths = {
  library: 'M16 6l4 14M12 6v14M8 8v12M4 4v16',
  review: 'M12 2L2 7l10 5l10-5zM2 17l10 5l10-5M2 12l10 5l10-5',
  layers: 'M12 2L2 7l10 5l10-5zM2 17l10 5l10-5M2 12l10 5l10-5',
  user: 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8a4 4 0 0 0 0 8z',
  highlighter: 'M9 11l-6 6v3h9l3-3M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4',
  'book-open': 'M12 5v16m8.001-2A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2a5 5 0 0 1 4-2z',
  download: 'M12 15V3m9 12v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m4-5l5 5l5-5',
  bookmark: 'M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z',
  history: 'M3 12a9 9 0 1 0 9-9a9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5m4-1v5l4 2',
  settings: 'M10 5H3m9 14H3M14 3v4m2 10v4m5-9h-9m9 7h-5m5-14h-7m-6 5v4m0-2H3',
  search: 'M21 21l-4.34-4.34M11 3a8 8 0 1 0 0 16a8 8 0 1 0 0-16z',
  play: 'M7 4l14 8-14 8z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  moon: 'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401',
  close: 'M5 5l14 14M19 5L5 19',
  check: 'M4 12l5 5L20 6',
  arrow: 'M5 12h14m-6-6l6 6-6 6',
  'chevron-left': 'M15 18l-6-6 6-6',
  'chevron-right': 'M9 18l6-6-6-6',
  'chevron-down': 'M6 9l6 6 6-6',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  refresh: 'M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8m0-5v5h-5m5 4a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16m5 0H3v5',
  trash: 'M10 11v6m4-6v6m5-11v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  cloud: 'M12 13v8m-7-4.25A7 7 0 1 1 15.71 9h1.79a4.5 4.5 0 0 1 1.5 8.742M9 16l3-3l3 3',
  volume: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298zM16 9a5 5 0 0 1 0 6m3.364 3.364a9 9 0 0 0 0-12.728',
  previous: 'M5 4v16m14-16L7 12l12 8z',
  next: 'M19 4v16M5 4l12 8-12 8z',
  copy: 'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
  headphones: 'M3 14v-3a9 9 0 0 1 18 0v3M3 14a2 2 0 0 1 2-2h1a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2v-3zm18 0a2 2 0 0 0-2-2h-1a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h1a2 2 0 0 0 2-2v-3z',
  maximize: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  minimize: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
};

function I(name, extraClass = '') {
  if (name === 'back' || name === 'forward') {
    return `<svg class="icon skip-icon" aria-hidden="true" viewBox="0 0 32 32"><g ${name === 'forward' ? 'transform="translate(32 0) scale(-1 1)"' : ''}><path d="M7.5 7.5A12 12 0 1 1 5.6 22M7.5 1.5v6h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g><text x="16" y="20" text-anchor="middle" fill="currentColor" stroke="none" font-family="Inter, sans-serif" font-size="10" font-weight="700">${name === 'back' ? '15' : '30'}</text></svg>`;
  }
  const fillCls = name === 'play' || name === 'pause' ? ' fill-icon' : '';
  return `<svg class="icon${fillCls}${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name] || paths.review}"/></svg>`;
}

const labels = {
  library: 'Biblioteca',
  review: 'Revisão',
  downloads: 'Downloads',
  profile: 'Perfil',
  concepts: 'Conceitos',
  highlights: 'Grifos',
  bookmarks: 'Marcadores',
  history: 'Histórico',
  settings: 'Ajustes',
};

function parseViewFromHash() {
  const raw = (location.hash || '').slice(1).split('/')[0];
  return labels[raw] ? raw : 'library';
}

const $ = (selector, root = document) => root.querySelector(selector);
const content = $('#content');
const modal = $('#modal');
const toastsEl = $('#toasts');
bindPortraitMode();
const resetBookSheet = bindBookSheet(modal, { onClose: () => closeModalClean() });
let modalVersion = 0;
let modalReturn = null;
let ignoreNextPop = false;
let searchOpen = false;

const activeSeeks = new Set();
const pendingSeeks = new WeakMap();
const isPlaybackSeek = el => el?.id === 'now-seek';

const serverAPI = new ServerClient();
const getServer = () => CATALOG_SERVER;
const mediaAPI = {
  mediaURL: (server, track) => serverAPI.mediaURL(server, track),
  downloadURL: (server, track) => serverAPI.downloadURL(server, track),
  artworkURL: (server, book) => serverAPI.artworkURL(server, book),
};

const offlineExtras = {
  download: (book, opts) => cacheBookExtras(book, opts),
  remove: book => removeBookExtras(book),
};
const downloads = new DownloadManager({ getServer, plex: mediaAPI, transcripts: offlineExtras });
const gistSync = new GistSync();

let books = [];
let conceptMap = new Map();
let mapCatalog = new Map();
let conceptFilter = 'all';
let progress = new Map();
let downloadRecords = new Map();
let bookmarks = [];
let historyList = [];
let settings = {};
let view = parseViewFromHash();
let query = '';
let filter = 'all';
let detailBook = null;
let workerRegistration;

// Minimalist FSRS review state
const cardsCache = new Map();
let reviewState = { mode: 'due', index: 0, revealed: false, picked: null, reviewedToday: 0, filterBookId: null, filterChapterCode: null };
let reviewLoadVersion = 0;

const workerReady = prepareWorker();
const player = new Player({ plex: mediaAPI, downloads, getServer, artworkURL: cover, settings });
soundscape.setAudioPlayingCheck(() => Boolean(player.playing || (player.audio && !player.audio.paused && !player.audio.ended)));

let summaryModalState = null;
let summaryPanzoom = null;
let userRequestedUpdate = false;
let modalBackdropDown = false;
let lastForegroundSyncAt = 0;

const preloader = new PredictivePreloader({
  onCardsLoaded: (bookId, chapterCode, data) => {
    if (data) cardsCache.set(`${bookId}:${chapterCode}`, data);
  },
});

const reader = new BookReader({
  rootEl: $('#reader'),
  icon: I,
  gistSync,
  getSettings: () => settings,
  saveSettings: () => saveSettings(),
  getConceptMap: () => conceptMap,
  onHighlightTap: hlId => showHighlightSheet(hlId),
  onAnnotationTap: annId => showAnnotationSheet(annId),
  onFootnoteTap: fnId => showFootnoteSheet(fnId),
  onDefineWord: word => { void showDictionarySheet(word); },
  onChapterOpened: (book, chapter) => {
    const readable = (book?.chapters || []).filter(c => c.textUrl);
    const idx = readable.findIndex(c => c.code === chapter?.code);
    const nextCh = idx >= 0 ? readable[idx + 1] : null;
    if (nextCh) preloader.warmChapter(book, nextCh, { includeVisuals: true, priority: 'low' });
    if (chapter?.visualSummary?.length) preloader.warmSummaryLookahead(chapter.visualSummary, -1);
  },
});

const telemetry = new ReadingTelemetry({
  gistSync,
  isReading: () => reader.isOpen,
  isListening: () => player.playing,
  isModalOpen: () => Boolean(modal.open),
  getReaderWords: () => reader.getReadWordsSoFar(),
  externalListening: true,
});
telemetry.start();

document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = I(el.dataset.icon); });

function cover(book) {
  if (downloadRecords.get(book.id)?.status === 'complete') return downloads.artworkURL(book.id);
  return book.cover || './assets/icon.svg';
}

function toast(message, error = false, action) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' error-toast' : ''}`;
  const span = document.createElement('span');
  span.textContent = message;
  el.append(span);
  if (action) {
    const button = document.createElement('button');
    button.textContent = action.label;
    button.onclick = () => { action.run(); el.remove(); syncToastPopover(); };
    el.append(button);
  }
  toastsEl.append(el);
  syncToastPopover(true);
  const ttl = action ? 14000 : error ? 9000 : 4500;
  setTimeout(() => { el.remove(); syncToastPopover(); }, ttl);
}

function syncToastPopover(reopen = false) {
  if (!toastsEl.showPopover) return;
  try {
    if (toastsEl.children.length === 0) {
      if (toastsEl.matches(':popover-open')) toastsEl.hidePopover();
      return;
    }
    if (reopen && toastsEl.matches(':popover-open')) toastsEl.hidePopover();
    if (!toastsEl.matches(':popover-open')) toastsEl.showPopover();
  } catch {}
}

function image(book, className = '') {
  return `<img class="${className}" src="${e(cover(book))}" alt="Capa de ${e(book.title)}" loading="lazy">`;
}

document.addEventListener('error', event => {
  const img = event.target;
  if (img.tagName === 'IMG' && !img.src.endsWith('/assets/icon.svg')) img.src = './assets/icon.svg';
}, true);

function heading(title, count = '', action = '') {
  return `<div class="page-heading"><div class="page-heading-left"><h1>${title}</h1>${count ? `<span class="heading-count">${e(count)}</span>` : ''}</div>${action}</div>`;
}

function empty(title, text, icon = 'review', action = '') {
  return `<div class="empty-state">${I(icon)}<h2>${title}</h2><p>${text}</p>${action}</div>`;
}

function bookCompletionStats(book) {
  const chapters = (book.chapters || []).filter(c => c.status !== 'skipped');
  const totalChapters = chapters.length || book.tracks?.length || 0;
  const readyChapters = (book.tracks || []).length;
  const doneSet = gistSync.completedChapters(book.id);
  const doneCount = chapters.filter(c => doneSet.has(c.code)).length;
  return { totalChapters, readyChapters, doneCount };
}

function hasMissingDownloadTracks(book, record) {
  if (!record || record.status !== 'complete') return false;
  const cachedIds = new Set(record.trackIds || []);
  return (book?.tracks || []).some(t => !cachedIds.has(t.id));
}

function ratio(book) {
  const stats = bookCompletionStats(book);
  if (stats.totalChapters > 0 && stats.doneCount >= stats.totalChapters) return 100;
  const p = progress.get(book.id);
  const total = sumDuration(book);
  if (!total) return 0;
  return Math.min(100, ((p?.elapsed || 0) / total) * 100);
}

function latestBook() {
  if (!books.length) return null;
  return [...books].sort((a, b) => (progress.get(b.id)?.updatedAt || 0) - (progress.get(a.id)?.updatedAt || 0))[0];
}

function activeChapterForBook(book) {
  if (!book?.tracks?.length) return null;
  if (player.book?.id === book.id && player.track) return player.track;
  const done = gistSync.completedChapters(book.id);
  return book.tracks.find(t => !done.has(t.chapterCode)) || book.tracks[book.tracks.length - 1];
}

function defaultReadChapterForBook(book) {
  const active = activeChapterForBook(book);
  if (active) {
    const match = (book.chapters || []).find(c => c.code === active.chapterCode && c.textUrl);
    if (match) return match;
  }
  return (book.chapters || []).find(c => c.textUrl && c.status !== 'skipped') || (book.chapters || []).find(c => c.textUrl);
}

function visibleBooks() {
  return books.filter(book => {
    const p = progress.get(book.id);
    const stats = bookCompletionStats(book);
    const allDone = stats.totalChapters > 0 && stats.doneCount >= stats.totalChapters;
    if (filter === 'progress' && (!p?.elapsed || allDone)) return false;
    if (filter === 'finished' && !allDone) return false;
    if (filter === 'unread' && (p?.elapsed || stats.doneCount > 0)) return false;
    const haystack = foldSearch(`${book.title} ${book.author} ${(book.genres || []).join(' ')} ${(book.chapters || []).map(c => c.title).join(' ')}`);
    return haystack.includes(foldSearch(query));
  });
}

function bookCard(book) {
  const d = downloadRecords.get(book.id);
  const missing = hasMissingDownloadTracks(book, d);
  const stats = bookCompletionStats(book);
  const pct = ratio(book);
  const badge = d?.status === 'complete' && !missing
    ? `<span class="cover-badge" title="Offline">${I('download')}</span>`
    : stats.doneCount > 0
      ? `<span class="cover-badge">${stats.doneCount}/${stats.totalChapters}</span>`
      : '';

  return `
    <article class="book-card">
      <button class="book-card-btn" data-act="detail" data-id="${e(book.id)}" aria-label="Abrir ${e(book.title)}">
        <div class="cover-wrap">${image(book)}${badge}</div>
        <div class="book-meta">
          <h3>${e(book.title)}</h3>
          <p>${e(book.author)}</p>
          <small>${stats.readyChapters}/${stats.totalChapters} cap · ${duration(sumDuration(book))}</small>
        </div>
      </button>
      ${pct > 0 ? `<div class="progress-line"><span style="width:${pct}%"></span></div>` : ''}
    </article>
  `;
}

function renderShelf() {
  const items = visibleBooks();
  const latest = latestBook();
  const p = latest && progress.get(latest.id);
  const activeTrack = latest && activeChapterForBook(latest);
  const readCh = latest && defaultReadChapterForBook(latest);
  const stats = latest && bookCompletionStats(latest);
  const showHero = !query && latest;

  content.innerHTML =
    heading('Biblioteca', `${books.length}`) +
    (showHero ? `
      <article class="resume-card">
        <button class="resume-top" data-act="detail" data-id="${e(latest.id)}">
          ${image(latest, 'resume-cover')}
          <div class="resume-info">
            <h2>${e(latest.title)}</h2>
            <p>${e(activeTrack ? activeTrack.title : latest.author)}</p>
          </div>
        </button>
        <div class="progress-line"><span style="width:${ratio(latest)}%"></span></div>
        <div class="progress-meta">
          <span>${stats.doneCount}/${stats.totalChapters} concluídos</span>
          <span>${duration(Math.max(0, sumDuration(latest) - (p?.elapsed || 0)))}</span>
        </div>
        <div class="resume-actions">
          <button class="button" data-act="play-book" data-id="${e(latest.id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>
          ${readCh ? `<button class="button secondary" data-act="open-reader" data-book-id="${e(latest.id)}" data-chapter="${e(readCh.code)}">${I('book-open')} Ler</button>` : ''}
        </div>
      </article>` : '') +
    `<div class="shelf-toolbar">
      <div class="filters" role="group" aria-label="Filtro">
        ${[['all', 'Todos'], ['progress', 'Em curso'], ['unread', 'Novos'], ['finished', 'Concluídos']].map(([id, label]) =>
          `<button data-act="filter" data-value="${id}" class="${filter === id ? 'active' : ''}" aria-pressed="${filter === id}">${label}</button>`
        ).join('')}
      </div>
    </div>` +
    (items.length
      ? `<div class="book-grid">${items.map(bookCard).join('')}</div>`
      : empty('Nenhum livro', 'Ajuste a busca ou o filtro.', 'library'));
}

// ================= REVISÃO (FSRS + REMNOTE + TRECHOS LITERAIS) =================
async function loadAllChapterCards() {
  const jobs = [];
  for (const book of books) {
    for (const ch of (book.chapters || [])) {
      if (!ch.cardsUrl) continue;
      const key = `${book.id}:${ch.code}`;
      if (cardsCache.has(key)) continue;
      jobs.push(
        fetchChapterCards(ch.cardsUrl)
          .then(data => { cardsCache.set(key, data); })
          .catch(() => {})
      );
    }
  }
  if (jobs.length) await Promise.all(jobs);
}

function assembleReviewCards() {
  const fsrsMap = gistSync.getFsrsMap();
  const conceptCards = [];
  const passageCards = [];
  const addedConcepts = new Set();

  const pushConcept = (cid, fallbackBookTitle = 'Conceitos', bookId = '') => {
    if (!cid || addedConcepts.has(cid)) return;
    const con = conceptMap.get(cid);
    if (!con) return;
    const cardId = `concept:${con.id}`;
    const drill = pickConceptDrill(con, fsrsMap[cardId]);
    if (!drill) return;
    addedConcepts.add(cid);
    conceptCards.push({
      id: cardId,
      type: 'drill',
      conceptId: con.id,
      bookId,
      bookTitle: fallbackBookTitle,
      chapterCode: '',
      chapterNumber: 0,
      section: ANN_CATEGORY_LABELS[con.category] || 'Conceito',
      conceptTitle: con.title,
      blockIndex: null,
      drill,
      drillCount: (con.drills || []).length,
    });
  };

  const pushInlineDrills = (id, title, drills, fallbackBookTitle = 'Conceitos', bookId = '', section = 'Conceito', chapterCode = '', blockIndex = null) => {
    if (!id || addedConcepts.has(id) || !(drills || []).length) return;
    const cardId = `concept:${id}`;
    const drill = pickConceptDrill({ drills }, fsrsMap[cardId]);
    if (!drill) return;
    addedConcepts.add(id);
    conceptCards.push({
      id: cardId,
      type: 'drill',
      conceptId: id,
      bookId,
      bookTitle: fallbackBookTitle,
      chapterCode,
      chapterNumber: 0,
      section,
      conceptTitle: title,
      blockIndex,
      drill,
      drillCount: drills.length,
    });
  };

  // 1. Explicitly user-saved concepts and vocabulary words (only items with isCard === true)
  for (const rec of gistSync.listConceptRecords()) {
    if (!rec.isCard) continue;
    if (reviewState.filterBookId && !(rec.books || []).includes(reviewState.filterBookId)) continue;
    const bookId = (rec.books || [])[0] || '';
    const bookTitle = books.find(b => b.id === bookId)?.title || (rec.kind === 'vocab' ? 'Vocabulário' : 'Conceitos');
    if (rec.kind === 'vocab') {
      const linkedId = rec.conceptId || rec.id;
      if (conceptMap.has(linkedId) && (conceptMap.get(linkedId).drills || []).length) {
        pushConcept(linkedId, bookTitle, bookId);
        continue;
      }
      if (rec.drills?.length) {
        pushInlineDrills(rec.id, rec.word || rec.id, rec.drills, bookTitle, bookId, 'Vocabulário', rec.chapterCode || '');
        continue;
      }
      const list = rec.cards?.length ? rec.cards : [{ type: 'qa', front: rec.word, back: rec.definition || rec.word }];
      list.forEach((c, i) => conceptCards.push({
        ...c,
        type: c.type || 'qa',
        id: `${rec.id}:${i}`,
        bookId,
        bookTitle: 'Vocabulário',
        chapterCode: rec.chapterCode || '',
        chapterNumber: 0,
        section: 'Palavra',
        blockIndex: null,
      }));
      continue;
    }
    if (conceptMap.has(rec.id) && (conceptMap.get(rec.id).drills || []).length) {
      pushConcept(rec.id, bookTitle, bookId);
    } else if (rec.drills?.length) {
      pushInlineDrills(rec.id, rec.title || rec.id, rec.drills, bookTitle, bookId);
    }
  }

  // 2. Explicitly user-saved highlight cards created inside the Reader
  for (const h of gistSync.listHighlights()) {
    if (!h.isCard) continue;
    if (reviewState.filterBookId && h.bookId !== reviewState.filterBookId) continue;
    if (reviewState.filterChapterCode && h.chapterCode !== reviewState.filterChapterCode) continue;
    const bookTitle = h.bookTitle || books.find(b => b.id === h.bookId)?.title || '';
    if (h.conceptId && conceptMap.has(h.conceptId) && (conceptMap.get(h.conceptId).drills || []).length) {
      pushConcept(h.conceptId, bookTitle, h.bookId);
      continue;
    }
    const base = {
      id: h.id,
      bookId: h.bookId,
      bookTitle,
      chapterCode: h.chapterCode,
      chapterNumber: h.chapterNumber || 0,
      section: h.section || '',
      blockIndex: h.blockIndex,
    };
    if (h.cardFront && h.cardBack) {
      passageCards.push({
        ...base,
        type: 'qa',
        front: h.cardFront,
        back: h.cardBack,
        detail: h.cardDetail || '',
      });
    } else {
      passageCards.push({
        ...base,
        type: 'passage',
        quote: h.quote,
        context: h.ai?.explanation || '',
      });
    }
  }

  return [...conceptCards, ...passageCards];
}

function drawReviewView() {
  const cards = assembleReviewCards();
  const fsrsMap = gistSync.getFsrsMap();
  const now = new Date();
  const dueCards = cards.filter(c => isCardDue(fsrsMap[c.id], now));
  const activePool = reviewState.mode === 'due' ? dueCards : cards;
  if (reviewState.index < 0) reviewState.index = 0;
  if (activePool.length > 0 && reviewState.index >= activePool.length && reviewState.mode === 'all') {
    reviewState.index = activePool.length - 1;
  }

  let filterAction = '';
  if (reviewState.filterChapterCode) {
    const b = books.find(x => x.id === reviewState.filterBookId);
    const ch = b?.chapters?.find(x => x.code === reviewState.filterChapterCode);
    const lbl = ch ? chapterShortLabel(ch) : reviewState.filterChapterCode;
    filterAction = `<button class="rc-jump" data-act="review-clear-filter">${e(lbl)} ${I('close')}</button>`;
  }

  reviewState.activeCardId = activePool[reviewState.index]?.id || null;

  content.innerHTML =
    heading('Revisão', dueCards.length ? `${dueCards.length}` : '', filterAction) +
    renderReviewDeck({
      cards,
      dueCards,
      mode: reviewState.mode,
      index: reviewState.index,
      revealed: reviewState.revealed,
      picked: reviewState.picked,
      fsrsMap,
      mapCatalog,
      reviewedToday: Number(gistSync.getStats().daily?.[todayKey()]?.cardsReviewed) || reviewState.reviewedToday,
      icon: I,
    });
  preloader.warmReviewLookahead(activePool, reviewState.index, mapCatalog);
}

async function renderReviewPage() {
  // Hydrate synchronously from L1 memCache first -> 0ms instant render!
  for (const b of books) {
    for (const c of (b.chapters || [])) {
      if (c.cardsUrl && !cardsCache.has(`${b.id}:${c.code}`)) {
        const peek = peekCachedJson(c.cardsUrl);
        if (peek) cardsCache.set(`${b.id}:${c.code}`, peek);
      }
    }
  }
  const hasUncached = books.some(b => (b.chapters || []).some(c => c.cardsUrl && !cardsCache.has(`${b.id}:${c.code}`)));
  if (!hasUncached) {
    drawReviewView();
    return;
  }
  const version = ++reviewLoadVersion;
  let loaded = false;
  const spinner = setTimeout(() => {
    if (!loaded && version === reviewLoadVersion && view === 'review') {
      content.innerHTML = heading('Revisão') + '<p class="loading">Carregando...</p>';
    }
  }, 80);
  await loadAllChapterCards();
  loaded = true;
  clearTimeout(spinner);
  if (version !== reviewLoadVersion || view !== 'review') return;
  drawReviewView();
}

function closeReaderView({ popHistory = false } = {}) {
  if (!reader.isOpen) return;
  telemetry.onReaderClose();
  reader.close();
  if (popHistory && history.state?.layer === 'reader') {
    ignoreNextPop = true;
    history.back();
  }
}

function openReviewFor(bookId = null, chapterCode = null) {
  const hadOverlay = reader.isOpen || modal.open || ['modal', 'reader'].includes(history.state?.layer);
  closeReaderView();
  if (modal.open) { modalReturn = null; modal.close(); }
  reviewState.filterBookId = bookId;
  reviewState.filterChapterCode = chapterCode;
  reviewState.mode = 'due';
  reviewState.index = 0;
  reviewState.revealed = false;
  reviewState.picked = null;
  view = 'review';
  if (hadOverlay) history.replaceState(null, '', '#review');
  else if (location.hash !== '#review') location.hash = 'review';
  render();
  window.scrollTo(0, 0);
}

// ================= ANOTAÇÕES, RODAPÉS E GRIFOS =================
const ANN_CATEGORY_LABELS = {
  vocabulario: 'Vocabulário',
  historico: 'História',
  referencia: 'Referência',
  conceito: 'Conceito',
  pessoa: 'Pessoa',
};

function showFootnoteSheet(fnId) {
  const fn = reader.getFootnoteById(fnId);
  if (!fn) return;
  const label = fn.kind === 'translator' ? `Nota ${fn.marker} · Tradutor` : `Nota ${fn.marker} · Autor`;
  const body = (fn.paragraphs || []).map(p => `<p class="ann-body">${renderRichText(p.text, { spans: p.spans })}</p>`).join('');
  showModal(label, body, '', { pushHistory: true });
}

const CONCEPT_STATUS_LABELS = {
  new: 'Novo',
  learning: 'Aprendendo',
  known: 'Conhecido',
};

function renderConceptVisual(visual, fallbackAlt) {
  if (!visual?.src) return '';
  const kindCls = visual.kind === 'portrait' ? 'is-portrait' : visual.kind === 'chart' ? 'is-chart' : 'is-photo';
  const caption = visual.caption ? e(visual.caption) : '';
  const credit = visual.credit ? `<span class="ann-credit">${e(visual.credit)}</span>` : '';
  return `<figure class="ann-visual ${kindCls}"><img src="${e(visual.src)}" alt="${e(visual.caption || fallbackAlt)}" loading="lazy">${caption || credit ? `<figcaption>${caption}${credit}</figcaption>` : ''}</figure>`;
}

function showAnnotationSheet(annId) {
  const ann = reader.getAnnotationById(annId);
  if (!ann) return;
  const cid = ann.conceptId || ann.id;
  const rec = gistSync.getConceptRecord(cid);
  const status = rec?.status || 'new';
  const isCard = Boolean(rec?.isCard);
  const catLabel = ANN_CATEGORY_LABELS[ann.category] || 'Conceito';
  const statusLabel = CONCEPT_STATUS_LABELS[status] || 'Novo';
  const visualHtml = renderConceptVisual(ann.visual, ann.title);
  const contextHtml = ann.bookContext
    ? `<div class="hl-ai-box"><h4>Neste livro</h4><p>${e(ann.bookContext)}</p></div>`
    : '';

  const actionsHtml = isCard
    ? `
      <button class="button secondary" data-act="mark-concept-known" data-id="${e(cid)}" data-block="${ann.blockIndex}">${I('check')} Já dominei</button>
      <button class="button outline" data-act="remove-concept-card" data-id="${e(cid)}" data-block="${ann.blockIndex}">Remover card</button>
    `
    : `
      <button class="button" data-act="save-concept-card" data-id="${e(cid)}" data-block="${ann.blockIndex}">${I('review')} Salvar como card</button>
      ${status !== 'known' ? `<button class="button outline" data-act="mark-concept-known" data-id="${e(cid)}" data-block="${ann.blockIndex}">${I('check')} Já sei</button>` : ''}
    `;

  showModal(ann.title, `
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
      <span class="ann-cat" style="margin:0">${e(catLabel)}</span>
      <span class="chip">${e(statusLabel)}</span>
      ${ann.personMeta ? `<span style="font-size:12px;color:var(--muted)">${e(ann.personMeta)}</span>` : ''}
    </div>
    <p class="ann-body">${e(ann.general)}</p>
    ${visualHtml}
    ${contextHtml}
    <div class="modal-actions">${actionsHtml}</div>
  `, '', { pushHistory: true });
}

function showConceptDetailSheet(conceptId) {
  const con = conceptMap.get(conceptId);
  if (!con) return;
  const rec = gistSync.getConceptRecord(conceptId);
  const status = rec?.status || 'new';
  const isCard = Boolean(rec?.isCard);
  const catLabel = ANN_CATEGORY_LABELS[con.category] || 'Conceito';
  const statusLabel = CONCEPT_STATUS_LABELS[status] || 'Novo';
  const visualHtml = renderConceptVisual(con.visual, con.title);

  showModal(con.title, `
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
      <span class="ann-cat" style="margin:0">${e(catLabel)}</span>
      <span class="chip">${e(statusLabel)}</span>
      ${con.personMeta ? `<span style="font-size:12px;color:var(--muted)">${e(con.personMeta)}</span>` : ''}
    </div>
    <p class="ann-body">${e(con.general)}</p>
    ${visualHtml}
    <div class="modal-actions">
      ${isCard
        ? `<button class="button secondary" data-act="mark-concept-known" data-id="${e(con.id)}">${I('check')} Já dominei</button><button class="button outline" data-act="remove-concept-card" data-id="${e(con.id)}">Remover card</button>`
        : `<button class="button" data-act="save-concept-card" data-id="${e(con.id)}">${I('review')} Salvar como card</button>${status !== 'known' ? `<button class="button outline" data-act="mark-concept-known" data-id="${e(con.id)}">${I('check')} Já sei</button>` : ''}`
      }
    </div>
  `, '', { pushHistory: true });
}

function renderConcepts() {
  const all = [...conceptMap.values()].map(con => {
    const rec = gistSync.getConceptRecord(con.id);
    return { ...con, status: rec?.status || 'new', isCard: Boolean(rec?.isCard), source: rec?.source || '' };
  });
  const counts = {
    all: all.length,
    learning: all.filter(c => c.status === 'learning').length,
    known: all.filter(c => c.status === 'known').length,
  };
  const visible = all.filter(c => {
    if (conceptFilter === 'learning' && c.status !== 'learning') return false;
    if (conceptFilter === 'known' && c.status !== 'known') return false;
    if (query) {
      const hay = foldSearch(`${c.title} ${c.general} ${(c.aliases || []).join(' ')}`);
      if (!hay.includes(foldSearch(query))) return false;
    }
    return true;
  });

  content.innerHTML =
    heading('Conceitos', `${counts.known + counts.learning}/${counts.all}`) +
    `<div class="shelf-toolbar">
      <div class="filters" role="group" aria-label="Filtro">
        ${[['all', `Todos (${counts.all})`], ['learning', `Aprendendo (${counts.learning})`], ['known', `Conhecidos (${counts.known})`]].map(([id, lbl]) =>
          `<button data-act="concept-filter" data-value="${id}" class="${conceptFilter === id ? 'active' : ''}" aria-pressed="${conceptFilter === id}">${lbl}</button>`
        ).join('')}
      </div>
    </div>` +
    (visible.length
      ? visible.map(c => `
        <article class="hl-card">
          <button style="text-align:left;width:100%;padding:0" data-act="open-concept-sheet" data-id="${e(c.id)}">
            <h3 style="margin:0 0 6px;font-family:var(--font-serif);font-size:17px">${e(c.title)}</h3>
            <p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:var(--muted)">${e(c.general)}</p>
          </button>
          <div class="hl-footer">
            <span>${e(ANN_CATEGORY_LABELS[c.category] || 'Conceito')} · ${e(CONCEPT_STATUS_LABELS[c.status])}${c.isCard ? ' · Card' : ''}</span>
          </div>
        </article>
      `).join('')
      : empty('Sem conceitos', 'Conforme você lê os capítulos, os conceitos aprendidos e conhecidos aparecem aqui.', 'review'));
}

async function showDictionarySheet(rawWord) {
  const word = String(rawWord || '').trim();
  if (!word) return;
  showModal(word, '<p class="loading">Buscando definição...</p>', '', { pushHistory: true });
  const version = modalVersion;
  const res = await lookupWord(word);
  if (version !== modalVersion || !modal.open) return;
  if (!res) {
    showModal(word, '<p class="ann-body">Definição não encontrada nos dicionários públicos. Você pode grifar a palavra para consultar depois.</p>', '', { pushHistory: false });
    return;
  }
  const title = res.lemma ? `${res.word}` : (res.word || word);
  const sensesHtml = res.senses.map(s => `
    <div class="dict-sense">
      ${s.pos ? `<span class="dict-pos">${e(s.pos)}</span>` : ''}
      <p class="dict-def">${e(s.def)}</p>
    </div>
  `).join('');
  const saved = Boolean(gistSync.getConceptRecord(GistSync.vocabId(word))?.isCard);
  const firstDef = res.senses[0]?.def || '';
  showModal(title, `
    ${sensesHtml}
    <p class="dict-source">Fonte: ${e(res.source)}</p>
    <div class="modal-actions">
      ${saved
        ? `<button class="button outline" data-act="remove-vocab" data-word="${e(word)}">Remover palavra</button>`
        : `<button class="button" data-act="save-vocab" data-word="${e(word)}" data-def="${e(firstDef)}">${I('review')} Salvar palavra</button>`}
    </div>
  `, '', { pushHistory: false });
}

function destroySummaryPanzoom() {
  if (summaryPanzoom) {
    try { summaryPanzoom.destroy(); } catch {}
    summaryPanzoom = null;
  }
}

function bindSummaryPanzoom() {
  destroySummaryPanzoom();
  const el = $('#summary-panzoom');
  const stage = $('#summary-stage');
  if (!el || !stage) return;
  const pz = Panzoom(el, {
    maxScale: 3.5,
    minScale: 1,
    panOnlyWhenZoomed: true,
    step: 0.4,
  });
  summaryPanzoom = pz;
  const img = $('#summary-img');
  if (img) img.addEventListener('load', () => pz.reset({ animate: false }), { once: true });
  const updateZoomUI = () => {
    const zoomed = pz.getScale() > 1.05;
    el.classList.toggle('is-zoomed', zoomed);
    const lbl = $('#summary-zoom-label');
    if (lbl) lbl.textContent = `${Math.round(pz.getScale() * 100)}%`;
  };
  el.addEventListener('panzoomchange', updateZoomUI);
  stage.addEventListener('wheel', ev => {
    ev.preventDefault();
    pz.zoomWithWheel(ev);
  }, { passive: false });
  el.addEventListener('dblclick', () => {
    haptics.tap();
    soundscape.tap();
    if (pz.getScale() > 1.15) pz.reset({ animate: true });
    else pz.zoom(2.1, { animate: true });
  });
  // Native 1-thumb horizontal swipe between Mind Map parts when not zoomed in
  let swipeX = null;
  let swipeY = null;
  stage.addEventListener('touchstart', ev => {
    if (ev.touches.length !== 1 || pz.getScale() > 1.05) { swipeX = null; return; }
    swipeX = ev.touches[0].clientX;
    swipeY = ev.touches[0].clientY;
  }, { passive: true });
  stage.addEventListener('touchend', ev => {
    if (swipeX == null || !summaryModalState || summaryModalState.slides.length < 2) return;
    const t = ev.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - swipeX;
    const dy = t.clientY - swipeY;
    swipeX = null;
    if (Math.abs(dx) < 54 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
    const targetIdx = summaryModalState.idx + (dx < 0 ? 1 : -1);
    if (targetIdx < 0 || targetIdx >= summaryModalState.slides.length) {
      haptics.boundary();
    } else {
      haptics.tap();
      updateSummaryModalInPlace(targetIdx);
    }
  }, { passive: true });
}

function updateSummaryModalInPlace(newIdx) {
  if (!summaryModalState) return;
  const { slides, title } = summaryModalState;
  const idx = Math.max(0, Math.min(slides.length - 1, Number(newIdx) || 0));
  if (idx === summaryModalState.idx) return;
  soundscape.pageTurn();
  summaryModalState.idx = idx;
  const slide = slides[idx];

  const headerTitle = $('#modal-content .modal-header h2');
  if (headerTitle) headerTitle.textContent = slides.length > 1 ? `${title} · ${idx + 1}/${slides.length}` : title;
  const img = $('#summary-img');
  if (img) {
    img.classList.remove('is-swapping');
    void img.offsetWidth;
    img.src = slide.src;
    img.alt = slide.title || title;
    img.classList.add('is-swapping');
  }
  const partTitle = $('#summary-part-title');
  if (partTitle) partTitle.textContent = slide.title || '';
  const cap = $('#summary-caption');
  if (cap) { cap.textContent = slide.caption || ''; cap.hidden = !slide.caption; }
  const prevBtn = $('[data-act="summary-step"][data-value="-1"]');
  const nextBtn = $('[data-act="summary-step"][data-value="1"]');
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx >= slides.length - 1;
  document.querySelectorAll('.summary-part-pill, .summary-dot').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.index) === idx);
  });
  summaryPanzoom?.reset({ animate: false });
  preloader.warmSummaryLookahead(slides, idx);
}

function showVisualSummaryModal(slides, startIdx = 0, title = 'Mapas mentais', { pushHistory = true } = {}) {
  if (!slides?.length) { toast('Nenhum mapa mental disponível ainda.'); return; }
  const idx = Math.max(0, Math.min(slides.length - 1, Number(startIdx) || 0));
  if (modal.open && modal.classList.contains('summary-modal') && summaryModalState && summaryModalState.slides === slides) {
    updateSummaryModalInPlace(idx);
    return;
  }
  summaryModalState = { slides, idx, title };
  const slide = slides[idx];
  const partsHtml = slides.length > 1
    ? `<div class="summary-parts">${slides.map((s, i) => `<button type="button" class="summary-part-pill ${i === idx ? 'active' : ''}" data-act="summary-goto" data-index="${i}">Parte ${i + 1}</button>`).join('')}</div>`
    : '';
  const dotsHtml = slides.length > 1
    ? `<div class="summary-dots">${slides.map((_, i) => `<button type="button" class="summary-dot ${i === idx ? 'active' : ''}" data-act="summary-goto" data-index="${i}" aria-label="Mapa ${i + 1}"></button>`).join('')}</div>`
    : '<span></span>';
  const headingTxt = slides.length > 1 ? `${title} · ${idx + 1}/${slides.length}` : title;
  showModal(headingTxt, `
    <div class="summary-carousel">
      <div class="summary-stage" id="summary-stage">
        <div class="summary-zoom-bar">
          <button type="button" class="summary-zoom-btn" data-act="summary-zoom" data-value="in" aria-label="Aumentar zoom">+</button>
          <button type="button" class="summary-zoom-btn" data-act="summary-zoom" data-value="reset" id="summary-zoom-label">100%</button>
          <button type="button" class="summary-zoom-btn" data-act="summary-zoom" data-value="out" aria-label="Reduzir zoom">−</button>
        </div>
        <div class="summary-panzoom" id="summary-panzoom">
          <img id="summary-img" src="${e(slide.src)}" alt="${e(slide.title || title)}">
        </div>
      </div>
      <div class="summary-meta">
        <div>
          <h3 class="summary-part-title" id="summary-part-title">${e(slide.title || '')}</h3>
          <p class="summary-caption" id="summary-caption" ${slide.caption ? '' : 'hidden'}>${e(slide.caption || '')}</p>
          ${partsHtml}
        </div>
        ${slides.length > 1 ? `
          <div class="summary-controls">
            <button type="button" class="button outline" data-act="summary-step" data-value="-1" ${idx <= 0 ? 'disabled' : ''}>${I('chevron-left')} Anterior</button>
            ${dotsHtml}
            <button type="button" class="button" data-act="summary-step" data-value="1" ${idx >= slides.length - 1 ? 'disabled' : ''}>Próximo ${I('chevron-right')}</button>
          </div>
        ` : ''}
      </div>
    </div>
  `, 'summary-modal', { pushHistory });
  soundscape.pageTurn();
  bindSummaryPanzoom();
  preloader.warmSummaryLookahead(slides, idx);
}

function showHighlightSheet(hlId) {
  const h = gistSync.state.highlights?.[hlId];
  if (!h || h.deleted) return;
  if (h.ai && !h.aiSeen) {
    gistSync.markHighlightAiSeen(hlId);
    if (reader.isOpen) reader.refreshBlock(h.blockIndex);
  }

  let aiHtml = '<p class="hl-ai-pending">Sem explicação da IA ainda. Rode o enriquecimento no PC quando quiser detalhar este grifo.</p>';
  if (h.ai?.explanation) {
    const connHtml = (h.ai.connections || []).length
      ? `<p><strong>Conexões:</strong> ${e(h.ai.connections.join(' · '))}</p>`
      : '';
    const sug = h.ai.suggestedCard;
    const sugHtml = sug?.front && sug?.back
      ? `
        <div class="hl-suggested-card">
          <strong>${e(sug.front)}</strong>
          <span>${e(sug.back)}</span>
        </div>
        <div style="margin-top:10px">
          <button class="button" style="width:100%" data-act="apply-hl-ai-card" data-id="${e(h.id)}">${I('review')} ${h.cardFront ? 'Atualizar card sugerido' : 'Usar card sugerido'}</button>
        </div>
      `
      : '';
    aiHtml = `
      <div class="hl-ai-box">
        <h4>${h.kind === 'word' ? 'Definição e contexto' : 'Explicação'}</h4>
        <p>${e(h.ai.explanation)}</p>
        ${connHtml}
        ${sugHtml}
      </div>
    `;
  }

  const isSingleWord = h.quote && h.quote.split(/\s+/).length === 1;
  showModal('Grifo', `
    <blockquote class="rc-passage" style="margin-bottom:16px;font-size:16px">${e(h.quote)}</blockquote>
    <div id="hl-dict-slot"></div>
    ${aiHtml}
    <div class="modal-actions" style="flex-direction:column;align-items:stretch">
      <button class="button secondary" data-act="toggle-hl-card" data-id="${e(h.id)}">${I('review')} ${h.isCard ? 'Remover da revisão' : 'Criar card literal'}</button>
      <button class="button outline danger" data-act="delete-hl" data-id="${e(h.id)}">${I('trash')} Remover grifo</button>
    </div>
  `, '', { pushHistory: true });

  if (isSingleWord) {
    const ver = modalVersion;
    void lookupWord(h.quote).then(res => {
      if (ver !== modalVersion || !modal.open || !res?.senses?.length) return;
      const slot = $('#hl-dict-slot');
      if (!slot) return;
      slot.innerHTML = `<div class="hl-ai-box"><h4>Dicionário</h4><p>${e(res.senses[0].def)}</p></div>`;
    });
  }
}

function renderHighlights() {
  const rows = gistSync.listHighlights().filter(h =>
    foldSearch(`${h.quote} ${h.bookTitle} ${h.section} ${h.ai?.explanation || ''}`).includes(foldSearch(query))
  );
  content.innerHTML = heading('Grifos', `${rows.length}`) +
    (rows.length
      ? rows.map(h => {
        const chTag = chapterShortLabel({ code: h.chapterCode, number: h.chapterNumber });
        const meta = [h.bookTitle, chTag, h.isCard ? 'Card' : '', h.ai?.explanation ? (h.aiSeen ? 'Explicado' : 'Nova nota') : ''].filter(Boolean).join(' · ');
        return `
          <article class="hl-card">
            <button style="text-align:left;width:100%;padding:0" data-act="open-hl-sheet" data-id="${e(h.id)}">
              <p class="hl-quote">${e(h.quote)}</p>
            </button>
            <div class="hl-footer">
              <span>${e(meta)}</span>
              <div class="hl-footer-actions">
                <button class="icon-button" data-act="open-reader-block" data-book-id="${e(h.bookId)}" data-chapter="${e(h.chapterCode)}" data-block="${h.blockIndex}" aria-label="Abrir no texto">${I('book-open')}</button>
                <button class="icon-button ${h.isCard ? 'is-accent' : ''}" data-act="toggle-hl-card" data-id="${e(h.id)}" aria-label="${h.isCard ? 'Remover da revisão' : 'Adicionar à revisão'}">${I('review')}</button>
                <button class="icon-button" data-act="delete-hl" data-id="${e(h.id)}" aria-label="Excluir grifo">${I('trash')}</button>
              </div>
            </div>
          </article>
        `;
      }).join('')
      : empty('Sem grifos', 'Selecione qualquer palavra ou trecho no leitor para grifar ou criar um card.', 'highlighter'));
}

// ================= DOWNLOADS, MARCADORES, HISTÓRICO, AJUSTES =================
const downloadRows = new Map();
let downloadStorageAt = 0;

async function renderDownloads() {
  if (view !== 'downloads') return;
  if (!$('#download-rows', content)) {
    content.innerHTML = heading('Downloads') +
      `<div class="storage-panel"><div><h2>Armazenamento</h2><p id="download-storage">Verificando...</p></div><button class="button outline" id="persist-btn" data-act="persist" hidden>Manter cache</button></div><div id="download-rows"></div><div id="download-empty">${empty('Nenhum download', 'Abra um livro e toque em Baixar para ouvir e ler offline.', 'download', '<button class="button" data-view="library">Ir para biblioteca</button>')}</div>`;
    downloadRows.clear();
    downloadStorageAt = 0;
  }
  const list = $('#download-rows', content);
  const records = [...downloadRecords.values()];
  for (const [id, row] of downloadRows) {
    if (!downloadRecords.has(id)) { row.remove(); downloadRows.delete(id); }
  }
  let visible = 0;
  for (const d of records.sort((a, b) => a.updatedAt - b.updatedAt)) {
    let row = downloadRows.get(d.id);
    const book = books.find(b => b.id === d.id);
    const missing = hasMissingDownloadTracks(book, d);
    if (!row) {
      row = document.createElement('article');
      row.className = 'download-row';
      row.dataset.downloadId = d.id;
      row.innerHTML = `${book ? image(book, 'row-cover') : I('library')}<div class="row-body"><h3></h3><p data-download-status></p><div class="progress-line"><span></span></div><p data-download-size></p></div><div class="row-actions"><button data-download-action data-id="${e(d.id)}"></button><button class="icon-button" data-act="remove-download" data-id="${e(d.id)}" aria-label="Remover download">${I('trash')}</button></div>`;
      row.parts = { title: $('h3', row), status: $('[data-download-status]', row), bar: $('.progress-line span', row), size: $('[data-download-size]', row), action: $('[data-download-action]', row) };
      downloadRows.set(d.id, row);
      list.prepend(row);
    }
    row.hidden = !foldSearch(d.title).includes(foldSearch(query));
    if (!row.hidden) visible++;
    const { title, status, bar, size, action } = row.parts;
    title.textContent = d.title;
    status.textContent = missing
      ? 'Novos capítulos disponíveis'
      : d.status === 'complete'
        ? 'Pronto offline'
        : d.status === 'downloading'
          ? 'Baixando...'
          : d.status === 'queued'
            ? 'Na fila'
            : d.status === 'error'
              ? d.error || 'Falha no download'
              : 'Pausado';
    bar.style.width = `${d.status === 'complete' && !missing ? 100 : Math.min(100, (d.bytes / (d.totalBytes || 1)) * 100)}%`;
    size.textContent = `${bytes(d.bytes)}${d.totalBytes ? ` / ${bytes(d.totalBytes)}` : ''} · ${d.completedTracks || 0}/${d.totalTracks} arquivos`;
    const act = d.status === 'complete' && !missing
      ? 'play-book'
      : ['downloading', 'queued'].includes(d.status)
        ? 'pause-download'
        : 'download';
    const labelText = act === 'play-book' ? `${I('play')} Ouvir` : act === 'pause-download' ? 'Pausar' : missing ? 'Baixar novos' : 'Retomar';
    if (action.dataset.act !== act || action.innerHTML !== labelText) {
      action.dataset.act = act;
      action.className = `button${act === 'pause-download' ? ' outline' : ''}`;
      action.innerHTML = labelText;
    }
  }
  $('#download-empty', content).hidden = visible > 0;
  if (Date.now() - downloadStorageAt > 30000) {
    downloadStorageAt = Date.now();
    const storage = await downloads.storage();
    const label = view === 'downloads' && $('#download-storage', content);
    const btn = view === 'downloads' && $('#persist-btn', content);
    if (label) label.textContent = `${bytes(storage.usage)} usados${storage.persisted ? ' · Cache protegido' : ''}`;
    if (btn) btn.hidden = Boolean(storage.persisted);
  }
}

function renderBookmarks() {
  const rows = bookmarks.filter(b => foldSearch(`${b.title} ${b.note}`).includes(foldSearch(query))).sort((a, b) => b.createdAt - a.createdAt);
  content.innerHTML = heading('Marcadores', `${rows.length}`) +
    (rows.length ? rows.map(bookmarkRow).join('') : empty('Sem marcadores', 'Toque em Marcar no player para salvar uma passagem.', 'bookmark'));
}

function bookmarkRow(b) {
  return `<article class="bookmark-row">${I('bookmark')}<div class="row-body"><h3>${e(b.title)}</h3><p>${e(b.note || 'Marcador salvo')}<br>${clock(b.absolute || 0)} · ${new Date(b.createdAt).toLocaleDateString('pt-BR')}</p></div><div class="row-actions"><button class="button outline" data-act="jump-bookmark" data-id="${e(b.id)}">Ouvir</button><button class="icon-button" data-act="delete-bookmark" data-id="${e(b.id)}" aria-label="Excluir marcador">${I('trash')}</button></div></article>`;
}

async function renderHistory() {
  await player.persist();
  historyList = await db.all('history');
  if (view !== 'history') return;
  const real = historyList.filter(h => h.listened > 0.5);
  const dates = new Set(real.map(h => new Date(h.startedAt).toLocaleDateString('en-CA')));
  let streak = 0;
  const day = new Date();
  if (!dates.has(day.toLocaleDateString('en-CA'))) day.setDate(day.getDate() - 1);
  while (dates.has(day.toLocaleDateString('en-CA'))) { streak++; day.setDate(day.getDate() - 1); }
  const totalDone = books.reduce((sum, b) => sum + bookCompletionStats(b).doneCount, 0);

  content.innerHTML = heading('Histórico') +
    `<div class="stat-strip">
      <div class="stat-cell"><strong>${duration(real.reduce((s, h) => s + h.listened, 0))}</strong><span>Ouvido</span></div>
      <div class="stat-cell"><strong>${totalDone}</strong><span>Capítulos</span></div>
      <div class="stat-cell"><strong>${streak}</strong><span>Sequência</span></div>
    </div>` +
    (real.length
      ? real.sort((a, b) => b.startedAt - a.startedAt).slice(0, 100).map(h =>
        `<article class="history-row">${I('headphones')}<div class="row-body"><h3>${e(h.title)}</h3><p>${e(h.author)} · ${new Date(h.startedAt).toLocaleDateString('pt-BR')} · ${duration(h.listened)}</p></div><button class="button outline" data-act="play-book" data-id="${e(h.bookId)}">Ouvir</button></article>`
      ).join('')
      : empty('Sem sessões', 'Seu tempo de escuta aparecerá aqui.', 'history'));
}

function renderProfile() {
  const stats = gistSync.getStats();
  const streak = computeStreak(stats.daily);
  const days = last7DaysActivity(stats.daily);
  const maxDaySec = Math.max(60, ...days.map(d => d.totalSec));
  const hlCount = gistSync.listHighlights().length;
  const knownCount = gistSync.listConceptRecords().length;

  content.innerHTML = heading('Perfil') + `
    <div class="profile-grid">
      <div class="profile-stat"><strong>${e(formatStudyTime(stats.totalReadSec))}</strong><span>Lendo</span></div>
      <div class="profile-stat"><strong>${e(formatStudyTime(stats.totalListenSec))}</strong><span>Ouvindo</span></div>
      <div class="profile-stat"><strong>${stats.avgWpm ? `${stats.avgWpm} ppm` : '0 ppm'}</strong><span>Velocidade</span></div>
      <div class="profile-stat"><strong>${streak} ${streak === 1 ? 'dia' : 'dias'}</strong><span>Sequência</span></div>
    </div>
    <div class="profile-layout">
      <section class="activity-card">
        <h2>Últimos 7 dias</h2>
        <div class="activity-bars">
          ${days.map(d => {
            const pct = d.totalSec > 0 ? Math.max(10, Math.round((d.totalSec / maxDaySec) * 100)) : 0;
            return `
              <div class="activity-col" title="${e(d.label)}: ${e(formatStudyTime(d.totalSec))}">
                <div class="activity-bar-wrap">${pct ? `<div class="activity-bar-fill" style="height:${pct}%"></div>` : ''}</div>
                <small>${e(d.label)}</small>
              </div>
            `;
          }).join('')}
        </div>
      </section>
      <div class="more-menu">
        <button class="more-item" data-view="concepts"><span class="more-item-icon">${I('review')}</span><strong>Conceitos${knownCount ? ` (${knownCount})` : ''}</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
        <button class="more-item" data-view="highlights"><span class="more-item-icon">${I('highlighter')}</span><strong>Grifos${hlCount ? ` (${hlCount})` : ''}</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
        <button class="more-item" data-view="bookmarks"><span class="more-item-icon">${I('bookmark')}</span><strong>Marcadores</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
        <button class="more-item" data-view="history"><span class="more-item-icon">${I('history')}</span><strong>Histórico</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
        <button class="more-item" data-view="settings"><span class="more-item-icon">${I('settings')}</span><strong>Ajustes</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
      </div>
    </div>
  `;
}

function renderSettings() {
  const connected = gistSync.isConfigured();
  const lastSync = gistSync.lastSyncAt ? new Date(gistSync.lastSyncAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';

  content.innerHTML = heading('Ajustes') + `
    <section class="settings-card">
      <h2>Sincronização</h2>
      <span class="sync-pill ${connected ? '' : 'offline'}">${connected ? `Conectado${lastSync ? ` · ${lastSync}` : ''}` : 'Local'}</span>
      <form id="gist-sync-form">
        <label class="field">ID do Gist
          <input name="gistId" value="${e(gistSync.config.gistId || '')}" placeholder="ID do Gist privado" autocomplete="off" spellcheck="false">
        </label>
        <label class="field">Token GitHub
          <input name="token" type="password" value="${e(gistSync.config.token || '')}" placeholder="github_pat_..." autocomplete="off" spellcheck="false">
        </label>
        ${gistSync.lastError ? `<p class="error">${e(gistSync.lastError)}</p>` : ''}
        <div class="form-row">
          <button type="submit" class="button">${I('cloud')} Salvar</button>
          <button type="button" class="button outline" data-act="sync-now" ${connected ? '' : 'disabled'}>${I('refresh')} Sincronizar</button>
          ${connected ? `<button type="button" class="button outline" data-act="copy-pair">${I('copy')} Link pareamento</button>` : ''}
          ${connected ? `<button type="button" class="text-button danger" data-act="clear-token">Sair</button>` : ''}
        </div>
      </form>
    </section>
    <section class="settings-card">
      <h2>Player</h2>
      <label class="setting-line">Velocidade
        <select data-setting="speed">${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2].map(n => `<option value="${n}" ${settings.speed === n ? 'selected' : ''}>${n}×</option>`).join('')}</select>
      </label>
      <label class="setting-line">Retorno automático
        <input type="checkbox" data-setting="smartRewind" ${settings.smartRewind !== false ? 'checked' : ''}>
      </label>
      <label class="setting-line">Segundos
        <input type="number" min="0" max="60" data-setting="rewindSeconds" value="${settings.rewindSeconds ?? 10}">
      </label>
      <label class="setting-line">Tela ativa
        <input type="checkbox" data-setting="wakeLock" ${settings.wakeLock ? 'checked' : ''}>
      </label>
    </section>
    <section class="settings-card">
      <h2>Aplicativo</h2>
      <label class="setting-line">Modo escuro
        <input type="checkbox" role="switch" data-setting="darkMode" ${settings.darkMode ? 'checked' : ''}>
      </label>
      <label class="setting-line">Vibração tátil
        <input type="checkbox" role="switch" data-setting="haptics" ${settings.haptics !== false ? 'checked' : ''}>
      </label>
      <label class="setting-line">Sons da interface
        <input type="checkbox" role="switch" data-setting="uiSounds" ${settings.uiSounds !== false ? 'checked' : ''}>
      </label>
      <div class="app-settings-actions">
        <button class="button secondary" data-act="refresh-catalog">${I('refresh')} Atualizar</button>
        <button class="button outline" data-act="check-update">Versão</button>
        <button class="button outline" data-act="export">Exportar</button>
        <button class="button outline" data-act="import">Restaurar</button>
        <input type="file" id="backup-file" class="backup-file" accept="application/json,.json">
      </div>
      <div style="margin-top:8px">
        <button class="text-button danger" data-act="clear-history">Limpar histórico</button>
      </div>
    </section>
  `;
}

function updateSidebarSyncUI() {
  const btn = $('#sidebar-sync-btn');
  const lbl = $('#sidebar-sync-label');
  const st = gistSync.getStatus();
  if (btn && lbl) {
    btn.classList.toggle('is-ok', st.status === 'idle');
    btn.classList.toggle('is-syncing', st.status === 'syncing');
    btn.classList.toggle('is-pending', st.status === 'pending' || st.status === 'offline');
    btn.classList.toggle('is-error', st.status === 'error');
    if (st.status === 'local') {
      lbl.textContent = 'Modo local';
      btn.title = 'Configurar sincronização em Ajustes';
    } else if (st.status === 'syncing') {
      lbl.textContent = 'Sincronizando...';
      btn.title = 'Atualizando nuvem';
    } else if (st.status === 'offline') {
      lbl.textContent = st.dirty ? 'Pendente offline' : 'Offline';
      btn.title = st.lastError || 'Sincronizará ao reconectar';
    } else if (st.status === 'error') {
      lbl.textContent = 'Erro de sync';
      btn.title = st.lastError || 'Erro de sincronização';
    } else if (st.status === 'pending') {
      lbl.textContent = 'Sincronizando...';
      btn.title = 'Alterações pendentes';
    } else {
      const t = st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
      lbl.textContent = t ? `Nuvem ativa · ${t}` : 'Nuvem ativa';
      btn.title = 'Clique para sincronizar agora';
    }
  }
  if (view === 'settings') {
    const pill = content.querySelector('.sync-pill');
    if (pill) {
      const t = st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
      pill.classList.toggle('offline', st.status === 'local' || st.status === 'offline' || st.status === 'error');
      pill.textContent = st.status === 'local'
        ? 'Local'
        : st.status === 'syncing'
          ? 'Sincronizando...'
          : st.status === 'offline'
            ? (st.dirty ? 'Pendente offline' : 'Offline')
            : st.status === 'error'
              ? 'Erro'
              : `Conectado${t ? ` · ${t}` : ''}`;
    }
  }
}

function syncSearchBar() {
  const searchable = ['library', 'downloads', 'concepts', 'highlights', 'bookmarks'].includes(view);
  if (!searchable) searchOpen = false;
  $('#topbar-main').hidden = searchOpen;
  $('#search-wrap').hidden = !searchOpen;
  $('#search-open').hidden = !searchable;
  const topbar = $('.topbar');
  if (topbar) topbar.classList.toggle('is-empty', !searchable && navigator.onLine);
}

function render() {
  const title = labels[view] || 'Biblioteca';
  document.title = `${title} · Leitura`;
  syncSearchBar();
  updateSidebarSyncUI();

  document.querySelectorAll('.bottom-tabs [data-view]:not(.sidebar-brand)').forEach(el => {
    const tab = ['concepts', 'highlights', 'bookmarks', 'history', 'settings'].includes(view) ? 'profile' : view;
    const active = el.dataset.view === tab;
    el.classList.toggle('active', active);
    el.setAttribute('aria-current', active ? 'page' : 'false');
  });

  if (view === 'library') renderShelf();
  else if (view === 'review') void renderReviewPage();
  else if (view === 'downloads') renderDownloads().catch(err => toast(err.message, true));
  else if (view === 'profile') renderProfile();
  else if (view === 'concepts') renderConcepts();
  else if (view === 'highlights') renderHighlights();
  else if (view === 'bookmarks') renderBookmarks();
  else if (view === 'history') renderHistory().catch(err => toast(err.message, true));
  else if (view === 'settings') renderSettings();
}

function navigate(target) {
  haptics.tap();
  soundscape.tap();
  const prevView = view;
  const hadOverlay = reader.isOpen || modal.open || ['modal', 'reader'].includes(history.state?.layer);
  if (reader.isOpen) { telemetry.onReaderClose(); reader.close(); }
  if (modal.open) { modalReturn = null; modal.close(); }
  view = labels[target] ? target : 'library';
  if (view !== prevView) {
    content.classList.remove('is-entering');
    void content.offsetWidth;
    content.classList.add('is-entering');
  }
  if (view === 'review') {
    reviewState.filterBookId = null;
    reviewState.filterChapterCode = null;
    reviewState.index = 0;
    reviewState.revealed = false;
    reviewState.picked = null;
  }
  filter = 'all';
  query = '';
  searchOpen = false;
  $('#search').value = '';
  if (hadOverlay) history.replaceState(null, '', `#${view}`);
  else if (location.hash !== `#${view}`) location.hash = view;
  render();
  window.scrollTo(0, 0);
}

function showModal(title, html, className = '', { pushHistory = true, returnTo = null } = {}) {
  modalVersion++;
  resetBookSheet();
  modalReturn = returnTo;
  modal.className = `modal ${className}`;
  modal.setAttribute('aria-label', title || 'Detalhes');
  const handle = className === 'book-modal' ? '<button type="button" class="modal-handle" data-act="close" aria-label="Fechar"></button>' : '';
  const header = className === 'player-modal'
    ? ''
    : `<div class="modal-header">${title ? `<h2>${title}</h2>` : '<span></span>'}<button class="icon-button" data-act="close" aria-label="Fechar">${I('close')}</button></div>`;
  $('#modal-content').innerHTML = `<div class="modal-content">${handle}${header}${html}</div>`;
  if (!modal.open) {
    modal.showModal();
    if (pushHistory) {
      if (history.state?.layer === 'modal') history.replaceState({ layer: 'modal' }, '');
      else history.pushState({ layer: 'modal' }, '');
    }
  }
}

function closeModalClean({ fromPopState = false } = {}) {
  if (!modal.open) return;
  const ret = modalReturn;
  modalReturn = null;
  if (ret === 'now-playing') {
    if (fromPopState) history.pushState({ layer: 'modal' }, '');
    showNowPlaying({ pushHistory: false });
    return;
  }
  modal.close();
  if (!fromPopState && history.state?.layer === 'modal') {
    ignoreNextPop = true;
    history.back();
  }
}

async function openReaderView(bookId, chapterCode, { pushHistory = true, blockIndex = null } = {}) {
  const book = books.find(b => b.id === bookId);
  if (!book) throw new Error('Livro não encontrado.');
  const replacingOverlay = modal.open || ['modal', 'reader'].includes(history.state?.layer);
  if (modal.open) { modalReturn = null; modal.close(); }
  await reader.open(book, chapterCode, { blockIndex });
  soundscape.pageTurn();
  telemetry.onReaderOpen();
  reader.refreshAudioIndicator(player.playing && player.book?.id === book.id);
  if (pushHistory) {
    if (replacingOverlay) history.replaceState({ layer: 'reader', bookId, chapterCode }, '');
    else history.pushState({ layer: 'reader', bookId, chapterCode }, '');
  }
}

async function playBook(id, options) {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  if (!book.tracks?.length) throw new Error('Nenhum áudio disponível ainda.');
  const saved = progress.get(id);
  const targetIndex = options?.index ?? (saved?.trackIndex || 0);
  const track = book.tracks[Math.min(targetIndex, book.tracks.length - 1)];
  if (track && await downloads.hasTrack(book.id, track.id)) await workerReady;
  await player.open(book, options);
  updatePlayer();
  if (modal.open && !modal.classList.contains('player-modal')) closeModalClean();
}

async function showDetail(id, tab = 'chapters') {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  detailBook = id;
  const p = progress.get(id);
  const d = downloadRecords.get(id);
  const missing = hasMissingDownloadTracks(book, d);
  const stats = bookCompletionStats(book);
  const doneSet = gistSync.completedChapters(id);
  const readCh = defaultReadChapterForBook(book);

  let tabBody = '';
  if (tab === 'chapters') {
    const trackIndexByCode = new Map(book.tracks.map((t, i) => [t.chapterCode, i]));
    let lastPart = '';
    const partsHtml = [];

    for (const ch of (book.chapters || [])) {
      if (ch.part && ch.part !== lastPart) {
        lastPart = ch.part;
        partsHtml.push(`<p class="chapter-part-label">${e(ch.part)}</p>`);
      }
      const tIdx = trackIndexByCode.get(ch.code);
      const isReady = tIdx != null;
      const isDone = doneSet.has(ch.code);
      const isPlaying = isReady && player.book?.id === id && player.index === tIdx;
      const numLabel = ch.code === 'prologo' ? 'PR' : ch.code === 'epilogo' ? 'EP' : String(ch.number).padStart(2, '0');
      const metaText = [
        isReady && ch.duration ? clock(ch.duration) : '',
        ch.readingMinutes ? `${ch.readingMinutes} min leitura` : '',
      ].filter(Boolean).join(' · ');

      if (!isReady) {
        partsHtml.push(`
          <div class="chapter-row-wrap">
            <button class="chapter-item is-pending ${isDone ? 'is-done' : ''}" ${ch.textUrl ? `data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(ch.code)}"` : 'disabled'}>
              <span class="chapter-num">${isDone ? I('check') : numLabel}</span>
              <span class="chapter-text"><strong>${e(ch.title)}</strong>${metaText ? `<small>${e(metaText)}</small>` : ''}</span>
            </button>
            <div class="chapter-actions">
              ${ch.textUrl ? `<button class="icon-button" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Ler ${e(ch.title)}">${I('book-open')}</button>` : '<span class="chapter-pill">Na fila</span>'}
            </div>
          </div>
        `);
      } else {
        partsHtml.push(`
          <div class="chapter-row-wrap">
            <button class="chapter-item ${isPlaying ? 'active' : ''} ${isDone ? 'is-done' : ''}" data-act="play-chapter" data-id="${e(id)}" data-index="${tIdx}" data-position="0">
              <span class="chapter-num">${isDone ? I('check') : numLabel}</span>
              <span class="chapter-text"><strong>${e(ch.title)}</strong>${metaText ? `<small>${e(metaText)}</small>` : ''}</span>
            </button>
            <div class="chapter-actions">
              ${ch.textUrl ? `<button class="icon-button" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Ler ${e(ch.title)}">${I('book-open')}</button>` : ''}
              ${ch.cardsUrl ? `<button class="icon-button" data-act="open-chapter-review" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Revisar ${e(ch.title)}">${I('review')}</button>` : ''}
            </div>
          </div>
        `);
      }
    }
    tabBody = `<div class="chapter-list">${partsHtml.join('')}</div>`;
  } else {
    const bookMarks = bookmarks.filter(b => b.bookId === id);
    tabBody = bookMarks.length ? bookMarks.map(bookmarkRow).join('') : '<p class="loading">Sem marcadores neste livro.</p>';
  }

  const dlAction = d?.status === 'complete' && !missing ? 'remove-download' : 'download';
  const dlLabel = d?.status === 'complete' && !missing ? 'Remover offline' : d?.status === 'paused' ? 'Retomar download' : missing ? 'Baixar novos capítulos' : 'Baixar offline';
  const dlActive = d?.status === 'complete' && !missing;

  showModal('', `
    <div class="detail-hero">
      ${image(book)}
      <div>
        <h3>${e(book.title)}</h3>
        <p>${e(book.author)}${book.year ? ` · ${book.year}` : ''}</p>
        <p>${stats.readyChapters}/${stats.totalChapters} áudios · ${stats.doneCount} concluídos</p>
      </div>
    </div>
    <div class="detail-actions">
      <button class="button" data-act="play-book" data-id="${e(id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>
      ${readCh ? `<button class="button secondary" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(readCh.code)}">${I('book-open')} Ler</button>` : '<span></span>'}
      <button class="icon-button ${dlActive ? 'is-accent' : ''}" data-act="${dlAction}" data-id="${e(id)}" aria-label="${e(dlLabel)}" title="${e(dlLabel)}">${I('download')}</button>
    </div>
    ${book.summary ? `<p class="detail-summary" data-act="toggle-summary">${e(book.summary)}</p>` : ''}
    ${book.genres?.length ? `<div class="chips">${book.genres.map(g => `<span class="chip">${e(g)}</span>`).join('')}</div>` : ''}
    <div class="detail-tabs">
      <button class="${tab === 'chapters' ? 'active' : ''}" data-act="detail-tab" data-value="chapters">Capítulos</button>
      <button class="${tab === 'bookmarks' ? 'active' : ''}" data-act="detail-tab" data-value="bookmarks">Marcadores</button>
    </div>
    ${tabBody}
  `, 'book-modal');
  modal.setAttribute('aria-label', book.title);
}

function showNowPlaying({ pushHistory = true } = {}) {
  if (!player.book) { toast('Escolha um livro.'); return; }
  const b = player.book;
  const chapter = playbackChapter(b, player.index, player.position);
  const track = player.track;
  const hasText = Boolean((b.chapters || []).some(c => c.code === track?.chapterCode && c.textUrl));

  showModal('Reproduzindo', `
    <div class="player-top">
      <button class="icon-button" data-act="close" aria-label="Recolher">${I('chevron-down')}</button>
      <span class="player-status" id="now-offline"></span>
      <button class="icon-button" data-act="detail" data-id="${e(b.id)}" aria-label="Capítulos">${I('list')}</button>
    </div>
    <div class="now-artwork">${image(b, 'now-cover')}</div>
    <div class="now-text">
      <h3 id="now-chapter">${e(chapter.title || b.title)}</h3>
      <p id="now-author">${e(b.title)} · ${e(b.author)}</p>
    </div>
    <div class="now-controls">
      <div class="scrubber">
        <input type="range" id="now-seek" min="0" max="${chapter.duration}" value="${chapter.elapsed}" step=".1" aria-label="Posição">
        <div class="scrubber-times">
          <span id="now-time">0:00</span>
          <span id="now-duration">${clock(chapter.duration)}</span>
        </div>
      </div>
      <div class="transport">
        <button class="icon-button" data-act="prev-chapter" aria-label="Capítulo anterior">${I('previous')}</button>
        <button class="icon-button" data-act="back" aria-label="Voltar 15 segundos">${I('back')}</button>
        <button class="play-button" data-act="toggle" id="now-play" aria-label="Reproduzir">${I('play')}</button>
        <button class="icon-button" data-act="forward" aria-label="Avançar 30 segundos">${I('forward')}</button>
        <button class="icon-button" data-act="next-chapter" aria-label="Próximo capítulo">${I('next')}</button>
      </div>
      <div class="now-dock">
        <button data-act="speed">${I('volume')}<span id="now-speed">${player.speed}×</span></button>
        <button data-act="open-current-reader" ${hasText ? '' : 'disabled'}>${I('book-open')}<span>Ler</span></button>
        <button data-act="open-current-review">${I('review')}<span>Revisão</span></button>
        <button data-act="add-bookmark">${I('bookmark')}<span>Marcar</span></button>
      </div>
    </div>
  `, 'player-modal', { pushHistory });
  updatePlayer();
}

function updatePlayer() {
  if (!player.book) {
    $('#mini-player').hidden = true;
    document.body.classList.remove('has-mini-player');
    reader.refreshAudioIndicator(false);
    return;
  }
  const b = player.book;
  const chapter = playbackChapter(b, player.index, player.pendingSeek ?? player.position);
  $('#mini-player').hidden = false;
  document.body.classList.add('has-mini-player');
  reader.refreshAudioIndicator(player.playing);

  $('#mini-title').textContent = chapter.title || b.title;
  $('#mini-author').textContent = b.title;
  if ($('#mini-cover').dataset.book !== b.id) {
    $('#mini-cover').src = cover(b);
    $('#mini-cover').dataset.book = b.id;
  }

  const pct = chapter.duration > 0 ? Math.min(100, Math.max(0, (chapter.elapsed / chapter.duration) * 100)) : 0;
  $('#mini-progress-bar').style.width = `${pct}%`;

  const miniPlay = $('#mini-play');
  if (miniPlay) {
    miniPlay.innerHTML = I(player.playing ? 'pause' : 'play');
    miniPlay.setAttribute('aria-label', player.playing ? 'Pausar' : 'Reproduzir');
  }

  const seek = $('#now-seek');
  if (seek) {
    const dragging = activeSeeks.has(seek);
    if (!dragging) {
      seek.max = chapter.duration;
      seek.value = chapter.elapsed;
      seek.dataset.chapterStart = chapter.absolute;
      seek.dataset.bookId = b.id;
    }
    const displayVal = dragging ? Number(seek.value) : chapter.elapsed;
    const displayMax = Number(seek.max) || chapter.duration || 1;
    seek.style.setProperty('--seek-pct', `${Math.min(100, Math.max(0, (displayVal / displayMax) * 100))}%`);
    $('#now-time').textContent = clock(displayVal);
    $('#now-duration').textContent = clock(displayMax);
    const nowPlay = $('#now-play');
    if (nowPlay) {
      nowPlay.innerHTML = I(player.playing ? 'pause' : 'play');
      nowPlay.setAttribute('aria-label', player.playing ? 'Pausar' : 'Reproduzir');
    }
    $('#now-chapter').textContent = chapter.title || player.track?.title || b.title;
    $('#now-speed').textContent = `${player.speed}×`;
    $('#now-offline').textContent = player.local ? 'Offline' : '';
  }
}

async function seekChapter(el, seconds) {
  if (!player.book || el.dataset.bookId !== player.book.id) return;
  const offset = Math.max(0, Math.min(Number(seconds) || 0, Math.max(0, Number(el.max) - 0.05)));
  await player.seek(Number(el.dataset.chapterStart) + offset);
}

function showSpeed() {
  if (!player.book) return toast('Inicie um capítulo.');
  const fromPlayer = (modal.open && modal.classList.contains('player-modal')) || modalReturn === 'now-playing';
  showModal('Velocidade', `
    <div class="speed-options">
      ${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5].map(n => `<button class="${player.speed === n ? 'active' : ''}" data-act="set-speed" data-value="${n}">${n}×</button>`).join('')}
    </div>
    <label class="sound-control">Volume<input type="range" id="volume" min="0" max="1" step=".05" value="${settings.volume ?? 1}"></label>
    <div class="modal-actions"><button class="button" data-act="close">Fechar</button></div>
  `, '', { pushHistory: !fromPlayer, returnTo: fromPlayer ? 'now-playing' : null });
}

function bookmarkEditor(bookmark) {
  if (!bookmark && !player.book) return toast('Inicie um capítulo.');
  const fromPlayer = modal.open && modal.classList.contains('player-modal');
  const b = bookmark || {
    id: crypto.randomUUID(),
    bookId: player.book.id,
    title: `${player.book.title} · ${player.track?.shortTitle || ''}`,
    trackIndex: player.index,
    position: player.position,
    absolute: player.elapsed,
    createdAt: Date.now(),
    note: '',
  };
  showModal('Marcador', `
    <p style="margin:0 0 12px;color:var(--muted);font-size:13px">${e(b.title)} · ${clock(b.absolute)}</p>
    <form id="bookmark-form">
      <input name="bookmark" type="hidden" value="${e(JSON.stringify(b))}">
      <label class="field">Nota<textarea name="note" maxlength="5000" placeholder="Anotação sobre este trecho">${e(b.note)}</textarea></label>
      <div class="modal-actions"><button type="submit" class="button">${I('bookmark')} Salvar</button></div>
    </form>
  `, '', { pushHistory: !fromPlayer, returnTo: fromPlayer ? 'now-playing' : null });
}

async function downloadBook(id) {
  await workerReady;
  if (!navigator.serviceWorker?.controller) throw new Error('Modo offline iniciando. Recarregue uma vez.');
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  await downloads.requestPersistence();
  try {
    await downloads.download(book);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    throw err;
  }
  toast(`Baixando ${book.title} (áudio, texto e cartões).`);
  if (modal.open) closeModalClean();
}

async function saveSettings({ sync = true } = {}) {
  settings.id = 'preferences';
  await db.put('settings', settings);
  Object.assign(player.settings, settings);
  haptics.setEnabled(settings.haptics !== false);
  soundscape.setEnabled(settings.uiSounds !== false);
  window.FolioTheme?.apply(settings.darkMode === true);
  if (sync) gistSync.savePreferences(settings);
}

async function exportBackup() {
  await player.persist();
  const data = {
    format: 'leitura-backup',
    version: 3,
    exportedAt: new Date().toISOString(),
    progress: await db.all('progress'),
    bookmarks: await db.all('bookmarks'),
    history: await db.all('history'),
    studyState: gistSync.state,
    settings,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `leitura-backup-${todayKey()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function restoreBackup(file) {
  if (!file || file.size > 10 * 1024 * 1024) throw new Error('Arquivo inválido.');
  const data = JSON.parse(await file.text());
  for (const store of ['progress', 'bookmarks', 'history']) {
    if (Array.isArray(data[store])) {
      for (const row of data[store]) {
        if (typeof row.id === 'string') await db.put(store, row);
      }
    }
  }
  if (data.studyState) {
    gistSync._mergeRemote(data.studyState);
    gistSync._markDirty();
    gistSync.scheduleSync(500);
  }
  if (data.settings) {
    Object.assign(settings, data.settings);
    await saveSettings();
  }
  await reloadState();
  render();
  toast('Backup restaurado.');
}

let wakeLock;
async function updateWakeLock() {
  if (settings.wakeLock && player.playing && !document.hidden && navigator.wakeLock && !wakeLock) {
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch {}
  } else if ((!player.playing || !settings.wakeLock) && wakeLock) {
    await wakeLock.release();
    wakeLock = null;
  }
}

async function prepareWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!userRequestedUpdate || reloading) return;
      reloading = true;
      telemetry.flush();
      reader.flushBeforeSwitch();
      player.persist().finally(() => location.reload());
    });
    workerRegistration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    workerRegistration.update().catch(() => {});
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        const ready = () => { clearTimeout(timeout); navigator.serviceWorker.removeEventListener('controllerchange', ready); resolve(); };
        const timeout = setTimeout(ready, 8000);
        navigator.serviceWorker.addEventListener('controllerchange', ready, { once: true });
      });
    }
    if (workerRegistration.waiting) {
      if (!reader.isOpen && !player.playing) {
        userRequestedUpdate = true;
        workerRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
      } else {
        offerUpdate();
      }
    }
    workerRegistration.addEventListener('updatefound', () => {
      const worker = workerRegistration.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate();
      });
    });
  } catch {}
}

function offerUpdate() {
  toast('Nova versão disponível.', false, {
    label: 'Atualizar',
    run: async () => {
      userRequestedUpdate = true;
      telemetry.flush();
      reader.flushBeforeSwitch();
      await player.persist();
      workerRegistration?.waiting?.postMessage({ type: 'SKIP_WAITING' });
    },
  });
}

async function applyRemotePositions() {
  for (const b of books) {
    const remotePos = gistSync.state.positions?.[b.id];
    if (!remotePos) continue;
    const local = progress.get(b.id);
    const rTime = Date.parse(remotePos.updatedAt || '') || 0;
    if (!local || rTime > (local.updatedAt || 0)) {
      let idx = remotePos.chapterCode
        ? b.tracks.findIndex(t => t.chapterCode === remotePos.chapterCode)
        : -1;
      if (idx < 0) idx = Math.min(remotePos.trackIndex || 0, Math.max(0, b.tracks.length - 1));
      const elapsed = b.tracks.slice(0, idx).reduce((s, t) => s + (t.duration || 0), 0) + (remotePos.position || 0);
      const p = { id: b.id, trackIndex: idx, position: remotePos.position || 0, elapsed, duration: sumDuration(b), completed: false, updatedAt: rTime };
      await db.put('progress', p);
      progress.set(b.id, p);
      // Sync paused player so pressing Play resumes at the newer remote position
      if (player.book?.id === b.id && !player.playing && !player.switching) {
        player.index = idx;
        player.pendingSeek = remotePos.position || 0;
        updatePlayer();
      }
    }
  }
  // Sync remote bookmarks into IndexedDB
  const remoteBms = Object.values(gistSync.state.bookmarks || {});
  if (remoteBms.length) {
    for (const bm of remoteBms) {
      if (!bm?.id) continue;
      if (bm.deleted) await db.delete('bookmarks', bm.id).catch(() => {});
      else await db.put('bookmarks', bm).catch(() => {});
    }
    bookmarks = await db.all('bookmarks');
  }
  if (reader.isOpen) reader.refreshAllBlocks();
  updateSidebarSyncUI();
}

async function applyRemoteHistory() {
  const remoteList = gistSync.listHistory();
  const clrTs = Date.parse(gistSync.state.historyClearedAt || '') || 0;
  const localAll = await db.all('history');
  for (const h of localAll) {
    const ts = Number(h.updatedAt) || Number(h.startedAt) || 0;
    if (clrTs && ts <= clrTs) await db.delete('history', h.id).catch(() => {});
  }
  for (const h of remoteList) {
    await db.put('history', h).catch(() => {});
  }
  historyList = await db.all('history');
}

async function applyRemotePreferences() {
  const prefs = gistSync.getPreferences();
  if (!prefs.updatedAt || !Object.keys(prefs.values || {}).length) return;
  let changed = false;
  for (const k of SYNCED_PREF_KEYS) {
    if (prefs.values[k] !== undefined && settings[k] !== prefs.values[k]) {
      settings[k] = prefs.values[k];
      changed = true;
    }
  }
  if (!changed) return;
  await saveSettings({ sync: false });
  if (player.audio && !player.switching && Number(settings.speed)) {
    player.setSpeed(settings.speed);
  }
  if (reader.isOpen) {
    reader.applyAppearance();
    if (reader.aaOpen) reader.refreshAppearancePopover();
  }
}

async function handleSyncChange({ changedKeys = [] } = {}) {
  const keys = new Set(changedKeys);
  if (keys.has('positions') || keys.has('bookmarks')) await applyRemotePositions();
  if (keys.has('history')) await applyRemoteHistory();
  if (keys.has('preferences')) await applyRemotePreferences();

  if (reader.isOpen) {
    const selecting = Boolean(reader.pendingSelection || !window.getSelection?.()?.isCollapsed);
    if (keys.has('highlights') || keys.has('concepts')) {
      if (selecting) reader.pendingSyncRefresh = true;
      else reader.refreshAllBlocks();
    }
    if (keys.has('books')) reader.refreshDoneButton();
    return;
  }

  if (isUserTyping() || activeSeeks.size > 0) return;
  if (modal.open) {
    if (modal.classList.contains('player-modal')) updatePlayer();
    return;
  }

  if (view === 'review' && (keys.has('fsrs') || keys.has('highlights') || keys.has('concepts') || keys.has('stats'))) {
    const cards = assembleReviewCards();
    const fsrsMap = gistSync.getFsrsMap();
    const dueCards = cards.filter(c => isCardDue(fsrsMap[c.id]));
    const activePool = reviewState.mode === 'due' ? dueCards : cards;
    const patchCounts = () => {
      const hc = content.querySelector('.heading-count');
      if (hc) hc.textContent = dueCards.length ? `${dueCards.length}` : '';
      const dBtn = content.querySelector('[data-act="review-mode"][data-value="due"]');
      const aBtn = content.querySelector('[data-act="review-mode"][data-value="all"]');
      if (dBtn) dBtn.textContent = `Hoje ${dueCards.length}`;
      if (aBtn) aBtn.textContent = `Todos ${cards.length}`;
    };
    if (reviewState.revealed || reviewState.picked !== null) {
      patchCounts();
    } else if (activePool[reviewState.index]?.id === reviewState.activeCardId) {
      patchCounts();
    } else {
      drawReviewView();
    }
    return;
  }

  if (view === 'library' && (keys.has('books') || keys.has('positions'))) {
    const y = window.scrollY;
    renderShelf();
    window.scrollTo(0, y);
  } else if (view === 'profile' && (keys.has('stats') || keys.has('highlights') || keys.has('concepts'))) {
    renderProfile();
  } else if (view === 'concepts' && keys.has('concepts')) {
    renderConcepts();
  } else if (view === 'highlights' && keys.has('highlights')) {
    renderHighlights();
  } else if (view === 'bookmarks' && keys.has('bookmarks')) {
    renderBookmarks();
  } else if (view === 'history' && keys.has('history')) {
    void renderHistory();
  }
}

gistSync.addEventListener('status', () => updateSidebarSyncUI());
gistSync.addEventListener('syncchange', ev => { void handleSyncChange(ev.detail); });

function isUserTyping() {
  const active = document.activeElement;
  if (!active) return false;
  if (active.isContentEditable) return true;
  if (active.matches('textarea, select')) return true;
  if (active.matches('input') && active.type !== 'range' && active.type !== 'checkbox' && active.type !== 'radio') return true;
  return false;
}

function networkState({ sync = true } = {}) {
  $('#network-label').hidden = navigator.onLine;
  syncSearchBar();
  if (sync && navigator.onLine && gistSync.isConfigured()) {
    void gistSync.sync().then(async ok => {
      updateSidebarSyncUI();
      if (!ok) return;
      await applyRemotePositions();
      if (!isUserTyping()) render();
    });
  }
}

async function syncFromCatalog({ quiet = false, fresh = false } = {}) {
  const refreshOnFresh = () => { if (!fresh) void syncFromCatalog({ quiet: true, fresh: true }).catch(() => {}); };
  const [conceptsData, catalog] = await Promise.all([
    fetchConceptsCatalog({ forceNetwork: fresh, onFresh: refreshOnFresh }).catch(() => null),
    fetchLibraryCatalog({ forceNetwork: fresh, onFresh: refreshOnFresh }),
  ]);
  if (conceptsData?.concepts) {
    conceptMap = new Map(conceptsData.concepts.map(c => [c.id, c]));
  }
  if (conceptsData?.maps) {
    mapCatalog = new Map(Object.entries(conceptsData.maps));
  }
  gistSync.applyDefaults({ gistId: catalog.gistId, gistFile: catalog.gistFile });
  const incoming = catalogToFolioBooks(catalog);
  for (const b of incoming) await db.put('books', b);
  books = incoming;
  if (player.book) {
    const refreshed = books.find(b => b.id === player.book.id);
    if (refreshed) player.book = refreshed;
  }
  if (gistSync.isConfigured() && navigator.onLine) {
    const ok = await gistSync.sync();
    if (ok) await applyRemotePositions();
  }
  if (!quiet) toast('Catálogo atualizado.');
  render();
}

// Reader actions
$('#reader').addEventListener('click', async event => {
  const btn = event.target.closest('[data-reader-act]');
  if (!btn) return;
  const act = btn.dataset.readerAct;
  try {
    if (act === 'back') {
      closeReaderView({ popHistory: true });
      render();
    } else if (act === 'appearance') {
      haptics.tap();
      soundscape.tap();
      if (reader._isDesktopMode()) reader.toggleAppearancePopover();
      else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: true });
    } else if (act === 'fullscreen') {
      haptics.tap();
      soundscape.tap();
      await reader.toggleFullscreen();
    } else if (act === 'audio') {
      const b = reader.book;
      const ch = reader.chapter;
      const idx = b?.tracks?.findIndex(t => t.chapterCode === ch?.code);
      if (idx >= 0) {
        if (player.book?.id === b.id && player.index === idx) await player.toggle();
        else await playBook(b.id, { index: idx, position: 0 });
        reader.refreshAudioIndicator(player.playing);
      }
    } else if (act === 'visual-summary') {
      const ch = reader.chapter;
      if (ch?.visualSummary?.length) showVisualSummaryModal(ch.visualSummary, 0, ch.title);
    } else if (act === 'review') {
      openReviewFor(reader.book.id, reader.chapter.code);
    } else if (act === 'chapters') {
      haptics.tap();
      soundscape.tap();
      if (reader._isDesktopMode()) {
        reader.toggleChaptersDrawer();
      } else {
        const bId = reader.book.id;
        closeReaderView();
        if (history.state?.layer === 'reader') history.replaceState({ layer: 'modal' }, '');
        await showDetail(bId, 'chapters');
      }
    } else if (act === 'jump-chapter') {
      const code = btn.dataset.chapter;
      if (!code || code === reader.chapter?.code) {
        reader.closeOverlays();
        return;
      }
      haptics.tap();
      reader.closeOverlays();
      reader.flushBeforeSwitch();
      telemetry.onReaderClose();
      await openReaderView(reader.book.id, code, { pushHistory: false });
    } else if (act === 'close-overlays') {
      reader.closeOverlays();
    } else if (act === 'done') {
      const done = !gistSync.isChapterCompleted(reader.book.id, reader.chapter.code);
      gistSync.setChapterCompleted(reader.book.id, reader.chapter.code, done);
      if (done) { reader.markAllChapterConceptsPassed(); haptics.success(); soundscape.chapterDone(); } else { haptics.tap(); soundscape.tap(); }
      reader.refreshDoneButton();
      toast(done ? 'Capítulo concluído.' : 'Marcado como pendente.');
    } else if (act === 'next') {
      haptics.tap();
      reader.flushBeforeSwitch();
      telemetry.onReaderClose();
      await openReaderView(reader.book.id, btn.dataset.chapter, { pushHistory: false });
    } else if (act === 'hl-define') {
      haptics.tap();
      soundscape.conceptOpen();
      const word = reader.pendingSelection?.quote;
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      reader._hideSelectionBar();
      if (word) void showDictionarySheet(word);
    } else if (act === 'hl-save') {
      const saved = reader.savePendingHighlight({ isCard: false });
      if (saved) { haptics.select(); soundscape.highlight(); toast('Grifo salvo.'); }
    } else if (act === 'hl-card') {
      const saved = reader.savePendingHighlight({ isCard: true });
      if (saved) { haptics.success(); soundscape.highlight(); toast('Card criado na revisão.'); }
    }
  } catch (err) {
    toast(err.message || 'Erro no leitor.', true);
  }
});

// Global click handler
document.addEventListener('click', async event => {
  const target = event.target.closest('[data-act],[data-view]');
  if (!target) return;
  if (target.dataset.view) { navigate(target.dataset.view); return; }
  const { act, id, value, index, position, bookId, chapter, block, cardId } = target.dataset;

  try {
    switch (act) {
      case 'open-search': searchOpen = true; syncSearchBar(); $('#search').focus(); break;
      case 'close-search': searchOpen = false; query = ''; $('#search').value = ''; syncSearchBar(); render(); break;
      case 'close': closeModalClean(); break;
      case 'toggle-summary': target.classList.toggle('expanded'); break;
      case 'play-book': target.disabled = true; await playBook(id); break;
      case 'play-chapter': await playBook(id, { index: Number(index), position: Number(position) }); break;
      case 'detail': await showDetail(id); break;
      case 'detail-tab': haptics.tap(); soundscape.tap(); await showDetail(detailBook, value); break;
      case 'open-reader': await openReaderView(bookId, chapter); break;
      case 'open-reader-block': await openReaderView(bookId, chapter, { blockIndex: Number(block) }); break;
      case 'open-current-reader': {
        const b = player.book || latestBook();
        const ch = player.track?.chapterCode || defaultReadChapterForBook(b)?.code;
        if (b && ch) await openReaderView(b.id, ch);
        break;
      }
      case 'reader-font': haptics.tap(); soundscape.tap(); settings.readerFontSize = Number(value); await saveSettings(); reader.applyAppearance(); if (reader.aaOpen) reader.refreshAppearancePopover(); else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: false }); break;
      case 'reader-theme': haptics.tap(); soundscape.tap(); settings.readerTheme = value; await saveSettings(); reader.applyAppearance(); if (reader.aaOpen) reader.refreshAppearancePopover(); else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: false }); break;
      case 'reader-spacing': haptics.tap(); soundscape.tap(); settings.readerLineHeight = Number(value); await saveSettings(); reader.applyAppearance(); if (reader.aaOpen) reader.refreshAppearancePopover(); else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: false }); break;
      case 'reader-width': haptics.tap(); soundscape.tap(); settings.readerWidth = value; await saveSettings(); reader.applyAppearance(); if (reader.aaOpen) reader.refreshAppearancePopover(); break;
      case 'reader-guides': haptics.tap(); soundscape.tap(); settings.readerGuides = value === '1'; await saveSettings(); reader.applyAppearance(); if (reader.aaOpen) reader.refreshAppearancePopover(); else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: false }); break;
      case 'toggle': haptics.tap(); await player.toggle(); break;
      case 'back': haptics.tap(); await player.skip(-15); break;
      case 'forward': haptics.tap(); await player.skip(30); break;
      case 'prev-chapter': await player.chapter(-1); break;
      case 'next-chapter': await player.chapter(1); break;
      case 'now-playing': showNowPlaying(); break;
      case 'speed': showSpeed(); break;
      case 'set-speed': {
        const spd = Number(value);
        player.setSpeed(spd);
        settings.speed = spd;
        await saveSettings();
        showSpeed();
        break;
      }
      case 'zoom-img': {
        const src = target.dataset.src;
        if (src) showVisualSummaryModal([{ src, title: target.dataset.title || 'Imagem', caption: '' }], 0, target.dataset.title || 'Imagem');
        break;
      }
      case 'summary-step': {
        if (!summaryModalState) break;
        haptics.tap();
        updateSummaryModalInPlace(summaryModalState.idx + (Number(value) || 0));
        break;
      }
      case 'summary-goto': {
        if (!summaryModalState) break;
        haptics.tap();
        updateSummaryModalInPlace(Number(index) || 0);
        break;
      }
      case 'summary-zoom': {
        if (!summaryPanzoom) break;
        if (value === 'in') summaryPanzoom.zoomIn({ animate: true });
        else if (value === 'out') summaryPanzoom.zoomOut({ animate: true });
        else summaryPanzoom.reset({ animate: true });
        break;
      }
      case 'sidebar-sync': {
        if (!gistSync.isConfigured()) { navigate('settings'); break; }
        const ok = await gistSync.sync({ forcePush: true });
        if (ok) await applyRemotePositions();
        updateSidebarSyncUI();
        render();
        toast(ok ? 'Sincronizado.' : (gistSync.lastError || 'Falha na sincronização.'), !ok);
        break;
      }
      case 'copy-pair': {
        const url = gistSync.getPairingUrl();
        if (!url) { toast('Nenhum token configurado.', true); break; }
        try {
          await navigator.clipboard.writeText(url);
          toast('Link de pareamento copiado.');
        } catch {
          toast('Não foi possível copiar o link.', true);
        }
        break;
      }
      case 'add-bookmark': bookmarkEditor(); break;
      case 'delete-bookmark': await db.delete('bookmarks', id); gistSync.deleteBookmark(id); bookmarks = bookmarks.filter(b => b.id !== id); render(); if (detailBook && modal.open) showDetail(detailBook, 'bookmarks'); toast('Marcador removido.'); break;
      case 'jump-bookmark': { const b = bookmarks.find(x => x.id === id); if (b) await playBook(b.bookId, { index: b.trackIndex, position: b.position }); break; }
      case 'download': target.disabled = true; await downloadBook(id); break;
      case 'pause-download': await downloads.cancel(id); break;
      case 'remove-download': showModal('Remover offline', `<p>Remover arquivos offline de ${e(books.find(b => b.id === id)?.title || 'este livro')}? Seu progresso permanece salvo.</p><div class="modal-actions"><button class="button outline" data-act="close">Manter</button><button class="button" data-act="confirm-remove" data-id="${e(id)}">Remover</button></div>`); break;
      case 'confirm-remove':
        await downloads.remove(id);
        navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_MEDIA_BLOB' });
        closeModalClean();
        toast('Arquivos offline removidos.');
        break;
      case 'filter': haptics.tap(); soundscape.tap(); filter = value; render(); break;
      case 'persist': toast((await downloads.requestPersistence()) ? 'Cache protegido.' : 'Gerenciado pelo navegador.'); downloadStorageAt = 0; render(); break;
      case 'export': await exportBackup(); toast('Backup exportado.'); break;
      case 'import': $('#backup-file').click(); break;
      case 'check-update': await workerRegistration?.update(); if (workerRegistration?.waiting) offerUpdate(); else toast('Aplicativo atualizado.'); break;
      case 'refresh-catalog': await syncFromCatalog(); break;
      case 'sync-now': {
        const ok = await gistSync.sync({ forcePush: true });
        if (ok) await applyRemotePositions();
        render();
        toast(ok ? 'Sincronizado.' : (gistSync.lastError || 'Falha na sincronização.'), !ok);
        break;
      }
      case 'clear-token': gistSync.clearToken(); render(); toast('Sincronização desconectada.'); break;
      case 'clear-history': showModal('Limpar histórico', '<p>Remover todas as sessões de escuta deste aparelho?</p><div class="modal-actions"><button class="button outline" data-act="close">Cancelar</button><button class="button" data-act="confirm-clear-history">Limpar</button></div>'); break;
      case 'confirm-clear-history': await db.clear('history'); gistSync.clearHistory(); historyList = []; player.session = null; closeModalClean(); render(); toast('Histórico limpo.'); break;

      // Review & Highlights
      case 'open-chapter-review': openReviewFor(bookId, chapter); break;
      case 'open-current-review': {
        if (!player.book) { navigate('review'); break; }
        const code = player.track?.chapterCode || activeChapterForBook(player.book)?.chapterCode;
        openReviewFor(player.book.id, code || null);
        break;
      }
      case 'review-clear-filter':
        haptics.tap();
        soundscape.tap();
        reviewState.filterBookId = null;
        reviewState.filterChapterCode = null;
        reviewState.index = 0;
        reviewState.revealed = false;
        reviewState.picked = null;
        drawReviewView();
        break;
      case 'review-mode':
        haptics.tap();
        soundscape.tap();
        reviewState.mode = value === 'all' ? 'all' : 'due';
        reviewState.index = 0;
        reviewState.revealed = false;
        reviewState.picked = null;
        drawReviewView();
        break;
      case 'review-reveal':
        haptics.tap();
        soundscape.cardFlip();
        reviewState.revealed = true;
        drawReviewView();
        break;
      case 'drill-pick':
        if (reviewState.revealed) break;
        reviewState.picked = value;
        reviewState.revealed = true;
        drawReviewView();
        if (content.querySelector('.rc-explain.is-miss')) { haptics.softWarn(); soundscape.softMiss(); }
        else { haptics.success(); soundscape.correct(); }
        break;
      case 'review-delete': {
        haptics.tap();
        soundscape.tap();
        const cid = target.dataset.conceptId || '';
        if (cid) {
          const rec = gistSync.getConceptRecord(cid);
          if (rec) {
            gistSync.saveConceptState(cid, {
              status: rec.status || 'known',
              isCard: false,
              source: 'explicit',
              bookId: (rec.books || [])[0] || '',
            });
          } else {
            // Highlight upgraded to a concept drill
            const linkedHl = gistSync.listHighlights().find(h => h.conceptId === cid && h.isCard);
            if (linkedHl) gistSync.setHighlightCard(linkedHl.id, false);
          }
        } else if (cardId && cardId.startsWith('vocab:')) {
          const baseVocabId = cardId.replace(/:\d+$/, '');
          const rec = gistSync.getConceptRecord(baseVocabId);
          if (rec) gistSync.removeVocabWord(rec.word || baseVocabId.replace(/^vocab:/, ''));
        } else if (cardId) {
          gistSync.setHighlightCard(cardId, false);
        }
        reviewState.revealed = false;
        reviewState.picked = null;
        drawReviewView();
        toast('Cartão excluído.');
        break;
      }
      case 'review-grade': {
        const remembered = value === '1';
        const saved = gistSync.getFsrsMap()[cardId] || null;
        const next = gradeCard(saved, remembered);
        gistSync.saveFsrsCard(cardId, next);
        gistSync.recordCardReview();
        reviewState.reviewedToday++;
        reviewState.revealed = false;
        reviewState.picked = null;
        if (reviewState.mode === 'all') reviewState.index++;
        else reviewState.index = 0;
        const now = new Date();
        const fsrsMap = gistSync.getFsrsMap();
        const queueDone = reviewState.mode === 'due'
          && !assembleReviewCards().some(c => isCardDue(fsrsMap[c.id], now));
        if (queueDone) { haptics.success(); soundscape.chapterDone(); }
        else if (remembered) { haptics.success(); soundscape.correct(); }
        else { haptics.softWarn(); soundscape.softMiss(); }
        drawReviewView();
        break;
      }
      case 'review-restart':
        haptics.tap();
        soundscape.tap();
        reviewState.index = 0;
        reviewState.revealed = false;
        reviewState.picked = null;
        drawReviewView();
        break;
      case 'review-step': {
        haptics.tap();
        soundscape.cardFlip();
        const cards = assembleReviewCards();
        const delta = Number(value) || 0;
        reviewState.index = Math.max(0, Math.min(cards.length - 1, reviewState.index + delta));
        reviewState.revealed = false;
        reviewState.picked = null;
        drawReviewView();
        break;
      }
      case 'open-hl-sheet': haptics.select(); soundscape.conceptOpen(); showHighlightSheet(id); break;
      case 'open-concept-sheet': haptics.select(); soundscape.conceptOpen(); showConceptDetailSheet(id); break;
      case 'concept-filter': haptics.tap(); soundscape.tap(); conceptFilter = value; renderConcepts(); break;
      case 'save-vocab': {
        haptics.success();
        soundscape.correct();
        gistSync.saveVocabWord(target.dataset.word, {
          definition: target.dataset.def || '',
          bookId: reader.book?.id || '',
          chapterCode: reader.chapter?.code || '',
        });
        closeModalClean();
        if (view === 'review') render();
        toast('Palavra salva.');
        break;
      }
      case 'remove-vocab': {
        gistSync.removeVocabWord(target.dataset.word);
        closeModalClean();
        if (view === 'review') render();
        toast('Palavra removida.');
        break;
      }
      case 'save-concept-card': {
        haptics.success();
        soundscape.correct();
        gistSync.saveConceptState(id, {
          status: 'learning',
          isCard: true,
          source: 'explicit',
          bookId: reader.book?.id || '',
        });
        if (reader.isOpen && block != null) reader.refreshBlock(Number(block));
        closeModalClean();
        if (view === 'concepts' || view === 'review') render();
        toast('Conceito salvo como card.');
        break;
      }
      case 'mark-concept-known': {
        haptics.tap();
        soundscape.tap();
        gistSync.saveConceptState(id, {
          status: 'known',
          isCard: false,
          source: 'explicit',
          bookId: reader.book?.id || '',
        });
        if (reader.isOpen && block != null) reader.refreshBlock(Number(block));
        closeModalClean();
        if (view === 'concepts' || view === 'review') render();
        toast('Marcado como conhecido.');
        break;
      }
      case 'remove-concept-card': {
        gistSync.saveConceptState(id, {
          status: 'known',
          isCard: false,
          source: 'explicit',
          bookId: reader.book?.id || '',
        });
        if (reader.isOpen && block != null) reader.refreshBlock(Number(block));
        closeModalClean();
        if (view === 'concepts' || view === 'review') render();
        toast('Card removido da revisão.');
        break;
      }
      case 'apply-hl-ai-card': {
        const h = gistSync.state.highlights?.[id];
        const sug = h?.ai?.suggestedCard;
        if (!h || !sug?.front || !sug?.back) break;
        haptics.success();
        soundscape.correct();
        gistSync.applyHighlightCard(id, { front: sug.front, back: sug.back, detail: h.quote });
        if (reader.isOpen) reader.refreshBlock(h.blockIndex);
        closeModalClean();
        if (view === 'highlights' || view === 'review') render();
        toast('Card da IA adicionado à revisão.');
        break;
      }
      case 'toggle-hl-card': {
        const h = gistSync.state.highlights?.[id];
        if (!h || h.deleted) break;
        const nextIsCard = !h.isCard;
        gistSync.setHighlightCard(id, nextIsCard);
        if (reader.isOpen) reader.refreshBlock(h.blockIndex);
        if (modal.open) closeModalClean();
        if (view === 'highlights' || view === 'review') render();
        toast(nextIsCard ? 'Adicionado à revisão.' : 'Removido da revisão.');
        break;
      }
      case 'delete-hl': {
        const h = gistSync.state.highlights?.[id];
        if (!h) break;
        const bIdx = h.blockIndex;
        gistSync.deleteHighlight(id);
        if (reader.isOpen) reader.refreshBlock(bIdx);
        if (modal.open) closeModalClean();
        if (view === 'highlights' || view === 'review' || view === 'settings') render();
        toast('Grifo removido.');
        break;
      }
    }
  } catch (err) {
    toast(err.message || 'Ocorreu um erro.', true);
  } finally {
    if (target.isConnected && ['play-book', 'download'].includes(act)) target.disabled = false;
  }
});

// Form submissions
document.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  try {
    if (form.id === 'bookmark-form') {
      const b = JSON.parse(data.get('bookmark'));
      b.note = String(data.get('note')).trim();
      b.updatedAt = Date.now();
      await db.put('bookmarks', b);
      gistSync.saveBookmark(b);
      bookmarks = await db.all('bookmarks');
      haptics.select();
      soundscape.highlight();
      closeModalClean();
      render();
      toast('Marcador salvo.');
    } else if (form.id === 'gist-sync-form') {
      gistSync.setCredentials({ gistId: data.get('gistId'), token: data.get('token') });
      const ok = await gistSync.sync({ forcePush: true });
      if (ok) await applyRemotePositions();
      render();
      toast(ok ? 'Sincronização ativada.' : (gistSync.lastError || 'Verifique o ID e o token.'), !ok);
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// Scrubber & live inputs
document.addEventListener('pointerdown', event => {
  if (isPlaybackSeek(event.target)) activeSeeks.add(event.target);
});
document.addEventListener('input', event => {
  const el = event.target;
  if (isPlaybackSeek(el)) {
    activeSeeks.add(el);
    pendingSeeks.set(el, Number(el.value));
    updatePlayer();
  } else if (el.id === 'volume') {
    player.setVolume(el.value);
  }
});
document.addEventListener('pointerup', async () => {
  for (const el of [...activeSeeks]) {
    const val = pendingSeeks.get(el);
    pendingSeeks.delete(el);
    activeSeeks.delete(el);
    if (val != null) {
      try { await seekChapter(el, val); } catch {} finally { updatePlayer(); }
    }
  }
});
document.addEventListener('pointercancel', event => {
  if (isPlaybackSeek(event.target)) {
    activeSeeks.delete(event.target);
    pendingSeeks.delete(event.target);
    updatePlayer();
  }
});

document.addEventListener('change', async event => {
  const el = event.target;
  try {
    if (isPlaybackSeek(el)) {
      const target = pendingSeeks.has(el) ? pendingSeeks.get(el) : Number(el.value);
      pendingSeeks.delete(el);
      activeSeeks.delete(el);
      try { await seekChapter(el, target); } finally { updatePlayer(); }
    }
    if (el.dataset.setting) {
      settings[el.dataset.setting] = el.type === 'checkbox' ? el.checked : Number(el.value);
      await saveSettings();
      await updateWakeLock();
      if (el.type === 'checkbox') {
        haptics.tap();
        soundscape.tap();
      }
    }
    if (el.id === 'volume') {
      settings.volume = Number(el.value);
      player.setVolume(el.value);
      await saveSettings();
    }
    if (el.id === 'backup-file') await restoreBackup(el.files[0]);
  } catch (err) {
    toast(err.message, true);
  }
});

$('#search').addEventListener('input', event => { query = event.target.value; render(); });
modal.addEventListener('close', () => {
  modalVersion++;
  destroySummaryPanzoom();
  summaryModalState = null;
});
modal.addEventListener('cancel', event => { event.preventDefault(); closeModalClean(); });
modal.addEventListener('pointerdown', event => {
  if (event.target === modal) {
    const rect = modal.getBoundingClientRect();
    modalBackdropDown = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  } else {
    modalBackdropDown = false;
  }
});
modal.addEventListener('click', event => {
  if (modalBackdropDown && event.target === modal) {
    const rect = modal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      closeModalClean();
    }
  }
  modalBackdropDown = false;
});

document.addEventListener('pointerdown', () => document.documentElement.classList.remove('keyboard-navigation'), true);

// Clean modifier-safe desktop keyboard shortcuts powered by open-source tinykeys
const isInteractiveFocused = () => Boolean(document.activeElement?.matches('button, a, summary, input, textarea, select'));

tinykeys(window, {
  '$mod+KeyK': event => {
    if (modal.open || reader.isOpen) return;
    const searchable = ['library', 'downloads', 'concepts', 'highlights', 'bookmarks'].includes(view);
    if (!searchable) return;
    event.preventDefault();
    searchOpen = true;
    syncSearchBar();
    $('#search')?.focus();
  },
  Escape: event => {
    if (searchOpen && !modal.open && !reader.isOpen) {
      searchOpen = false;
      query = '';
      const s = $('#search');
      if (s) s.value = '';
      syncSearchBar();
      render();
      return;
    }
    if (!modal.open && reader.isOpen) {
      if (reader.drawerOpen || reader.aaOpen) {
        event.preventDefault();
        reader.closeOverlays();
        return;
      }
      if (reader.isFullscreenActive()) {
        event.preventDefault();
        void reader.exitFullscreenIfOwned();
        return;
      }
      closeReaderView({ popHistory: true });
      render();
    }
  },
  KeyF: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    reader.toggleFocusMode();
  },
  KeyT: event => {
    if (isUserTyping() || modal.open || !reader.isOpen || !reader._isDesktopMode()) return;
    event.preventDefault();
    reader.toggleChaptersDrawer();
  },
  F11: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    void reader.toggleFullscreen();
  },
  ArrowRight: event => {
    if (isUserTyping()) return;
    if (modal.open && modal.classList.contains('summary-modal') && summaryModalState) {
      event.preventDefault();
      updateSummaryModalInPlace(summaryModalState.idx + 1);
    } else if (!modal.open && !reader.isOpen && view === 'review' && reviewState.mode === 'all') {
      const nextBtn = content.querySelector('[data-act="review-step"][data-value="1"]:not(:disabled)');
      if (nextBtn) { event.preventDefault(); nextBtn.click(); }
    }
  },
  ArrowLeft: event => {
    if (isUserTyping()) return;
    if (modal.open && modal.classList.contains('summary-modal') && summaryModalState) {
      event.preventDefault();
      updateSummaryModalInPlace(summaryModalState.idx - 1);
    } else if (!modal.open && !reader.isOpen && view === 'review' && reviewState.mode === 'all') {
      const prevBtn = content.querySelector('[data-act="review-step"][data-value="-1"]:not(:disabled)');
      if (prevBtn) { event.preventDefault(); prevBtn.click(); }
    }
  },
  KeyK: event => {
    if (isUserTyping() || !player.book) return;
    if (reader.isOpen || (modal.open && !modal.classList.contains('player-modal'))) return;
    event.preventDefault();
    void player.toggle();
  },
  'Shift+ArrowLeft': event => {
    if (isUserTyping() || !player.book) return;
    event.preventDefault();
    void player.skip(-15);
  },
  'Shift+ArrowRight': event => {
    if (isUserTyping() || !player.book) return;
    event.preventDefault();
    void player.skip(30);
  },
  Digit1: () => triggerReviewChoice(0),
  Digit2: () => triggerReviewChoice(1),
  Digit3: () => triggerReviewChoice(2),
  Digit4: () => triggerReviewChoice(3),
  Digit5: () => triggerReviewChoice(4),
  KeyA: event => {
    if (isUserTyping() || modal.open) return;
    if (reader.isOpen) {
      event.preventDefault();
      if (reader._isDesktopMode()) reader.toggleAppearancePopover();
      else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: true });
      return;
    }
    if (view !== 'review') return;
    content.querySelector('.review-btn-again')?.click();
  },
  KeyL: () => {
    if (isUserTyping() || modal.open || reader.isOpen || view !== 'review') return;
    content.querySelector('.review-btn-good')?.click();
  },
  Enter: event => {
    if (isUserTyping() || modal.open || reader.isOpen || view !== 'review' || isInteractiveFocused()) return;
    const rev = content.querySelector('[data-act="review-reveal"]');
    if (rev) { event.preventDefault(); rev.click(); }
  },
  Space: event => {
    if (isUserTyping() || isInteractiveFocused()) return;
    if (modal.open && modal.classList.contains('player-modal') && player.book) {
      event.preventDefault();
      void player.toggle();
    } else if (!modal.open && !reader.isOpen && view === 'review') {
      const rev = content.querySelector('[data-act="review-reveal"]');
      if (rev) { event.preventDefault(); rev.click(); }
    }
  },
});

function triggerReviewChoice(idx) {
  if (isUserTyping() || modal.open || reader.isOpen || view !== 'review') return;
  const opts = content.querySelectorAll('.drill-opt:not(:disabled), .map-pin:not(:disabled)');
  if (opts[idx]) { opts[idx].click(); return; }
  // After reveal, 1 = Rever, 2 = Lembrei
  if (idx === 0) content.querySelector('.review-btn-again')?.click();
  else if (idx === 1) content.querySelector('.review-btn-good')?.click();
}

// Android hardware Back button handling
window.addEventListener('popstate', () => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  if (modal.open) { closeModalClean({ fromPopState: true }); return; }
  if (reader.isOpen) { closeReaderView(); render(); return; }
  if (searchOpen) { searchOpen = false; query = ''; const s = $('#search'); if (s) s.value = ''; syncSearchBar(); render(); return; }
  const next = parseViewFromHash();
  if (next !== view) { view = next; render(); }
});
window.addEventListener('hashchange', () => {
  if (gistSync.checkPairingHash()) {
    toast('Sincronização pareada.');
    void gistSync.sync().then(async ok => { if (ok) { await applyRemotePositions(); render(); } });
    return;
  }
  if (modal.open) { modalReturn = null; modal.close(); }
  if (reader.isOpen) closeReaderView();
  const next = parseViewFromHash();
  if (next !== view) { view = next; render(); }
});

// Player events
player.addEventListener('change', () => { if (player.playing) soundscape.suspend(); updatePlayer(); void updateWakeLock(); });
player.addEventListener('listendelta', event => { telemetry.addListenSeconds(event.detail?.seconds || 0); });
player.addEventListener('error', event => toast(event.detail.message, true));
player.addEventListener('progress', event => {
  const p = event.detail;
  progress.set(p.id, p);
  const b = books.find(x => x.id === p.id);
  const track = b?.tracks?.[p.trackIndex];
  if (track) {
    gistSync.savePosition(p.id, {
      trackIndex: p.trackIndex,
      chapterCode: track.chapterCode,
      position: p.position,
      duration: track.duration,
    });
  }
  if (player.session && (Number(player.session.listened) || 0) > 0.5) {
    gistSync.saveHistorySession({ ...player.session, updatedAt: Date.now() });
  }
});
player.addEventListener('sleepend', () => toast('Timer encerrado.'));
player.addEventListener('chaptercomplete', event => {
  const { book, track } = event.detail || {};
  if (book && track) {
    gistSync.setChapterCompleted(book.id, track.chapterCode, true);
    toast(`Capítulo finalizado: ${track.shortTitle || book.title}.`, false, {
      label: 'Revisar',
      run: () => { openReviewFor(book.id, track.chapterCode); },
    });
  }
  if (!isUserTyping()) render();
});

let downloadRender;
downloads.addEventListener('change', event => {
  const record = event.detail.record;
  if (player.book?.id === record.id && (['complete', 'removed'].includes(record.status) || record.completedTracks !== downloadRecords.get(record.id)?.completedTracks)) {
    void player.prepareNext({ force: true });
  }
  if (record.status === 'removed') downloadRecords.delete(record.id);
  else downloadRecords.set(record.id, record);
  if (record.status === 'complete') toast(`Pronto offline: ${record.title}.`);
  if (record.status === 'error') toast(record.error || 'Download interrompido.', true);
  clearTimeout(downloadRender);
  downloadRender = setTimeout(() => { if (view === 'downloads' || view === 'library') render(); }, 150);
});

window.addEventListener('online', () => networkState({ sync: true }));
window.addEventListener('offline', () => networkState({ sync: false }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    soundscape.suspend();
    if (reader.isOpen) reader.flushBeforeSwitch();
  }
});
window.addEventListener('pagehide', () => {
  if (reader.isOpen) reader.flushBeforeSwitch();
  telemetry.flush();
  gistSync.flushKeepalive();
});

async function reloadState() {
  const [savedBooks, savedProgress, savedBookmarks, savedHistory, savedSettings, savedDownloads] = await Promise.all([
    db.all('books'),
    db.all('progress'),
    db.all('bookmarks'),
    db.all('history'),
    db.get('settings', 'preferences'),
    downloads.list(),
  ]);
  if (savedBooks.length) books = savedBooks.filter(b => b.serverId === CATALOG_SERVER.id);
  progress = new Map(savedProgress.map(p => [p.id, p]));
  bookmarks = savedBookmarks;
  historyList = savedHistory;
  settings = { speed: 1, smartRewind: true, rewindSeconds: 10, volume: 1, darkMode: false, haptics: true, uiSounds: true, readerFontSize: 18.5, readerLineHeight: 1.72, readerWidth: 'standard', readerGuides: true, ...savedSettings };
  Object.assign(player.settings, settings);
  haptics.setEnabled(settings.haptics !== false);
  soundscape.setEnabled(settings.uiSounds !== false);
  window.FolioTheme?.apply(settings.darkMode === true);
  downloadRecords = new Map(savedDownloads.map(d => [d.id, d]));
}

async function boot() {
  try {
    const paired = gistSync.checkPairingHash();
    await downloads.ready;
    await reloadState();
    // Bind hover-intent preload & live cloud sync early
    preloader.bindIntentPreload(document, {
      getBooks: () => books,
      getActiveChapter: b => defaultReadChapterForBook(b),
      getReaderState: () => ({ book: reader.book, chapter: reader.chapter }),
    });
    if (books.length) render();
    try {
      await syncFromCatalog({ quiet: true });
      await applyRemotePreferences();
      await applyRemoteHistory();
    } catch (err) {
      if (!books.length) throw err;
      render();
      toast('Modo offline: usando biblioteca salva.');
    }
    gistSync.startLiveSync();
    preloader.warmStartup({
      books,
      mapCatalog,
      getActiveChapter: b => defaultReadChapterForBook(b),
      getLatestBook: () => latestBook(),
    });
    networkState({ sync: false });
    if (paired) toast('Sincronização pareada.');
    const latest = latestBook();
    if (latest?.tracks?.length && progress.get(latest.id)?.elapsed > 0) {
      await workerReady;
      await player.open(latest, { autoplay: false });
      updatePlayer();
    }
  } catch (err) {
    content.innerHTML = empty('Erro ao abrir', e(err.message), 'library');
  }
}

boot();
