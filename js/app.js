import { ServerClient } from './servers.js';
import { db } from './db.js';
import { DownloadManager } from './downloads.js';
import { Player } from './player.js';
import { bindBookSheet } from './book-sheet.js';
import { bindPortraitMode } from './portrait.js';
import { escapeHTML as e, clock, duration, bytes, sumDuration, playbackChapter } from './utils.js';
import { CATALOG_SERVER, fetchLibraryCatalog, catalogToFolioBooks, fetchChapterStudy, chapterLabel } from './notebooklm-catalog.js';
import { GistSync } from './gist-sync.js';
import { renderStudyView, formatRemNoteText, checkBlankAnswer } from './study.js';

// Uniform Lucide-style outline SVG paths (stroke-width 1.75, fill none)
const paths = {
  library: 'M16 6l4 14M12 6v14M8 8v12M4 4v16',
  study: 'M12 5v16m8.001-2A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2a5 5 0 0 1 4-2z',
  download: 'M12 15V3m9 12v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m4-5l5 5l5-5',
  bookmark: 'M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z',
  history: 'M3 12a9 9 0 1 0 9-9a9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5m4-1v5l4 2',
  settings: 'M10 5H3m9 14H3M14 3v4m2 10v4m5-9h-9m9 7h-5m5-14h-7m-6 5v4m0-2H3',
  search: 'M21 21l-4.34-4.34M11 3a8 8 0 1 0 0 16a8 8 0 1 0 0-16z',
  play: 'M7 4l14 8-14 8z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  moon: 'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401',
  expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
  close: 'M5 5l14 14M19 5L5 19',
  more: 'M5 12h.1M12 12h.1M19 12h.1',
  check: 'M4 12l5 5L20 6',
  arrow: 'M4 12h16m-5-5l5 5-5 5',
  refresh: 'M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8m0-5v5h-5m5 4a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16m5 0H3v5',
  trash: 'M10 11v6m4-6v6m5-11v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  cloud: 'M12 13v8m-7-4.25A7 7 0 1 1 15.71 9h1.79a4.5 4.5 0 0 1 1.5 8.742M9 16l3-3l3 3',
  volume: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298zM16 9a5 5 0 0 1 0 6m3.364 3.364a9 9 0 0 0 0-12.728',
  previous: 'M5 4v16m14-16L7 12l12 8z',
  next: 'M19 4v16M5 4l12 8-12 8z',
  copy: 'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
  headphones: 'M4 14v-3a8 8 0 0116 0v3M4 12H2v7h5v-7H4m16 0h2v7h-5v-7h3',
};

function I(name) {
  if (name === 'back' || name === 'forward') {
    return `<svg class="icon skip-icon" aria-hidden="true" viewBox="0 0 32 32"><g ${name === 'forward' ? 'transform="translate(32 0) scale(-1 1)"' : ''}><path d="M7.5 7.5A12 12 0 1 1 5.6 22M7.5 1.5v6h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g><text x="16" y="20" text-anchor="middle" fill="currentColor" stroke="none" font-family="Arial, sans-serif" font-size="10" font-weight="600">${name === 'back' ? '15' : '30'}</text></svg>`;
  }
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name] || paths.study}"/></svg>`;
}

const $ = (selector, root = document) => root.querySelector(selector);
const content = $('#content');
const modal = $('#modal');
bindPortraitMode();
const resetBookSheet = bindBookSheet(modal);
let modalVersion = 0;

const activeSeeks = new Set();
const pendingSeeks = new WeakMap();
const isPlaybackSeek = el => ['mini-seek', 'now-seek'].includes(el?.id);

const serverAPI = new ServerClient();
const getServer = () => CATALOG_SERVER;
const plex = {
  mediaURL: (server, track) => serverAPI.mediaURL(server, track),
  downloadURL: (server, track) => serverAPI.downloadURL(server, track),
  artworkURL: (server, book) => serverAPI.artworkURL(server, book),
};
const noopTranscripts = { downloadBook: async () => {}, removeBook: async () => {} };
const downloads = new DownloadManager({ getServer, plex, transcripts: noopTranscripts });
const gistSync = new GistSync();

let books = [];
let progress = new Map();
let downloadRecords = new Map();
let bookmarks = [];
let history = [];
let settings = {};
let view = location.hash.slice(1) || 'library';
let query = '';
let filter = 'all';
let detailBook = null;
let workerRegistration;

// Study state
const studyCache = new Map();
let studyContext = { bookId: null, chapterCode: null, tab: 'guia', inModal: false };
let quizState = { index: 0, score: 0, answered: false, selected: [], textAnswer: '', selfGraded: null };

const labels = {
  library: 'Biblioteca',
  study: 'Estudo',
  downloads: 'Downloads',
  bookmarks: 'Marcadores',
  history: 'Histórico',
  settings: 'Ajustes',
};
if (!labels[view]) view = 'library';

const workerReady = prepareWorker();
const player = new Player({ plex, downloads, getServer, artworkURL: cover, settings });

document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = I(el.dataset.icon); });

function cover(book) {
  if (downloadRecords.get(book.id)?.status === 'complete') return downloads.artworkURL(book.id);
  return book.cover || './assets/icon.svg';
}

