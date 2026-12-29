const ROOT = new URL('../', import.meta.url);
const DATA_CACHE = 'leitura-data-v3';
const OFFLINE_CACHE = 'leitura-offline-v1';
const REVALIDATE_TTL_MS = 5 * 60_000;

const memCache = new Map();   // url -> { data, rawText, etag, fetchedAt }
const inflight = new Map();   // url -> Promise<any>

export const CATALOG_SERVER = {
  id: 'notebooklm-catalog',
  provider: 'catalog',
  name: 'Biblioteca',
  url: ROOT.href,
};

export function chapterBadge(ch) {
  if (!ch) return '';
  const code = String(ch.code || ch.chapterCode || '').toLowerCase();
  if (code === 'prologo') return 'PR';
  if (code === 'epilogo') return 'EP';
  if (code === 'foreword' || code === 'preface' || code === 'preface-columbia') return 'PR';
  if (code === 'conclusion') return 'CL';
  if (code === 'postscript') return 'PF';
  if (code === 'appendix') return 'AP';
  const partM = code.match(/^part-(\d+)$/);
  if (partM) return `P${Number(partM[1])}`;
  const capM = code.match(/^cap-(\d+)$/);
  if (capM) return capM[1].padStart(2, '0');
  return String(ch.number ?? 0).padStart(2, '0');
}

export function chapterShortLabel(ch) {
  if (!ch) return '';
  const code = String(ch.code || ch.chapterCode || '').toLowerCase();
  if (code === 'prologo') return 'Prólogo';
  if (code === 'epilogo') return 'Epílogo';
  if (code === 'foreword' || code === 'preface' || code === 'preface-columbia') return 'Prefácio';
  if (code === 'conclusion') return 'Conclusão';
  if (code === 'postscript') return 'Posfácio';
  if (code === 'appendix') return 'Apêndice';
  const partM = code.match(/^part-(\d+)$/);
  if (partM) return `Parte ${Number(partM[1])}`;
  const capM = code.match(/^cap-(\d+)$/);
  if (capM) return `Cap ${capM[1].padStart(2, '0')}`;
  return `Cap ${String(ch.number ?? 0).padStart(2, '0')}`;
}

export function chapterLabel(ch) {
  if (!ch) return '';
  return `${chapterShortLabel(ch)}: ${ch.title}`;
}

export class CatalogProvider {
  async connect(server) { return server; }
  async libraries() { return [{ id: 'default', title: 'Biblioteca', serverId: CATALOG_SERVER.id }]; }
  async books() { return []; }
  async libraryProgress() { return []; }
  async bookProgress() { return []; }
  async tracks(_server, book) { return book.tracks || []; }
  mediaURL(_server, track) { return new URL(track.url, ROOT).href; }
  downloadURL(_server, track) { return new URL(track.url, ROOT).href; }
  artworkURL(_server, book) { return new URL(book.cover || './assets/icon.svg', ROOT).href; }
  async timeline() {}
  async markPlayed() {}
}

export function peekCachedJson(relPath) {
  if (!relPath) return null;
  const url = new URL(relPath, ROOT).href;
  return memCache.get(url)?.data ?? null;
}

async function matchCachedJson(url) {
  if (!('caches' in globalThis)) return null;
  for (const name of [DATA_CACHE, OFFLINE_CACHE]) {
    try {
      const c = await caches.open(name);
      const hit = await c.match(url);
      if (hit) return hit;
    } catch {}
  }
  return null;
}

async function _fetchAndCacheJson(url, { timeoutMs = 5000, prevEntry = null, onFresh = null } = {}) {
  if (inflight.has(url)) return inflight.get(url);

  const p = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {};
      if (prevEntry?.etag) headers['If-None-Match'] = prevEntry.etag;
      const res = await fetch(url, { cache: 'no-cache', headers, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 304 && prevEntry) {
        prevEntry.fetchedAt = Date.now();
        return prevEntry.data;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const rawText = await res.clone().text();
      const data = JSON.parse(rawText);
      const etag = res.headers?.get?.('etag') || '';

      if ('caches' in globalThis) {
        try {
          const cache = await caches.open(DATA_CACHE);
          await cache.put(url, res.clone());
        } catch {}
      }

      const changed = !prevEntry || rawText !== prevEntry.rawText;
      memCache.set(url, { data, rawText, etag, fetchedAt: Date.now() });
      if (changed && onFresh) {
        try { onFresh(data); } catch {}
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      if (prevEntry) return prevEntry.data;
      const cached = await matchCachedJson(url);
      if (cached) {
        const rawText = await cached.text();
        const data = JSON.parse(rawText);
        memCache.set(url, { data, rawText, etag: cached.headers?.get?.('etag') || '', fetchedAt: 0 });
        return data;
      }
      throw err;
    } finally {
      inflight.delete(url);
    }
  })();

  inflight.set(url, p);
  return p;
}

