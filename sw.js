importScripts('js/background-downloads-sw.js');
const SHELL_CACHE = 'leitura-shell-v37';
const MEDIA_CACHE = 'folio-media-v1';
const DATA_CACHE = 'leitura-data-v3';
const OFFLINE_CACHE = 'leitura-offline-v1';
const ROOT = new URL(self.registration.scope);
const SHELL = [
  './', 'index.html', 'manifest.webmanifest',
  'css/app.css', 'css/dark.css', 'css/review.css', 'css/reader.css', 'css/desktop.css',
  'js/theme.js', 'js/app.js', 'js/notebooklm-catalog.js', 'js/gist-sync.js',
  'js/review.js', 'js/vendor/ts-fsrs.mjs', 'js/vendor/panzoom.mjs', 'js/vendor/tinykeys.mjs',
  'js/vendor/floating-ui-dom.mjs', 'js/vendor/floating-ui-core.mjs',
  'js/vendor/floating-ui-utils.mjs', 'js/vendor/floating-ui-utils-dom.mjs',
  'js/concept-engine.js', 'js/reader.js', 'js/audio-sync.js', 'js/live-map.js', 'js/pronunciation.js', 'js/dictionary.js', 'js/neural-tts.js', 'js/tts-worker.js', 'js/telemetry.js', 'js/haptics.js', 'js/soundscape.js', 'js/preloader.js',
  'js/portrait.js', 'js/book-sheet.js',
  'js/player.js', 'js/db.js', 'js/downloads.js', 'js/utils.js',
  'js/servers.js', 'js/background-downloads-sw.js',
  'assets/icon.svg', 'assets/icon-192.png', 'assets/icon-512.png', 'assets/icon-maskable.png',
  'assets/fonts/inter-latin.woff2', 'assets/fonts/literata-latin.woff2',
];
const SHELL_URLS = new Set(SHELL.map(path => new URL(path, ROOT).href));

let activeBlobUrl = '';
let activeBlob = null;
let activeBlobTimer = null;

function rememberBlob(url, blob) {
  activeBlobUrl = url;
  activeBlob = blob;
  clearTimeout(activeBlobTimer);
  activeBlobTimer = setTimeout(() => { activeBlobUrl = ''; activeBlob = null; }, 90000);
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(async path => {
      const url = new URL(path, ROOT);
      const response = await fetch(new Request(url, { cache: 'reload' }));
      if (!response.ok) throw new Error(`Falha ao cachear ${path} (${response.status})`);
      await cache.put(url, response);
    }));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if ((name.startsWith('folio-shell-') || name.startsWith('leitura-shell-')) && name !== SHELL_CACHE) {
        await caches.delete(name);
      }
      if (name.startsWith('leitura-data-') && name !== DATA_CACHE) {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'CLEAR_MEDIA_BLOB') {
    activeBlobUrl = '';
    activeBlob = null;
    clearTimeout(activeBlobTimer);
  }
  if (event.data?.type === 'BACKGROUND_FETCH_CAPABILITY') event.ports[0]?.postMessage({ backgroundDownloads: false });
});

async function offlineMedia(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const response = await cache.match(request.url);
  if (!response) return new Response('Arquivo não baixado.', { status: 404 });
  const headers = new Headers(response.headers);
  headers.set('Accept-Ranges', 'bytes');
  const range = request.headers.get('Range');
  if (!range) {
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  let blob = activeBlobUrl === request.url && activeBlob ? activeBlob : null;
  if (!blob) {
    blob = await response.blob();
    rememberBlob(request.url, blob);
  }
  const size = blob.size;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  let start, end;
  if (match && (match[1] || match[2])) {
    if (!match[1]) {
      start = Math.max(0, size - Number(match[2]));
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    }
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(request.method === 'HEAD' ? null : blob.slice(start, end + 1), { status: 206, headers });
}

async function matchDataCaches(request) {
  for (const name of [DATA_CACHE, OFFLINE_CACHE]) {
    const c = await caches.open(name);
    const hit = await c.match(request);
    if (hit) return hit;
  }
  return null;
}

async function networkFirstWithTimeout(request, timeoutMs = 4000) {
  const cached = await matchDataCaches(request);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (res.status === 304) return res;
    if (res.status === 200) {
      const cache = await caches.open(DATA_CACHE);
      await cache.put(request, res.clone());
      return res;
    }
    if (res.ok) return res;
    if (cached) return cached;
    return res;
  } catch {
    clearTimeout(timer);
    if (cached) return cached;
    return new Response('Offline', { status: 503 });
  }
}

async function staleWhileRevalidate(event, request) {
  const cached = await matchDataCaches(request);
  const netPromise = fetch(request).then(async res => {
    if (res.status === 200) {
      const cache = await caches.open(DATA_CACHE);
      await cache.put(request, res.clone());
    }
    return res;
  }).catch(() => null);
  if (cached) {
    event.waitUntil(netPromise);
    return cached;
  }
  const fresh = await netPromise;
  return fresh || new Response('Offline', { status: 503 });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== ROOT.origin || !url.pathname.startsWith(ROOT.pathname)) return;
  if (request.headers.has('Authorization')) return;
  const path = url.pathname.slice(ROOT.pathname.length);

  if ((request.method === 'GET' || request.method === 'HEAD') && (path.startsWith('offline-audio/') || path.startsWith('offline-art/'))) {
    event.respondWith(offlineMedia(request));
    return;
  }
  if (request.method !== 'GET') return;

  if (path.startsWith('assets/visuals/') || path.startsWith('assets/covers/')) {
    event.respondWith(staleWhileRevalidate(event, request));
    return;
  }
  if (path.startsWith('data/') || path.startsWith('chapters/')) {
    event.respondWith(networkFirstWithTimeout(request, 4000));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const indexUrl = new URL('index.html', ROOT);
      const cached = await cache.match(indexUrl);
      if (cached) return cached;
      try {
        const res = await fetch(request);
        if (res.status === 200) {
          await cache.put(indexUrl, res.clone());
          return res;
        }
      } catch {}
      return new Response('Abra online uma vez para preparar o modo offline.', { status: 503 });
    })());
    return;
  }

  const cleanURL = new URL(url);
  cleanURL.search = '';
  cleanURL.hash = '';
  if (SHELL_URLS.has(cleanURL.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(cleanURL);
      if (cached) return cached;
      const res = await fetch(request);
      if (res.status === 200) await cache.put(cleanURL, res.clone());
      return res;
    })());
  }
});