function toast(message, error = false, action) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' error-toast' : ''}`;
  el.textContent = message;
  if (action) {
    const button = document.createElement('button');
    button.textContent = action.label;
    button.onclick = () => { action.run(); el.remove(); };
    el.append(button);
  }
  $('#toasts').append(el);
  setTimeout(() => el.remove(), error ? 10000 : 5000);
}

function image(book, className = '') {
  return `<img class="${className}" src="${e(cover(book))}" alt="Capa de ${e(book.title)}" loading="lazy">`;
}

document.addEventListener('error', event => {
  const img = event.target;
  if (img.tagName === 'IMG' && !img.src.endsWith('/assets/icon.svg')) img.src = './assets/icon.svg';
}, true);

function heading(title, subtitle = '', action = '') {
  return `<div class="page-heading"><div><h1>${title}</h1>${subtitle ? `<p class="lead">${subtitle}</p>` : ''}</div>${action}</div>`;
}

function empty(title, text, icon = 'study', action = '') {
  return `<div class="empty-state">${I(icon)}<h2>${title}</h2><p>${text}</p>${action}</div>`;
}

function bookCompletionStats(book) {
  const totalChapters = (book.chapters || []).filter(c => c.status !== 'skipped').length || book.tracks?.length || 0;
  const readyChapters = (book.tracks || []).length;
  const doneSet = gistSync.completedChapters(book.id);
  const doneCount = (book.chapters || []).filter(c => doneSet.has(c.code)).length;
  return { totalChapters, readyChapters, doneCount };
}

function ratio(book) {
  const p = progress.get(book.id);
  if (p?.completed) return 100;
  const total = sumDuration(book);
  if (!total) return 0;
  return Math.min(100, ((p?.elapsed || 0) / total) * 100);
}

function activeChapterForBook(book) {
  if (!book?.tracks?.length) return null;
  if (player.book?.id === book.id && player.track) return player.track;
  const done = gistSync.completedChapters(book.id);
  const nextReady = book.tracks.find(t => !done.has(t.chapterCode));
  return nextReady || book.tracks[book.tracks.length - 1];
}

function visibleBooks() {
  return books.filter(book => {
    const p = progress.get(book.id);
    const stats = bookCompletionStats(book);
    const allDone = stats.totalChapters > 0 && stats.doneCount >= stats.totalChapters;
    if (filter === 'progress' && (!p?.elapsed || allDone)) return false;
    if (filter === 'finished' && !allDone) return false;
    if (filter === 'unread' && (p?.elapsed || stats.doneCount > 0)) return false;
    const haystack = `${book.title} ${book.author} ${(book.genres || []).join(' ')} ${(book.chapters || []).map(c => c.title).join(' ')}`.toLowerCase();
    return haystack.includes(query.toLowerCase());
  });
}

function bookCard(book) {
  const p = progress.get(book.id);
  const d = downloadRecords.get(book.id);
  const stats = bookCompletionStats(book);
  return `
    <article class="book-card">
      <div class="cover-wrap">
        <button class="cover-button" data-act="detail" data-id="${e(book.id)}" aria-label="Abrir ${e(book.title)}">
          ${image(book)}
          <span class="cover-play">${I('play')}</span>
        </button>
        ${stats.doneCount > 0 ? `<span class="cover-badge">${stats.doneCount}/${stats.totalChapters} cap</span>` : p?.elapsed ? `<span class="cover-badge">${Math.round(ratio(book))}%</span>` : ''}
        ${d?.status === 'complete' ? `<span class="cover-badge downloaded" title="Disponível offline">${I('download')}</span>` : ''}
      </div>
      <div class="book-meta">
        <div>
          <h3><button class="title-button" data-act="detail" data-id="${e(book.id)}">${e(book.title)}</button></h3>
          <p>${e(book.author)}</p>
          <small>${stats.readyChapters} ${stats.readyChapters === 1 ? 'capítulo pronto' : 'capítulos prontos'} · ${duration(sumDuration(book))}</small>
        </div>
        <button class="icon-button" data-act="detail" data-id="${e(book.id)}" aria-label="Detalhes de ${e(book.title)}">${I('more')}</button>
      </div>
      ${p?.elapsed ? `<div class="progress-line"><span style="width:${ratio(book)}%"></span></div>` : ''}
    </article>
  `;
}

function renderShelf() {
  const items = visibleBooks();
  const latest = books[0];
  const p = latest && progress.get(latest.id);
  const activeTrack = latest && activeChapterForBook(latest);
  const stats = latest && bookCompletionStats(latest);
  const showHero = !query && latest;

  content.innerHTML =
    heading('Biblioteca', `${books.length} ${books.length === 1 ? 'livro' : 'livros'}`) +
    (showHero ? `
      <div class="welcome-cards">
        <article class="resume-card">
          ${image(latest, 'resume-cover')}
          <div class="resume-body">
            <h2>${e(latest.title)}</h2>
            <p>${e(activeTrack ? activeTrack.title : latest.author)}</p>
            <div class="progress-line"><span style="width:${ratio(latest)}%"></span></div>
            <div class="progress-meta">
              <span>${stats.doneCount} de ${stats.totalChapters} concluídos</span>
              <span>${duration(Math.max(0, sumDuration(latest) - (p?.elapsed || 0)))} restantes</span>
            </div>
            <div class="resume-actions">
              <button class="button" data-act="play-book" data-id="${e(latest.id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>
              ${activeTrack ? `<button class="button secondary" data-act="open-study-page" data-book-id="${e(latest.id)}" data-chapter="${e(activeTrack.chapterCode)}">${I('study')} Estudo</button>` : ''}
              <button class="icon-button" data-act="detail" data-id="${e(latest.id)}" aria-label="Capítulos">${I('more')}</button>
            </div>
          </div>
        </article>
        <article class="offline-promo">
          ${I('download')}
          <h2>Escuta offline</h2>
          <p>Baixe os capítulos no aparelho para ouvir sem internet e sincronizar o progresso depois.</p>
          <button data-view="downloads">Abrir downloads →</button>
        </article>
      </div>` : '') +
    `<div class="shelf-toolbar">
      <div class="shelf-title"><h2>Livros</h2><span>${items.length}</span></div>
      <div class="toolbar-actions">
        <div class="filters" role="group" aria-label="Filtro">
          ${[['all', 'Todos'], ['progress', 'Em andamento'], ['unread', 'Novos'], ['finished', 'Concluídos']].map(([id, label]) =>
            `<button data-act="filter" data-value="${id}" class="${filter === id ? 'active' : ''}" aria-pressed="${filter === id}">${label}</button>`
          ).join('')}
        </div>
      </div>
    </div>` +
    (items.length
      ? `<div class="book-grid">${items.map(bookCard).join('')}</div>`
      : empty('Nenhum livro encontrado', 'Ajuste a busca ou o filtro selecionado.', 'library'));
}

async function ensureChapterStudy(book, chapterCode) {
  const track = book?.tracks?.find(t => t.chapterCode === chapterCode);
  if (!track?.studyUrl) return null;
  const key = `${book.id}:${chapterCode}`;
  if (studyCache.has(key)) return studyCache.get(key);
  const data = await fetchChapterStudy(track.studyUrl);
  studyCache.set(key, data);
  return data;
}

function resetQuiz() {
  quizState = { index: 0, score: 0, answered: false, selected: [], textAnswer: '', selfGraded: null };
}

async function renderStudyPage() {
  if (!books.length) {
    content.innerHTML = heading('Estudo') + empty('Sem livros', 'Adicione um livro ao catálogo para estudar.', 'study');
    return;
  }
  const book = books.find(b => b.id === studyContext.bookId) || player.book || books[0];
  const defaultTrack = activeChapterForBook(book);
  const chapterCode = book.tracks.some(t => t.chapterCode === studyContext.chapterCode)
    ? studyContext.chapterCode
    : defaultTrack?.chapterCode;

  studyContext.bookId = book.id;
  studyContext.chapterCode = chapterCode;
  studyContext.inModal = false;

  if (!chapterCode) {
    content.innerHTML = heading('Estudo') + empty('Sem capítulos prontos', 'Gere o primeiro capítulo deste livro para liberar o estudo.', 'study');
    return;
  }

  content.innerHTML = heading('Estudo', e(book.title)) + '<p class="loading">Carregando material...</p>';
  let study = null;
  try {
    study = await ensureChapterStudy(book, chapterCode);
  } catch (err) {
    content.innerHTML = heading('Estudo') + `<p class="error">${e(err.message)}</p>`;
    return;
  }
  if (view !== 'study') return;

  const selector = `
    <div class="study-selector">
      ${books.length > 1 ? `<select id="study-book-select" aria-label="Livro">
        ${books.map(b => `<option value="${e(b.id)}" ${b.id === book.id ? 'selected' : ''}>${e(b.title)}</option>`).join('')}
      </select>` : ''}
      <select id="study-chapter-select" aria-label="Capítulo">
        ${book.tracks.map(t => `<option value="${e(t.chapterCode)}" ${t.chapterCode === chapterCode ? 'selected' : ''}>${e(t.title)}</option>`).join('')}
      </select>
    </div>
  `;

  content.innerHTML = heading('Estudo', e(book.title)) +
    `<div class="study-page-shell">${selector}${renderStudyView({
      book,
      study,
      activeTab: studyContext.tab,
      completed: gistSync.isChapterCompleted(book.id, chapterCode),
      quizState,
      icon: I,
    })}</div>`;
}

const downloadRows = new Map();
let downloadStorageAt = 0;

async function renderDownloads() {
  if (view !== 'downloads') return;
  if (!$('#download-rows', content)) {
    content.innerHTML = heading('Downloads', 'Áudios salvos no aparelho.') +
      `<div class="storage-panel"><div><h2>Armazenamento</h2><p id="download-storage">Verificando espaço...</p></div><button class="button outline" data-act="persist">Proteger cache ${I('arrow')}</button></div><div id="download-rows"></div><div id="download-empty">${empty('Nenhum download', 'Abra um livro e toque em Baixar para ouvir sem internet.', 'download', '<button class="button" data-view="library">Ir para biblioteca</button>')}</div>`;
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
    if (!row) {
      const book = books.find(b => b.id === d.id);
      row = document.createElement('article');
      row.className = 'download-row';
      row.dataset.downloadId = d.id;
      row.innerHTML = `${book ? image(book, 'row-cover') : I('study')}<div class="row-body"><h3></h3><p data-download-status></p><div class="progress-line"><span></span></div><p data-download-size></p></div><div class="row-actions"><button data-download-action data-id="${e(d.id)}"></button><button class="icon-button" data-act="remove-download" data-id="${e(d.id)}" aria-label="Remover download">${I('trash')}</button></div>`;
      row.parts = { title: $('h3', row), status: $('[data-download-status]', row), bar: $('.progress-line span', row), size: $('[data-download-size]', row), action: $('[data-download-action]', row) };
      downloadRows.set(d.id, row);
      list.prepend(row);
    }
    row.hidden = !d.title.toLowerCase().includes(query.toLowerCase());
    if (!row.hidden) visible++;
    const { title, status, bar, size, action } = row.parts;
    title.textContent = d.title;
    status.textContent = d.status === 'complete' ? 'Pronto offline' : d.status === 'downloading' ? 'Baixando...' : d.status === 'queued' ? 'Na fila' : d.status === 'error' ? d.error || 'Falha no download' : 'Pausado';
    bar.style.width = `${d.status === 'complete' ? 100 : Math.min(100, (d.bytes / (d.totalBytes || 1)) * 100)}%`;
    size.textContent = `${bytes(d.bytes)}${d.totalBytes ? ` / ${bytes(d.totalBytes)}` : ''} · ${d.completedTracks || 0}/${d.totalTracks} arquivos`;
    const act = d.status === 'complete' ? 'play-book' : ['downloading', 'queued'].includes(d.status) ? 'pause-download' : 'download';
    if (action.dataset.act !== act) {
      action.dataset.act = act;
      action.className = `button${act === 'pause-download' ? ' outline' : ''}`;
      action.innerHTML = act === 'play-book' ? `${I('play')} Ouvir` : act === 'pause-download' ? 'Pausar' : 'Retomar';
    }
  }
  $('#download-empty', content).hidden = visible > 0;
  if (Date.now() - downloadStorageAt > 30000) {
    downloadStorageAt = Date.now();
    const storage = await downloads.storage();
    const label = view === 'downloads' && $('#download-storage', content);
    if (label) label.textContent = `${bytes(storage.usage)} usados${storage.quota ? ` de ${bytes(storage.quota)}` : ''}. ${storage.persisted ? 'Armazenamento persistente ativo.' : ''}`;
  }
}

function renderBookmarks() {
  const rows = bookmarks.filter(b => `${b.title} ${b.note}`.toLowerCase().includes(query.toLowerCase())).sort((a, b) => b.createdAt - a.createdAt);
  content.innerHTML = heading('Marcadores', 'Trechos e anotações salvos.') +
    (rows.length ? rows.map(bookmarkRow).join('') : empty('Sem marcadores', 'Toque no ícone de marcador durante a escuta para registrar uma passagem.', 'bookmark'));
}

function bookmarkRow(b) {
  return `<article class="bookmark-row">${I('bookmark')}<div class="row-body"><h3>${e(b.title)}</h3><p>${e(b.note || 'Marcador salvo')}<br>${clock(b.absolute || 0)} · ${new Date(b.createdAt).toLocaleDateString('pt-BR')}</p></div><div class="row-actions"><button class="button outline" data-act="jump-bookmark" data-id="${e(b.id)}">Ouvir</button><button class="icon-button" data-act="edit-bookmark" data-id="${e(b.id)}" aria-label="Editar marcador">${I('more')}</button><button class="icon-button" data-act="delete-bookmark" data-id="${e(b.id)}" aria-label="Excluir marcador">${I('trash')}</button></div></article>`;
}

async function renderHistory() {
  await player.persist();
  history = await db.all('history');
  if (view !== 'history') return;
  const real = history.filter(h => h.listened > 0.5);
  const dates = new Set(real.map(h => new Date(h.startedAt).toLocaleDateString('en-CA')));
  let streak = 0;
  const day = new Date();
  if (!dates.has(day.toLocaleDateString('en-CA'))) day.setDate(day.getDate() - 1);
  while (dates.has(day.toLocaleDateString('en-CA'))) { streak++; day.setDate(day.getDate() - 1); }
  const totalDone = books.reduce((sum, b) => sum + bookCompletionStats(b).doneCount, 0);

  content.innerHTML = heading('Histórico', 'Sessões registradas neste aparelho.') +
    `<div class="stat-grid">
      <div class="stat"><strong>${duration(real.reduce((s, h) => s + h.listened, 0))}</strong><span>OUVIDO</span></div>
      <div class="stat"><strong>${totalDone}</strong><span>CAPÍTULOS</span></div>
      <div class="stat"><strong>${streak}</strong><span>DIAS SEGUIDOS</span></div>
    </div>` +
    (real.length
      ? real.sort((a, b) => b.startedAt - a.startedAt).slice(0, 100).map(h =>
        `<article class="history-row">${I('headphones')}<div class="row-body"><h3>${e(h.title)}</h3><p>${e(h.author)} · ${new Date(h.startedAt).toLocaleString('pt-BR')}<br>${duration(h.listened)}</p></div><button class="button outline" data-act="play-book" data-id="${e(h.bookId)}">Ouvir</button></article>`
      ).join('')
      : empty('Sem sessões', 'Seu tempo de escuta aparecerá aqui.', 'history'));
}

function renderSettings() {
  const connected = gistSync.isConfigured();
  const lastSync = gistSync.lastSyncAt ? new Date(gistSync.lastSyncAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';

  content.innerHTML = heading('Ajustes') + `
    <div class="more-menu">
      <button class="more-item" data-view="bookmarks"><span>${I('bookmark')}</span><strong>Marcadores</strong><span>›</span></button>
      <button class="more-item" data-view="history"><span>${I('history')}</span><strong>Histórico</strong><span>›</span></button>
    </div>
    <div class="settings-grid">
      <section class="settings-card servers-settings">
        <h2>Sincronização</h2>
        <span class="sync-pill ${connected ? '' : 'offline'}">${connected ? `Conectado${lastSync ? ` · ${lastSync}` : ''}` : 'Apenas local'}</span>
        <form id="gist-sync-form">
          <label class="field">ID do Gist privado
            <input name="gistId" value="${e(gistSync.config.gistId || '')}" placeholder="ID do Gist" autocomplete="off" spellcheck="false">
          </label>
          <label class="field">Token GitHub (permissão Gists)
            <input name="token" type="password" value="${e(gistSync.config.token || '')}" placeholder="github_pat_..." autocomplete="off" spellcheck="false">
          </label>
          ${gistSync.lastError ? `<p class="error">${e(gistSync.lastError)}</p>` : ''}
          <div class="form-row">
            <button type="submit" class="button">${I('cloud')} Salvar e sincronizar</button>
            <button type="button" class="button outline" data-act="sync-now" ${connected ? '' : 'disabled'}>${I('refresh')} Sincronizar</button>
            ${connected ? `<button type="button" class="text-button" data-act="clear-token">Desconectar</button>` : ''}
          </div>
        </form>
      </section>
      <section class="settings-card">
        <h2>Player</h2>
        <label class="setting-line">Velocidade padrão
          <select data-setting="speed">${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2].map(n => `<option value="${n}" ${settings.speed === n ? 'selected' : ''}>${n}×</option>`).join('')}</select>
        </label>
        <label class="setting-line">Voltar ao retomar pausa
          <input type="checkbox" data-setting="smartRewind" ${settings.smartRewind !== false ? 'checked' : ''}>
        </label>
        <label class="setting-line">Segundos de retorno
          <input type="number" min="0" max="60" data-setting="rewindSeconds" value="${settings.rewindSeconds ?? 10}">
        </label>
        <label class="setting-line">Manter tela ativa
          <input type="checkbox" data-setting="wakeLock" ${settings.wakeLock ? 'checked' : ''}>
        </label>
      </section>
      <section class="settings-card app-settings-card">
        <h2>Aplicativo</h2>
        <label class="setting-line">Modo escuro
          <input type="checkbox" role="switch" data-setting="darkMode" ${settings.darkMode ? 'checked' : ''}>
        </label>
        <div class="app-settings-group">
          <h3>Catálogo</h3>
          <div class="app-settings-actions">
            <button class="button secondary" data-act="refresh-catalog">${I('refresh')} Atualizar catálogo</button>
            <button class="button outline" data-act="check-update">Verificar app</button>
          </div>
        </div>
        <div class="app-settings-group">
          <h3>Backup</h3>
          <div class="app-settings-actions">
            <button class="button outline" data-act="export">Exportar</button>
            <button class="button outline" data-act="import">Restaurar</button>
            <input type="file" id="backup-file" class="backup-file" accept="application/json,.json">
            <button class="text-button" data-act="clear-history">Limpar histórico</button>
          </div>
        </div>
      </section>
    </div>
  `;
}

function render() {
  const title = labels[view] || 'Biblioteca';
  const viewLabel = $('#view-label');
  if (viewLabel) viewLabel.textContent = title;
  document.title = `${title} · Leitura`;

  document.querySelectorAll('.nav-item[data-view]').forEach(el => {
    const active = el.dataset.view === view;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  document.querySelectorAll('.bottom-tabs [data-view]').forEach(el => {
    const tab = ['bookmarks', 'history'].includes(view) ? 'settings' : view;
    const active = el.dataset.view === tab;
    el.classList.toggle('active', active);
    el.setAttribute('aria-current', active ? 'page' : 'false');
  });
  $('.search').hidden = ['settings', 'history', 'study'].includes(view);
  $('#download-count').textContent = [...downloadRecords.values()].filter(d => d.status === 'complete').length;

  if (view === 'library') renderShelf();
  else if (view === 'study') void renderStudyPage();
  else if (view === 'downloads') renderDownloads().catch(err => toast(err.message, true));
  else if (view === 'bookmarks') renderBookmarks();
  else if (view === 'history') renderHistory().catch(err => toast(err.message, true));
  else if (view === 'settings') renderSettings();
}

function navigate(target) {
  view = labels[target] ? target : 'library';
  filter = 'all';
  query = '';
  $('#search').value = '';
  location.hash = view;
  document.body.classList.remove('nav-open');
  render();
  window.scrollTo(0, 0);
}

function showModal(title, html, className = '') {
  modalVersion++;
  resetBookSheet();
  modal.className = `modal ${className}`;
  modal.setAttribute('aria-label', title || 'Detalhes');
  $('#modal-content').innerHTML = `<div class="modal-content">${className === 'book-modal' ? '<button type="button" class="modal-handle" data-act="close" aria-label="Fechar"></button>' : ''}<div class="modal-header">${title ? `<h2>${title}</h2>` : ''}<button class="icon-button" data-act="close" aria-label="Fechar">${I('close')}</button></div>${html}</div>`;
  if (!modal.open) modal.showModal();
}

async function playBook(id, options) {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  if (!book.tracks?.length) throw new Error('Nenhum capítulo disponível ainda.');
  const targetIndex = options?.index ?? 0;
  if (await downloads.hasTrack(book.id, book.tracks[targetIndex]?.id)) await workerReady;
  await player.open(book, options);
  updatePlayer();
  if (modal.open && !modal.classList.contains('player-modal')) modal.close();
}

async function showDetail(id, tab = 'chapters') {
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  detailBook = id;
  const p = progress.get(id);
  const d = downloadRecords.get(id);
  const stats = bookCompletionStats(book);
  const doneSet = gistSync.completedChapters(id);

  let tabBody = '';
  if (tab === 'chapters') {
    const trackIndexByCode = new Map(book.tracks.map((t, i) => [t.chapterCode, i]));
    const rows = (book.chapters || []).filter(c => c.status !== 'skipped').map(ch => {
      const tIdx = trackIndexByCode.get(ch.code);
      const isReady = tIdx != null;
      const isDone = doneSet.has(ch.code);
      const isPlaying = isReady && player.book?.id === id && player.index === tIdx;
      const numLabel = ch.code === 'epilogo' ? 'EP' : String(ch.number).padStart(2, '0');

      if (!isReady) {
        return `<div class="chapter-row-wrap"><div class="chapter-item is-pending"><span>${numLabel}</span><strong>${e(ch.title)}</strong><span class="chapter-pill pending">Na fila</span></div></div>`;
      }
      return `
        <div class="chapter-row-wrap">
          <button class="chapter-item ${isPlaying ? 'active' : ''} ${isDone ? 'is-done' : ''}" data-act="play-chapter" data-id="${e(id)}" data-index="${tIdx}" data-position="0">
            <span>${isDone ? '✓' : numLabel}</span>
            <strong>${e(ch.title)}</strong>
            <small>${clock(ch.duration || 0)}</small>
          </button>
          <button class="chapter-study-btn" data-act="open-study-page" data-book-id="${e(id)}" data-chapter="${e(ch.code)}">Estudo</button>
        </div>
      `;
    }).join('');
    tabBody = `<div class="chapter-list">${rows}</div>`;
  } else if (tab === 'bookmarks') {
    const bookMarks = bookmarks.filter(b => b.bookId === id);
    tabBody = bookMarks.length ? bookMarks.map(bookmarkRow).join('') : '<p>Nenhum marcador neste livro.</p>';
  }

  showModal('', `
    <div class="detail-hero">
      ${image(book)}
      <div>
        <h3>${e(book.title)}</h3>
        <p>${e(book.author)}${book.year ? ` · ${book.year}` : ''}</p>
        <p>${stats.readyChapters} de ${stats.totalChapters} capítulos prontos · ${stats.doneCount} concluídos</p>
        <div class="detail-actions">
          <button class="button" data-act="play-book" data-id="${e(id)}">${I('play')} ${p?.elapsed ? 'Continuar' : 'Ouvir'}</button>
          <button class="button secondary" data-act="${d?.status === 'complete' ? 'remove-download' : 'download'}" data-id="${e(id)}">${I('download')} ${d?.status === 'complete' ? 'Remover offline' : d && d.status !== 'error' ? 'Baixando...' : 'Baixar'}</button>
        </div>
      </div>
    </div>
    ${book.genres?.length ? `<div class="chips">${book.genres.map(g => `<span class="chip">${e(g)}</span>`).join('')}</div>` : ''}
    ${book.summary ? `<p>${e(book.summary)}</p>` : ''}
    <div class="detail-tabs">
      <button class="${tab === 'chapters' ? 'active' : ''}" data-act="detail-tab" data-value="chapters">Capítulos</button>
      <button class="${tab === 'bookmarks' ? 'active' : ''}" data-act="detail-tab" data-value="bookmarks">Marcadores</button>
    </div>
    ${tabBody}
  `, 'book-modal');
  modal.setAttribute('aria-label', book.title);
}

function showNowPlaying() {
  if (!player.book) { toast('Escolha um livro para começar.'); return; }
  const b = player.book;
  const chapter = playbackChapter(b, player.index, player.position);
  showModal('Reproduzindo', `
    <div class="now-artwork">${image(b, 'now-cover')}</div>
    <div class="now-text">
      <h3 id="now-title">${e(b.title)}</h3>
      <p id="now-author">${e(b.author)}</p>
      <small id="now-chapter"></small>
    </div>
    <div class="now-controls">
      <div class="scrubber">
        <span id="now-time">0:00</span>
        <input type="range" id="now-seek" min="0" max="${chapter.duration}" value="${chapter.elapsed}" step=".1" aria-label="Posição do capítulo">
        <span id="now-duration">${clock(chapter.duration)}</span>
      </div>
      <div class="transport">
        <button class="icon-button" data-act="prev-chapter" aria-label="Capítulo anterior">${I('previous')}</button>
        <button class="icon-button" data-act="back" aria-label="Voltar 15 segundos">${I('back')}</button>
        <button class="play-button" data-act="toggle" id="now-play" aria-label="Reproduzir">${I('play')}</button>
        <button class="icon-button" data-act="forward" aria-label="Avançar 30 segundos">${I('forward')}</button>
        <button class="icon-button" data-act="next-chapter" aria-label="Próximo capítulo">${I('next')}</button>
      </div>
      <div class="now-tools">
        <button data-act="speed">${I('volume')}<span id="now-speed">${player.speed}×</span></button>
        <button data-act="sleep">${I('moon')}<span id="now-sleep">Timer</span></button>
        <button data-act="add-bookmark">${I('bookmark')}Marcar</button>
        <button data-act="open-current-study">${I('study')}Estudo</button>
      </div>
      <div class="now-tools">
        <button data-act="detail" data-id="${e(b.id)}">Capítulos →</button>
        <small id="now-offline" class="text-button"></small>
      </div>
    </div>
  `, 'player-modal');
  updatePlayer();
}

function updatePlayer() {
  if (!player.book) return;
  const b = player.book;
  const chapter = playbackChapter(b, player.index, player.pendingSeek ?? player.position);
  $('#mini-player').hidden = false;
  $('#mini-title').textContent = b.title;
  $('#mini-author').textContent = chapter.title || b.author;
  if ($('#mini-cover').dataset.book !== b.id) {
    $('#mini-cover').src = cover(b);
    $('#mini-cover').dataset.book = b.id;
  }
  for (const prefix of ['mini', 'now']) {
    const time = $(`#${prefix}-time`);
    const seek = $(`#${prefix}-seek`);
    const play = $(`#${prefix}-play`);
    const total = $(`#${prefix}-duration`);
    if (seek && !activeSeeks.has(seek)) {
      seek.max = chapter.duration;
      seek.value = chapter.elapsed;
      seek.dataset.chapterStart = chapter.absolute;
      seek.dataset.bookId = b.id;
    }
    if (time) time.textContent = clock(seek && activeSeeks.has(seek) ? Number(seek.value) : chapter.elapsed);
    if (total) total.textContent = clock(seek && activeSeeks.has(seek) ? Number(seek.max) : chapter.duration);
    if (play) {
      play.innerHTML = I(player.playing ? 'pause' : 'play');
      play.setAttribute('aria-label', player.playing ? 'Pausar' : 'Reproduzir');
    }
  }
  $('#mini-speed').textContent = `${player.speed}×`;
  if ($('#now-chapter')) {
    $('#now-chapter').textContent = chapter.title || player.track?.title || '';
    $('#now-speed').textContent = `${player.speed}×`;
    $('#now-sleep').textContent = player.sleep ? (player.sleep.type === 'chapter' ? 'Fim do cap' : `${Math.max(0, Math.ceil((player.sleep.end - Date.now()) / 60000))} min`) : 'Timer';
    $('#now-offline').textContent = player.local ? 'Offline' : 'Streaming';
  }
}