// 3-Tier Stale-While-Revalidate JSON Reader (L1 Memory <0.1ms -> L2 Cache API <2ms -> L3 Network)
export async function fetchJsonInstant(relPath, { onFresh = null, forceNetwork = false, timeoutMs = 5000 } = {}) {
  const url = new URL(relPath, ROOT).href;
  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

  // Tier 1: L1 RAM hit (< 0.1ms)
  if (!forceNetwork && memCache.has(url)) {
    const entry = memCache.get(url);
    if (online && Date.now() - entry.fetchedAt > REVALIDATE_TTL_MS) {
      void _fetchAndCacheJson(url, { timeoutMs, prevEntry: entry, onFresh }).catch(() => {});
    }
    return entry.data;
  }

  // Tier 2: L2 Cache API hit (< 2ms, zero loading spinner!)
  if (!forceNetwork) {
    const hit = await matchCachedJson(url);
    if (hit) {
      try {
        const rawText = await hit.text();
        const data = JSON.parse(rawText);
        const entry = { data, rawText, etag: hit.headers?.get?.('etag') || '', fetchedAt: 0 };
        memCache.set(url, entry);
        if (online) {
          void _fetchAndCacheJson(url, { timeoutMs, prevEntry: entry, onFresh }).catch(() => {});
        }
        return data;
      } catch {}
    }
  }

  // Tier 3: Network (deduplicated single-flight)
  return _fetchAndCacheJson(url, { timeoutMs, prevEntry: memCache.get(url) || null, onFresh });
}

export async function fetchLibraryCatalog(opts) {
  return fetchJsonInstant('./data/library.json', opts);
}

export async function fetchConceptsCatalog(opts) {
  return fetchJsonInstant('./data/concepts.json', opts);
}

export async function fetchChapterCards(cardsUrl, opts) {
  if (!cardsUrl) return null;
  return fetchJsonInstant(cardsUrl, opts);
}

export async function fetchChapterText(textUrl, opts) {
  if (!textUrl) return null;
  return fetchJsonInstant(textUrl, opts);
}

export async function fetchChapterAnnotations(annotationsUrl, opts) {
  if (!annotationsUrl) return null;
  return fetchJsonInstant(annotationsUrl, opts);
}

export async function fetchBookGlossary(glossaryUrl, opts) {
  if (!glossaryUrl) return null;
  return fetchJsonInstant(glossaryUrl, opts);
}

export async function fetchChapterSync(syncUrl, opts) {
  if (!syncUrl) return null;
  return fetchJsonInstant(syncUrl, opts);
}

