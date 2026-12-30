import { ServerClient } from './servers.js';
import { db } from './db.js';
import { DownloadManager } from './downloads.js';
import { Player } from './player.js';
import { bindBookSheet } from './book-sheet.js';
import { bindPortraitMode } from './portrait.js';
import { escapeHTML as e, clock, duration, bytes, sumDuration, playbackChapter } from './utils.js';
import { CATALOG_SERVER, fetchLibraryCatalog, fetchConceptsCatalog, catalogToFolioBooks, chapterShortLabel, chapterBadge, cacheBookExtras, removeBookExtras } from './notebooklm-catalog.js';
import { GistSync, SYNCED_PREF_KEYS } from './gist-sync.js';
import { renderReviewDeck, gradeCard, isCardDue, pickConceptDrill } from './review.js';
import { BookReader } from './reader.js';
import { lookupWord, cleanWord, extractContextSentence, translateText, speakText, stopSpeakText, isForeignLang, normalizeLang, peekWordCache, peekTranslatedText } from './dictionary.js';
import { prewarmPronunciation, isDictionaryAudioPlaying } from './pronunciation.js';
import { neuralTTS, DEFAULT_VOICES, TTS_SPEEDS, buildChapterSpeechQueue } from './neural-tts.js';
import { renderLiveMapHTML } from './live-map.js';
import { cleanTermText } from './concept-engine.js';
import { ReadingTelemetry, formatStudyTime, computeStreak, last7DaysActivity, todayKey } from './telemetry.js';
import { haptics } from './haptics.js';
import { soundscape } from './soundscape.js';
import { PredictivePreloader } from './preloader.js';
import Panzoom from './vendor/panzoom.mjs';
import { tinykeys } from './vendor/tinykeys.mjs';

const PLAYBACK_SPEEDS = [0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];

function foldSearch(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// Uniform Lucide outline SVG paths (stroke-width 1.75, fill none)
const paths = {
  library: 'M16 6l4 14M12 6v14M8 8v12M4 4v16',
  review: 'M12 2L2 7l10 5l10-5zM2 17l10 5l10-5M2 12l10 5l10-5',
  layers: 'M12 2L2 7l10 5l10-5zM2 17l10 5l10-5M2 12l10 5l10-5',
  mindmap: 'M10 2h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM3 16h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1zM17 16h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1zM12 8v4M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3',
  concepts: 'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4',
  'map-pin': 'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0zM12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM21 15l-3.086-3.086a2 2 0 0 0-2.828 0L6 21',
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
  languages: 'M5 8l6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6',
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

function parseReadHash() {
  const m = /^#read\/([^/]+)\/([^/]+)/.exec(location.hash || '');
  if (!m) return null;
  try {
    return { bookId: decodeURIComponent(m[1]), chapterCode: decodeURIComponent(m[2]) };
  } catch {
    return null;
  }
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
let conceptBookFilter = 'all';
let conceptPopoverState = null;
let conceptPopoverVersion = 0;
let bootComplete = false;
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
let reviewState = { mode: 'due', index: 0, revealed: false, picked: null, reviewedToday: 0, filterBookId: null, filterChapterCode: null };

const workerReady = prepareWorker();
const player = new Player({ plex: mediaAPI, downloads, getServer, artworkURL: cover, settings });
soundscape.setAudioPlayingCheck(() => Boolean(
  player.playing
  || (player.audio && !player.audio.paused && !player.audio.ended)
  || neuralTTS.isSpeaking()
  || isDictionaryAudioPlaying()
));

function pauseAudioForReadingInteraction() {
  if (player.playing) {
    player.pause();
    syncReaderAudioUI();
  }
  if (neuralTTS.active && (neuralTTS.playing || neuralTTS.loading)) {
    neuralTTS.pause();
  }
}

function stopAuxiliaryAudio() {
  stopSpeakText();
  if (neuralTTS.active) neuralTTS.stop();
  if (player.book) {
    player.setupMediaSession();
    player.updateMediaSession();
  }
}

let summaryModalState = null;
let summaryPanzoom = null;
let userRequestedUpdate = false;
let modalBackdropDown = false;

const preloader = new PredictivePreloader();

function activeReaderProvenance(blockIndex = null) {
  if (!reader.isOpen || !reader.book) return {};
  return {
    bookId: reader.book.id,
    chapterCode: reader.chapter?.code || '',
    chapterNumber: reader.chapter?.number || 0,
    blockIndex: blockIndex != null ? Number(blockIndex) : reader._currentBlockIndex(),
  };
}

let readerWordSyncRaf = 0;

function stopReaderWordSyncLoop() {
  if (readerWordSyncRaf) {
    cancelAnimationFrame(readerWordSyncRaf);
    readerWordSyncRaf = 0;
  }
}

function ensureReaderWordSyncLoop() {
  if (readerWordSyncRaf) return;
  const tick = () => {
    readerWordSyncRaf = 0;
    if (!reader.isOpen || !reader.loaded || !player.playing || !reader.hasActiveWordSync()) return;
    const sameBook = Boolean(player.book && reader.book && player.book.id === reader.book.id);
    const chapterCode = sameBook ? (player.track?.chapterCode || '') : '';
    if (!sameBook || !chapterCode || chapterCode !== reader.chapter?.code) return;
    const rawPos = player.pendingSeek != null ? Number(player.pendingSeek) : Number(player.audio?.currentTime);
    const position = Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : (Number(player.position) || 0);
    reader.updateAudioSync({ playing: true, sameBook: true, chapterCode, position });
    readerWordSyncRaf = requestAnimationFrame(tick);
  };
  readerWordSyncRaf = requestAnimationFrame(tick);
}

function syncReaderAudioUI() {
  if (!reader.isOpen) {
    stopReaderWordSyncLoop();
    return;
  }
  const sameBook = Boolean(player.book && reader.book && player.book.id === reader.book.id);
  const chapterCode = sameBook ? (player.track?.chapterCode || '') : '';
  const position = sameBook ? (Number(player.position) || 0) : 0;
  reader.refreshAudioIndicator(player.playing, {
    speed: player.book ? player.speed : (settings.speed || 1),
    sameBook,
  });
  reader.updateAudioSync({
    playing: player.playing,
    sameBook,
    chapterCode,
    position,
  });
  if (player.playing && sameBook && chapterCode && chapterCode === reader.chapter?.code && reader.hasActiveWordSync()) {
    ensureReaderWordSyncLoop();
  } else {
    stopReaderWordSyncLoop();
  }
}

function stepReaderFontSize(delta) {
  const sizes = [17, 18.5, 20, 22];
  const cur = Number(settings.readerFontSize) || 18.5;
  let idx = sizes.findIndex(s => Math.abs(s - cur) < 0.25);
  if (idx < 0) idx = 1;
  const next = Math.max(0, Math.min(sizes.length - 1, idx + delta));
  if (next === idx) return;
  settings.readerFontSize = sizes[next];
  void saveSettings();
  reader.applyAppearance();
  reader.refreshAppearancePopover();
  toast(`Fonte ${['P', 'M', 'G', 'GG'][next]}.`);
}

async function switchReaderChapter(code) {
  if (!code || !reader.book) return;
  stopSpeakText();
  neuralTTS.stop();
  conceptPopoverState = null;
  reader.closeOverlays();
  reader.flushBeforeSwitch();
  telemetry.onReaderClose();
  try {
    await openReaderView(reader.book.id, code, { pushHistory: false });
  } catch (err) {
    if (reader.isOpen) telemetry.onReaderOpen();
    throw err;
  }
}

function isReaderBlockBookmarked(bookId, chapterCode, blockIndex) {
  return bookmarks.some(b => b.kind === 'reader' && b.bookId === bookId && b.chapterCode === chapterCode && Number(b.blockIndex) === Number(blockIndex));
}

async function toggleReaderBookmark() {
  if (!reader.isOpen || !reader.book || !reader.chapter) return;
  const bookId = reader.book.id;
  const chapterCode = reader.chapter.code;
  const blockIndex = reader._currentBlockIndex();
  const existing = bookmarks.find(b => b.kind === 'reader' && b.bookId === bookId && b.chapterCode === chapterCode && Number(b.blockIndex) === Number(blockIndex));
  if (existing) {
    await db.delete('bookmarks', existing.id);
    gistSync.deleteBookmark(existing.id);
    bookmarks = bookmarks.filter(b => b.id !== existing.id);
    reader.refreshBookmarkButton();
    haptics.tap();
    toast('Marcador removido.');
    return;
  }
  const blockText = String(reader.textData?.blocks?.[blockIndex]?.text || '').trim();
  const snippet = blockText.length > 90 ? `${blockText.slice(0, 90).trim()}...` : blockText;
  const bm = {
    id: crypto.randomUUID(),
    kind: 'reader',
    bookId,
    chapterCode,
    chapterNumber: reader.chapter.number || 0,
    blockIndex,
    title: `${reader.book.title} · ${chapterShortLabel(reader.chapter)}`,
    note: snippet || 'Trecho marcado',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await db.put('bookmarks', bm);
  gistSync.saveBookmark(bm);
  bookmarks = await db.all('bookmarks');
  reader.refreshBookmarkButton();
  haptics.success();
  soundscape.highlight();
  toast('Posição marcada.');
}

const reader = new BookReader({
  rootEl: $('#reader'),
  icon: I,
  gistSync,
  getSettings: () => settings,
  saveSettings: () => saveSettings(),
  getConceptMap: () => conceptMap,
  onHighlightTap: hlId => showHighlightSheet(hlId),
  onAnnotationTap: annId => showAnnotationSheet(annId),
  onConceptTap: info => openReaderConceptPopover(info),
  onWordTap: hit => openReaderWordLookup(hit),
  onFootnoteTap: fnId => showFootnoteSheet(fnId),
  onDefineWord: word => { void showDictionarySheet(word); },
  isBlockBookmarked: (bookId, chapterCode, blockIndex) => isReaderBlockBookmarked(bookId, chapterCode, blockIndex),
  getAudioState: () => ({
    playing: player.playing,
    speed: player.book ? player.speed : (settings.speed || 1),
    sameBook: Boolean(player.book && reader.book && player.book.id === reader.book.id),
    chapterCode: player.book && reader.book && player.book.id === reader.book.id ? (player.track?.chapterCode || '') : '',
    position: player.book ? (Number(player.position) || 0) : 0,
  }),
  onChapterOpened: (book, chapter) => {
    preloader.warmChapterNeighbors(book, chapter, { priority: 'low' });
    if (chapter?.visualSummary?.length) preloader.warmSummaryLookahead(chapter.visualSummary, -1);
  },
  onViewportWarm: ({ book, chapter, terms, visualSrcs, topBlockText }) => {
    if (book && isForeignLang(book.language)) {
      for (const term of (terms || []).slice(0, 4)) {
        prewarmPronunciation(term, book.language);
      }
    }
    for (const src of (visualSrcs || []).slice(0, 4)) {
      preloader.warmImage(src, { priority: 'low' });
    }
    const hasAudioTrack = Boolean(chapter?.audioUrl) || (book?.tracks || []).some(tr => tr.chapterCode === chapter?.code);
    if (topBlockText && !hasAudioTrack) {
      neuralTTS.prewarmChunk(topBlockText, book?.language || 'pt-BR');
    }
  },
  onSyncLoaded: () => {
    syncReaderAudioUI();
  },
  onSelectionBarShow: () => {
    pauseAudioForReadingInteraction();
  },
  onPopoverClose: () => {
    conceptPopoverState = null;
    stopSpeakText();
  },
});

neuralTTS.onStateChange(st => {
  if (st?.playing) soundscape.suspend();
  if (reader.isOpen) reader.updateNeuralTTSUI(st);
  if (!st?.active && player.book) {
    player.setupMediaSession();
    player.updateMediaSession();
  }
});

const telemetry = new ReadingTelemetry({
  gistSync,
  isReading: () => reader.isOpen,
  isListening: () => Boolean(player.playing || neuralTTS.playing),
  isModalOpen: () => Boolean(modal.open),
  getReaderWords: () => reader.getReadWordsSoFar(),
  externalListening: true,
});
telemetry.start();

document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = I(el.dataset.icon); });

function cover(book) {
  if (downloadRecords.get(book.id)?.status === 'complete' && navigator.serviceWorker?.controller) {
    return downloads.artworkURL(book.id);
  }
  return book.cover || './assets/icon.svg';
}

function toast(message, error = false, action) {
  const existing = [...toastsEl.children].find(node => node.dataset.msg === message);
  if (existing) {
    existing.remove();
  }
  const el = document.createElement('div');
  el.className = `toast${error ? ' error-toast' : ''}`;
  el.dataset.msg = message;
  const span = document.createElement('span');
  span.textContent = message;
  el.append(span);
  if (action) {
    const button = document.createElement('button');
    button.textContent = action.label;
    button.onclick = () => { action.run(); el.remove(); syncToastPopover(); };
    el.append(button);
  }
  if (error) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Fechar aviso');
    closeBtn.innerHTML = I('close');
    closeBtn.onclick = () => { el.remove(); syncToastPopover(); };
    el.append(closeBtn);
  }
  toastsEl.append(el);
  syncToastPopover(true);
  const ttl = action ? 14000 : error ? 7500 : 4000;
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
  if (img.tagName !== 'IMG') return;
  if (img.closest('.ann-visual')) {
    const fig = img.closest('.ann-visual');
    if (fig) fig.hidden = true;
    return;
  }
  if (img.id === 'summary-img') {
    img.hidden = true;
    const stage = img.closest('#summary-stage');
    if (stage && !stage.querySelector('.summary-img-fallback')) {
      const msg = document.createElement('div');
      msg.className = 'summary-img-fallback';
      msg.textContent = 'Imagem indisponível.';
      stage.append(msg);
    }
    return;
  }
  const isCover = Boolean(img.closest('.cover-wrap, .now-artwork, .detail-hero, .download-row') || img.classList.contains('resume-cover') || img.id === 'mini-cover');
  if (isCover && !img.src.endsWith('/assets/icon.svg')) {
    img.src = './assets/icon.svg';
  }
}, true);

function heading(title, count = '', action = '') {
  return `<div class="page-heading"><div class="page-heading-left"><h1>${e(title)}</h1>${count ? `<span class="heading-count">${e(count)}</span>` : ''}</div>${action}</div>`;
}

function empty(title, text, icon = 'review', action = '') {
  return `<div class="empty-state">${I(icon)}<h2>${e(title)}</h2><p>${e(text)}</p>${action}</div>`;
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

function latestReaderActivityForBook(bookId) {
  const map = gistSync.state.readerPositions?.[bookId] || {};
  let best = null;
  let bestTs = 0;
  for (const [code, pos] of Object.entries(map)) {
    const ts = Date.parse(pos?.updatedAt || '') || 0;
    if (ts >= bestTs && (pos?.ratio > 0 || pos?.blockIndex > 0 || ts > 0)) {
      bestTs = ts;
      best = { code, ...pos, ts };
    }
  }
  return best;
}

function ratio(book) {
  const stats = bookCompletionStats(book);
  if (stats.totalChapters > 0 && stats.doneCount >= stats.totalChapters) return 100;
  const p = progress.get(book.id);
  const total = sumDuration(book);
  if (total > 0 && p?.elapsed > 0) return Math.min(100, (p.elapsed / total) * 100);
  if (stats.totalChapters > 0 && stats.doneCount > 0) {
    return Math.min(100, (stats.doneCount / stats.totalChapters) * 100);
  }
  const rp = latestReaderActivityForBook(book.id);
  if (rp && stats.totalChapters > 0) {
    return Math.min(99, Math.max(1, ((rp.ratio || 0) / stats.totalChapters) * 100));
  }
  return 0;
}

function latestBook() {
  if (!books.length) return null;
  const activityTs = b => Math.max(
    progress.get(b.id)?.updatedAt || 0,
    latestReaderActivityForBook(b.id)?.ts || 0
  );
  return [...books].sort((a, b) => activityTs(b) - activityTs(a))[0];
}

function activeChapterForBook(book) {
  if (!book?.tracks?.length) return null;
  if (player.book?.id === book.id && player.track) return player.track;
  const done = gistSync.completedChapters(book.id);
  return book.tracks.find(t => !done.has(t.chapterCode)) || book.tracks[book.tracks.length - 1];
}

function defaultReadChapterForBook(book) {
  const rp = latestReaderActivityForBook(book.id);
  if (rp?.code) {
    const match = (book.chapters || []).find(c => c.code === rp.code && c.textUrl);
    if (match) return match;
  }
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
    const rp = latestReaderActivityForBook(book.id);
    const stats = bookCompletionStats(book);
    const allDone = stats.totalChapters > 0 && stats.doneCount >= stats.totalChapters;
    const started = Boolean(p?.elapsed || rp || stats.doneCount > 0);
    if (filter === 'progress' && (!started || allDone)) return false;
    if (filter === 'finished' && !allDone) return false;
    if (filter === 'unread' && started) return false;
    const haystack = foldSearch(`${book.title} ${book.author} ${(book.genres || []).join(' ')} ${(book.chapters || []).map(c => c.title).join(' ')}`);
    return haystack.includes(foldSearch(query));
  });
}