async function seekChapter(el, seconds) {
  if (!player.book || el.dataset.bookId !== player.book.id) return;
  const offset = Math.max(0, Math.min(Number(seconds) || 0, Math.max(0, Number(el.max) - 0.05)));
  await player.seek(Number(el.dataset.chapterStart) + offset);
}

function showSpeed() {
  if (!player.book) return toast('Inicie um capítulo para ajustar a velocidade.');
  showModal('Velocidade', `
    <div class="speed-options">
      ${[0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5].map(n => `<button class="${player.speed === n ? 'active' : ''}" data-act="set-speed" data-value="${n}">${n}×</button>`).join('')}
    </div>
    <label class="sound-control">Volume<input type="range" id="volume" min="0" max="1" step=".05" value="${settings.volume ?? 1}"></label>
    <div class="modal-actions"><button class="button" data-act="now-playing">Voltar ao player</button></div>
  `);
}

function showSleep() {
  if (!player.book) return toast('Inicie um capítulo antes de definir o timer.');
  showModal('Timer', `
    <div class="sleep-options">
      ${[5, 10, 15, 30, 45, 60].map(n => `<button data-act="set-sleep" data-value="${n}">${n} min</button>`).join('')}
      <button data-act="set-sleep" data-value="chapter">Fim do capítulo</button>
    </div>
    <form id="sleep-form" class="form-row" style="margin-top:16px">
      <label class="field">Minutos<input type="number" name="minutes" min="1" max="480" required placeholder="20"></label>
      <button class="button" type="submit">Definir</button>
    </form>
    ${player.sleep ? '<button class="text-button" data-act="cancel-sleep">Cancelar timer</button>' : ''}
  `);
}