export async function cacheBookExtras(book, { signal } = {}) {
  if (!('caches' in globalThis) || !book) return;
  const cache = await caches.open(OFFLINE_CACHE);
  const urls = new Set([
    new URL('./data/library.json', ROOT).href,
    new URL('./data/concepts.json', ROOT).href,
  ]);
  if (book.cover) urls.add(new URL(book.cover, ROOT).href);
  if (book.glossaryUrl) urls.add(new URL(book.glossaryUrl, ROOT).href);
  for (const ch of book.chapters || []) {
    if (ch.cardsUrl) urls.add(new URL(ch.cardsUrl, ROOT).href);
    if (ch.textUrl) urls.add(new URL(ch.textUrl, ROOT).href);
    if (ch.annotationsUrl) urls.add(new URL(ch.annotationsUrl, ROOT).href);
    if (ch.syncUrl) urls.add(new URL(ch.syncUrl, ROOT).href);
    for (const slide of ch.visualSummary || []) {
      if (slide?.src) urls.add(new URL(slide.src, ROOT).href);
    }
  }
  for (const url of urls) {
    if (signal?.aborted) throw new DOMException('Download pausado.', 'AbortError');
    try {
      const res = await fetch(url, { cache: 'no-cache', signal });
      if (res.ok) {
        await cache.put(url, res.clone());
        if (url.includes('/annotations/') || url.endsWith('/concepts.json')) {
          const data = await res.json().catch(() => null);
          const extraAssets = new Set();
          for (const m of Object.values(data?.maps || {})) {
            if (m?.src) extraAssets.add(m.src);
          }
          for (const item of (data?.annotations || data?.concepts || [])) {
            if (item?.visual?.src) extraAssets.add(item.visual.src);
            for (const dr of (item?.drills || [])) {
              if (dr?.image) extraAssets.add(dr.image);
              if (dr?.revealImage) extraAssets.add(dr.revealImage);
            }
          }
          for (const rel of extraAssets) {
            const vUrl = new URL(rel, ROOT).href;
            const vRes = await fetch(vUrl, { cache: 'no-cache', signal }).catch(() => null);
            if (vRes?.ok) await cache.put(vUrl, vRes);
          }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }
}

export async function removeBookExtras(book) {
  if (!book) return;
  if (book.glossaryUrl) memCache.delete(new URL(book.glossaryUrl, ROOT).href);
  for (const ch of book.chapters || []) {
    for (const rel of [ch.cardsUrl, ch.textUrl, ch.annotationsUrl, ch.syncUrl]) {
      if (rel) memCache.delete(new URL(rel, ROOT).href);
    }
  }
  if (!('caches' in globalThis)) return;
  for (const name of [DATA_CACHE, OFFLINE_CACHE]) {
    const cache = await caches.open(name).catch(() => null);
    if (!cache) continue;
    if (book.glossaryUrl) await cache.delete(new URL(book.glossaryUrl, ROOT).href).catch(() => {});
    for (const ch of book.chapters || []) {
      if (ch.cardsUrl) await cache.delete(new URL(ch.cardsUrl, ROOT).href).catch(() => {});
      if (ch.textUrl) await cache.delete(new URL(ch.textUrl, ROOT).href).catch(() => {});
      if (ch.annotationsUrl) await cache.delete(new URL(ch.annotationsUrl, ROOT).href).catch(() => {});
      if (ch.syncUrl) await cache.delete(new URL(ch.syncUrl, ROOT).href).catch(() => {});
      for (const slide of ch.visualSummary || []) {
        if (slide?.src) await cache.delete(new URL(slide.src, ROOT).href).catch(() => {});
      }
    }
  }
}

export function catalogToFolioBooks(catalog) {
  return (catalog.books || []).map(b => {
    const readyChapters = (b.chapters || []).filter(ch => ch.status === 'ready' && ch.audioUrl);
    const tracks = readyChapters.map((ch, idx) => ({
      id: ch.code,
      ratingKey: ch.code,
      index: idx,
      disc: 1,
      number: ch.number,
      chapterCode: ch.code,
      title: chapterLabel(ch),
      shortTitle: ch.title,
      part: ch.part || '',
      duration: ch.duration || 0,
      url: ch.audioUrl,
      cardsUrl: ch.cardsUrl || null,
      textUrl: ch.textUrl || null,
      syncUrl: ch.syncUrl || null,
      coreConcepts: ch.coreConcepts || [],
    }));
    const totalDuration = tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
    return {
      id: b.id,
      ratingKey: b.id,
      serverId: CATALOG_SERVER.id,
      libraryId: 'default',
      localProgress: true,
      canDownload: true,
      notebookId: b.notebookId || '',
      glossaryUrl: b.glossaryUrl || null,
      remnotePath: b.remnotePath || `Livros / ${b.title}`,
      title: b.title,
      subtitle: b.subtitle || '',
      author: b.author || '',
      year: b.year || null,
      language: b.language || 'pt-BR',
      genres: b.genres || [],
      summary: b.summary || '',
      cover: b.cover || './assets/icon.svg',
      thumb: b.cover || './assets/icon.svg',
      accent: b.accent || '#184233',
      duration: totalDuration,
      leafCount: tracks.length,
      tracks,
      chapters: b.chapters || [],
      updatedAt: Date.parse(catalog.updatedAt || '') || Date.now(),
    };
  });
}