function bookCard(book) {
  const d = downloadRecords.get(book.id);
  const missing = hasMissingDownloadTracks(book, d);
  const stats = bookCompletionStats(book);
  const pct = ratio(book);
  const hasAudio = stats.readyChapters > 0;
  const badge = d?.status === 'complete' && !missing
    ? `<span class="cover-badge" title="Offline">${I('download')}</span>`
    : stats.doneCount > 0
      ? `<span class="cover-badge">${stats.doneCount}/${stats.totalChapters}</span>`
      : '';
  const metaLine = hasAudio
    ? `${stats.readyChapters}/${stats.totalChapters} áudios · ${duration(sumDuration(book))}`
    : `${stats.doneCount}/${stats.totalChapters} cap`;

  return `
    <article class="book-card">
      <button class="book-card-btn" data-act="detail" data-id="${e(book.id)}" aria-label="Abrir ${e(book.title)}">
        <div class="cover-wrap">${image(book)}${badge}</div>
        <div class="book-meta">
          <h3>${e(book.title)}${isForeignLang(book.language) ? ` <span class="lang-badge">${e(normalizeLang(book.language).toUpperCase())}</span>` : ''}</h3>
          <p>${e(book.author)}</p>
          <small>${e(metaLine)}</small>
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
  const hasAudio = Boolean(latest?.tracks?.length);
  const showHero = !query && latest;
  const heroSub = readCh ? chapterShortLabel(readCh) : (activeTrack ? activeTrack.title : latest?.author || '');
  const heroRight = hasAudio
    ? duration(Math.max(0, sumDuration(latest) - (p?.elapsed || 0)))
    : `${Math.round(ratio(latest))}%`;

  content.innerHTML =
    heading('Biblioteca', `${books.length}`) +
    (showHero ? `
      <article class="resume-card">
        <button class="resume-top" data-act="detail" data-id="${e(latest.id)}">
          ${image(latest, 'resume-cover')}
          <div class="resume-info">
            <h2>${e(latest.title)}</h2>
            <p>${e(heroSub)}</p>
          </div>
        </button>
        <div class="progress-line"><span style="width:${ratio(latest)}%"></span></div>
        <div class="progress-meta">
          <span>${stats.doneCount}/${stats.totalChapters} concluídos</span>
          <span>${e(heroRight)}</span>
        </div>
        <div class="resume-actions">
          ${hasAudio ? `<button class="button" data-act="play-book" data-id="${e(latest.id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>` : ''}
          ${readCh ? `<button class="button ${hasAudio ? 'secondary' : ''}" data-act="open-reader" data-book-id="${e(latest.id)}" data-chapter="${e(readCh.code)}">${I('book-open')} Ler</button>` : ''}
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

// ================= REVISÃO (FSRS + FILA 100% EXPLÍCITA) =================
function lookupChapterMeta(bookId, chapterCode) {
  const b = books.find(x => x.id === bookId);
  if (!b) return { bookTitle: '', chapterNumber: 0 };
  const ch = (b.chapters || []).find(c => c.code === chapterCode);
  return {
    bookTitle: b.title || '',
    chapterNumber: ch?.number ?? 0,
  };
}

function getConceptCanonicalId(cid) {
  if (!cid) return cid;
  if (conceptMap.has(cid)) return cid;
  for (const c of conceptMap.values()) {
    if ((c.redirectIds || []).includes(cid)) return c.id;
  }
  return cid;
}

function assembleReviewCards() {
  const fsrsMap = gistSync.getFsrsMap();
  const conceptCards = [];
  const passageCards = [];
  const addedConcepts = new Set();

  const resolveProvenance = (rec, preferredBookId = '') => {
    const bookId = preferredBookId && (!rec?.books?.length || rec.books.includes(preferredBookId))
      ? preferredBookId
      : (rec?.books || [])[0] || '';
    const seen = bookId ? rec?.seenIn?.[bookId] : null;
    const chapterCode = seen?.firstChapter || rec?.chapterCode || '';
    const meta = lookupChapterMeta(bookId, chapterCode);
    const chapterNumber = meta.chapterNumber || rec?.chapterNumber || 0;
    const blockIndex = seen?.firstBlock != null ? seen.firstBlock : (rec?.blockIndex != null ? rec.blockIndex : null);
    return {
      bookId,
      bookTitle: meta.bookTitle || (rec?.kind === 'vocab' ? 'Vocabulário' : 'Conceitos'),
      chapterCode,
      chapterNumber,
      blockIndex,
    };
  };

  const pushConcept = (rawCid, rec = null, preferredBookId = '') => {
    const cid = getConceptCanonicalId(rawCid);
    if (!cid || addedConcepts.has(cid)) return;
    const con = conceptMap.get(cid);
    if (!con) return;
    const prov = resolveProvenance(rec, preferredBookId);
    const cardId = `concept:${con.id}`;
    const drill = pickConceptDrill(con, fsrsMap[cardId]);
    addedConcepts.add(cid);
    if (drill) {
      conceptCards.push({
        id: cardId,
        type: 'drill',
        conceptId: con.id,
        bookId: prov.bookId,
        bookTitle: prov.bookTitle,
        chapterCode: prov.chapterCode,
        chapterNumber: prov.chapterNumber,
        section: ANN_CATEGORY_LABELS[con.category] || 'Conceito',
        conceptTitle: con.title,
        blockIndex: prov.blockIndex,
        drill,
        drillCount: (con.drills || []).length,
      });
    } else {
      conceptCards.push({
        id: cardId,
        type: 'qa',
        conceptId: con.id,
        bookId: prov.bookId,
        bookTitle: prov.bookTitle,
        chapterCode: prov.chapterCode,
        chapterNumber: prov.chapterNumber,
        section: ANN_CATEGORY_LABELS[con.category] || 'Conceito',
        conceptTitle: con.title,
        blockIndex: prov.blockIndex,
        front: con.title,
        back: con.general || rec?.definition || rec?.userNote || con.title,
        detail: rec?.userNote && con.general ? rec.userNote : '',
      });
    }
  };

  const pushInlineDrills = (id, title, drills, rec, section = 'Conceito') => {
    if (!id || addedConcepts.has(id) || !(drills || []).length) return;
    const prov = resolveProvenance(rec, reviewState.filterBookId || '');
    const cardId = `concept:${id}`;
    const drill = pickConceptDrill({ drills }, fsrsMap[cardId]);
    if (!drill) return;
    addedConcepts.add(id);
    conceptCards.push({
      id: cardId,
      type: 'drill',
      conceptId: id,
      bookId: prov.bookId,
      bookTitle: prov.bookTitle,
      chapterCode: prov.chapterCode,
      chapterNumber: prov.chapterNumber,
      section,
      conceptTitle: title,
      blockIndex: prov.blockIndex,
      drill,
      drillCount: drills.length,
    });
  };

  const makeClozeFromSentence = (sentence, candidates = []) => {
    const src = String(sentence || '').trim();
    if (!src) return '';
    const sorted = [...new Set(candidates.map(c => String(c || '').trim()).filter(c => c.length >= 3))]
      .sort((a, b) => b.length - a.length);
    for (const term of sorted) {
      const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${esc})(?=$|[^\\p{L}\\p{N}])`, 'iu');
      if (re.test(src)) {
        return src.replace(re, '$1___');
      }
    }
    return '';
  };

  const buildInstantSmartDrills = rec => {
    const title = rec.word || rec.title || rec.id.replace(/^(vocab|custom):/, '');
    const def = rec.definition || rec.userNote || '';
    if (!def && !rec.visual?.src && !rec.geo) return [];
    const candidates = [title, ...(rec.aliases || [])];
    const clozePrompt = makeClozeFromSentence(rec.contextSentence, candidates);
    const cat = rec.category || (rec.id.startsWith('vocab:') ? 'vocabulario' : 'conceito');
    const items = [];

    if (cat === 'lugar' && rec.geo && Number.isFinite(Number(rec.geo.lat)) && Number.isFinite(Number(rec.geo.lon))) {
      items.push({
        kind: 'drill',
        drill: {
          format: 'live-map-recall',
          geo: rec.geo,
          prompt: 'Que local está marcado no mapa?',
          answerText: title,
          explain: def,
          visual: rec.visual || null,
          contextSentence: rec.contextSentence || '',
        },
      });
      if (clozePrompt) {
        items.push({
          kind: 'drill',
          drill: {
            format: 'cloze',
            prompt: clozePrompt,
            answerText: title,
            options: [],
            explain: def,
            geo: rec.geo,
          },
        });
      }
      if (rec.visual?.src) {
        items.push({
          kind: 'drill',
          drill: {
            format: 'visual-recall',
            image: rec.visual.src,
            imageKind: 'photo',
            prompt: rec.geo.region ? `Que local aparece nesta foto (${rec.geo.region})?` : 'Que local aparece nesta foto?',
            answerText: title,
            explain: def,
            contextSentence: rec.contextSentence || '',
          },
        });
      }
      return items;
    }

    if (cat === 'pessoa') {
      if (rec.visual?.src) {
        items.push({
          kind: 'drill',
          drill: {
            format: 'visual-recall',
            image: rec.visual.src,
            imageKind: 'portrait',
            prompt: 'Quem é esta pessoa?',
            answerText: title,
            meta: rec.personMeta || '',
            explain: def,
            contextSentence: rec.contextSentence || '',
          },
        });
      }
      if (clozePrompt) {
        items.push({
          kind: 'drill',
          drill: {
            format: 'cloze',
            prompt: clozePrompt,
            answerText: title,
            options: [],
            explain: [rec.personMeta, def].filter(Boolean).join('. '),
            visual: rec.visual || null,
          },
        });
      }
      items.push({
        kind: 'qa',
        front: title,
        back: [rec.personMeta, def].filter(Boolean).join('. ') || title,
        contextSentence: rec.contextSentence || '',
        visual: rec.visual || null,
        detail: rec.userNote && def ? rec.userNote : '',
      });
      return items;
    }

    if (clozePrompt) {
      items.push({
        kind: 'drill',
        drill: {
          format: 'cloze',
          prompt: clozePrompt,
          answerText: title,
          options: [],
          explain: def,
          etymology: rec.etymology || '',
          synonyms: rec.synonyms || [],
          visual: rec.visual || null,
        },
      });
    }
    items.push({
      kind: 'qa',
      front: title,
      back: def || rec.userNote || title,
      contextSentence: rec.contextSentence || '',
      etymology: rec.etymology || '',
      synonyms: rec.synonyms || [],
      visual: rec.visual || null,
      detail: rec.userNote && def ? rec.userNote : '',
    });
    if (rec.visual?.src) {
      items.push({
        kind: 'drill',
        drill: {
          format: 'visual-recall',
          image: rec.visual.src,
          imageKind: rec.visual.kind || 'photo',
          prompt: 'Que termo ou objeto é representado nesta imagem?',
          answerText: title,
          explain: def,
          contextSentence: rec.contextSentence || '',
        },
      });
    }
    return items;
  };

  // 1. Explicitly user-saved concepts, vocabulary words, and custom terms
  for (const rec of gistSync.listConceptRecords()) {
    if (!rec.isCard) continue;
    if (reviewState.filterBookId && !(rec.books || []).includes(reviewState.filterBookId)) continue;
    if (reviewState.filterChapterCode) {
      const targetBook = reviewState.filterBookId || (rec.books || [])[0] || '';
      const inSeen = Boolean(targetBook && rec.seenIn?.[targetBook]?.chapters?.includes(reviewState.filterChapterCode));
      const hasAnySeenIn = rec.seenIn && Object.keys(rec.seenIn).length > 0;
      const inCh = (!hasAnySeenIn || (!rec.seenIn[targetBook] && (rec.books?.length || 0) <= 1)) && rec.chapterCode === reviewState.filterChapterCode;
      if (!inSeen && !inCh) continue;
    }

    const prov = resolveProvenance(rec, reviewState.filterBookId || '');
    if (rec.kind === 'vocab' || rec.kind === 'custom' || rec.id.startsWith('vocab:') || rec.id.startsWith('custom:')) {
      const linkedId = getConceptCanonicalId(rec.conceptId || rec.id);
      if (conceptMap.has(linkedId)) {
        pushConcept(linkedId, rec, reviewState.filterBookId || '');
        continue;
      }
      if (rec.drills?.length) {
        pushInlineDrills(rec.id, rec.word || rec.title || rec.id, rec.drills, rec, ANN_CATEGORY_LABELS[rec.category] || (rec.kind === 'vocab' ? 'Vocabulário' : 'Conceito'));
        continue;
      }
      if (addedConcepts.has(rec.id)) continue;
      addedConcepts.add(rec.id);
      if (rec.cards?.length) {
        rec.cards.forEach((c, i) => conceptCards.push({
          ...c,
          type: c.type || 'qa',
          id: `${rec.id}:${i}`,
          conceptId: rec.id,
          conceptTitle: rec.word || rec.title || rec.id,
          bookId: prov.bookId,
          bookTitle: prov.bookTitle,
          chapterCode: prov.chapterCode,
          chapterNumber: prov.chapterNumber,
          section: ANN_CATEGORY_LABELS[rec.category] || (rec.kind === 'vocab' ? 'Palavra' : 'Termo'),
          blockIndex: prov.blockIndex,
        }));
        continue;
      }
      const smartItems = buildInstantSmartDrills(rec);
      const cardId = `concept:${rec.id}`;
      const reps = Number(fsrsMap[cardId]?.reps) || 0;
      const pickedItem = smartItems.length ? smartItems[reps % smartItems.length] : null;
      const sectionLbl = ANN_CATEGORY_LABELS[rec.category] || (rec.kind === 'vocab' ? 'Vocabulário' : 'Conceito');
      if (pickedItem?.kind === 'drill') {
        conceptCards.push({
          id: cardId,
          type: 'drill',
          conceptId: rec.id,
          conceptTitle: rec.word || rec.title || rec.id,
          bookId: prov.bookId,
          bookTitle: prov.bookTitle,
          chapterCode: prov.chapterCode,
          chapterNumber: prov.chapterNumber,
          section: sectionLbl,
          blockIndex: prov.blockIndex,
          drill: pickedItem.drill,
          drillCount: smartItems.length,
        });
      } else if (pickedItem?.kind === 'qa') {
        conceptCards.push({
          id: cardId,
          type: 'qa',
          conceptId: rec.id,
          conceptTitle: rec.word || rec.title || rec.id,
          bookId: prov.bookId,
          bookTitle: prov.bookTitle,
          chapterCode: prov.chapterCode,
          chapterNumber: prov.chapterNumber,
          section: sectionLbl,
          blockIndex: prov.blockIndex,
          front: pickedItem.front,
          back: pickedItem.back,
          contextSentence: pickedItem.contextSentence || '',
          etymology: pickedItem.etymology || '',
          synonyms: pickedItem.synonyms || [],
          visual: pickedItem.visual || null,
          detail: pickedItem.detail || '',
        });
      } else {
        conceptCards.push({
          id: cardId,
          type: 'qa',
          conceptId: rec.id,
          conceptTitle: rec.word || rec.title || rec.id,
          bookId: prov.bookId,
          bookTitle: prov.bookTitle,
          chapterCode: prov.chapterCode,
          chapterNumber: prov.chapterNumber,
          section: sectionLbl,
          blockIndex: prov.blockIndex,
          front: rec.word || rec.title || rec.id,
          back: rec.definition || rec.userNote || rec.word || rec.title || rec.id,
          contextSentence: rec.contextSentence || '',
          etymology: rec.etymology || '',
          synonyms: rec.synonyms || [],
          visual: rec.visual || null,
          detail: rec.userNote && rec.definition ? rec.userNote : '',
        });
      }
      continue;
    }

    const canonical = getConceptCanonicalId(rec.id);
    if (conceptMap.has(canonical)) {
      pushConcept(canonical, rec, reviewState.filterBookId || '');
    } else if (rec.drills?.length) {
      pushInlineDrills(rec.id, rec.title || rec.id, rec.drills, rec);
    } else if (!addedConcepts.has(rec.id)) {
      addedConcepts.add(rec.id);
      conceptCards.push({
        id: `concept:${rec.id}`,
        type: 'qa',
        conceptId: rec.id,
        conceptTitle: rec.title || rec.id,
        bookId: prov.bookId,
        bookTitle: prov.bookTitle,
        chapterCode: prov.chapterCode,
        chapterNumber: prov.chapterNumber,
        section: ANN_CATEGORY_LABELS[rec.category] || 'Conceito',
        blockIndex: prov.blockIndex,
        front: rec.title || rec.id,
        back: rec.definition || rec.userNote || rec.id,
        contextSentence: rec.contextSentence || '',
        etymology: rec.etymology || '',
        synonyms: rec.synonyms || [],
        visual: rec.visual || null,
        detail: rec.userNote && rec.definition ? rec.userNote : '',
      });
    }
  }

  // 2. Explicitly user-saved highlight cards created inside the Reader
  for (const h of gistSync.listHighlights()) {
    if (!h.isCard) continue;
    if (reviewState.filterBookId && h.bookId !== reviewState.filterBookId) continue;
    if (reviewState.filterChapterCode && h.chapterCode !== reviewState.filterChapterCode) continue;
    const meta = lookupChapterMeta(h.bookId, h.chapterCode);
    const bookTitle = h.bookTitle || meta.bookTitle || '';
    if (h.conceptId && conceptMap.has(getConceptCanonicalId(h.conceptId))) {
      const cid = getConceptCanonicalId(h.conceptId);
      pushConcept(cid, gistSync.getConceptRecord(cid) || { books: [h.bookId], chapterCode: h.chapterCode, chapterNumber: h.chapterNumber || meta.chapterNumber, blockIndex: h.blockIndex }, h.bookId);
      continue;
    }
    const base = {
      id: h.id,
      bookId: h.bookId,
      bookTitle,
      chapterCode: h.chapterCode,
      chapterNumber: h.chapterNumber || meta.chapterNumber || 0,
      section: h.section || '',
      blockIndex: h.blockIndex,
    };
    if (h.cardFront && h.cardBack) {
      passageCards.push({
        ...base,
        type: 'qa',
        front: h.cardFront,
        back: h.cardBack,
        detail: h.cardDetail || h.userNote || '',
      });
    } else {
      passageCards.push({
        ...base,
        type: 'passage',
        quote: h.quote,
        context: [h.userNote, h.ai?.explanation].filter(Boolean).join(' · '),
      });
    }
  }

  return [...conceptCards, ...passageCards];
}

function updateReviewBadge() {
  const badge = $('#review-badge');
  if (!badge) return;
  const savedFilterBook = reviewState.filterBookId;
  const savedFilterCh = reviewState.filterChapterCode;
  reviewState.filterBookId = null;
  reviewState.filterChapterCode = null;
  const cards = assembleReviewCards();
  reviewState.filterBookId = savedFilterBook;
  reviewState.filterChapterCode = savedFilterCh;
  const fsrsMap = gistSync.getFsrsMap();
  const now = new Date();
  const count = cards.filter(c => isCardDue(fsrsMap[c.id], now)).length;
  badge.hidden = count <= 0;
  badge.textContent = count > 99 ? '99+' : String(count);
}

function scrollReviewActionsIntoView() {
  if (window.innerWidth >= 900 || !document.body.classList.contains('has-mini-player')) return;
  requestAnimationFrame(() => {
    const el = content.querySelector('.review-actions');
    if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

function drawReviewView() {
  const cards = assembleReviewCards();
  const fsrsMap = gistSync.getFsrsMap();
  const now = new Date();
  const dueCards = cards.filter(c => isCardDue(fsrsMap[c.id], now));
  const activePool = reviewState.mode === 'due' ? dueCards : cards;
  if (reviewState.index < 0) reviewState.index = 0;
  if (activePool.length > 0 && reviewState.index > activePool.length && reviewState.mode === 'all') {
    reviewState.index = activePool.length;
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
  updateReviewBadge();
  preloader.warmReviewLookahead(activePool, reviewState.index, mapCatalog);
}

function renderReviewPage() {
  drawReviewView();
}

function closeReaderView({ popHistory = false, clearHash = true } = {}) {
  stopReaderWordSyncLoop();
  stopSpeakText();
  neuralTTS.stop();
  conceptPopoverState = null;
  if (!reader.isOpen) {
    reader.close();
    return;
  }
  telemetry.onReaderClose();
  reader.close();
  if (popHistory && history.state?.layer === 'reader' && history.state?.pushed) {
    ignoreNextPop = true;
    history.back();
  } else if (clearHash && /^#read\//.test(location.hash || '')) {
    history.replaceState(null, '', `#${view}`);
  }
}

function openReviewFor(bookId = null, chapterCode = null) {
  const fromReader = reader.isOpen;
  const hadModal = modal.open || history.state?.layer === 'modal';
  stopReaderWordSyncLoop();
  stopSpeakText();
  if (player.playing) player.pause();
  neuralTTS.stop();
  closeReaderView({ clearHash: false });
  if (modal.open) { modalReturn = null; modal.close(); }
  reviewState.filterBookId = bookId;
  reviewState.filterChapterCode = chapterCode;
  reviewState.mode = 'due';
  reviewState.index = 0;
  reviewState.revealed = false;
  reviewState.picked = null;
  view = 'review';
  if (fromReader) history.pushState({ layer: 'review', pushed: true }, '', '#review');
  else if (hadModal) history.replaceState(null, '', '#review');
  else if (location.hash !== '#review') location.hash = 'review';
  render();
  window.scrollTo(0, 0);
}

// ================= ANOTAÇÕES, CONCEITOS LINGQ, RODAPÉS E GRIFOS =================
const ANN_CATEGORY_LABELS = {
  vocabulario: 'Vocabulário',
  historico: 'História',
  referencia: 'Referência',
  conceito: 'Conceito',
  pessoa: 'Pessoa',
  lugar: 'Lugar',
};

const CONCEPT_STATUS_LABELS = {
  new: 'Novo',
  learning: 'Aprendendo',
  known: 'Conhecido',
  ignored: 'Ignorado',
};

function renderConceptVisual(visual, fallbackAlt) {
  if (!visual?.src) return '';
  const kindCls = visual.kind === 'portrait' ? 'is-portrait' : visual.kind === 'chart' ? 'is-chart' : 'is-photo';
  const caption = visual.caption ? e(visual.caption) : '';
  const credit = visual.credit ? `<span class="ann-credit">${e(visual.credit)}</span>` : '';
  return `<figure class="ann-visual ${kindCls}"><img src="${e(visual.src)}" alt="${e(visual.caption || fallbackAlt)}" loading="lazy" referrerpolicy="no-referrer">${caption || credit ? `<figcaption>${caption}${credit}</figcaption>` : ''}</figure>`;
}

function showFootnoteSheet(fnId) {
  const fn = reader.getFootnoteById(fnId);
  if (!fn) return;
  pauseAudioForReadingInteraction();
  const label = fn.kind === 'translator' ? `Nota ${fn.marker} · Tradutor` : `Nota ${fn.marker} · Autor`;
  const body = (fn.paragraphs || []).map((p, i) => `<p class="ann-body">${reader.renderFootnotePara(fn.id, i, p)}</p>`).join('');
  showModal(label, body, '', { pushHistory: true });
}

function getMergedConceptsList() {
  const seen = new Set();
  const list = [];
  for (const con of conceptMap.values()) {
    seen.add(con.id);
    const rec = gistSync.getConceptRecord(con.id);
    const booksSet = new Set([...(con.match?.books || []), ...(rec?.books || [])]);
    list.push({
      id: con.id,
      title: con.title || con.id,
      category: con.category || 'conceito',
      personMeta: con.personMeta || '',
      general: con.general || '',
      aliases: con.aliases || [],
      visual: con.visual || rec?.visual || null,
      geo: con.geo || rec?.geo || null,
      etymology: con.etymology || rec?.etymology || '',
      synonyms: con.synonyms || rec?.synonyms || [],
      contextSentence: rec?.contextSentence || '',
      rootConcept: con.rootConcept || rec?.rootConcept || null,
      status: rec?.status || 'new',
      level: rec?.level || 0,
      isCard: Boolean(rec?.isCard),
      source: rec?.source || '',
      userNote: rec?.userNote || '',
      books: [...booksSet],
      seenIn: rec?.seenIn || {},
      chapterCode: rec?.chapterCode || '',
      blockIndex: rec?.blockIndex ?? null,
      isUserTerm: false,
      drills: con.drills || [],
    });
  }
  for (const rec of gistSync.listConceptRecords()) {
    if (!rec?.id) continue;
    const canonical = getConceptCanonicalId(rec.conceptId || rec.id);
    if (seen.has(rec.id) || (rec.conceptId && seen.has(canonical))) continue;
    seen.add(rec.id);
    const isVocab = rec.kind === 'vocab' || rec.id.startsWith('vocab:');
    list.push({
      id: rec.id,
      title: rec.word || rec.title || rec.id.replace(/^(vocab|custom):/, ''),
      category: rec.category || (isVocab ? 'vocabulario' : 'conceito'),
      personMeta: rec.personMeta || '',
      general: rec.definition || rec.general || '',
      aliases: rec.aliases || [],
      visual: rec.visual || null,
      geo: rec.geo || null,
      etymology: rec.etymology || '',
      synonyms: rec.synonyms || [],
      contextSentence: rec.contextSentence || '',
      rootConcept: rec.rootConcept || null,
      status: rec.status || 'learning',
      level: rec.level || 1,
      isCard: Boolean(rec.isCard),
      source: rec.source || 'explicit',
      userNote: rec.userNote || '',
      books: rec.books || [],
      seenIn: rec.seenIn || {},
      chapterCode: rec.chapterCode || '',
      blockIndex: rec.blockIndex ?? null,
      isUserTerm: true,
      drills: rec.drills || [],
    });
  }
  return list;
}

function getConceptJumpLocation(item) {
  const bookIds = Object.keys(item.seenIn || {});
  const bookId = bookIds[0] || (item.books || [])[0] || '';
  if (!bookId) return null;
  const seen = item.seenIn?.[bookId];
  const chapterCode = seen?.firstChapter || item.chapterCode || '';
  if (!chapterCode) return null;
  const blockIndex = seen?.firstBlock != null ? seen.firstBlock : (item.blockIndex != null ? item.blockIndex : 0);
  return { bookId, chapterCode, blockIndex };
}

function composeSelfContainedDef(dictResult) {
  if (!dictResult) return '';
  const trText = String(dictResult.translation || '').trim();
  const firstDef = String(dictResult.senses?.[0]?.def || '').trim();
  if (trText && firstDef && trText.toLowerCase() !== firstDef.toLowerCase()) {
    return `${trText} (${firstDef})`;
  }
  if (trText) return trText;
  const root = dictResult.rootConcept;
  if (root?.title && root?.summary) {
    if (!firstDef) return `${root.title}: ${root.summary}`;
    if (firstDef.length < 130 && !firstDef.toLowerCase().includes(root.summary.slice(0, 24).toLowerCase())) {
      return `${firstDef} ${root.title}: ${root.summary}`;
    }
  }
  return firstDef;
}

function ensurePopoverConceptSaved(patch = {}) {
  if (!conceptPopoverState) return null;
  const st = conceptPopoverState;
  const prov = activeReaderProvenance(st.blockIndex);
  if (st.conceptId && !st.isNewCustom) {
    const rec = gistSync.saveConceptState(st.conceptId, {
      ...patch,
      source: 'explicit',
      ...prov,
    });
    reader.refreshConceptState(st.conceptId);
    return rec;
  }
  const clean = cleanTermText(st.term);
  if (!clean) return null;
  const dr = st.dictResult;
  const def = composeSelfContainedDef(dr);
  const targetTitle = dr?.word || clean;
  const isSingle = !targetTitle.includes(' ') && !clean.includes(' ');
  const aliases = [...new Set([clean, st.surface, st.properPhrase, dr?.word, dr?.lemma].map(v => cleanTermText(v)).filter(Boolean))];
  const metaPayload = {
    definition: def,
    category: dr?.kind || (isSingle ? 'vocabulario' : 'conceito'),
    personMeta: dr?.personMeta || '',
    etymology: dr?.etymology || '',
    translation: dr?.translation || '',
    phonetic: dr?.phonetic || '',
    lang: dr?.lang || reader.book?.language || '',
    synonyms: dr?.synonyms || [],
    contextSentence: st.contextSentence || '',
    visual: dr?.visual || null,
    geo: dr?.geo || null,
    rootConcept: dr?.rootConcept || null,
    aliases,
    status: patch.status || 'learning',
    isCard: patch.isCard ?? false,
    userNote: patch.userNote,
    ...prov,
  };
  const rec = isSingle
    ? gistSync.saveVocabWord(targetTitle, metaPayload)
    : gistSync.saveCustomConcept({ title: targetTitle, ...metaPayload });
  if (rec) {
    st.conceptId = rec.id;
    st.isNewCustom = false;
    reader.rebuildConceptIndex({ rerender: true });
  }
  return rec;
}

function renderEnrichedDictExtras({ rootConcept, etymology, synonyms, expressions, contextSentence }) {
  const rootHtml = rootConcept?.title && rootConcept?.summary
    ? `<div class="pop-root-box"><h4>Base: ${e(rootConcept.title)}</h4><p>${e(rootConcept.summary)}</p></div>`
    : '';
  const etymHtml = etymology ? `<p class="pop-etym"><strong>Origem:</strong> ${e(etymology)}</p>` : '';
  const synHtml = Array.isArray(synonyms) && synonyms.length
    ? `<div class="pop-chips"><span class="pop-chips-label">Sinônimos:</span>${synonyms.slice(0, 4).map(s => `<span class="chip">${e(s)}</span>`).join('')}</div>`
    : '';
  const exprHtml = Array.isArray(expressions) && expressions.length
    ? `<p class="pop-expr"><strong>Expressão:</strong> ${e(expressions[0])}</p>`
    : '';
  const quoteHtml = contextSentence
    ? `<blockquote class="pop-quote-cue">${e(contextSentence)}</blockquote>`
    : '';
  return `${rootHtml}${etymHtml}${synHtml}${exprHtml}${quoteHtml}`;
}

function renderActiveConceptPopover({ show = false, anchorEl = null, rect = null } = {}) {
  if (!conceptPopoverState || (!show && !reader.popoverOpen)) return;
  const st = conceptPopoverState;
  const cid = st.conceptId;
  const conEntry = cid ? reader.conceptIndex?.lexicon?.byId.get(cid) : null;
  const rec = cid ? gistSync.getConceptRecord(cid) : null;
  const occs = cid ? (reader.conceptIndex?.byConcept.get(cid) || []) : [];
  const curOcc = occs[st.occIdx] || occs[0] || null;
  const dr = st.dictResult;

  const title = conEntry?.title || rec?.word || rec?.title || dr?.word || st.term;
  const category = conEntry?.category || rec?.category || dr?.kind || (st.term?.includes(' ') ? 'conceito' : 'vocabulario');
  const catLabel = ANN_CATEGORY_LABELS[category] || 'Conceito';
  const status = rec?.status || 'new';
  const isCard = Boolean(rec?.isCard);
  const general = conEntry?.general || rec?.definition || '';
  const bookContext = curOcc?.bookContext || '';
  const visualObj = curOcc?.visual || conEntry?.visual || rec?.visual || dr?.visual || null;
  const geoObj = conEntry?.geo || rec?.geo || dr?.geo || null;
  const visualHtml = renderConceptVisual(visualObj, title);
  const userNote = rec?.userNote || '';
  const personMeta = conEntry?.personMeta || rec?.personMeta || dr?.personMeta || '';
  const syllables = dr?.syllables || '';
  const phonetic = dr?.phonetic || rec?.phonetic || '';
  const translationText = dr?.translation || rec?.translation || '';
  const translationAlts = Array.isArray(dr?.translationAlts) ? dr.translationAlts : [];
  const bookLang = reader.book?.language || rec?.lang || dr?.lang || 'pt-BR';
  const isForeignItem = isForeignLang(bookLang) || Boolean(translationText) || Boolean(phonetic);
  const lemmaNote = dr?.lemma && dr.lemma.toLowerCase() !== String(st.term || '').toLowerCase() ? `Forma de ${dr.lemma}` : '';
  const rootConcept = dr?.rootConcept || rec?.rootConcept || null;
  const etymology = dr?.etymology || rec?.etymology || '';
  const synonyms = dr?.synonyms?.length ? dr.synonyms : (rec?.synonyms || []);
  const expressions = dr?.expressions || [];
  const altWord = dr?.alternateWord || '';

  const occStepperHtml = occs.length > 1
    ? `
      <div class="pop-occ-nav" aria-label="Ocorrências">
        <button type="button" class="pop-occ-btn" data-reader-act="pop-occ-step" data-value="-1" aria-label="Anterior">${I('chevron-left')}</button>
        <span>${st.occIdx + 1}/${occs.length}</span>
        <button type="button" class="pop-occ-btn" data-reader-act="pop-occ-step" data-value="1" aria-label="Próxima">${I('chevron-right')}</button>
      </div>
    `
    : '';

  const buildMediaHtml = () => {
    if (geoObj && Number.isFinite(Number(geoObj.lat)) && Number.isFinite(Number(geoObj.lon))) {
      const hasPhoto = Boolean(visualObj?.src);
      const tab = hasPhoto && st.placeMediaTab === 'photo' ? 'photo' : 'map';
      const switchHtml = hasPhoto
        ? `<div class="pop-media-switch" role="tablist">
            <button type="button" class="${tab === 'map' ? 'active' : ''}" data-reader-act="pop-place-tab" data-value="map">Mapa</button>
            <button type="button" class="${tab === 'photo' ? 'active' : ''}" data-reader-act="pop-place-tab" data-value="photo">Foto</button>
          </div>`
        : '';
      const activeMedia = tab === 'photo'
        ? visualHtml
        : renderLiveMapHTML({
            lat: geoObj.lat,
            lon: geoObj.lon,
            zoom: st.mapZoom ?? geoObj.zoom ?? 6,
            mode: 'labeled',
            theme: reader.prefs.theme,
            label: title,
            region: geoObj.region || '',
            interactive: true,
          });
      return `${switchHtml}${activeMedia}`;
    }
    return visualHtml;
  };

  let bodyHtml = '';
  if (st.isTranslationSheet) {
    const tr = st.translationResult;
    bodyHtml = `
      <div class="pop-tr-source">
        <p>${e(st.term)}</p>
        <button type="button" class="pop-speak-btn" data-reader-act="pop-speak" data-word="${e(st.term)}" data-lang="${e(bookLang)}" aria-label="Ouvir trecho">${I('volume')} Ouvir</button>
      </div>
      <div class="pop-tr-box">
        ${st.loadingDict ? '<p class="pop-muted">Traduzindo...</p>' : tr?.text ? `<p class="pop-tr-text">${e(tr.text)}</p>${tr.source ? `<span class="dict-source">Fonte: ${e(tr.source)}</span>` : ''}` : '<p class="pop-muted">Tradução indisponível agora.</p>'}
      </div>
      ${!st.loadingDict && tr?.text ? `
        <div class="pop-tr-actions">
          <button type="button" class="button secondary" data-reader-act="pop-tr-highlight">${I('highlighter')} Grifar</button>
          <button type="button" class="button" data-reader-act="pop-tr-card">${I('review')} Card</button>
        </div>
      ` : ''}
    `;
  } else if (st.loadingDict) {
    bodyHtml = '<p class="pop-muted">Buscando definição...</p>';
  } else if (st.isNewCustom && !dr) {
    const isMulti = st.term.includes(' ');
    bodyHtml = `
      <p class="pop-muted">${isMulti ? 'Expressão personalizada.' : 'Sem definição no dicionário.'}</p>
      <form id="pop-custom-form" class="pop-custom-form">
        <input type="text" name="definition" placeholder="Definição curta (opcional)" autocomplete="off">
        <textarea name="userNote" rows="2" placeholder="Nota pessoal (opcional)"></textarea>
        <button type="submit" class="button" style="width:100%">${I('review')} Salvar conceito</button>
      </form>
    `;
  } else if (dr && !general) {
    const altHtml = altWord
      ? `<button type="button" class="pop-alt-chip" data-reader-act="pop-lookup-alt" data-word="${e(altWord)}">Ver "${e(altWord)}"</button>`
      : '';
    const trRowHtml = translationText
      ? `<div class="pop-tr-inline">
          <strong class="pop-tr-main">${e(translationText)}</strong>
          ${translationAlts.length ? `<span class="pop-tr-alts">${e(translationAlts.slice(0, 4).join(', '))}</span>` : ''}
        </div>`
      : '';
    const sensesHtml = (dr.senses || []).slice(0, 3).map(s => `
      <div class="dict-sense">
        ${s.pos ? `<span class="dict-pos">${e(s.pos)}</span>` : ''}
        <p class="dict-def">${e(s.def)}</p>
        ${s.example ? `<p class="dict-example">${e(s.example)}</p>` : ''}
      </div>
    `).join('');
    const ctxTrHtml = isForeignItem && st.contextSentence
      ? `<div class="pop-ctx-wrap">
          <blockquote class="pop-quote-cue">${e(st.contextSentence)}</blockquote>
          ${st.contextTranslation
            ? `<p class="pop-ctx-tr">${e(st.contextTranslation)}</p>`
            : `<button type="button" class="pop-ctx-btn" data-reader-act="pop-translate-ctx">${I('languages')} ${st.translatingCtx ? 'Traduzindo...' : 'Traduzir frase'}</button>`}
        </div>`
      : '';
    bodyHtml = `
      ${trRowHtml}
      ${altHtml}
      ${buildMediaHtml()}
      ${sensesHtml}
      ${renderEnrichedDictExtras({ rootConcept, etymology, synonyms, expressions, contextSentence: '' })}
      ${ctxTrHtml}
      <p class="dict-source">Fonte: ${e(dr.source)}</p>
    `;
  } else {
    bodyHtml = `
      ${translationText ? `<div class="pop-tr-inline"><strong class="pop-tr-main">${e(translationText)}</strong></div>` : ''}
      ${buildMediaHtml()}
      ${general ? `<p class="pop-body">${e(general)}</p>` : ''}
      ${renderEnrichedDictExtras({ rootConcept, etymology, synonyms, expressions, contextSentence: rec?.contextSentence || '' })}
      ${bookContext ? `<div class="hl-ai-box pop-context"><h4>Neste livro</h4><p>${e(bookContext)}</p></div>` : ''}
      ${st.hlId ? `<button type="button" class="pop-hl-chip" data-reader-act="pop-open-hl" data-hl-id="${e(st.hlId)}">${I('highlighter')} Ver grifo</button>` : ''}
      ${userNote ? `<div class="pop-user-note"><strong>Nota:</strong> ${e(userNote)}</div>` : ''}
      <form id="pop-note-form" class="pop-note-form" hidden>
        <textarea name="note" rows="2" placeholder="Sua nota pessoal...">${e(userNote)}</textarea>
        <button type="submit" class="button secondary">Salvar nota</button>
      </form>
    `;
  }

  const statesBar = (!st.isTranslationSheet && (!st.isNewCustom || dr)) ? `
    <div class="pop-footer">
      <div class="pop-state-group" role="group" aria-label="Estado">
        ${[
          ['new', 'Novo'],
          ['learning', 'Aprend.'],
          ['known', 'Sei'],
          ['ignored', 'Ignorar'],
        ].map(([id, lbl]) => `
          <button type="button" class="pop-state-btn is-${id} ${status === id ? 'active' : ''}" data-reader-act="pop-status" data-status="${id}">${lbl}</button>
        `).join('')}
      </div>
      <div class="pop-footer-row">
        <button type="button" class="pop-card-btn ${isCard ? 'active' : ''}" data-reader-act="pop-toggle-card">${I('review')} ${isCard ? 'Na revisão' : 'Card'}</button>
        ${!st.isNewCustom ? `<button type="button" class="pop-note-toggle" data-reader-act="pop-toggle-note">${userNote ? 'Editar nota' : 'Nota'}</button>` : ''}
      </div>
    </div>
  ` : '';

  const speakBtnHtml = !st.isTranslationSheet && isForeignItem && title
    ? `<button type="button" class="pop-speak-icon" data-reader-act="pop-speak" data-word="${e(title)}" data-lang="${e(bookLang)}" data-audio="${e(dr?.audioUrl || '')}" aria-label="Ouvir pronúncia">${I('volume')}</button>`
    : '';
  const html = `
    <div class="pop-handle" aria-hidden="true"></div>
    <div class="pop-head">
      <div class="pop-head-info">
        <div class="pop-title-row"><h3>${e(st.isTranslationSheet ? 'Tradução' : title)}</h3>${speakBtnHtml}</div>
        <div class="pop-meta">
          <span class="ann-cat">${e(st.isTranslationSheet ? `${normalizeLang(bookLang).toUpperCase()} para PT` : catLabel)}</span>
          ${phonetic ? `<span class="pop-phonetic">${e(phonetic)}</span>` : ''}
          ${personMeta ? `<span class="pop-person-meta">${e(personMeta)}</span>` : ''}
          ${syllables ? `<span class="pop-syllables">${e(syllables)}</span>` : ''}
          ${lemmaNote ? `<span class="pop-lemma-note">${e(lemmaNote)}</span>` : ''}
        </div>
      </div>
      ${occStepperHtml}
      <button type="button" class="icon-button pop-close" data-reader-act="close-concept-popover" aria-label="Fechar">${I('close')}</button>
    </div>
    <div class="pop-scroll">${bodyHtml}</div>
    ${statesBar}
  `;

  const prevPop = !show ? reader.root.querySelector('#reader-concept-popover') : null;
  const prevKey = prevPop?.dataset?.popKey || '';
  const nextKey = st.isTranslationSheet ? `tr:${st.term}` : (cid || `w:${st.term}`);
  const wasSpeaking = !show && Boolean(prevPop?.querySelector('[data-reader-act="pop-speak"].is-speaking'));
  const prevScrollTop = !show ? (prevPop?.querySelector('.pop-scroll')?.scrollTop || 0) : 0;

  if (show) reader.showConceptPopover(html, { anchorEl, rect });
  else reader.updateConceptPopover(html);

  const livePop = reader.root.querySelector('#reader-concept-popover');
  if (livePop) {
    livePop.dataset.popKey = nextKey;
    if (!show && prevKey === nextKey) {
      const scroller = livePop.querySelector('.pop-scroll');
      if (scroller && prevScrollTop > 0) scroller.scrollTop = prevScrollTop;
      if (wasSpeaking) livePop.querySelector('[data-reader-act="pop-speak"]')?.classList.add('is-speaking');
    }
  }
}

function openReaderConceptPopover({ conceptId, occId = '', hlId = '', anchorEl = null, rect = null } = {}) {
  const cid = getConceptCanonicalId(conceptId);
  if (!cid) return;
  pauseAudioForReadingInteraction();
  stopSpeakText();
  const occs = reader.conceptIndex?.byConcept.get(cid) || [];
  let occIdx = occId ? occs.findIndex(o => o.occId === occId) : 0;
  if (occIdx < 0) occIdx = 0;
  const rawBlk = occs[occIdx]?.blockIndex;
  const conEntry = reader.conceptIndex?.lexicon?.byId.get(cid);
  const rec = gistSync.getConceptRecord(cid);
  const geo = conEntry?.geo || rec?.geo || null;
  conceptPopoverVersion++;
  conceptPopoverState = {
    conceptId: cid,
    term: occs[occIdx]?.surface || cid,
    occIdx,
    hlId,
    blockIndex: rawBlk != null && rawBlk >= 0 ? rawBlk : 0,
    isNewCustom: false,
    loadingDict: false,
    dictResult: null,
    mapZoom: geo?.zoom || 6,
    placeMediaTab: 'map',
  };
  renderActiveConceptPopover({ show: true, anchorEl, rect });
  const speakTerm = conEntry?.title || rec?.title || conceptPopoverState.term || '';
  if (speakTerm && isForeignLang(reader.book?.language || 'pt-BR')) {
    prewarmPronunciation(speakTerm, reader.book.language);
    neuralTTS.prewarmWord(speakTerm, reader.book.language);
  }
}

function openReaderWordLookup(hitOrTerm, opts = {}) {
  pauseAudioForReadingInteraction();
  stopSpeakText();
  const isObj = hitOrTerm && typeof hitOrTerm === 'object';
  const rawTerm = isObj ? hitOrTerm.word : hitOrTerm;
  const blockIndex = isObj ? (hitOrTerm.blockIndex ?? 0) : (opts.blockIndex ?? 0);
  const rect = isObj ? (hitOrTerm.rect || null) : (opts.rect || null);
  const anchorEl = isObj ? (hitOrTerm.anchorEl || null) : (opts.anchorEl || null);
  const surface = isObj ? (hitOrTerm.surface || rawTerm) : (opts.surface || rawTerm);
  const forceSingleWord = Boolean(opts.forceSingleWord);
  const properPhrase = forceSingleWord ? '' : (isObj ? (hitOrTerm.properPhrase || '') : (opts.properPhrase || ''));
  const isCapitalized = isObj ? Boolean(hitOrTerm.isCapitalized) : Boolean(opts.isCapitalized);
  const isSentenceStart = isObj ? Boolean(hitOrTerm.isSentenceStart) : Boolean(opts.isSentenceStart);
  const contextSentence = isObj
    ? (hitOrTerm.contextSentence || '')
    : (opts.contextSentence || extractContextSentence(reader.textData?.blocks?.[blockIndex]?.text || '', rawTerm));

  const cleaned = cleanTermText(rawTerm);
  if (!cleaned) return;

  // Check curated index with proper phrase first, then single word
  const hit = (properPhrase ? reader.conceptIndex?.resolveTerm(properPhrase) : null)
    || reader.conceptIndex?.resolveTerm(cleaned);
  if (hit) {
    const occs = reader.conceptIndex.byConcept.get(hit.id) || [];
    const nearOcc = occs.find(o => o.blockIndex === blockIndex) || occs[0];
    openReaderConceptPopover({ conceptId: hit.id, occId: nearOcc?.occId || '', anchorEl, rect });
    return;
  }

  const bookLang = reader.book?.language || 'pt-BR';
  const queryWordCount = (properPhrase || cleaned).split(/\s+/).filter(Boolean).length;
  const shouldLookup = queryWordCount <= 5;
  const cachedHit = shouldLookup ? peekWordCache(cleaned, {
    surface,
    properPhrase,
    isCapitalized,
    isSentenceStart,
    bookGlossary: reader.bookGlossary,
    forceSingleWord,
    lang: bookLang,
  }) : null;
  const version = ++conceptPopoverVersion;
  conceptPopoverState = {
    conceptId: '',
    term: cachedHit?.word || properPhrase || cleaned,
    surface,
    properPhrase,
    isCapitalized,
    isSentenceStart,
    contextSentence,
    occIdx: 0,
    hlId: '',
    blockIndex,
    isNewCustom: true,
    loadingDict: shouldLookup && !cachedHit,
    dictResult: cachedHit || null,
    mapZoom: cachedHit?.geo?.zoom || 6,
    placeMediaTab: cachedHit?.geo ? 'map' : 'photo',
  };
  renderActiveConceptPopover({ show: true, anchorEl, rect });
  if (isForeignLang(bookLang)) {
    prewarmPronunciation(cleaned, bookLang, cachedHit?.audioUrl || '');
    neuralTTS.prewarmWord(cleaned, bookLang);
  }

  if (shouldLookup && (!cachedHit || cachedHit.partial)) {
    void lookupWord(cleaned, {
      surface,
      properPhrase,
      isCapitalized,
      isSentenceStart,
      contextSentence,
      bookGlossary: reader.bookGlossary,
      forceSingleWord,
      lang: bookLang,
      onPartial: partial => {
        if (version !== conceptPopoverVersion || !reader.popoverOpen || !conceptPopoverState || !partial) return;
        conceptPopoverState.loadingDict = false;
        conceptPopoverState.dictResult = partial;
        if (partial.word) conceptPopoverState.term = partial.word;
        if (partial.geo?.zoom) conceptPopoverState.mapZoom = partial.geo.zoom;
        if (partial.geo) conceptPopoverState.placeMediaTab = 'map';
        renderActiveConceptPopover();
      },
    }).then(res => {
      if (version !== conceptPopoverVersion || !reader.popoverOpen || !conceptPopoverState) return;
      if (res?.lemma || res?.word) {
        const idxHit = (res.word ? reader.conceptIndex?.resolveTerm(res.word) : null)
          || (res.lemma ? reader.conceptIndex?.resolveTerm(res.lemma) : null);
        if (idxHit) {
          openReaderConceptPopover({ conceptId: idxHit.id, anchorEl, rect });
          return;
        }
      }
      conceptPopoverState.loadingDict = false;
      conceptPopoverState.dictResult = res || conceptPopoverState.dictResult || null;
      if (res?.word) conceptPopoverState.term = res.word;
      if (res?.geo?.zoom) conceptPopoverState.mapZoom = res.geo.zoom;
      conceptPopoverState.placeMediaTab = res?.geo ? 'map' : 'photo';
      renderActiveConceptPopover();
    });
  }
}

function showAnnotationSheet(annId) {
  const ann = reader.getAnnotationById(annId);
  if (!ann) return;
  openReaderConceptPopover({ conceptId: ann.conceptId || ann.id, occId: ann.occId || '' });
}

function showConceptDetailSheet(conceptId) {
  const all = getMergedConceptsList();
  const c = all.find(x => x.id === conceptId || x.id === getConceptCanonicalId(conceptId));
  if (!c) return;
  const catLabel = ANN_CATEGORY_LABELS[c.category] || 'Conceito';
  const statusLabel = CONCEPT_STATUS_LABELS[c.status] || 'Novo';
  const mapHtml = c.geo && Number.isFinite(Number(c.geo.lat)) && Number.isFinite(Number(c.geo.lon))
    ? renderLiveMapHTML({ lat: c.geo.lat, lon: c.geo.lon, zoom: c.geo.zoom || 6, mode: 'labeled', theme: settings.readerTheme || (settings.darkMode ? 'amoled' : 'paper'), label: c.title, region: c.geo.region || '', interactive: false })
    : '';
  const visualHtml = renderConceptVisual(c.visual, c.title);
  const loc = getConceptJumpLocation(c);

  showModal(c.title, `
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
      <span class="ann-cat" style="margin:0">${e(catLabel)}</span>
      <span class="chip">${e(statusLabel)}</span>
      ${c.personMeta ? `<span style="font-size:12px;color:var(--muted)">${e(c.personMeta)}</span>` : ''}
    </div>
    ${mapHtml}
    ${c.general ? `<p class="ann-body">${e(c.general)}</p>` : ''}
    ${visualHtml}
    ${renderEnrichedDictExtras({ rootConcept: c.rootConcept, etymology: c.etymology, synonyms: c.synonyms, contextSentence: c.contextSentence })}
    <form id="concept-note-form" class="note-form">
      <input type="hidden" name="conceptId" value="${e(c.id)}">
      <label class="field">Nota pessoal<textarea name="note" rows="2" placeholder="Adicione uma observação">${e(c.userNote || '')}</textarea></label>
      <button type="submit" class="button secondary">Salvar nota</button>
    </form>
    <div class="modal-actions" style="flex-wrap:wrap">
      ${c.isCard
        ? `<button class="button outline" data-act="remove-concept-card" data-id="${e(c.id)}">Remover card</button>`
        : `<button class="button" data-act="save-concept-card" data-id="${e(c.id)}">${I('review')} Salvar card</button>`
      }
      ${c.status !== 'known'
        ? `<button class="button outline" data-act="mark-concept-known" data-id="${e(c.id)}">${I('check')} Conhecido</button>`
        : ''
      }
      ${c.status !== 'ignored'
        ? `<button class="button outline" data-act="mark-concept-ignored" data-id="${e(c.id)}">Ignorar</button>`
        : ''
      }
      ${loc ? `<button class="button secondary" data-act="open-reader-block" data-book-id="${e(loc.bookId)}" data-chapter="${e(loc.chapterCode)}" data-block="${loc.blockIndex}">${I('book-open')} Texto</button>` : ''}
    </div>
  `, '', { pushHistory: true });
}

function renderConcepts() {
  const all = getMergedConceptsList();
  const bookScoped = conceptBookFilter === 'all'
    ? all
    : all.filter(c => c.books.includes(conceptBookFilter));
  const counts = {
    all: bookScoped.length,
    new: bookScoped.filter(c => c.status === 'new').length,
    learning: bookScoped.filter(c => c.status === 'learning').length,
    known: bookScoped.filter(c => c.status === 'known').length,
    ignored: bookScoped.filter(c => c.status === 'ignored').length,
    cards: bookScoped.filter(c => c.isCard).length,
  };
  const visible = bookScoped.filter(c => {
    if (conceptFilter === 'new' && c.status !== 'new') return false;
    if (conceptFilter === 'learning' && c.status !== 'learning') return false;
    if (conceptFilter === 'known' && c.status !== 'known') return false;
    if (conceptFilter === 'ignored' && c.status !== 'ignored') return false;
    if (conceptFilter === 'cards' && !c.isCard) return false;
    if (query) {
      const hay = foldSearch(`${c.title} ${c.general} ${c.userNote} ${(c.aliases || []).join(' ')}`);
      if (!hay.includes(foldSearch(query))) return false;
    }
    return true;
  });

  const bookFiltersHtml = books.length > 1
    ? `<div class="filters concept-book-filters" role="group" aria-label="Livro">
        <button data-act="concept-book-filter" data-value="all" class="${conceptBookFilter === 'all' ? 'active' : ''}">Todos os livros</button>
        ${books.map(b => `<button data-act="concept-book-filter" data-value="${e(b.id)}" class="${conceptBookFilter === b.id ? 'active' : ''}">${e(b.title)}</button>`).join('')}
      </div>`
    : '';

  content.innerHTML =
    heading('Conceitos', `${counts.known + counts.learning}/${counts.all}`) +
    `<div class="shelf-toolbar" style="flex-direction:column;gap:8px">
      ${bookFiltersHtml}
      <div class="filters" role="group" aria-label="Filtro">
        ${[
          ['all', `Todos (${counts.all})`],
          ['new', `Novos (${counts.new})`],
          ['learning', `Aprendendo (${counts.learning})`],
          ['known', `Conhecidos (${counts.known})`],
          ['cards', `Cards (${counts.cards})`],
          ['ignored', `Ignorados (${counts.ignored})`],
        ].map(([id, lbl]) =>
          `<button data-act="concept-filter" data-value="${id}" class="${conceptFilter === id ? 'active' : ''}" aria-pressed="${conceptFilter === id}">${lbl}</button>`
        ).join('')}
      </div>
    </div>` +
    (visible.length
      ? visible.map(c => {
        const loc = getConceptJumpLocation(c);
        return `
          <article class="hl-card">
            <button style="text-align:left;width:100%;padding:0" data-act="open-concept-sheet" data-id="${e(c.id)}">
              <h3 style="margin:0 0 6px;font-family:var(--font-serif);font-size:17px">${e(c.title)}</h3>
              ${c.general ? `<p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:var(--muted)">${e(c.general)}</p>` : ''}
            </button>
            <div class="hl-footer">
              <span>${e(ANN_CATEGORY_LABELS[c.category] || 'Conceito')} · ${e(CONCEPT_STATUS_LABELS[c.status] || 'Novo')}${c.isCard ? ' · Card' : ''}${c.userNote ? ' · Nota' : ''}</span>
              <div class="hl-footer-actions">
                ${loc ? `<button class="icon-button" data-act="open-reader-block" data-book-id="${e(loc.bookId)}" data-chapter="${e(loc.chapterCode)}" data-block="${loc.blockIndex}" aria-label="Abrir no texto">${I('book-open')}</button>` : ''}
                <button class="icon-button ${c.isCard ? 'is-accent' : ''}" data-act="quick-concept-card" data-id="${e(c.id)}" aria-label="${c.isCard ? 'Remover card' : 'Salvar como card'}">${I('review')}</button>
                <button class="icon-button ${c.status === 'known' ? 'is-accent' : ''}" data-act="quick-concept-known" data-id="${e(c.id)}" aria-label="Alternar conhecido">${I('check')}</button>
              </div>
            </div>
          </article>
        `;
      }).join('')
      : empty('Sem conceitos', 'Ajuste o filtro ou leia um capítulo para adicionar conceitos e palavras.', 'review'));
}

async function showDictionarySheet(rawWord) {
  const cleaned = cleanWord(rawWord) || cleanTermText(rawWord);
  if (!cleaned) return;
  if (reader.isOpen) {
    openReaderWordLookup(cleaned, {
      surface: rawWord,
      properPhrase: String(rawWord || '').includes(' ') ? String(rawWord).trim() : '',
      isCapitalized: /^\p{Lu}/u.test(String(rawWord || '').trim()),
      blockIndex: reader._currentBlockIndex(),
    });
    return;
  }
  showModal(cleaned, '<p class="loading">Buscando definição...</p>', '', { pushHistory: true });
  const version = modalVersion;
  const res = await lookupWord(cleaned, {
    surface: rawWord,
    properPhrase: String(rawWord || '').includes(' ') ? String(rawWord).trim() : '',
    isCapitalized: /^\p{Lu}/u.test(String(rawWord || '').trim()),
  });
  if (version !== modalVersion || !modal.open) return;
  if (!res) {
    showModal(cleaned, `
      <p class="ann-body">Definição não encontrada agora.</p>
      <div class="modal-actions">
        <button class="button" data-act="save-vocab" data-word="${e(cleaned)}" data-def="">${I('review')} Salvar palavra</button>
      </div>
    `, '', { pushHistory: false });
    return;
  }
  const title = res.word || cleaned;
  const mapHtml = res.geo && Number.isFinite(Number(res.geo.lat)) && Number.isFinite(Number(res.geo.lon))
    ? renderLiveMapHTML({ lat: res.geo.lat, lon: res.geo.lon, zoom: res.geo.zoom || 6, mode: 'labeled', theme: settings.readerTheme || (settings.darkMode ? 'amoled' : 'paper'), label: title, region: res.geo.region || '', interactive: false })
    : '';
  const visualHtml = !mapHtml ? renderConceptVisual(res.visual, title) : '';
  const sensesHtml = (res.senses || []).map(s => `
    <div class="dict-sense">
      ${s.pos ? `<span class="dict-pos">${e(s.pos)}</span>` : ''}
      <p class="dict-def">${e(s.def)}</p>
    </div>
  `).join('');
  const saved = Boolean(gistSync.getConceptRecord(GistSync.vocabId(cleaned))?.isCard);
  const firstDef = composeSelfContainedDef(res);
  showModal(title, `
    ${res.personMeta ? `<p class="pop-person-meta" style="margin:0 0 8px">${e(res.personMeta)}</p>` : ''}
    ${mapHtml}
    ${visualHtml}
    ${sensesHtml}
    ${renderEnrichedDictExtras({ rootConcept: res.rootConcept, etymology: res.etymology, synonyms: res.synonyms, expressions: res.expressions })}
    <p class="dict-source">Fonte: ${e(res.source)}</p>
    <div class="modal-actions">
      ${saved
        ? `<button class="button outline" data-act="remove-vocab" data-word="${e(cleaned)}">Remover palavra</button>`
        : `<button class="button" data-act="save-vocab" data-word="${e(title)}" data-def="${e(firstDef)}">${I('review')} Salvar palavra</button>`}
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
  const stage = $('#summary-stage');
  stage?.querySelector('.summary-img-fallback')?.remove();
  const img = $('#summary-img');
  if (img) {
    img.hidden = false;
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
  pauseAudioForReadingInteraction();
  const idx = Math.max(0, Math.min(slides.length - 1, Number(startIdx) || 0));
  if (modal.open && modal.classList.contains('summary-modal') && summaryModalState && summaryModalState.slides === slides) {
    updateSummaryModalInPlace(idx);
    return;
  }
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
  summaryModalState = { slides, idx, title };
  soundscape.pageTurn();
  bindSummaryPanzoom();
  preloader.warmSummaryLookahead(slides, idx);
}

function showHighlightSheet(hlId) {
  const h = gistSync.state.highlights?.[hlId];
  if (!h || h.deleted) return;
  pauseAudioForReadingInteraction();
  if (h.ai && !h.aiSeen) {
    gistSync.markHighlightAiSeen(hlId);
    if (reader.isOpen) reader.refreshBlock(h.blockIndex);
  }

  let aiHtml = '';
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
  } else if (!h.userNote) {
    aiHtml = '<p class="hl-ai-pending">Explicação pendente.</p>';
  }

  const isSingleWord = h.quote && h.quote.split(/\s+/).length === 1;
  showModal('Grifo', `
    <blockquote class="rc-passage" style="margin-bottom:16px;font-size:16px">${e(h.quote)}</blockquote>
    <div id="hl-dict-slot"></div>
    ${aiHtml}
    <form id="hl-note-form" class="note-form">
      <input type="hidden" name="hlId" value="${e(h.id)}">
      <label class="field">Nota pessoal<textarea name="note" rows="2" placeholder="Sua anotação sobre este trecho">${e(h.userNote || '')}</textarea></label>
      <button type="submit" class="button secondary">Salvar nota</button>
    </form>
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
    const pct = d.status === 'complete' && !missing
      ? 100
      : d.totalBytes > 0
        ? Math.min(100, (d.bytes / d.totalBytes) * 100)
        : Math.min(100, ((d.completedTracks || 0) / Math.max(1, d.totalTracks || 1)) * 100);
    bar.style.width = `${pct}%`;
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
    (rows.length ? rows.map(bookmarkRow).join('') : empty('Sem marcadores', 'Use Marcar no leitor ou no player.', 'bookmark'));
}

function bookmarkRow(b) {
  const isReaderBm = b.kind === 'reader';
  const meta = isReaderBm
    ? `${e(b.note || 'Trecho marcado')}<br>${e(chapterShortLabel({ code: b.chapterCode, number: b.chapterNumber }))} · ${new Date(b.createdAt).toLocaleDateString('pt-BR')}`
    : `${e(b.note || 'Marcador salvo')}<br>${clock(b.absolute || 0)} · ${new Date(b.createdAt).toLocaleDateString('pt-BR')}`;
  return `<article class="bookmark-row">${I('bookmark')}<div class="row-body"><h3>${e(b.title)}</h3><p>${meta}</p></div><div class="row-actions"><button class="button outline" data-act="jump-bookmark" data-id="${e(b.id)}">${isReaderBm ? 'Ler' : 'Ouvir'}</button><button class="icon-button" data-act="delete-bookmark" data-id="${e(b.id)}" aria-label="Excluir marcador">${I('trash')}</button></div></article>`;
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
  const conceptTotal = getMergedConceptsList().filter(c => c.status !== 'new' || c.isUserTerm).length;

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
        <button class="more-item" data-view="concepts"><span class="more-item-icon">${I('concepts')}</span><strong>Conceitos${conceptTotal ? ` (${conceptTotal})` : ''}</strong><span class="more-item-arrow">${I('chevron-right')}</span></button>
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
        ${`<p class="error" id="sync-error-msg" ${gistSync.lastError ? '' : 'hidden'}>${e(gistSync.lastError || '')}</p>`}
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
        <select data-setting="speed">${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5].map(n => `<option value="${n}" ${settings.speed === n ? 'selected' : ''}>${n}×</option>`).join('')}</select>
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
    btn.classList.toggle('is-pending', st.status === 'pending' || st.status === 'offline' || st.status === 'ratelimit');
    btn.classList.toggle('is-error', st.status === 'error');
    if (st.status === 'local') {
      lbl.textContent = 'Modo local';
      btn.title = 'Configurar sincronização em Ajustes';
    } else if (st.status === 'syncing') {
      lbl.textContent = 'Sincronizando...';
      btn.title = 'Atualizando nuvem';
    } else if (st.status === 'ratelimit') {
      lbl.textContent = 'Aguardando limite';
      btn.title = st.lastError || 'Limite temporário do GitHub';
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
      pill.classList.toggle('offline', st.status === 'local' || st.status === 'offline' || st.status === 'error' || st.status === 'ratelimit');
      pill.textContent = st.status === 'local'
        ? 'Local'
        : st.status === 'syncing'
          ? 'Sincronizando...'
          : st.status === 'ratelimit'
            ? 'Aguardando limite'
            : st.status === 'offline'
              ? (st.dirty ? 'Pendente offline' : 'Offline')
              : st.status === 'error'
                ? 'Erro'
                : `Conectado${t ? ` · ${t}` : ''}`;
    }
    const errEl = content.querySelector('#sync-error-msg');
    if (errEl) {
      errEl.textContent = st.lastError || '';
      errEl.hidden = !st.lastError;
    }
  }
}

function syncSearchBar() {
  const searchable = ['library', 'downloads', 'concepts', 'highlights', 'bookmarks'].includes(view);
  if (!searchable) searchOpen = false;
  $('#topbar-main').hidden = searchOpen;
  $('#search-wrap').hidden = !searchOpen;
  $('#search-open').hidden = !searchable;
  const searchInput = $('#search');
  if (searchInput) {
    searchInput.placeholder = view === 'concepts'
      ? 'Conceitos, definições, notas'
      : 'Livros, autores, capítulos';
  }
  const topbar = $('.topbar');
  if (topbar) topbar.classList.toggle('is-empty', !searchable && navigator.onLine);
}

function render() {
  const title = labels[view] || 'Biblioteca';
  document.title = `${title} · Leitura`;
  syncSearchBar();
  updateSidebarSyncUI();
  updateReviewBadge();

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
  stopReaderWordSyncLoop();
  stopSpeakText();
  neuralTTS.stop();
  conceptPopoverState = null;
  if (reader.isOpen) { telemetry.onReaderClose(); }
  reader.close();
  if (modal.open) { modalReturn = null; modal.close(); }
  view = labels[target] ? target : 'library';
  if (view !== prevView) {
    content.classList.remove('is-entering');
    void content.offsetWidth;
    content.classList.add('is-entering');
  }
  if (view === 'review') {
    if (player.playing) player.pause();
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
  destroySummaryPanzoom();
  summaryModalState = null;
  resetBookSheet();
  modalReturn = returnTo;
  modal.className = `modal ${className}`;
  modal.setAttribute('aria-label', title || 'Detalhes');
  const handle = className === 'book-modal' ? '<div class="modal-handle" aria-hidden="true"></div>' : '';
  const header = className === 'player-modal'
    ? ''
    : `<div class="modal-header">${title ? `<h2>${e(title)}</h2>` : '<span></span>'}<button class="icon-button" data-act="close" aria-label="Fechar">${I('close')}</button></div>`;
  $('#modal-content').innerHTML = `<div class="modal-content">${handle}${header}${html}</div>`;
  if (!modal.open) {
    modal.showModal();
    if (pushHistory) {
      if (history.state?.layer === 'modal') history.replaceState({ layer: 'modal', pushed: Boolean(history.state?.pushed) }, '');
      else history.pushState({ layer: 'modal', pushed: true }, '');
    }
  }
}

function closeModalClean({ fromPopState = false } = {}) {
  if (!modal.open) return;
  const ret = modalReturn;
  modalReturn = null;
  if (ret === 'now-playing') {
    if (fromPopState) history.pushState({ layer: 'modal', pushed: true }, '');
    showNowPlaying({ pushHistory: false });
    return;
  }
  modal.close();
  if (!fromPopState && history.state?.layer === 'modal' && history.state?.pushed) {
    ignoreNextPop = true;
    history.back();
  }
}

async function openReaderView(bookId, chapterCode, { pushHistory = true, blockIndex = null } = {}) {
  const book = books.find(b => b.id === bookId);
  if (!book) throw new Error('Livro não encontrado.');
  stopSpeakText();
  neuralTTS.stop();
  conceptPopoverState = null;
  const hadPushedOverlay = Boolean((modal.open || ['modal', 'reader'].includes(history.state?.layer)) && history.state?.pushed);
  const replacingOverlay = modal.open || ['modal', 'reader'].includes(history.state?.layer);
  if (modal.open) { modalReturn = null; modal.close(); }
  let opened = false;
  try {
    opened = await reader.open(book, chapterCode, { blockIndex });
  } catch (err) {
    if (!reader.isOpen && history.state?.layer === 'modal') {
      history.replaceState(null, '', `#${view}`);
    }
    throw err;
  }
  if (!opened) return;
  if (blockIndex != null && player.playing) {
    reader.manualScrollPaused = true;
  }
  soundscape.pageTurn();
  telemetry.onReaderOpen();
  syncReaderAudioUI();
  preloader.warmChapterNeighbors(book, reader.chapter, { priority: 'low' });
  const hasAudioTrack = Boolean(reader.chapter?.audioUrl) || (book.tracks || []).some(tr => tr.chapterCode === reader.chapter?.code);
  const blocks = reader.textData?.blocks || [];
  const firstChunk = buildChapterSpeechQueue(blocks, Math.max(0, reader._currentBlockIndex()))[0]?.text || '';
  if (firstChunk && !hasAudioTrack) {
    neuralTTS.prewarmChunk(firstChunk, book.language || 'pt-BR');
  }
  setTimeout(() => {
    if (!reader.isOpen || reader.book?.id !== book.id) return;
    const curBlocks = reader.textData?.blocks || [];
    const chunk = buildChapterSpeechQueue(curBlocks, Math.max(0, reader._currentBlockIndex()))[0]?.text || '';
    void neuralTTS.autoPrepareForBook({ lang: book.language || 'pt-BR', previewText: chunk });
  }, 450);
  const nextHash = `#read/${encodeURIComponent(book.id)}/${encodeURIComponent(reader.chapter?.code || chapterCode)}`;
  if (pushHistory) {
    if (replacingOverlay) history.replaceState({ layer: 'reader', pushed: hadPushedOverlay, bookId: book.id, chapterCode: reader.chapter?.code || chapterCode }, '', nextHash);
    else history.pushState({ layer: 'reader', pushed: true, bookId: book.id, chapterCode: reader.chapter?.code || chapterCode }, '', nextHash);
  } else {
    history.replaceState({ layer: 'reader', pushed: hadPushedOverlay, bookId: book.id, chapterCode: reader.chapter?.code || chapterCode }, '', nextHash);
  }
}

function chapterHasSavedCards(bookId, chapterCode) {
  if (gistSync.listHighlights(bookId, chapterCode).some(h => h.isCard)) return true;
  for (const rec of gistSync.listConceptRecords()) {
    if (!rec.isCard) continue;
    const inBook = !(rec.books?.length) || rec.books.includes(bookId);
    if (!inBook) continue;
    if (rec.seenIn?.[bookId]?.chapters?.includes(chapterCode)) return true;
    const hasAnySeenIn = rec.seenIn && Object.keys(rec.seenIn).length > 0;
    if ((!hasAnySeenIn || (!rec.seenIn[bookId] && (rec.books?.length || 0) <= 1)) && rec.chapterCode === chapterCode) {
      return true;
    }
  }
  return false;
}

async function playBook(id, options) {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  if (!book.tracks?.length) throw new Error('Nenhum áudio disponível ainda.');
  const saved = progress.get(id);
  const targetIndex = options?.index ?? (saved?.trackIndex || 0);
  const track = book.tracks[Math.min(targetIndex, book.tracks.length - 1)];
  if (track && await downloads.hasTrack(book.id, track.id)) await workerReady;
  stopSpeakText();
  neuralTTS.stop();
  player.applySoundFromSettings();
  await player.open(book, options);
  updatePlayer();
  if (modal.open && !modal.classList.contains('player-modal')) closeModalClean();
}

async function showDetail(id) {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  detailBook = id;
  const p = progress.get(id);
  const d = downloadRecords.get(id);
  const missing = hasMissingDownloadTracks(book, d);
  const stats = bookCompletionStats(book);
  const doneSet = gistSync.completedChapters(id);
  const readCh = defaultReadChapterForBook(book);

  const trackIndexByCode = new Map((book.tracks || []).map((t, i) => [t.chapterCode, i]));
  let lastPart = '';
  const partsHtml = [];
  const firstCh = (book.chapters || [])[0];
  if (firstCh && !firstCh.part) {
    partsHtml.push('<p class="detail-section-label">Capítulos</p>');
  }

  for (const ch of (book.chapters || [])) {
    if (ch.part && ch.part !== lastPart) {
      lastPart = ch.part;
      partsHtml.push(`<p class="chapter-part-label">${e(ch.part)}</p>`);
    }
    const tIdx = trackIndexByCode.get(ch.code);
    const isReady = tIdx != null;
    const isDone = doneSet.has(ch.code);
    const isPlaying = isReady && player.book?.id === id && player.index === tIdx;
    const hasSummary = Boolean(ch.visualSummary?.length);
    const hasCards = chapterHasSavedCards(id, ch.code);
    const numLabel = chapterBadge(ch);
    const metaText = [
      isReady && ch.duration ? clock(ch.duration) : '',
      ch.readingMinutes ? `${ch.readingMinutes} min leitura` : '',
    ].filter(Boolean).join(' · ');

    const numBtn = `<button type="button" class="chapter-num chapter-num-btn ${isDone ? 'is-done' : ''}" data-act="toggle-chapter-done" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="${isDone ? 'Marcar como pendente' : 'Marcar como concluído'}" title="${isDone ? 'Concluído' : 'Marcar concluído'}">${isDone ? I('check') : numLabel}</button>`;
    const summaryBtn = hasSummary ? `<button class="icon-button" data-act="open-chapter-summary" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Mapas mentais de ${e(ch.title)}" title="Mapas mentais">${I('mindmap')}</button>` : '';
    const reviewBtn = hasCards ? `<button class="icon-button" data-act="open-chapter-review" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Revisar ${e(ch.title)}" title="Revisar">${I('review')}</button>` : '';

    if (!isReady) {
      partsHtml.push(`
        <div class="chapter-row-wrap">
          ${numBtn}
          <button class="chapter-item is-pending ${isDone ? 'is-done' : ''}" ${ch.textUrl ? `data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(ch.code)}"` : 'disabled'}>
            <span class="chapter-text"><strong>${e(ch.title)}</strong>${metaText ? `<small>${e(metaText)}</small>` : ''}</span>
          </button>
          <div class="chapter-actions">
            ${summaryBtn}
            ${reviewBtn}
            ${ch.textUrl ? '' : '<span class="chapter-pill">Na fila</span>'}
          </div>
        </div>
      `);
    } else {
      partsHtml.push(`
        <div class="chapter-row-wrap">
          ${numBtn}
          <button class="chapter-item ${isPlaying ? 'active' : ''} ${isDone ? 'is-done' : ''}" data-act="play-chapter" data-id="${e(id)}" data-index="${tIdx}" data-position="0">
            <span class="chapter-text"><strong>${e(ch.title)}</strong>${metaText ? `<small>${e(metaText)}</small>` : ''}</span>
          </button>
          <div class="chapter-actions">
            ${summaryBtn}
            ${ch.textUrl ? `<button class="icon-button" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(ch.code)}" aria-label="Ler ${e(ch.title)}" title="Ler">${I('book-open')}</button>` : ''}
            ${reviewBtn}
          </div>
        </div>
      `);
    }
  }
  const tabBody = `<div class="chapter-list">${partsHtml.join('')}</div>`;

  const dlAction = d?.status === 'complete' && !missing ? 'remove-download' : 'download';
  const dlLabel = d?.status === 'complete' && !missing ? 'Remover offline' : d?.status === 'paused' ? 'Retomar download' : missing ? 'Baixar novos capítulos' : 'Baixar offline';
  const dlActive = d?.status === 'complete' && !missing;
  const hasAudio = Boolean(book.tracks?.length);

  showModal('', `
    <div class="detail-hero">
      ${image(book)}
      <div>
        <h3>${e(book.title)}${isForeignLang(book.language) ? ` <span class="lang-badge">${e(normalizeLang(book.language).toUpperCase())}</span>` : ''}</h3>
        <p>${e(book.author)}${book.year ? ` · ${book.year}` : ''}</p>
        <p>${hasAudio ? `${stats.readyChapters}/${stats.totalChapters} áudios · ` : ''}${stats.doneCount}/${stats.totalChapters} concluídos</p>
      </div>
    </div>
    <div class="detail-actions">
      ${hasAudio ? `<button class="button" data-act="play-book" data-id="${e(id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>` : (readCh ? `<button class="button" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(readCh.code)}">${I('book-open')} Ler</button>` : '<span></span>')}
      ${hasAudio && readCh ? `<button class="button secondary" data-act="open-reader" data-book-id="${e(id)}" data-chapter="${e(readCh.code)}">${I('book-open')} Ler</button>` : '<span></span>'}
      ${hasAudio ? `<button class="icon-button ${dlActive ? 'is-accent' : ''}" data-act="${dlAction}" data-id="${e(id)}" aria-label="${e(dlLabel)}" title="${e(dlLabel)}">${I('download')}</button>` : '<span></span>'}
    </div>
    ${book.summary ? `<p class="detail-summary" data-act="toggle-summary">${e(book.summary)}</p>` : ''}
    ${book.genres?.length ? `<div class="chips">${book.genres.map(g => `<span class="chip">${e(g)}</span>`).join('')}</div>` : ''}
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
    syncReaderAudioUI();
    return;
  }
  const b = player.book;
  const chapter = playbackChapter(b, player.index, player.pendingSeek ?? player.position);
  $('#mini-player').hidden = false;
  document.body.classList.add('has-mini-player');
  syncReaderAudioUI();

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
    const openReaderBtn = modal.querySelector('[data-act="open-current-reader"]');
    if (openReaderBtn) {
      const hasText = Boolean(b.chapters?.some(c => c.code === player.track?.chapterCode && c.textUrl));
      openReaderBtn.disabled = !hasText;
    }
  }
}

async function seekChapter(el, seconds) {
  if (!player.book || el.dataset.bookId !== player.book.id) return;
  reader.manualScrollPaused = false;
  const offset = Math.max(0, Math.min(Number(seconds) || 0, Math.max(0, Number(el.max) - 0.05)));
  await player.seek(Number(el.dataset.chapterStart) + offset);
}

function showSpeed() {
  if (!player.book) return toast('Inicie um capítulo.');
  const fromPlayer = (modal.open && modal.classList.contains('player-modal')) || modalReturn === 'now-playing';
  const curPreset = settings.soundPreset || player.sound?.preset || 'default';
  const curAmb = settings.soundAmbience || player.sound?.ambience || 'off';
  showModal('Áudio', `
    <div class="sound-group">
      <span class="sound-group-label">Velocidade</span>
      <div class="speed-options">
        ${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5].map(n => `<button class="${player.speed === n ? 'active' : ''}" data-act="set-speed" data-value="${n}">${n}×</button>`).join('')}
      </div>
    </div>
    <div class="sound-group">
      <span class="sound-group-label">Voz</span>
      <div class="sound-pills">
        ${[['default', 'Padrão'], ['voice', 'Clara'], ['night', 'Noturna']].map(([id, label]) => `<button class="${curPreset === id ? 'active' : ''}" data-act="set-sound-preset" data-value="${id}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="sound-group">
      <span class="sound-group-label">Fundo</span>
      <div class="sound-pills">
        ${[['off', 'Off'], ['room', 'Sala'], ['rain', 'Chuva']].map(([id, label]) => `<button class="${curAmb === id ? 'active' : ''}" data-act="set-sound-ambience" data-value="${id}">${label}</button>`).join('')}
      </div>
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
  if (location.search.includes('nosw=1')) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.unregister()));
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.filter(k => k.startsWith('leitura-shell-')).map(k => caches.delete(k)));
      }
    } catch {}
    return;
  }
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
      if (bootComplete && !reader.isOpen && !player.playing) {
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
      // Sync paused player so pressing Play resumes at the newer remote chapter/position
      if (player.book?.id === b.id && !player.playing && !player.switching) {
        if (idx !== player.index) {
          await player.open(b, { index: idx, position: remotePos.position || 0, autoplay: false });
        } else {
          player.pendingSeek = remotePos.position || 0;
        }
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
  if (reader.isOpen) {
    reader.refreshBookmarkButton();
  }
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
  if (keys.has('concepts') || keys.has('highlights') || keys.has('fsrs')) updateReviewBadge();

  if (reader.isOpen) {
    const selecting = Boolean(reader.pendingSelection || !window.getSelection?.()?.isCollapsed);
    if (keys.has('concepts')) {
      if (selecting) { reader.pendingSyncRefresh = true; reader.pendingConceptRebuild = true; }
      else reader.rebuildConceptIndex({ rerender: true });
    } else if (keys.has('highlights')) {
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

  if (view === 'library' && (keys.has('books') || keys.has('positions') || keys.has('readerPositions'))) {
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
      if (reader.isOpen) reader.rebuildConceptIndex({ rerender: true });
      else if (!isUserTyping()) render();
    });
  }
}

async function syncFromCatalog({ quiet = false, fresh = false, prefetched = null } = {}) {
  const refreshOnFresh = () => { if (!fresh) void syncFromCatalog({ quiet: true, fresh: true }).catch(() => {}); };
  const [conceptsData, prefetchedCatalog] = await Promise.all([
    (!fresh && prefetched?.concepts)
      ? prefetched.concepts.catch(() => null)
      : fetchConceptsCatalog({ forceNetwork: fresh, onFresh: refreshOnFresh }).catch(() => null),
    (!fresh && prefetched?.catalog)
      ? prefetched.catalog.catch(() => null)
      : null,
  ]);
  const catalog = prefetchedCatalog || await fetchLibraryCatalog({ forceNetwork: fresh, onFresh: refreshOnFresh });
  if (conceptsData?.concepts) {
    conceptMap = new Map(conceptsData.concepts.map(c => [c.id, c]));
  }
  if (conceptsData?.maps) {
    mapCatalog = new Map(Object.entries(conceptsData.maps));
  }
  gistSync.applyDefaults({ gistId: catalog.gistId, gistFile: catalog.gistFile });
  const incoming = catalogToFolioBooks(catalog);
  books = incoming;
  if (player.book) {
    const refreshed = books.find(b => b.id === player.book.id);
    if (refreshed) player.book = refreshed;
  }
  if (reader.isOpen) {
    const refreshedBook = books.find(b => b.id === reader.book?.id);
    if (refreshedBook) reader.book = refreshedBook;
    reader.rebuildConceptIndex({ rerender: true });
  } else if (!isUserTyping() && !modal.open) {
    render();
  }
  const persistPromise = Promise.all(incoming.map(b => db.put('books', b))).catch(() => {});
  const runRemoteSync = async () => {
    if (gistSync.isConfigured() && navigator.onLine) {
      const ok = await gistSync.sync();
      if (ok) {
        await applyRemotePositions();
        await applyRemotePreferences();
        await applyRemoteHistory();
      }
    }
    updateReviewBadge();
  };
  if (quiet && prefetched) {
    void persistPromise;
    void runRemoteSync().catch(() => {});
  } else {
    await persistPromise;
    await runRemoteSync();
  }
  if (!quiet) toast('Catálogo atualizado.');
  if (!reader.isOpen && !isUserTyping() && !modal.open && !(quiet && prefetched)) render();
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
        stopSpeakText();
        neuralTTS.stop();
        player.applySoundFromSettings();
        if (player.book?.id === b.id && player.index === idx) {
          await player.toggle();
        } else {
          const saved = progress.get(b.id);
          const pos = saved?.trackIndex === idx && !saved?.completed && Number(saved.position) > 0 ? Number(saved.position) : 0;
          await playBook(b.id, { index: idx, position: pos });
        }
        syncReaderAudioUI();
      }
    } else if (act === 'audio-toggle') {
      const b = reader.book;
      const ch = reader.chapter;
      const idx = b?.tracks?.findIndex(t => t.chapterCode === ch?.code);
      stopSpeakText();
      neuralTTS.stop();
      player.applySoundFromSettings();
      if (player.book?.id === b?.id && idx >= 0 && player.index === idx) {
        await player.toggle();
      } else if (idx >= 0) {
        const saved = progress.get(b.id);
        const pos = saved?.trackIndex === idx && !saved?.completed && Number(saved.position) > 0 ? Number(saved.position) : 0;
        await playBook(b.id, { index: idx, position: pos });
      }
      syncReaderAudioUI();
    } else if (act === 'audio-follow') {
      haptics.tap();
      soundscape.tap();
      const next = !reader.audioFollow;
      settings.readerAudioFollow = next;
      reader.setAudioFollow(next);
      await saveSettings({ sync: false });
      toast(next ? 'Acompanhando voz.' : 'Rolagem livre.');
    } else if (act === 'sync-return') {
      haptics.tap();
      soundscape.tap();
      reader.jumpToActiveAudioBlock();
    } else if (act === 'audio-back') {
      const b = reader.book;
      const idx = b?.tracks?.findIndex(t => t.chapterCode === reader.chapter?.code) ?? -1;
      if (player.book?.id !== b?.id || player.index !== idx) {
        toast('Inicie o áudio deste capítulo.');
        return;
      }
      haptics.tap();
      reader.manualScrollPaused = false;
      await player.skip(-15);
    } else if (act === 'audio-forward') {
      const b = reader.book;
      const idx = b?.tracks?.findIndex(t => t.chapterCode === reader.chapter?.code) ?? -1;
      if (player.book?.id !== b?.id || player.index !== idx) {
        toast('Inicie o áudio deste capítulo.');
        return;
      }
      haptics.tap();
      reader.manualScrollPaused = false;
      await player.skip(30);
    } else if (act === 'audio-speed') {
      haptics.tap();
      const cur = Number(player.book ? player.speed : (settings.speed || 1));
      const idx = PLAYBACK_SPEEDS.findIndex(s => Math.abs(s - cur) < 0.05);
      const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
      settings.speed = next;
      if (player.audio) player.setSpeed(next);
      await saveSettings();
      syncReaderAudioUI();
    } else if (act === 'visual-summary') {
      const ch = reader.chapter;
      if (ch?.visualSummary?.length) showVisualSummaryModal(ch.visualSummary, 0, ch.title);
    } else if (act === 'review') {
      openReviewFor(reader.book.id, reader.chapter.code);
    } else if (act === 'chapters') {
      haptics.tap();
      soundscape.tap();
      reader.toggleChaptersDrawer(null, 'chapters');
    } else if (act === 'concepts-drawer') {
      haptics.tap();
      soundscape.tap();
      reader.toggleChaptersDrawer(null, 'concepts');
    } else if (act === 'drawer-tab') {
      haptics.tap();
      reader.drawerTab = btn.dataset.tab || 'chapters';
      reader.refreshDrawer();
    } else if (act === 'drawer-concept-filter') {
      haptics.tap();
      reader.drawerConceptFilter = btn.dataset.filter || 'all';
      reader.refreshDrawer();
    } else if (act === 'drawer-jump-occ') {
      haptics.tap();
      const occId = btn.dataset.occId;
      const cid = btn.dataset.conceptId;
      reader.closeChaptersDrawer();
      if (occId) reader.jumpToOccurrence(occId);
      if (cid) openReaderConceptPopover({ conceptId: cid, occId });
    } else if (act === 'drawer-toggle-card') {
      const cid = btn.dataset.conceptId;
      if (!cid) return;
      const rec = gistSync.getConceptRecord(cid);
      const nextIsCard = !rec?.isCard;
      const nextStatus = nextIsCard && (!rec?.status || rec.status === 'new') ? 'learning' : (rec?.status || 'learning');
      gistSync.saveConceptState(cid, {
        status: nextStatus,
        isCard: nextIsCard,
        source: 'explicit',
        ...activeReaderProvenance(),
      });
      reader.refreshConceptState(cid);
      updateReviewBadge();
      haptics.tap();
      toast(nextIsCard ? 'Salvo na revisão.' : 'Removido da revisão.');
    } else if (act === 'drawer-mark-known') {
      const cid = btn.dataset.conceptId;
      if (!cid) return;
      const rec = gistSync.getConceptRecord(cid);
      const nextStatus = rec?.status === 'known' ? 'learning' : 'known';
      gistSync.saveConceptState(cid, {
        status: nextStatus,
        source: 'explicit',
        ...activeReaderProvenance(),
      });
      reader.refreshConceptState(cid);
      haptics.tap();
    } else if (act === 'drawer-jump-hl') {
      haptics.tap();
      const blockIdx = Number(btn.dataset.block) || 0;
      const hlId = btn.dataset.hlId;
      reader.closeChaptersDrawer();
      const el = reader.scrollEl?.querySelector(`[data-block="${blockIdx}"]`);
      if (el) {
        reader.scrollEl.scrollTo({ top: Math.max(0, el.offsetTop - 96), behavior: 'smooth' });
        el.classList.add('reader-block-flash');
        setTimeout(() => el.classList.remove('reader-block-flash'), 1800);
      }
      if (hlId) showHighlightSheet(hlId);
    } else if (act === 'bookmark') {
      await toggleReaderBookmark();
    } else if (act === 'mark-remaining-known') {
      const unique = reader.conceptIndex?.uniqueConcepts || [];
      const newIds = unique.map(c => c.conceptId).filter(cid => gistSync.getConceptState(cid) === 'new');
      if (!newIds.length) return;
      const snapshots = newIds.map(cid => [cid, gistSync.getConceptRecord(cid) ? { ...gistSync.getConceptRecord(cid) } : null]);
      const count = reader.markAllChapterConceptsPassed();
      haptics.success();
      soundscape.chapterDone();
      toast(`${count} ${count === 1 ? 'conceito marcado' : 'conceitos marcados'} como conhecidos.`, false, {
        label: 'Desfazer',
        run: () => {
          for (const [cid, snap] of snapshots) {
            gistSync.restoreConceptSnapshot(cid, snap);
            reader.refreshConceptState(cid);
          }
          updateReviewBadge();
        },
      });
    } else if (act === 'jump-chapter') {
      const code = btn.dataset.chapter;
      if (!code || code === reader.chapter?.code) {
        reader.closeOverlays();
        return;
      }
      haptics.tap();
      await switchReaderChapter(code);
    } else if (act === 'close-overlays') {
      reader.closeOverlays();
    } else if (act === 'close-concept-popover') {
      reader.closeConceptPopover();
    } else if (act === 'done') {
      const done = !gistSync.isChapterCompleted(reader.book.id, reader.chapter.code);
      gistSync.setChapterCompleted(reader.book.id, reader.chapter.code, done);
      if (done) { haptics.success(); soundscape.chapterDone(); } else { haptics.tap(); soundscape.tap(); }
      reader.refreshDoneButton();
      toast(done ? 'Capítulo concluído.' : 'Marcado como pendente.');
    } else if (act === 'next') {
      haptics.tap();
      await switchReaderChapter(btn.dataset.chapter);
    } else if (act === 'hl-define') {
      haptics.tap();
      soundscape.conceptOpen();
      const sel = reader.pendingSelection;
      const word = sel?.quote;
      const rect = sel?.rect || null;
      const blockIdx = sel?.blockIndex ?? 0;
      const blockText = String(reader.textData?.blocks?.[blockIdx]?.text || '');
      const contextSentence = blockText ? extractContextSentence(blockText, word, sel?.startOffset ?? -1) : '';
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      reader._hideSelectionBar();
      if (word) {
        openReaderWordLookup(word, {
          blockIndex: blockIdx,
          rect,
          surface: word,
          properPhrase: word.includes(' ') ? word : '',
          isCapitalized: /^\p{Lu}/u.test(word),
          contextSentence,
        });
      }
    } else if (act === 'hl-translate') {
      haptics.tap();
      soundscape.conceptOpen();
      pauseAudioForReadingInteraction();
      stopSpeakText();
      const sel = reader.pendingSelection;
      if (!sel?.quote) return;
      const selCopy = { ...sel };
      const bookLang = reader.book?.language || 'en';
      const cachedTr = peekTranslatedText(selCopy.quote, { from: normalizeLang(bookLang), to: 'pt' });
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      reader._hideSelectionBar();
      const version = ++conceptPopoverVersion;
      conceptPopoverState = {
        conceptId: '',
        term: selCopy.quote,
        blockIndex: selCopy.blockIndex ?? 0,
        isTranslationSheet: true,
        selectionData: selCopy,
        loadingDict: !cachedTr,
        translationResult: cachedTr || null,
      };
      renderActiveConceptPopover({ show: true, rect: selCopy.rect || null });
      neuralTTS.prewarmChunk(selCopy.quote, bookLang);
      neuralTTS.prewarmWord(selCopy.quote, bookLang);
      if (!cachedTr) {
        void translateText(selCopy.quote, { from: normalizeLang(bookLang), to: 'pt' }).then(tr => {
          if (version !== conceptPopoverVersion || !reader.popoverOpen || !conceptPopoverState) return;
          conceptPopoverState.loadingDict = false;
          conceptPopoverState.translationResult = tr;
          renderActiveConceptPopover();
        });
      }
    } else if (act === 'pop-speak') {
      haptics.tap();
      pauseAudioForReadingInteraction();
      const word = btn.dataset.word || conceptPopoverState?.term || '';
      const lang = btn.dataset.lang || reader.book?.language || 'en-US';
      const audioUrl = btn.dataset.audio || '';
      const speakVer = conceptPopoverVersion;
      document.querySelectorAll('.pop-speak-btn.is-speaking, .pop-speak-icon.is-speaking').forEach(el => {
        el.classList.remove('is-speaking');
      });
      speakText(word, lang, audioUrl, {
        onStatus: st => {
          if (speakVer !== conceptPopoverVersion) return;
          const liveBtn = btn.isConnected ? btn : reader.root.querySelector('#reader-concept-popover [data-reader-act="pop-speak"]');
          if (!liveBtn) return;
          if (st.state === 'playing') liveBtn.classList.add('is-speaking');
          else if (st.state === 'idle' || st.state === 'error') liveBtn.classList.remove('is-speaking');
        },
      });
    } else if (act === 'tts-toggle') {
      haptics.tap();
      if (neuralTTS.active) {
        neuralTTS.stop();
        return;
      }
      stopSpeakText();
      if (player.playing) { player.pause(); syncReaderAudioUI(); }
      const blocks = reader.textData?.blocks || [];
      const startBlock = Math.max(0, reader._currentBlockIndex());
      const ok = await neuralTTS.startChapter({
        blocks,
        startBlockIndex: startBlock,
        lang: reader.book?.language || 'pt-BR',
        bookTitle: reader.book?.title || '',
        chapterTitle: reader.chapter?.title || '',
        coverUrl: reader.book?.cover || '',
        prefs: settings,
      });
      if (!ok) toast('Nenhum texto legível neste capítulo.');
    } else if (act === 'tts-play-pause') {
      haptics.tap();
      neuralTTS.togglePause();
    } else if (act === 'tts-prev') {
      haptics.tap();
      neuralTTS.prevBlock();
    } else if (act === 'tts-next') {
      haptics.tap();
      neuralTTS.nextBlock();
    } else if (act === 'tts-speed') {
      haptics.tap();
      const cur = Number(settings.ttsSpeed || neuralTTS.speed || 1);
      const idx = TTS_SPEEDS.findIndex(s => Math.abs(s - cur) < 0.05);
      const next = TTS_SPEEDS[(idx + 1) % TTS_SPEEDS.length];
      settings.ttsSpeed = next;
      neuralTTS.setSpeed(next);
      void saveSettings();
    } else if (act === 'tts-stop') {
      haptics.tap();
      neuralTTS.stop();
    } else if (act === 'pop-translate-ctx') {
      if (!conceptPopoverState || !conceptPopoverState.contextSentence || conceptPopoverState.translatingCtx) return;
      haptics.tap();
      const version = conceptPopoverVersion;
      conceptPopoverState.translatingCtx = true;
      renderActiveConceptPopover();
      void translateText(conceptPopoverState.contextSentence, { from: normalizeLang(reader.book?.language || 'en'), to: 'pt' }).then(tr => {
        if (version !== conceptPopoverVersion || !reader.popoverOpen || !conceptPopoverState) return;
        conceptPopoverState.translatingCtx = false;
        conceptPopoverState.contextTranslation = tr?.text || 'Tradução indisponível.';
        renderActiveConceptPopover();
      });
    } else if (act === 'pop-tr-highlight' || act === 'pop-tr-card') {
      if (!conceptPopoverState?.selectionData || !conceptPopoverState?.translationResult?.text) return;
      const sel = conceptPopoverState.selectionData;
      const trText = conceptPopoverState.translationResult.text;
      const isCard = act === 'pop-tr-card';
      const saved = gistSync.saveHighlight({
        bookId: reader.book.id,
        bookTitle: reader.book.title,
        chapterCode: reader.chapter.code,
        chapterNumber: reader.chapter.number,
        section: sel.section,
        blockIndex: sel.blockIndex,
        quote: sel.quote,
        startOffset: sel.startOffset,
        endOffset: sel.endOffset,
        isCard,
        cardFront: isCard ? sel.quote : '',
        cardBack: isCard ? trText : '',
      });
      if (saved) {
        if (gistSync.state?.highlights?.[saved.id]) {
          gistSync.state.highlights[saved.id].ai = { explanation: trText, updatedAt: new Date().toISOString() };
          gistSync._saveState();
          gistSync._markDirty();
          gistSync.scheduleSync(800);
        }
        reader.refreshBlock(sel.blockIndex);
        reader.refreshReviewButton();
        updateReviewBadge();
        haptics.success();
        soundscape.highlight();
        reader.closeConceptPopover({ restoreFocus: false });
        toast(isCard ? 'Card bilingue criado.' : 'Grifo com tradução salvo.');
      }
    } else if (act === 'pop-map-zoom') {
      if (!conceptPopoverState) return;
      haptics.tap();
      const delta = Number(btn.dataset.value) || 0;
      const cur = Number(conceptPopoverState.mapZoom ?? conceptPopoverState.dictResult?.geo?.zoom ?? 6);
      conceptPopoverState.mapZoom = Math.max(2, Math.min(12, cur + delta));
      renderActiveConceptPopover();
    } else if (act === 'pop-place-tab') {
      if (!conceptPopoverState) return;
      haptics.tap();
      conceptPopoverState.placeMediaTab = btn.dataset.value === 'photo' ? 'photo' : 'map';
      renderActiveConceptPopover();
    } else if (act === 'pop-lookup-alt') {
      if (!conceptPopoverState) return;
      const alt = btn.dataset.word;
      if (!alt) return;
      haptics.tap();
      openReaderWordLookup(alt, {
        blockIndex: conceptPopoverState.blockIndex ?? 0,
        rect: reader.popoverVirtualRect || null,
        anchorEl: reader.popoverAnchorEl || null,
        contextSentence: conceptPopoverState.contextSentence || '',
        forceSingleWord: true,
      });
    } else if (act === 'hl-save') {
      const saved = reader.savePendingHighlight({ isCard: false });
      if (saved) { haptics.select(); soundscape.highlight(); toast('Grifo salvo.'); }
    } else if (act === 'hl-card') {
      const saved = reader.savePendingHighlight({ isCard: true });
      if (saved) { haptics.success(); soundscape.highlight(); updateReviewBadge(); toast('Card criado na revisão.'); }
    } else if (act === 'hl-listen') {
      const sel = reader.pendingSelection;
      const b = reader.book;
      const ch = reader.chapter;
      const blockIdx = sel?.blockIndex;
      const hit = blockIdx != null ? reader.getOffsetTimestamp(blockIdx, sel?.startOffset) : null;
      const trackIdx = b?.tracks?.findIndex(t => t.chapterCode === ch?.code) ?? -1;
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      reader._hideSelectionBar();
      if (hit && trackIdx >= 0) {
        haptics.tap();
        stopSpeakText();
        neuralTTS.stop();
        player.applySoundFromSettings();
        reader.manualScrollPaused = false;
        if (player.book?.id === b.id && player.index === trackIdx) {
          const absPos = b.tracks.slice(0, trackIdx).reduce((sum, tr) => sum + (Number(tr.duration) || 0), 0) + hit.time;
          await player.seek(absPos);
          if (!player.playing) await player.play({ skipSmartRewind: true });
        } else {
          await playBook(b.id, { index: trackIdx, position: hit.time });
        }
        syncReaderAudioUI();
        toast(hit.exact ? 'Reproduzindo trecho.' : 'Trecho aproximado.');
      } else {
        toast('Sem áudio alinhado para este trecho.');
      }
    } else if (act === 'pop-occ-step') {
      if (!conceptPopoverState) return;
      const occs = reader.conceptIndex?.byConcept.get(conceptPopoverState.conceptId) || [];
      if (occs.length < 2) return;
      const delta = Number(btn.dataset.value) || 0;
      const nextIdx = (conceptPopoverState.occIdx + delta + occs.length) % occs.length;
      conceptPopoverState.occIdx = nextIdx;
      const targetOcc = occs[nextIdx];
      reader.jumpToOccurrence(targetOcc.occId);
      const esc = CSS.escape ? CSS.escape(targetOcc.occId) : targetOcc.occId.replace(/"/g, '\\"');
      const nextEl = reader.scrollEl?.querySelector(`[data-occ-id="${esc}"]`) || null;
      if (nextEl) reader.popoverAnchorEl = nextEl;
      renderActiveConceptPopover();
    } else if (act === 'pop-status') {
      if (!conceptPopoverState) return;
      const nextStatus = btn.dataset.status;
      haptics.tap();
      ensurePopoverConceptSaved({ status: nextStatus });
      renderActiveConceptPopover();
    } else if (act === 'pop-toggle-card') {
      if (!conceptPopoverState) return;
      haptics.select();
      const cid = conceptPopoverState.conceptId;
      const rec = cid ? gistSync.getConceptRecord(cid) : null;
      const nextIsCard = !rec?.isCard;
      const nextStatus = nextIsCard && (!rec?.status || rec.status === 'new' || rec.status === 'ignored') ? 'learning' : (rec?.status || 'learning');
      ensurePopoverConceptSaved({ status: nextStatus, isCard: nextIsCard });
      updateReviewBadge();
      toast(nextIsCard ? 'Salvo na revisão.' : 'Removido da revisão.');
      renderActiveConceptPopover();
    } else if (act === 'pop-open-hl') {
      const hlId = btn.dataset.hlId;
      if (hlId) showHighlightSheet(hlId);
    } else if (act === 'pop-toggle-note') {
      const box = reader.root.querySelector('#pop-note-form');
      if (box) {
        box.hidden = !box.hidden;
        if (!box.hidden) box.querySelector('textarea')?.focus();
      }
    } else if (act === 'pop-save-new') {
      if (!conceptPopoverState) return;
      const form = reader.root.querySelector('#pop-custom-form');
      const def = form?.querySelector('[name="definition"]')?.value?.trim() || '';
      const note = form?.querySelector('[name="userNote"]')?.value?.trim() || '';
      const saved = gistSync.saveCustomConcept({
        title: conceptPopoverState.term,
        definition: def,
        userNote: note,
        status: 'learning',
        isCard: true,
        ...activeReaderProvenance(conceptPopoverState.blockIndex),
      });
      if (saved) {
        conceptPopoverState.conceptId = saved.id;
        conceptPopoverState.isNewCustom = false;
        reader.rebuildConceptIndex({ rerender: true });
        updateReviewBadge();
        haptics.success();
        soundscape.correct();
        toast('Conceito salvo.');
        renderActiveConceptPopover();
      }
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
      case 'toggle-chapter-done': {
        event.stopPropagation();
        const done = !gistSync.isChapterCompleted(bookId, chapter);
        gistSync.setChapterCompleted(bookId, chapter, done);
        haptics.tap();
        soundscape.tap();
        if (detailBook === bookId && modal.open) await showDetail(bookId);
        if (view === 'library') renderShelf();
        toast(done ? 'Capítulo concluído.' : 'Marcado como pendente.');
        break;
      }
      case 'open-chapter-summary': {
        event.stopPropagation();
        const b = books.find(x => x.id === bookId);
        const ch = b?.chapters?.find(c => c.code === chapter);
        if (ch?.visualSummary?.length) showVisualSummaryModal(ch.visualSummary, 0, ch.title);
        break;
      }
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
      case 'reader-auto-translate': haptics.tap(); soundscape.tap(); settings.autoTranslate = value === '1'; await saveSettings(); if (reader.aaOpen) reader.refreshAppearancePopover(); else showModal('Aparência', reader.renderAppearanceHTML({ includeWidth: false }), '', { pushHistory: false }); break;
      case 'toggle': haptics.tap(); stopAuxiliaryAudio(); await player.toggle(); break;
      case 'back': haptics.tap(); reader.manualScrollPaused = false; await player.skip(-15); break;
      case 'forward': haptics.tap(); reader.manualScrollPaused = false; await player.skip(30); break;
      case 'prev-chapter': await player.chapter(-1); break;
      case 'next-chapter': await player.chapter(1); break;
      case 'now-playing': showNowPlaying(); break;
      case 'speed': showSpeed(); break;
      case 'set-speed': {
        const spd = Number(value);
        player.setSpeed(spd);
        settings.speed = spd;
        await saveSettings();
        syncReaderAudioUI();
        if (modal.open && modal.querySelector('.speed-options')) showSpeed();
        break;
      }
      case 'set-sound-preset': {
        haptics.tap();
        soundscape.tap();
        settings.soundPreset = value;
        player.configureSound({ preset: value, ambience: settings.soundAmbience || 'off' }, true);
        await saveSettings({ sync: false });
        if (modal.open && modal.querySelector('.sound-pills')) showSpeed();
        break;
      }
      case 'set-sound-ambience': {
        haptics.tap();
        soundscape.tap();
        settings.soundAmbience = value;
        player.configureSound({ preset: settings.soundPreset || 'default', ambience: value }, true);
        await saveSettings({ sync: false });
        if (modal.open && modal.querySelector('.sound-pills')) showSpeed();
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
        if (!reader.isOpen) render();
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
      case 'delete-bookmark': {
        const snap = bookmarks.find(b => b.id === id) || null;
        await db.delete('bookmarks', id);
        gistSync.deleteBookmark(id);
        bookmarks = bookmarks.filter(b => b.id !== id);
        render();
        if (reader.isOpen) reader.refreshBookmarkButton();
        toast('Marcador removido.', false, snap ? {
          label: 'Desfazer',
          run: async () => {
            await db.put('bookmarks', snap);
            gistSync.saveBookmark(snap);
            bookmarks = await db.all('bookmarks');
            if (reader.isOpen) reader.refreshBookmarkButton();
            render();
          },
        } : undefined);
        break;
      }
      case 'jump-bookmark': {
        const b = bookmarks.find(x => x.id === id);
        if (!b) break;
        if (b.kind === 'reader' && b.chapterCode) {
          await openReaderView(b.bookId, b.chapterCode, { blockIndex: b.blockIndex ?? 0 });
        } else {
          await playBook(b.bookId, { index: b.trackIndex, position: b.position });
        }
        break;
      }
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
      case 'check-update':
        await workerRegistration?.update();
        if (workerRegistration?.waiting) offerUpdate();
        else if (workerRegistration?.installing) toast('Baixando atualização...');
        else toast('Aplicativo atualizado.');
        break;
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
        scrollReviewActionsIntoView();
        break;
      case 'drill-pick':
        if (reviewState.revealed) break;
        reviewState.picked = value;
        reviewState.revealed = true;
        drawReviewView();
        scrollReviewActionsIntoView();
        if (content.querySelector('.rc-explain.is-miss')) { haptics.softWarn(); soundscape.softMiss(); }
        else { haptics.success(); soundscape.correct(); }
        break;
      case 'review-delete': {
        haptics.tap();
        soundscape.tap();
        const cid = target.dataset.conceptId || '';
        const conceptSnaps = [];
        const hlSnaps = [];
        const clearConcept = key => {
          const rec = gistSync.getConceptRecord(key);
          if (!rec || !rec.isCard) return;
          conceptSnaps.push([key, { ...rec }]);
          gistSync.saveConceptState(key, { isCard: false, source: 'explicit' });
        };
        if (cid) {
          clearConcept(cid);
          for (const rec of gistSync.listConceptRecords()) {
            if (rec.isCard && rec.conceptId === cid) clearConcept(rec.id);
          }
          for (const h of gistSync.listHighlights()) {
            if (h.isCard && h.conceptId === cid) {
              hlSnaps.push({ ...h });
              gistSync.setHighlightCard(h.id, false);
            }
          }
        }
        if (cardId && cardId.startsWith('vocab:')) {
          const baseVocabId = cardId.replace(/:\d+$/, '');
          clearConcept(baseVocabId);
        } else if (cardId && cardId.startsWith('hl:')) {
          const h = gistSync.state.highlights?.[cardId];
          if (h && !h.deleted && h.isCard) {
            hlSnaps.push({ ...h });
            gistSync.setHighlightCard(cardId, false);
          }
        } else if (cardId && cardId.startsWith('concept:')) {
          const rawId = cardId.slice('concept:'.length);
          clearConcept(rawId);
        }
        reviewState.revealed = false;
        reviewState.picked = null;
        {
          const remCards = assembleReviewCards();
          const fsrsNow = gistSync.getFsrsMap();
          const remPool = reviewState.mode === 'due' ? remCards.filter(c => isCardDue(fsrsNow[c.id])) : remCards;
          reviewState.index = Math.min(reviewState.index, Math.max(0, remPool.length - 1));
        }
        updateReviewBadge();
        drawReviewView();
        toast('Cartão excluído.', false, (conceptSnaps.length || hlSnaps.length) ? {
          label: 'Desfazer',
          run: () => {
            for (const [k, snap] of conceptSnaps) gistSync.restoreConceptSnapshot(k, snap);
            for (const snap of hlSnaps) gistSync.restoreHighlight(snap);
            updateReviewBadge();
            if (view === 'review') drawReviewView();
          },
        } : undefined);
        break;
      }
      case 'review-grade': {
        const remembered = value === '1';
        const saved = gistSync.getFsrsMap()[cardId] || null;
        const next = gradeCard(saved, remembered);
        gistSync.saveFsrsCard(cardId, next);
        gistSync.recordCardReview();
        // FSRS graduation bridge to LingQ concept status/level
        if (remembered && cardId?.startsWith('concept:')) {
          const rawCid = cardId.slice('concept:'.length);
          const rec = gistSync.getConceptRecord(rawCid);
          if (rec) {
            const level = next.stability >= 21 ? 4 : next.stability >= 7 ? 3 : next.reps >= 1 ? 2 : 1;
            const promote = next.reps >= 3 && next.stability >= 30;
            gistSync.saveConceptState(rawCid, {
              level,
              status: promote ? 'known' : rec.status,
              isCard: rec.isCard,
              source: 'explicit',
            });
          }
        }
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
        updateReviewBadge();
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
      case 'concept-book-filter': haptics.tap(); soundscape.tap(); conceptBookFilter = value; renderConcepts(); break;
      case 'quick-concept-card': {
        const rec = gistSync.getConceptRecord(id);
        const nextIsCard = !rec?.isCard;
        const nextStatus = nextIsCard && (!rec?.status || rec.status === 'new' || rec.status === 'ignored') ? 'learning' : (rec?.status || 'learning');
        gistSync.saveConceptState(id, { status: nextStatus, isCard: nextIsCard, source: 'explicit' });
        updateReviewBadge();
        haptics.tap();
        renderConcepts();
        toast(nextIsCard ? 'Salvo como card.' : 'Card removido.');
        break;
      }
      case 'quick-concept-known': {
        const rec = gistSync.getConceptRecord(id);
        const nextStatus = rec?.status === 'known' ? 'learning' : 'known';
        gistSync.saveConceptState(id, { status: nextStatus, source: 'explicit' });
        haptics.tap();
        renderConcepts();
        break;
      }
      case 'save-vocab': {
        haptics.success();
        soundscape.correct();
        gistSync.saveVocabWord(target.dataset.word, {
          definition: target.dataset.def || '',
          ...activeReaderProvenance(),
        });
        if (reader.isOpen) reader.rebuildConceptIndex({ rerender: true });
        updateReviewBadge();
        closeModalClean();
        if (view === 'review' || view === 'concepts') render();
        toast('Palavra salva.');
        break;
      }
      case 'remove-vocab': {
        gistSync.removeVocabWord(target.dataset.word);
        if (reader.isOpen) reader.refreshConceptState(GistSync.vocabId(target.dataset.word));
        updateReviewBadge();
        closeModalClean();
        if (view === 'review' || view === 'concepts') render();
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
          ...activeReaderProvenance(block != null ? Number(block) : null),
        });
        if (reader.isOpen) reader.refreshConceptState(id);
        updateReviewBadge();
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
          source: 'explicit',
          ...activeReaderProvenance(block != null ? Number(block) : null),
        });
        if (reader.isOpen) reader.refreshConceptState(id);
        updateReviewBadge();
        closeModalClean();
        if (view === 'concepts' || view === 'review') render();
        toast('Marcado como conhecido.');
        break;
      }
      case 'mark-concept-ignored': {
        haptics.tap();
        soundscape.tap();
        gistSync.saveConceptState(id, {
          status: 'ignored',
          isCard: false,
          source: 'explicit',
          ...activeReaderProvenance(block != null ? Number(block) : null),
        });
        if (reader.isOpen) reader.refreshConceptState(id);
        updateReviewBadge();
        closeModalClean();
        if (view === 'concepts' || view === 'review') render();
        toast('Conceito ignorado.');
        break;
      }
      case 'remove-concept-card': {
        gistSync.saveConceptState(id, {
          isCard: false,
          source: 'explicit',
        });
        if (reader.isOpen) reader.refreshConceptState(id);
        updateReviewBadge();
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
        updateReviewBadge();
        closeModalClean();
        if (view === 'highlights' || view === 'review') render();
        toast('Card adicionado à revisão.');
        break;
      }
      case 'toggle-hl-card': {
        const h = gistSync.state.highlights?.[id];
        if (!h || h.deleted) break;
        const nextIsCard = !h.isCard;
        gistSync.setHighlightCard(id, nextIsCard);
        if (reader.isOpen) { reader.refreshBlock(h.blockIndex); reader.refreshReviewButton(); }
        updateReviewBadge();
        if (modal.open) closeModalClean();
        if (view === 'highlights' || view === 'review') render();
        toast(nextIsCard ? 'Adicionado à revisão.' : 'Removido da revisão.');
        break;
      }
      case 'delete-hl': {
        const h = gistSync.state.highlights?.[id];
        if (!h) break;
        const snap = { ...h };
        const bIdx = h.blockIndex;
        gistSync.deleteHighlight(id);
        if (reader.isOpen) { reader.refreshBlock(bIdx); reader.refreshReviewButton(); if (reader.drawerOpen) reader.refreshDrawer(); }
        updateReviewBadge();
        if (modal.open) closeModalClean();
        if (view === 'highlights' || view === 'review' || view === 'settings') render();
        toast('Grifo removido.', false, {
          label: 'Desfazer',
          run: () => {
            gistSync.restoreHighlight(snap);
            if (reader.isOpen) { reader.refreshBlock(bIdx); reader.refreshReviewButton(); if (reader.drawerOpen) reader.refreshDrawer(); }
            updateReviewBadge();
            if (view === 'highlights' || view === 'review') render();
          },
        });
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
    } else if (form.id === 'hl-note-form') {
      const hlId = String(data.get('hlId') || '');
      const note = String(data.get('note') || '').trim();
      gistSync.updateHighlightNote(hlId, note);
      if (reader.isOpen && reader.drawerOpen) reader.refreshDrawer();
      if (view === 'highlights') renderHighlights();
      haptics.select();
      toast('Nota salva.');
    } else if (form.id === 'concept-note-form') {
      const cid = String(data.get('conceptId') || '');
      const note = String(data.get('note') || '').trim();
      if (cid) {
        gistSync.updateConceptNote(cid, note, activeReaderProvenance());
        haptics.select();
        toast('Nota salva.');
        if (view === 'concepts') renderConcepts();
      }
    } else if (form.id === 'pop-note-form') {
      if (!conceptPopoverState) return;
      const note = String(data.get('note') || '').trim();
      ensurePopoverConceptSaved({ userNote: note });
      haptics.select();
      toast('Nota salva.');
      renderActiveConceptPopover();
    } else if (form.id === 'pop-custom-form') {
      if (!conceptPopoverState) return;
      const def = String(data.get('definition') || '').trim();
      const note = String(data.get('userNote') || '').trim();
      const saved = gistSync.saveCustomConcept({
        title: conceptPopoverState.term,
        definition: def,
        userNote: note,
        status: 'learning',
        isCard: true,
        ...activeReaderProvenance(conceptPopoverState.blockIndex),
      });
      if (saved) {
        conceptPopoverState.conceptId = saved.id;
        conceptPopoverState.isNewCustom = false;
        reader.rebuildConceptIndex({ rerender: true });
        updateReviewBadge();
        haptics.success();
        soundscape.correct();
        toast('Conceito salvo.');
        renderActiveConceptPopover();
      }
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
const committedSeeks = new WeakSet();
document.addEventListener('pointerdown', event => {
  if (isPlaybackSeek(event.target)) {
    activeSeeks.add(event.target);
    committedSeeks.delete(event.target);
  }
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
      committedSeeks.add(el);
      try { await seekChapter(el, val); } catch {} finally { updatePlayer(); }
    }
  }
});
document.addEventListener('pointercancel', event => {
  if (isPlaybackSeek(event.target)) {
    activeSeeks.delete(event.target);
    pendingSeeks.delete(event.target);
    committedSeeks.delete(event.target);
    updatePlayer();
  }
});

