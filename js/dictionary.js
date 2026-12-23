const DICT_CACHE_KEY = 'leitura.dict.cache.v1';

const GRAM_LABELS = {
  'm.': 'Substantivo masculino',
  'f.': 'Substantivo feminino',
  'adj.': 'Adjetivo',
  'adj. 2 g.': 'Adjetivo',
  's. m.': 'Substantivo masculino',
  's. f.': 'Substantivo feminino',
  'v. t.': 'Verbo transitivo',
  'v. i.': 'Verbo intransitivo',
  'v. p.': 'Verbo pronominal',
  'adv.': 'Advérbio',
  'loc.': 'Locução',
};

function loadCache() {
  try { return JSON.parse(localStorage.getItem(DICT_CACHE_KEY) || '{}'); } catch { return {}; }
}

function saveCache(cache) {
  try {
    const entries = Object.entries(cache);
    if (entries.length > 250) {
      const trimmed = Object.fromEntries(entries.slice(-200));
      localStorage.setItem(DICT_CACHE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(DICT_CACHE_KEY, JSON.stringify(cache));
  } catch {}
}

export function cleanWord(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .toLowerCase();
}

function normalizeDefText(text) {
  return String(text || '')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

function parseDicionarioAbertoXml(xmlStr) {
  if (!xmlStr) return null;
  // Prefer native DOMParser to properly handle XML trees and decode HTML/XML entities
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
      if (!doc.querySelector('parsererror')) {
        const word = normalizeDefText(doc.querySelector('orth')?.textContent || '');
        const senses = [];
        for (const senseEl of doc.querySelectorAll('sense')) {
          if (senses.length >= 4) break;
          const defEl = senseEl.querySelector('def');
          if (!defEl) continue;
          const rawGram = normalizeDefText(senseEl.querySelector('gramGrp')?.textContent || '');
          const defText = normalizeDefText(defEl.textContent || '');
          if (!defText) continue;
          senses.push({
            pos: GRAM_LABELS[rawGram.toLowerCase()] || rawGram || '',
            def: defText,
          });
        }
        if (senses.length) return { word, senses, source: 'Dicionário Aberto' };
      }
    } catch {}
  }

  // Fallback parser for non-DOM environments (Node unit tests)
  const orthMatch = xmlStr.match(/<orth[^>]*>([\s\S]*?)<\/orth>/i);
  const word = orthMatch ? orthMatch[1].replace(/<[^>]+>/g, '').trim() : '';
  const senses = [];
  const senseRe = /<sense[^>]*>([\s\S]*?)<\/sense>/gi;
  let m;
  while ((m = senseRe.exec(xmlStr)) !== null && senses.length < 4) {
    const block = m[1];
    const gramM = block.match(/<gramGrp[^>]*>([\s\S]*?)<\/gramGrp>/i);
    const defM = block.match(/<def[^>]*>([\s\S]*?)<\/def>/i);
    if (!defM) continue;
    const rawGram = gramM ? gramM[1].replace(/<[^>]+>/g, '').trim() : '';
    const defText = normalizeDefText(defM[1].replace(/<[^>]+>/g, ' '));
    if (!defText) continue;
    senses.push({
      pos: GRAM_LABELS[rawGram.toLowerCase()] || rawGram || '',
      def: defText,
    });
  }
  if (!senses.length) return null;
  return { word, senses, source: 'Dicionário Aberto' };
}

async function fetchJson(url, timeoutMs = 3500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function queryDicionarioAberto(word) {
  let rows = await fetchJson(`https://api.dicionario-aberto.net/word/${encodeURIComponent(word)}`);
  if (Array.isArray(rows) && rows.length) {
    const parsed = parseDicionarioAbertoXml(rows[0]?.xml);
    if (parsed) return { ...parsed, word: parsed.word || word };
  }
  const near = await fetchJson(`https://api.dicionario-aberto.net/near/${encodeURIComponent(word)}`);
  if (Array.isArray(near) && near.length) {
    const lemma = String(near[0] || '').trim().toLowerCase();
    if (lemma && lemma !== word) {
      rows = await fetchJson(`https://api.dicionario-aberto.net/word/${encodeURIComponent(lemma)}`);
      if (Array.isArray(rows) && rows.length) {
        const parsed = parseDicionarioAbertoXml(rows[0]?.xml);
        if (parsed) return { ...parsed, word: parsed.word || lemma, lemma };
      }
    }
  }
  return null;
}

async function queryWiktionaryPt(word) {
  const url = `https://pt.wiktionary.org/w/api.php?action=query&titles=${encodeURIComponent(word)}&prop=extracts&explaintext=1&format=json&origin=*`;
  const data = await fetchJson(url);
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  const extract = page?.extract || '';
  if (!extract || page?.missing !== undefined) return null;

  const ptSection = extract.split(/=\s*Português\s*=/i)[1] || extract;
  const untilNextLang = ptSection.split(/\n=\s*[^=\n]+\s*=\n/)[0] || ptSection;
  const lines = untilNextLang
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('=') && l.length > 12);

  const senses = lines.slice(0, 3).map(def => ({ pos: '', def }));
  if (!senses.length) return null;
  return { word: page.title || word, senses, source: 'Wikcionário' };
}

export async function lookupWord(rawWord) {
  const key = cleanWord(rawWord);
  if (!key || key.length < 2) return null;

  const cache = loadCache();
  if (cache[key]) return cache[key];

  // Fast-fail offline instead of waiting 10+ seconds on doomed network requests
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  let result = await queryDicionarioAberto(key);
  if (!result) result = await queryWiktionaryPt(key);

  if (result) {
    cache[key] = result;
    saveCache(cache);
  }
  return result;
}
