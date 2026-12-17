const ROOT = new URL('../', import.meta.url);
const DATA_CACHE = 'leitura-data-v3';
const OFFLINE_CACHE = 'leitura-offline-v1';

export const CATALOG_SERVER = {
  id: 'notebooklm-catalog',
  provider: 'catalog',
  name: 'Biblioteca',
  url: ROOT.href,
};

export function chapterLabel(ch) {
  if (!ch) return '';
  if (ch.code === 'prologo' || ch.chapterCode === 'prologo') return `Prólogo: ${ch.title}`;
  if (ch.code === 'epilogo' || ch.chapterCode === 'epilogo') return `Epílogo: ${ch.title}`;
  return `Cap ${String(ch.number).padStart(2, '0')}: ${ch.title}`;
}

export function chapterShortLabel(ch) {
  if (!ch) return '';
  if (ch.code === 'prologo' || ch.chapterCode === 'prologo') return 'Prólogo';
  if (ch.code === 'epilogo' || ch.chapterCode === 'epilogo') return 'Epílogo';
  return `Cap ${String(ch.number).padStart(2, '0')}`;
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

async function fetchJsonCached(relPath) {
  const url = new URL(relPath, ROOT).href;
  let cache = null;
  if ('caches' in globalThis) {
    try { cache = await caches.open(DATA_CACHE); } catch {}
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { cache: 'no-cache', signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (cache) {
      try { await cache.put(url, res.clone()); } catch {}
    }
    return await res.json();
  } catch (err) {
    clearTimeout(timeout);
    const cached = await matchCachedJson(url);
    if (cached) return await cached.json();
    throw err;
  }
}

export async function fetchLibraryCatalog() {
  return fetchJsonCached('./data/library.json');
}

export async function fetchConceptsCatalog() {
  return fetchJsonCached('./data/concepts.json');
}

export async function fetchChapterCards(cardsUrl) {
  if (!cardsUrl) return null;
  return fetchJsonCached(cardsUrl);
}

export async function fetchChapterText(textUrl) {
  if (!textUrl) return null;
  return fetchJsonCached(textUrl);
}

export async function fetchChapterAnnotations(annotationsUrl) {
  if (!annotationsUrl) return null;
  return fetchJsonCached(annotationsUrl);
}

export async function cacheBookExtras(book, { signal } = {}) {
  if (!('caches' in globalThis) || !book) return;
  const cache = await caches.open(OFFLINE_CACHE);
  const urls = new Set([
    new URL('./data/library.json', ROOT).href,
    new URL('./data/concepts.json', ROOT).href,
  ]);
  if (book.cover) urls.add(new URL(book.cover, ROOT).href);
  for (const ch of book.chapters || []) {
    if (ch.cardsUrl) urls.add(new URL(ch.cardsUrl, ROOT).href);
    if (ch.textUrl) urls.add(new URL(ch.textUrl, ROOT).href);
    if (ch.annotationsUrl) urls.add(new URL(ch.annotationsUrl, ROOT).href);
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
  if (!('caches' in globalThis) || !book) return;
  for (const name of [DATA_CACHE, OFFLINE_CACHE]) {
    const cache = await caches.open(name).catch(() => null);
    if (!cache) continue;
    for (const ch of book.chapters || []) {
      if (ch.cardsUrl) await cache.delete(new URL(ch.cardsUrl, ROOT).href).catch(() => {});
      if (ch.textUrl) await cache.delete(new URL(ch.textUrl, ROOT).href).catch(() => {});
      if (ch.annotationsUrl) await cache.delete(new URL(ch.annotationsUrl, ROOT).href).catch(() => {});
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