document.addEventListener('change', async event => {
  const el = event.target;
  try {
    if (isPlaybackSeek(el)) {
      if (committedSeeks.has(el)) {
        committedSeeks.delete(el);
        return;
      }
      const target = pendingSeeks.has(el) ? pendingSeeks.get(el) : Number(el.value);
      pendingSeeks.delete(el);
      activeSeeks.delete(el);
      try { await seekChapter(el, target); } finally { updatePlayer(); }
    }
    if (el.dataset.setting) {
      const k = el.dataset.setting;
      settings[k] = el.type === 'checkbox' ? el.checked : Number(el.value);
      if (k === 'speed' && player.audio) player.setSpeed(settings.speed);
      if (k === 'darkMode' && settings.readerTheme !== 'sepia') {
        settings.readerTheme = settings.darkMode ? 'amoled' : 'paper';
      }
      await saveSettings();
      await updateWakeLock();
      if (reader.isOpen) reader.applyAppearance();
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
    if (el.id === 'backup-file') {
      try { await restoreBackup(el.files[0]); }
      finally { el.value = ''; }
    }
  } catch (err) {
    toast(err.message, true);
  }
});

$('#search').addEventListener('input', event => { query = event.target.value; render(); });
modal.addEventListener('close', () => {
  modalVersion++;
  activeSeeks.clear();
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
  const term = event.target.closest?.('span.reader-term');
  if (term && !event.target.closest('button, a')) {
    const cid = term.dataset.conceptId || '';
    const occId = term.dataset.occId || '';
    if (cid && reader.isOpen) {
      event.stopPropagation();
      haptics.select();
      soundscape.conceptOpen();
      closeModalClean();
      openReaderConceptPopover({ conceptId: cid, occId });
      return;
    }
  }
  if (modalBackdropDown && event.target === modal) {
    const rect = modal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      closeModalClean();
    }
  }
  modalBackdropDown = false;
});

