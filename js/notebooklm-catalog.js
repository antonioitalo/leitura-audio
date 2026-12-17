const ROOT = new URL('../', import.meta.url);

export const CATALOG_SERVER = {
  id: 'notebooklm-catalog',
  provider: 'catalog',
  name: 'Biblioteca',
  url: ROOT.href,
};

export function chapterLabel(ch) {
  if (ch.code === 'prologo') return `Prólogo: ${ch.title}`;
  if (ch.code === 'epilogo') return `Epílogo: ${ch.title}`;
  return `Cap ${String(ch.number).padStart(2, '0')}: ${ch.title}`;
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

export async function fetchLibraryCatalog() {
  const url = new URL('./data/library.json', ROOT);
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Falha ao carregar catálogo (${res.status})`);
    const data = await res.json();
    localStorage.setItem('leitura.catalog.cache', JSON.stringify(data));
    return data;
  } catch (err) {
    const cached = localStorage.getItem('leitura.catalog.cache');
    if (cached) return JSON.parse(cached);
    throw err;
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
      studyUrl: ch.studyUrl || null,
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
      accent: b.accent || '#183f32',
      duration: totalDuration,
      leafCount: tracks.length,
      tracks,
      chapters: b.chapters || [],
      updatedAt: Date.parse(catalog.updatedAt || '') || Date.now(),
    };
  });
}

export async function fetchChapterStudy(studyUrl) {
  if (!studyUrl) return null;
  const cacheKey = `leitura.study.${studyUrl}`;
  const url = new URL(studyUrl, ROOT);
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    localStorage.setItem(cacheKey, JSON.stringify(data));
    return data;
  } catch (err) {
    const cached = localStorage.getItem(cacheKey);
    if (cached) return JSON.parse(cached);
    throw err;
  }
}