function bookmarkEditor(bookmark) {
  if (!bookmark && !player.book) return toast('Inicie um capítulo para marcar.');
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
  showModal(bookmark ? 'Editar marcador' : 'Novo marcador', `
    <p>${e(b.title)} · ${clock(b.absolute)}</p>
    <form id="bookmark-form">
      <input name="bookmark" type="hidden" value="${e(JSON.stringify(b))}">
      <label class="field">Nota<textarea name="note" maxlength="5000" placeholder="Anotação sobre este trecho">${e(b.note)}</textarea></label>
      <div class="modal-actions"><button type="submit" class="button">${I('bookmark')} Salvar</button></div>
    </form>
  `);
}

async function downloadBook(id) {
  await workerReady;
  if (!navigator.serviceWorker?.controller) throw new Error('Modo offline iniciando. Recarregue uma vez e tente novamente.');
  const book = books.find(b => b.id === id);
  if (!book) throw new Error('Livro não encontrado.');
  await downloads.requestPersistence();
  await downloads.download(book);
  toast(`Download iniciado: ${book.title}.`);
  if (modal.open) modal.close();
}

async function saveSettings() {
  settings.id = 'preferences';
  await db.put('settings', settings);
  Object.assign(player.settings, settings);
  window.FolioTheme?.apply(settings.darkMode === true);
}