document.addEventListener('pointerdown', () => document.documentElement.classList.remove('keyboard-navigation'), true);
document.addEventListener('keydown', ev => {
  if (ev.key === 'Tab') document.documentElement.classList.add('keyboard-navigation');
}, true);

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
      if (reader.popoverOpen) {
        event.preventDefault();
        reader.closeConceptPopover();
        return;
      }
      if (reader.drawerOpen || reader.aaOpen) {
        event.preventDefault();
        reader.closeOverlays();
        return;
      }
      if (reader.isFullscreenActive()) {
        event.preventDefault();
        void reader.exitFullscreen();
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
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    reader.toggleChaptersDrawer(null, 'chapters');
  },
  KeyC: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    reader.toggleChaptersDrawer(null, 'concepts');
  },
  KeyM: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    if (reader.chapter?.visualSummary?.length) {
      event.preventDefault();
      showVisualSummaryModal(reader.chapter.visualSummary, 0, reader.chapter.title);
    }
  },
  BracketLeft: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    const readable = (reader.book?.chapters || []).filter(c => c.textUrl);
    const idx = readable.findIndex(c => c.code === reader.chapter?.code);
    if (idx > 0) {
      event.preventDefault();
      void switchReaderChapter(readable[idx - 1].code);
    }
  },
  BracketRight: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    const readable = (reader.book?.chapters || []).filter(c => c.textUrl);
    const idx = readable.findIndex(c => c.code === reader.chapter?.code);
    if (idx >= 0 && idx < readable.length - 1) {
      event.preventDefault();
      void switchReaderChapter(readable[idx + 1].code);
    }
  },
  Equal: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    stepReaderFontSize(1);
  },
  Minus: event => {
    if (isUserTyping() || modal.open || !reader.isOpen) return;
    event.preventDefault();
    stepReaderFontSize(-1);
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
    stopAuxiliaryAudio();
    void player.toggle();
  },
  'Shift+ArrowLeft': event => {
    if (isUserTyping() || reader.isOpen || !player.book) return;
    event.preventDefault();
    void player.skip(-15);
  },
  'Shift+ArrowRight': event => {
    if (isUserTyping() || reader.isOpen || !player.book) return;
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
    if (rev) { event.preventDefault(); rev.click(); return; }
    if (reviewState.revealed) {
      const missed = Boolean(content.querySelector('.rc-explain.is-miss'));
      const btn = content.querySelector(missed ? '.review-btn-again' : '.review-btn-good');
      if (btn) { event.preventDefault(); btn.click(); }
    }
  },
  Space: event => {
    if (isUserTyping() || isInteractiveFocused()) return;
    if (modal.open && modal.classList.contains('player-modal') && player.book) {
      event.preventDefault();
      stopAuxiliaryAudio();
      void player.toggle();
    } else if (!modal.open && !reader.isOpen && view === 'review') {
      const rev = content.querySelector('[data-act="review-reveal"]');
      if (rev) { event.preventDefault(); rev.click(); return; }
      if (reviewState.revealed) {
        const missed = Boolean(content.querySelector('.rc-explain.is-miss'));
        const btn = content.querySelector(missed ? '.review-btn-again' : '.review-btn-good');
        if (btn) { event.preventDefault(); btn.click(); }
      }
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
let suppressHashChangeUntil = 0;
function restoreReaderHashAfterOverlayDismiss() {
  if (!reader.isOpen || !reader.book || !reader.chapter) return;
  const curHash = `#read/${encodeURIComponent(reader.book.id)}/${encodeURIComponent(reader.chapter.code)}`;
  if (location.hash !== curHash) {
    suppressHashChangeUntil = Date.now() + 250;
    history.pushState({ layer: 'reader', pushed: true, bookId: reader.book.id, chapterCode: reader.chapter.code }, '', curHash);
  }
}

window.addEventListener('popstate', () => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  suppressHashChangeUntil = Date.now() + 200;
  if (modal.open) { closeModalClean({ fromPopState: true }); return; }
  if (reader.popoverOpen) {
    reader.closeConceptPopover();
    restoreReaderHashAfterOverlayDismiss();
    return;
  }
  if (reader.drawerOpen) {
    reader.closeChaptersDrawer();
    restoreReaderHashAfterOverlayDismiss();
    return;
  }
  if (reader.aaOpen) {
    reader.closeAppearancePopover();
    restoreReaderHashAfterOverlayDismiss();
    return;
  }
  if (reader.isOpen) {
    const readRoute = parseReadHash();
    if (readRoute) {
      if (reader.book?.id !== readRoute.bookId || reader.chapter?.code !== readRoute.chapterCode) {
        void openReaderView(readRoute.bookId, readRoute.chapterCode, { pushHistory: false });
      }
      return;
    }
    closeReaderView({ clearHash: false });
    const next = parseViewFromHash();
    if (next !== view) view = next;
    render();
    return;
  }
  if (searchOpen) {
    searchOpen = false;
    query = '';
    const s = $('#search');
    if (s) s.value = '';
    syncSearchBar();
    const curViewHash = `#${view}`;
    if (location.hash !== curViewHash) {
      suppressHashChangeUntil = Date.now() + 250;
      history.pushState(null, '', curViewHash);
    }
    render();
    return;
  }
  const readRoute = parseReadHash();
  if (readRoute && books.length) { void openReaderView(readRoute.bookId, readRoute.chapterCode, { pushHistory: false }); return; }
  const next = parseViewFromHash();
  if (next !== view) { view = next; render(); }
});
window.addEventListener('hashchange', () => {
  if (Date.now() < suppressHashChangeUntil) return;
  if (gistSync.checkPairingHash()) {
    toast('Sincronização pareada.');
    void gistSync.sync().then(async ok => { if (ok) { await applyRemotePositions(); render(); } });
    return;
  }
  const readRoute = parseReadHash();
  if (readRoute && books.length) {
    if (!reader.isOpen || reader.book?.id !== readRoute.bookId || reader.chapter?.code !== readRoute.chapterCode) {
      void openReaderView(readRoute.bookId, readRoute.chapterCode, { pushHistory: false });
    }
    return;
  }
  if (modal.open) { modalReturn = null; modal.close(); }
  if (reader.isOpen) closeReaderView({ clearHash: false });
  const next = parseViewFromHash();
  if (next !== view) { view = next; render(); }
});

// Player events
let wasAudioPlaying = false;
player.addEventListener('change', () => {
  if (player.playing) soundscape.suspend();
  if (wasAudioPlaying && !player.playing && gistSync.dirty) gistSync.scheduleSync(2000);
  wasAudioPlaying = player.playing;
  updatePlayer();
  void updateWakeLock();
});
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
  if (!isUserTyping() && !reader.isOpen) render();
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
  downloadRender = setTimeout(() => { if (!reader.isOpen && (view === 'downloads' || view === 'library')) render(); }, 150);
});

window.addEventListener('online', () => networkState({ sync: false }));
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
  const needsTtsMigration = Boolean(savedSettings) && (savedSettings.ttsEngineVersion || 0) < 2 && (!savedSettings.ttsVoiceEn || savedSettings.ttsVoiceEn === 'af_heart');
  settings = {
    speed: 1, smartRewind: true, rewindSeconds: 10, volume: 1, darkMode: false, haptics: true, uiSounds: true,
    readerFontSize: 18.5, readerLineHeight: 1.72, readerWidth: 'standard', readerGuides: true, autoTranslate: true,
    ttsVoiceEn: DEFAULT_VOICES.en, ttsVoicePt: DEFAULT_VOICES.pt, ttsSpeed: 1, ttsEngineVersion: 2,
    ...savedSettings,
    ...(needsTtsMigration ? { ttsVoiceEn: DEFAULT_VOICES.en, ttsEngineVersion: 2 } : {}),
  };
  if (needsTtsMigration) void saveSettings();
  neuralTTS.setPrefsGetter(() => settings);
  Object.assign(player.settings, settings);
  haptics.setEnabled(settings.haptics !== false);
  soundscape.setEnabled(settings.uiSounds !== false);
  window.FolioTheme?.apply(settings.darkMode === true);
  downloadRecords = new Map(savedDownloads.map(d => [d.id, d]));
}