async function exportBackup() {
  await player.persist();
  const data = {
    format: 'leitura-backup',
    version: 1,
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
  a.download = `leitura-backup-${new Date().toISOString().slice(0, 10)}.json`;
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
  if (data.studyState) gistSync._mergeRemote(data.studyState);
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
    workerRegistration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        const ready = () => { clearTimeout(timeout); navigator.serviceWorker.removeEventListener('controllerchange', ready); resolve(); };
        const timeout = setTimeout(ready, 8000);
        navigator.serviceWorker.addEventListener('controllerchange', ready, { once: true });
      });
    }
    if (workerRegistration.waiting) offerUpdate();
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
      await player.persist();
      workerRegistration?.waiting?.postMessage({ type: 'SKIP_WAITING' });
      navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    },
  });
}

function networkState() {
  $('#network-label').innerHTML = `<span class="status-dot" style="background:${navigator.onLine ? '#789360' : '#b28f5d'}"></span>${navigator.onLine ? 'Online' : 'Offline'}`;
  if (navigator.onLine && gistSync.isConfigured()) {
    void gistSync.pull().then(ok => { if (ok) render(); });
  }
}

async function syncFromCatalog({ quiet = false } = {}) {
  const catalog = await fetchLibraryCatalog();
  gistSync.applyDefaults({ gistId: catalog.gistId, gistFile: catalog.gistFile });
  const incoming = catalogToFolioBooks(catalog);
  for (const b of incoming) await db.put('books', b);
  books = incoming;
  if (gistSync.isConfigured() && navigator.onLine) {
    await gistSync.pull();
    // Apply remote position if newer than local IndexedDB progress
    for (const b of books) {
      const remotePos = gistSync.state.positions?.[b.id];
      if (!remotePos) continue;
      const local = progress.get(b.id);
      const rTime = Date.parse(remotePos.updatedAt || '') || 0;
      if (!local || rTime > (local.updatedAt || 0)) {
        const idx = Math.min(remotePos.trackIndex || 0, Math.max(0, b.tracks.length - 1));
        const elapsed = b.tracks.slice(0, idx).reduce((s, t) => s + (t.duration || 0), 0) + (remotePos.position || 0);
        const p = { id: b.id, trackIndex: idx, position: remotePos.position || 0, elapsed, duration: sumDuration(b), completed: false, updatedAt: rTime };
        await db.put('progress', p);
        progress.set(b.id, p);
      }
    }
  }
  if (!quiet) toast('Catálogo atualizado.');
  render();
}