async function boot() {
  try {
    const paired = gistSync.checkPairingHash();
    const prefetched = {
      concepts: fetchConceptsCatalog().catch(() => null),
      catalog: fetchLibraryCatalog().catch(() => null),
    };
    await downloads.ready;
    await reloadState();
    preloader.bindIntentPreload(document, {
      getBooks: () => books,
      getActiveChapter: b => defaultReadChapterForBook(b),
      getReaderState: () => ({ book: reader.book, chapter: reader.chapter }),
    });
    if (books.length) render();
    try {
      await syncFromCatalog({ quiet: true, prefetched });
    } catch (err) {
      if (!books.length) throw err;
      render();
      toast('Modo offline: usando biblioteca salva.');
    }
    updateReviewBadge();
    gistSync.startLiveSync();
    preloader.warmStartup({
      books,
      mapCatalog,
      getActiveChapter: b => defaultReadChapterForBook(b),
      getLatestBook: () => latestBook(),
    });
    networkState({ sync: false });
    if (paired) toast('Sincronização pareada.');

    const readRoute = parseReadHash();
    if (readRoute && books.some(b => b.id === readRoute.bookId)) {
      await openReaderView(readRoute.bookId, readRoute.chapterCode, { pushHistory: false });
    }

    const latest = latestBook();
    if (latest?.tracks?.length && progress.get(latest.id)?.elapsed > 0) {
      if (!location.search.includes('nosw=1')) await workerReady;
      await player.open(latest, { autoplay: false });
      updatePlayer();
    }
    bootComplete = true;
  } catch (err) {
    content.innerHTML = empty('Erro ao abrir', e(err.message), 'library');
  }
}

boot();