async function openStudyFor(bookId, chapterCode, tab = 'guia') {
  if (modal.open) modal.close();
  const changed = studyContext.bookId !== bookId || studyContext.chapterCode !== chapterCode;
  studyContext = { bookId, chapterCode, tab, inModal: false };
  if (changed) resetQuiz();
  view = 'study';
  location.hash = 'study';
  render();
  window.scrollTo(0, 0);
}

// Click handler
document.addEventListener('click', async event => {
  const target = event.target.closest('[data-act],[data-view]');
  if (!target) return;
  if (target.dataset.view) { navigate(target.dataset.view); return; }
  const { act, id, value, index, position, bookId, chapter, forceDone } = target.dataset;

  try {
    switch (act) {
      case 'menu': document.body.classList.toggle('nav-open'); break;
      case 'close': modal.close(); break;
      case 'play-book': target.disabled = true; await playBook(id); break;
      case 'play-chapter': await playBook(id, { index: Number(index), position: Number(position) }); break;
      case 'detail': await showDetail(id); break;
      case 'detail-tab': await showDetail(detailBook, value); break;
      case 'toggle': await player.toggle(); break;
      case 'back': await player.skip(-15); break;
      case 'forward': await player.skip(30); break;
      case 'prev-chapter': await player.chapter(-1); break;
      case 'next-chapter': await player.chapter(1); break;
      case 'now-playing': showNowPlaying(); break;
      case 'speed': showSpeed(); break;
      case 'set-speed': player.setSpeed(Number(value)); showSpeed(); break;
      case 'sleep': showSleep(); break;
      case 'set-sleep': player.setSleep(value === 'chapter' ? 'chapter' : Number(value)); modal.close(); toast(value === 'chapter' ? 'Timer definido para o fim do capítulo.' : `Timer definido para ${value} min.`); break;
      case 'cancel-sleep': player.clearSleep(); modal.close(); toast('Timer cancelado.'); break;
      case 'add-bookmark': bookmarkEditor(); break;
      case 'edit-bookmark': bookmarkEditor(bookmarks.find(b => b.id === id)); break;
      case 'delete-bookmark': await db.delete('bookmarks', id); bookmarks = bookmarks.filter(b => b.id !== id); render(); if (detailBook && modal.open) showDetail(detailBook, 'bookmarks'); toast('Marcador removido.'); break;
      case 'jump-bookmark': { const b = bookmarks.find(x => x.id === id); if (b) await playBook(b.bookId, { index: b.trackIndex, position: b.position }); break; }
      case 'download': target.disabled = true; await downloadBook(id); break;
      case 'pause-download': await downloads.cancel(id); break;
      case 'remove-download': showModal('Remover download', `<p>Remover o áudio offline de ${e(books.find(b => b.id === id)?.title || 'este livro')}? Seu progresso permanece salvo.</p><div class="modal-actions"><button class="button outline" data-act="close">Manter</button><button class="button" data-act="confirm-remove" data-id="${e(id)}">Remover</button></div>`); break;
      case 'confirm-remove': await downloads.remove(id); modal.close(); toast('Download removido.'); break;
      case 'filter': filter = value; render(); break;
      case 'persist': toast((await downloads.requestPersistence()) ? 'Armazenamento persistente ativado.' : 'Gerenciado pelo navegador.'); downloadStorageAt = 0; render(); break;
      case 'export': await exportBackup(); toast('Backup exportado.'); break;
      case 'import': $('#backup-file').click(); break;
      case 'check-update': await workerRegistration?.update(); if (workerRegistration?.waiting) offerUpdate(); else toast('Aplicativo atualizado.'); break;
      case 'refresh-catalog': await syncFromCatalog(); break;
      case 'sync-now': {
        const ok = await gistSync.pull();
        if (ok) await gistSync.push();
        render();
        toast(ok ? 'Progresso sincronizado.' : (gistSync.lastError || 'Falha na sincronização.'), !ok);
        break;
      }
      case 'clear-token': gistSync.clearToken(); render(); toast('Sincronização desconectada.'); break;
      case 'clear-history': showModal('Limpar histórico', '<p>Remover todas as sessões de escuta deste aparelho?</p><div class="modal-actions"><button class="button outline" data-act="close">Cancelar</button><button class="button" data-act="confirm-clear-history">Limpar</button></div>'); break;
      case 'confirm-clear-history': await db.clear('history'); history = []; player.session = null; modal.close(); render(); toast('Histórico limpo.'); break;

      // Study & Quiz actions
      case 'open-study-page': await openStudyFor(bookId, chapter, 'guia'); break;
      case 'open-current-study': {
        if (!player.book) { navigate('study'); break; }
        const code = player.track?.chapterCode || activeChapterForBook(player.book)?.chapterCode;
        await openStudyFor(player.book.id, code, 'guia');
        break;
      }
      case 'study-tab': studyContext.tab = value; render(); break;
      case 'toggle-chapter-done': {
        const currentlyDone = gistSync.isChapterCompleted(bookId, chapter);
        const nextState = forceDone ? true : !currentlyDone;
        gistSync.setChapterCompleted(bookId, chapter, nextState);
        render();
        toast(nextState ? 'Capítulo concluído. Próximo liberado na automação.' : 'Capítulo marcado como pendente.');
        break;
      }
      case 'copy-remnote': {
        const book = books.find(b => b.id === bookId);
        const study = await ensureChapterStudy(book, chapter);
        if (!study) break;
        const text = formatRemNoteText(book, study);
        try {
          await navigator.clipboard.writeText(text);
          toast('Cartões copiados no formato RemNote.');
        } catch {
          showModal('Cartões RemNote', `<label class="field">Copie e cole no RemNote<textarea readonly rows="12" style="font:12px monospace">${e(text)}</textarea></label>`);
        }
        break;
      }
      case 'quiz-pick': {
        const book = books.find(b => b.id === studyContext.bookId);
        const study = await ensureChapterStudy(book, studyContext.chapterCode);
        const q = study?.quiz?.questions?.[quizState.index];
        if (!q || quizState.answered) break;
        const pickIdx = Number(index);
        quizState.selected = [pickIdx];
        quizState.answered = true;
        if (q.answerOptions?.[pickIdx]?.isCorrect) quizState.score++;
        render();
        break;
      }
      case 'quiz-toggle-multi': {
        if (quizState.answered) break;
        const pickIdx = Number(index);
        if (quizState.selected.includes(pickIdx)) quizState.selected = quizState.selected.filter(i => i !== pickIdx);
        else quizState.selected = [...quizState.selected, pickIdx];
        render();
        break;
      }
      case 'quiz-check-multi': {
        const book = books.find(b => b.id === studyContext.bookId);
        const study = await ensureChapterStudy(book, studyContext.chapterCode);
        const q = study?.quiz?.questions?.[quizState.index];
        if (!q || quizState.answered) break;
        quizState.answered = true;
        const expected = (q.answerOptions || []).map((o, i) => o.isCorrect ? i : -1).filter(i => i >= 0);
        const exact = expected.length === quizState.selected.length && expected.every(i => quizState.selected.includes(i));
        if (exact) quizState.score++;
        render();
        break;
      }
      case 'quiz-reveal-short': {
        const input = $('#quiz-short-input');
        quizState.textAnswer = input ? input.value : '';
        quizState.answered = true;
        render();
        break;
      }
      case 'quiz-self-grade': {
        quizState.selfGraded = Number(value);
        if (quizState.selfGraded === 1) quizState.score++;
        render();
        break;
      }
      case 'quiz-next': {
        const book = books.find(b => b.id === studyContext.bookId);
        const study = await ensureChapterStudy(book, studyContext.chapterCode);
        const total = study?.quiz?.questions?.length || 0;
        quizState.index++;
        quizState.answered = false;
        quizState.selected = [];
        quizState.textAnswer = '';
        quizState.selfGraded = null;
        if (quizState.index >= total && total > 0) {
          gistSync.saveQuizScore(studyContext.bookId, studyContext.chapterCode, { score: quizState.score, total });
        }
        render();
        break;
      }
      case 'quiz-restart': resetQuiz(); render(); break;
    }
  } catch (err) {
    toast(err.message || 'Ocorreu um erro.', true);
  } finally {
    if (target.isConnected) target.disabled = false;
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
      bookmarks = await db.all('bookmarks');
      modal.close();
      render();
      toast('Marcador salvo.');
    } else if (form.id === 'sleep-form') {
      player.setSleep(Number(data.get('minutes')));
      modal.close();
      toast(`Timer definido para ${data.get('minutes')} min.`);
    } else if (form.id === 'gist-sync-form') {
      gistSync.setCredentials({ gistId: data.get('gistId'), token: data.get('token') });
      const ok = await gistSync.pull();
      if (ok) await gistSync.push();
      render();
      toast(ok ? 'Sincronização ativada.' : (gistSync.lastError || 'Verifique o ID do Gist e o token.'), !ok);
    } else if (form.id === 'quiz-blank-form') {
      const book = books.find(b => b.id === studyContext.bookId);
      const study = await ensureChapterStudy(book, studyContext.chapterCode);
      const q = study?.quiz?.questions?.[quizState.index];
      if (!q || quizState.answered) return;
      const ans = String(data.get('answer') || '').trim();
      quizState.textAnswer = ans;
      quizState.answered = true;
      if (checkBlankAnswer(q, ans)) quizState.score++;
      render();
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// Seek & inputs
document.addEventListener('pointerdown', event => { if (isPlaybackSeek(event.target)) activeSeeks.add(event.target); });
document.addEventListener('input', event => {
  if (isPlaybackSeek(event.target)) {
    activeSeeks.add(event.target);
    pendingSeeks.set(event.target, Number(event.target.value));
  }
});
document.addEventListener('pointerup', () => { for (const el of activeSeeks) if (!pendingSeeks.has(el)) activeSeeks.delete(el); });
document.addEventListener('pointercancel', event => { if (isPlaybackSeek(event.target)) { activeSeeks.delete(event.target); pendingSeeks.delete(event.target); updatePlayer(); } });
document.addEventListener('focusout', event => { if (isPlaybackSeek(event.target)) activeSeeks.delete(event.target); });

document.addEventListener('change', async event => {
  const el = event.target;
  try {
    if (isPlaybackSeek(el)) {
      const target = pendingSeeks.get(el) ?? Number(el.value);
      pendingSeeks.delete(el);
      activeSeeks.delete(el);
      try { await seekChapter(el, target); } finally { updatePlayer(); }
    }
    if (el.id === 'study-book-select') {
      const b = books.find(x => x.id === el.value);
      const ch = activeChapterForBook(b);
      await openStudyFor(b.id, ch?.chapterCode || null, studyContext.tab);
    }
    if (el.id === 'study-chapter-select') {
      await openStudyFor(studyContext.bookId, el.value, studyContext.tab);
    }
    if (el.dataset.setting) {
      settings[el.dataset.setting] = el.type === 'checkbox' ? el.checked : Number(el.value);
      await saveSettings();
      await updateWakeLock();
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
modal.addEventListener('close', () => { modalVersion++; });
modal.addEventListener('click', event => {
  if (event.target === modal) {
    const rect = modal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) modal.close();
  }
});
document.addEventListener('pointerdown', () => document.documentElement.classList.remove('keyboard-navigation'), true);
document.addEventListener('keydown', () => document.documentElement.classList.add('keyboard-navigation'), true);
document.addEventListener('keydown', event => {
  if (event.target.closest('input,textarea,select,[contenteditable]')) return;
  if (event.key === '/') { event.preventDefault(); $('#search').focus(); }
  if (modal.open || !player.book) return;
  if (event.code === 'Space') { event.preventDefault(); player.toggle().catch(err => toast(err.message, true)); }
  if (event.key === 'ArrowLeft') { event.preventDefault(); player.skip(-15).catch(err => toast(err.message, true)); }
  if (event.key === 'ArrowRight') { event.preventDefault(); player.skip(30).catch(err => toast(err.message, true)); }
  if (event.key.toLowerCase() === 'b') bookmarkEditor();
});

// Player events
player.addEventListener('change', () => { updatePlayer(); void updateWakeLock(); });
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
});
player.addEventListener('sleepend', () => toast('Timer encerrado. Posição salva.'));
player.addEventListener('complete', event => {
  const b = event.detail;
  const track = b?.tracks?.[player.index] || b?.tracks?.at(-1);
  if (track) {
    toast(`Capítulo finalizado: ${track.shortTitle || b.title}.`, false, {
      label: 'Abrir Quiz',
      run: () => { void openStudyFor(b.id, track.chapterCode, 'quiz'); },
    });
  }
  render();
});

let downloadRender;
downloads.addEventListener('change', event => {
  const record = event.detail.record;
  if (player.book?.id === record.id && (['complete', 'removed'].includes(record.status) || record.completedTracks !== downloadRecords.get(record.id)?.completedTracks)) {
    void player.prepareNext({ force: true });
  }
  if (record.status === 'removed') downloadRecords.delete(record.id);
  else downloadRecords.set(record.id, record);
  $('#download-count').textContent = [...downloadRecords.values()].filter(d => d.status === 'complete').length;
  if (record.status === 'complete') toast(`Pronto offline: ${record.title}.`);
  if (record.status === 'error') toast(record.error || 'Download interrompido.', true);
  clearTimeout(downloadRender);
  downloadRender = setTimeout(() => { if (view === 'downloads' || view === 'library') render(); }, 150);
});

window.addEventListener('online', networkState);
window.addEventListener('offline', networkState);
window.addEventListener('hashchange', () => {
  if (gistSync.checkPairingHash()) {
    toast('Sincronização pareada.');
    void gistSync.pull().then(() => render());
    return;
  }
  const target = location.hash.slice(1);
  if (labels[target] && target !== view) { view = target; render(); }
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
  history = savedHistory;
  settings = { speed: 1, smartRewind: true, rewindSeconds: 10, volume: 1, darkMode: false, ...savedSettings };
  Object.assign(player.settings, settings);
  window.FolioTheme?.apply(settings.darkMode === true);
  downloadRecords = new Map(savedDownloads.map(d => [d.id, d]));
}

async function boot() {
  try {
    const paired = gistSync.checkPairingHash();
    await downloads.ready;
    await reloadState();
    await syncFromCatalog({ quiet: true });
    networkState();
    if (paired) toast('Sincronização pareada com sucesso.');
    const latest = books.find(b => progress.get(b.id)?.elapsed > 0) || books[0];
    if (latest?.tracks?.length && progress.get(latest.id)?.elapsed > 0) {
      await workerReady;
      await player.open(latest, { autoplay: false });
      updatePlayer();
    }
  } catch (err) {
    content.innerHTML = empty('Erro ao abrir biblioteca', e(err.message), 'library');
  }
}

boot();
