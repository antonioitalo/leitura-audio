import { neuralTTS, speakWithSystemFallback } from './neural-tts.js';
import {
  isSingleLookupWord,
  buildDictionaryAudioCandidates,
  fetchWiktionaryAudioUrl,
  playCachedOrFetchPronunciation,
  stopDictionaryAudio,
} from './pronunciation.js';

const DICT_CACHE_KEY = 'leitura.dict.cache.v3';
const TRANSLATE_CACHE_KEY = 'leitura.translate.cache.v1';
const TRANSLATE_CACHE_MAX = 400;
const TRANSLATE_CACHE_TRIM_TO = 320;
const CACHE_MAX = 300;
const CACHE_TRIM_TO = 240;

const translateMemCache = new Map();
const translateInflight = new Map();
let dictMemCache = null;

export function normalizeLang(lang) {
  const raw = String(lang || 'pt-BR').trim().toLowerCase();
  if (!raw) return 'pt';
  const base = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : 'pt';
}

export function isForeignLang(lang) {
  return normalizeLang(lang) !== 'pt';
}

function loadTranslateCache() {
  try { return JSON.parse(localStorage.getItem(TRANSLATE_CACHE_KEY) || '{}'); } catch { return {}; }
}

function saveTranslateCache(cache) {
  try {
    const entries = Object.entries(cache);
    if (entries.length > TRANSLATE_CACHE_MAX) {
      localStorage.setItem(TRANSLATE_CACHE_KEY, JSON.stringify(Object.fromEntries(entries.slice(-TRANSLATE_CACHE_TRIM_TO))));
      return;
    }
    localStorage.setItem(TRANSLATE_CACHE_KEY, JSON.stringify(cache));
  } catch {}
}

function buildTranslateKey(text, sl, tl) {
  return `${sl}>${tl}:${fold(text).slice(0, 260)}:${text.length}`;
}

export function peekTranslatedText(rawText, { from = 'auto', to = 'pt' } = {}) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const sl = from && from !== 'auto' ? normalizeLang(from) : 'auto';
  const tl = normalizeLang(to || 'pt');
  if (sl !== 'auto' && sl === tl) return { text, alternatives: [], detectedLang: sl, source: 'Original' };
  const cacheKey = buildTranslateKey(text, sl, tl);
  if (translateMemCache.has(cacheKey)) return translateMemCache.get(cacheKey);
  const disk = loadTranslateCache();
  if (disk[cacheKey]) {
    translateMemCache.set(cacheKey, disk[cacheKey]);
    return disk[cacheKey];
  }
  return null;
}

let speakTextToken = 0;

export function stopSpeakText() {
  speakTextToken += 1;
  stopDictionaryAudio();
  neuralTTS.stopOnce?.();
  try {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  } catch {}
}

export function speakText(text, lang = 'en-US', audioUrl = '', opts = {}) {
  const clean = String(text || '').trim();
  if (!clean && !audioUrl) return false;
  speakTextToken += 1;
  const myToken = speakTextToken;
  const onStatus = typeof opts?.onStatus === 'function' ? opts.onStatus : null;

  stopDictionaryAudio();
  neuralTTS.stopOnce?.();

  if (typeof Audio === 'undefined') {
    return speakWithSystemFallback(clean, lang, opts?.speed || 1);
  }

  if (isSingleLookupWord(clean) || Boolean(audioUrl)) {
    onStatus?.({ state: 'loading', source: 'dictionary' });
    void (async () => {
      const candidates = buildDictionaryAudioCandidates(clean, lang, audioUrl);
      if (candidates.length > 0) {
        const res = await playCachedOrFetchPronunciation(clean, lang, candidates, {
          timeoutMs: 1200,
          onPlaying: () => {
            if (myToken === speakTextToken) onStatus?.({ state: 'playing', source: 'dictionary' });
          },
          onEnded: () => {
            if (myToken === speakTextToken) onStatus?.({ state: 'idle', source: 'dictionary' });
          },
        });
        if (res?.ok || res?.aborted || myToken !== speakTextToken) return;
      }

      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (online && isSingleLookupWord(clean)) {
        const wikiUrl = await fetchWiktionaryAudioUrl(clean, lang);
        if (myToken !== speakTextToken) return;
        if (wikiUrl) {
          const res = await playCachedOrFetchPronunciation(clean, lang, [wikiUrl], {
            timeoutMs: 1400,
            onPlaying: () => {
              if (myToken === speakTextToken) onStatus?.({ state: 'playing', source: 'dictionary' });
            },
            onEnded: () => {
              if (myToken === speakTextToken) onStatus?.({ state: 'idle', source: 'dictionary' });
            },
          });
          if (res?.ok || res?.aborted || myToken !== speakTextToken) return;
        }
      }

      if (myToken !== speakTextToken) return;
      void neuralTTS.speakOnce(clean, {
        ...opts,
        lang,
        audioUrl: '',
        onStatus: onStatus ? (st => { if (myToken === speakTextToken) onStatus(st); }) : null,
      });
    })();
    return true;
  }

  void neuralTTS.speakOnce(clean, {
    ...opts,
    lang,
    audioUrl: '',
    onStatus: onStatus ? (st => { if (myToken === speakTextToken) onStatus(st); }) : null,
  });
  return true;
}

export async function translateText(rawText, { from = 'auto', to = 'pt' } = {}) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const sl = from && from !== 'auto' ? normalizeLang(from) : 'auto';
  const tl = normalizeLang(to || 'pt');
  if (sl !== 'auto' && sl === tl) return { text, alternatives: [], detectedLang: sl, source: 'Original' };

  const cacheKey = buildTranslateKey(text, sl, tl);
  if (translateMemCache.has(cacheKey)) return translateMemCache.get(cacheKey);
  const cache = loadTranslateCache();
  if (cache[cacheKey]) {
    translateMemCache.set(cacheKey, cache[cacheKey]);
    return cache[cacheKey];
  }
  if (translateInflight.has(cacheKey)) return translateInflight.get(cacheKey);

  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  const p = (async () => {
    let result = null;
    // Primary: Google Translate public GTX endpoint
    try {
      const gtxUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&dt=bd&q=${encodeURIComponent(text.slice(0, 900))}`;
      const data = await fetchJson(gtxUrl, 4500);
      if (Array.isArray(data) && Array.isArray(data[0])) {
        const translated = data[0].map(seg => (Array.isArray(seg) ? seg[0] || '' : '')).join('').trim();
        const alts = [];
        if (Array.isArray(data[1])) {
          for (const group of data[1]) {
            if (Array.isArray(group?.[1])) {
              for (const candidate of group[1]) {
                const s = String(candidate || '').trim();
                if (s && fold(s) !== fold(translated) && !alts.some(a => fold(a) === fold(s))) {
                  alts.push(s);
                }
              }
            }
          }
        }
        if (translated) {
          result = {
            text: translated.replace(/[\u2014\u2013]/g, ', '),
            alternatives: alts.slice(0, 5),
            detectedLang: typeof data[2] === 'string' ? data[2] : sl,
            source: 'Google Tradutor',
          };
        }
      }
    } catch {}

    // Fallback: MyMemory API
    if (!result) {
      try {
        const pairFrom = sl === 'auto' ? 'en' : sl;
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=${encodeURIComponent(`${pairFrom}|${tl}`)}`;
        const data = await fetchJson(mmUrl, 4500);
        const translated = String(data?.responseData?.translatedText || '').trim();
        if (translated && !/MYMEMORY WARNING/i.test(translated)) {
          result = {
            text: translated.replace(/[\u2014\u2013]/g, ', '),
            alternatives: [],
            detectedLang: pairFrom,
            source: 'MyMemory',
          };
        }
      } catch {}
    }

    if (result) {
      translateMemCache.set(cacheKey, result);
      const latestCache = loadTranslateCache();
      latestCache[cacheKey] = result;
      saveTranslateCache(latestCache);
    }
    return result;
  })().finally(() => {
    translateInflight.delete(cacheKey);
  });

  translateInflight.set(cacheKey, p);
  return p;
}

const GRAM_LABELS = {
  'm.': 'Substantivo masculino',
  'f.': 'Substantivo feminino',
  'adj.': 'Adjetivo',
  'adj. 2 g.': 'Adjetivo',
  's. m.': 'Substantivo masculino',
  's. f.': 'Substantivo feminino',
  's. 2 g.': 'Substantivo',
  'v. t.': 'Verbo transitivo',
  'v. i.': 'Verbo intransitivo',
  'v. p.': 'Verbo pronominal',
  'adv.': 'Advérbio',
  'loc.': 'Locução',
};

const POS_HEADINGS = new Set([
  'substantivo',
  'adjetivo',
  'verbo',
  'advérbio',
  'pronome',
  'preposição',
  'conjunção',
  'interjeição',
  'locução',
  'expressão',
  'numeral',
  'artigo',
  'sigla',
  'acrônimo',
  'locução substantiva',
  'locução adjetiva',
  'locução adverbial',
  'locução verbal',
  'locução prepositiva',
]);

const SKIP_SUBSECTIONS = new Set([
  'tradução',
  'traduções',
  'pronúncia',
  'pronúncias',
  'ver também',
  'ligações externas',
  'referências',
  'declinação',
  'conjugação',
  'parônimos',
  'anagramas',
  'homófonos',
  'hiperônimos',
  'hipônimos',
  'merônimos',
  'holônimos',
  'co-hipônimos',
  'no wikcionário',
  'na wikipédia',
  'notas',
  'nota',
  'forma alternativa',
  'formas alternativas',
  'ortografia',
  'flexão',
  'flexões',
  'grau',
  'variante',
  'variantes',
]);

const TRIVIAL_ROOTS = new Set([
  'conhecimento', 'tempo', 'pessoa', 'pessoas', 'coisa', 'coisas', 'lugar',
  'modo', 'forma', 'estado', 'vida', 'mundo', 'homem', 'mulher', 'ser',
  'algo', 'alguém', 'todo', 'toda', 'parte', 'meio', 'fato', 'ação', 'ato',
  'qualidade', 'condição', 'natureza', 'caráter', 'tipo', 'grupo', 'classe',
  'ideia', 'ideias', 'causa', 'efeito', 'razão', 'ordem', 'sentido', 'valor',
  'uso', 'fala', 'língua', 'campo', 'área', 'espaço', 'obra', 'texto',
]);

const GEO_P31_IDS = new Set([
  'Q515', 'Q1549591', 'Q6256', 'Q3624078', 'Q82794', 'Q4022', 'Q8502',
  'Q165', 'Q23442', 'Q532', 'Q3957', 'Q5119', 'Q15284', 'Q35657', 'Q34876',
  'Q835714', 'Q486972', 'Q10864048', 'Q2074737', 'Q46831', 'Q133442',
  'Q123705', 'Q174782', 'Q2977', 'Q16560', 'Q34763', 'Q13221722', 'Q185113',
  'Q23397', 'Q1248784', 'Q3024240', 'Q12518', 'Q41176', 'Q7075', 'Q3918',
  'Q39614', 'Q46169', 'Q15324', 'Q12280', 'Q2221906', 'Q208511', 'Q16970',
]);

const PERSON_P31_IDS = new Set(['Q5', 'Q15632617', 'Q95074', 'Q21070568', 'Q22988604']);

const GEO_DESC_RE = /\b(cidade|capital|munic[íi]pio|pa[íi]s|estado|prov[íi]ncia|regi[ãa]o|distrito|vila|aldeia|rio|montanha|cordilheira|serra|mar|oceano|lago|ilha|pen[íi]nsula|estreito|deserto|continente|imp[ée]rio|reino|rep[úu]blica|bairro|pra[çc]a|pal[áa]cio|templo|catedral|igreja|universidade|arquip[ée]lago|vale|planalto|golfo|ba[íi]a|canal|oblast|condado|territ[óo]rio|comuna|metr[óo]pole|localidade|avenida|rua|museu|fortaleza|castelo|porto|parque)\b/i;

const PERSON_DESC_RE = /\b(escritor|escritora|fil[óo]sof[oa]|autor|autora|poeta|poetisa|romancista|historiador|historiadora|economista|matem[áa]tic[oa]|cientista|f[íi]sic[oa]|m[ée]dic[oa]|pintor|pintora|escultor|escultora|compositor|compositora|pol[íi]tic[oa]|imperador|imperatriz|rei|rainha|pr[íi]ncipe|general|estatista|professor|professora|soci[óo]log[oa]|linguista|semi[óo]logo|ensa[íi]sta|jornalista|aventureir[oa]|personagem|psic[óo]log[oa]|bi[óo]log[oa]|inventor|arquiteto|te[óo]log[oa]|dramaturg[oa]|diplomata)\b/i;

const MEDIA_NOISE_RE = /\b([áa]lbum|can[çc][ãa]o|m[úu]sica|single|filme|s[ée]rie|telenovela|banda|epis[óo]dio|jogo eletr[ôo]nico|futebolista|jogador|ator|atriz|cantor|cantora|pol[íi]tic[oa]|sobrenome|munic[íi]pio|freguesia|comuna|distrito|aldeia|vila|condado)\b/i;

const BAD_IMG_RE = /(?:Flag_of_|Coat_of_arms|Bandeira_|Bras[aã]o|Escudo_|Symbol_|Disambig|Commons-logo|Ambox_|Wiki_letter|Map_of_.*locator|Location_map|Emblem_of_|Seal_of_|Wiktionary|Wikimedia|Logo_|Red_pog|Blue_pog|\.svg(?:[?#]|$))/i;

const BAD_IMG_PLACE_RE = /(?:Flag_of_|Coat_of_arms|Bandeira_|Bras[aã]o|Escudo_|Symbol_|Disambig|Commons-logo|Ambox_|Wiki_letter|Map_of_.*locator|Location_map|Emblem_of_|Seal_of_|Wiktionary|Wikimedia|Logo_|\.svg(?:[?#]|$))/i;

const CIRCULAR_RE = /(?:pertencente\s+(?:à\s+(?:corrente|escola|doutrina|tradi[çc][ãa]o|est[ée]tica)\s+d[oa]|ao\s+(?:movimento|grupo|estilo|sistema)\s+d[oa]|aos|às|ao|à|a)|relativ[oa]s?\s+(?:aos|às|ao|à|a)|pr[óo]pri[oa]\s+d[oa]s?|referente\s+(?:aos|às|ao|à|a)|partid[áa]ri[oa]\s+d[oa]s?|adept[oa]\s+d[oa]s?|seguidor(?:a)?\s+d[oa]s?|que\s+(?:pratica|segue|defende|estuda|trata)\s+(?:d[oa]s?|[oa]s?)?\s*|caracter[íi]stic[oa]\s+d[oa]s?|oriund[oa]\s+d[oa]s?|natural\s+d[oa]s?|habitante\s+d[oa]s?|ato\s+ou\s+efeito\s+de|qualidade\s+de|doutrina\s+de|sistema\s+de)\s+([A-ZÀ-Ýa-zà-ÿ][\p{L}\-']*(?:\s+(?:de|da|do|dos|das|e)?\s*[A-ZÀ-Ý][\p{L}\-']*){0,2})/iu;

const REDIRECT_RE = /^(?:vide|ver|veja|o mesmo que|sin[ôo]nimo de|variante(?:\s+ortogr[áa]fica|\s+gr[áa]fica)?\s+de|plural\s+de|feminino\s+de|masculino\s+de|forma\s+(?:flexionada|verbal|feminina|plural|masculina|alternativa|contra[íi]da|abreviada)\s+(?:de|do|da))\s+([A-ZÀ-Ýa-zà-ÿ][\p{L}\-']*(?:\s+[\p{L}\-']+){0,2})/iu;

const ABBREVIATIONS = new Set(['sr', 'sra', 'dr', 'dra', 'prof', 'st', 'sta', 'p', 'pp', 'n', 'ex', 'obs', 'fig', 'vol', 'cap', 'etc', 'vs', 'cf', 'op', 'cit', 'séc', 'sec', 'av', 'r']);

function loadCache() {
  if (dictMemCache) return dictMemCache;
  try {
    const parsed = JSON.parse(localStorage.getItem(DICT_CACHE_KEY) || '{}');
    dictMemCache = parsed && typeof parsed === 'object' ? parsed : {};
    return dictMemCache;
  } catch {
    dictMemCache = {};
    return dictMemCache;
  }
}

function saveCache(cache) {
  dictMemCache = cache;
  try {
    const entries = Object.entries(cache);
    if (entries.length > CACHE_MAX) {
      const trimmed = Object.fromEntries(entries.slice(-CACHE_TRIM_TO));
      dictMemCache = trimmed;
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

function fold(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function capitalizeFirst(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s[0].toUpperCase() + s.slice(1);
}

function normalizeDefText(text) {
  return String(text || '')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/[;,\s]+$/, '')
    .trim();
}

function trimToLen(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen - 3);
  const cut = slice.lastIndexOf(' ');
  return `${(cut > maxLen * 0.6 ? slice.slice(0, cut) : slice).replace(/[,;:\s]+$/, '')}...`;
}

function rootsSharePrefix(a, b) {
  const fa = fold(a).replace(/[^a-z0-9]/g, '');
  const fb = fold(b).replace(/[^a-z0-9]/g, '');
  if (!fa || !fb) return false;
  if (fa === fb) return true;
  if (fa.startsWith(fb) || fb.startsWith(fa)) return true;
  const minLen = Math.min(fa.length, fb.length);
  const need = Math.min(minLen, fa.length >= 5 && fb.length >= 5 ? 4 : 3);
  let i = 0;
  while (i < minLen && fa[i] === fb[i]) i++;
  return i >= need;
}

export function extractContextSentence(blockText, targetWord, offsetHint = -1) {
  const text = String(blockText || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const target = String(targetWord || '').trim();
  let pos = Number.isFinite(offsetHint) && offsetHint >= 0 ? Math.min(offsetHint, text.length - 1) : -1;
  if (pos < 0 && target) {
    const idx = fold(text).indexOf(fold(target));
    pos = idx >= 0 ? idx : 0;
  } else if (pos < 0) {
    pos = 0;
  }

  let start = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '\n') { start = i + 1; break; }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      if (ch === '.') {
        const before = text.slice(Math.max(0, i - 8), i);
        const tok = (before.match(/([\p{L}]+)$/u)?.[1] || '').toLowerCase();
        if (tok.length === 1 || ABBREVIATIONS.has(tok)) continue;
      }
      start = i + 1;
      break;
    }
  }

  let end = text.length;
  for (let i = pos; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') { end = i; break; }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= text.length || /\s|["'\u201d\u00bb)]/.test(text[i + 1]))) {
      if (ch === '.') {
        const before = text.slice(Math.max(0, i - 8), i);
        const tok = (before.match(/([\p{L}]+)$/u)?.[1] || '').toLowerCase();
        if (tok.length === 1 || ABBREVIATIONS.has(tok)) continue;
      }
      end = i + 1;
      break;
    }
  }

  let sentence = text.slice(start, end).trim();
  if (sentence.length <= 220) return sentence;
  const localPos = Math.max(0, pos - start);
  let winStart = Math.max(0, localPos - 85);
  let winEnd = Math.min(sentence.length, winStart + 210);
  if (winEnd === sentence.length) winStart = Math.max(0, winEnd - 210);
  if (winStart > 0) {
    const sp = sentence.indexOf(' ', winStart);
    if (sp > 0 && sp < winStart + 25) winStart = sp + 1;
  }
  if (winEnd < sentence.length) {
    const sp = sentence.lastIndexOf(' ', winEnd);
    if (sp > winEnd - 25 && sp > winStart) winEnd = sp;
  }
  sentence = `${winStart > 0 ? '...' : ''}${sentence.slice(winStart, winEnd).trim()}${winEnd < text.slice(start, end).trim().length ? '...' : ''}`;
  return sentence;
}

function accentStemVariants(stem) {
  const out = new Set([stem]);
  const lastVowelMap = { a: ['á', 'â'], e: ['é', 'ê'], o: ['ó', 'ô'], i: ['í'], u: ['ú'] };
  // Try adding acute/circumflex to penultimate or antepenultimate vowel for Portuguese adjectives like rapido -> rápido, epistemico -> epistêmico
  const vowelIdx = [];
  for (let i = 0; i < stem.length; i++) {
    if (/[aeiou]/.test(stem[i])) vowelIdx.push(i);
  }
  const hasAccent = /[áéíóúâêôãõ]/i.test(stem);
  if (!hasAccent && vowelIdx.length >= 2) {
    for (const pos of [vowelIdx[vowelIdx.length - 2], vowelIdx[vowelIdx.length - 1]]) {
      const ch = stem[pos];
      for (const acc of (lastVowelMap[ch] || [])) {
        out.add(stem.slice(0, pos) + acc + stem.slice(pos + 1));
      }
    }
  }
  return [...out];
}

export function generatePortugueseLemmas(rawWord) {
  const word = cleanWord(rawWord);
  if (!word || word.length < 3) return [];
  const out = new Set();
  const add = cand => {
    const c = cleanWord(cand);
    if (c && c.length >= 3 && c !== word) out.add(c);
  };

  // Adverbs ending in -mente
  if (word.endsWith('mente') && word.length >= 7) {
    const base = word.slice(0, -5);
    add(base);
    if (base.endsWith('vel')) add(base.slice(0, -3) + 'vel');
    if (word.endsWith('avelmente')) add(word.slice(0, -9) + 'ável');
    if (word.endsWith('ivelmente')) add(word.slice(0, -9) + 'ível');
    if (word.endsWith('ilmente')) add(word.slice(0, -7) + 'il');
    if (word.endsWith('almente')) add(word.slice(0, -7) + 'al');
    if (word.endsWith('icamente')) {
      const stem = word.slice(0, -6) + 'o';
      for (const v of accentStemVariants(stem)) add(v);
    }
    if (base.endsWith('a')) {
      add(base.slice(0, -1) + 'o');
      for (const v of accentStemVariants(base.slice(0, -1) + 'o')) add(v);
    }
    for (const v of accentStemVariants(base)) add(v);
  }

  // Superlatives & diminutives
  if (/(?:íssim|issim)[oa]s?$/.test(word) && word.length >= 8) {
    const stem = word.replace(/(?:íssim|issim)[oa]s?$/, '');
    add(stem + 'o');
    add(stem + 'a');
    add(stem + 'e');
  }
  if (/(?:zinh|inh)[oa]s?$/.test(word) && word.length >= 7) {
    const stem = word.replace(/(?:zinh|inh)[oa]s?$/, '');
    if (stem.length >= 3) {
      add(stem);
      add(stem + 'o');
      add(stem + 'a');
    }
  }

  // Plurals
  if (word.endsWith('ões') && word.length >= 5) add(word.slice(0, -3) + 'ão');
  if (word.endsWith('ães') && word.length >= 5) add(word.slice(0, -3) + 'ão');
  if (word.endsWith('ãos') && word.length >= 5) add(word.slice(0, -1));
  if (word.endsWith('ns') && word.length >= 4) add(word.slice(0, -2) + 'm');
  if (word.endsWith('ais') && word.length >= 4) add(word.slice(0, -3) + 'al');
  if (word.endsWith('eis') && word.length >= 4) add(word.slice(0, -3) + 'el');
  if (word.endsWith('éis') && word.length >= 4) add(word.slice(0, -3) + 'el');
  if (word.endsWith('ois') && word.length >= 4) add(word.slice(0, -3) + 'ol');
  if (word.endsWith('óis') && word.length >= 4) add(word.slice(0, -3) + 'ol');
  if (word.endsWith('uis') && word.length >= 4) add(word.slice(0, -3) + 'ul');
  if (word.endsWith('is') && word.length >= 4) {
    add(word.slice(0, -2) + 'il');
    add(word.slice(0, -1));
  }
  if (/(?:res|zes|ses)$/.test(word) && word.length >= 5) {
    add(word.slice(0, -2));
    add(word.slice(0, -1));
  }
  if (word.endsWith('s') && !word.endsWith('ss') && word.length >= 4) {
    add(word.slice(0, -1));
  }

  // Gender normalization (applied to word and singularized stem)
  const genderBases = [word, ...([...out].filter(c => c.length >= 4))].slice(0, 4);
  for (const gb of genderBases) {
    if (gb.endsWith('esa') && gb.length >= 5) add(gb.slice(0, -3) + 'ês');
    if (gb.endsWith('ora') && gb.length >= 5) add(gb.slice(0, -1));
    if (gb.endsWith('eira') && gb.length >= 6) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('osa') && gb.length >= 5) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('ica') && gb.length >= 5) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('iva') && gb.length >= 5) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('ada') && gb.length >= 5) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('ida') && gb.length >= 5) add(gb.slice(0, -1) + 'o');
    if (gb.endsWith('ã') && gb.length >= 4) add(gb.slice(0, -1) + 'ão');
    if (gb.endsWith('a') && gb.length >= 4) add(gb.slice(0, -1) + 'o');
  }

  // Regular verb conjugations -> infinitive
  if (/(?:ando|aram|avam|aria|asse|amos|aste)$/.test(word) && word.length >= 6) {
    add(word.replace(/(?:ando|aram|avam|aria|asse|amos|aste)$/, 'ar'));
  } else if (/(?:ado|ada|ados|adas|ava|ou)$/.test(word) && word.length >= 5) {
    add(word.replace(/(?:ado|ada|ados|adas|ava|ou)$/, 'ar'));
  }
  if (/(?:endo|eram|eria|esse|emos|este)$/.test(word) && word.length >= 6) {
    add(word.replace(/(?:endo|eram|eria|esse|emos|este)$/, 'er'));
  } else if (/(?:eu)$/.test(word) && word.length >= 4) {
    add(word.slice(0, -2) + 'er');
  }
  if (/(?:indo|iram|iria|isse|imos|iste)$/.test(word) && word.length >= 6) {
    add(word.replace(/(?:indo|iram|iria|isse|imos|iste)$/, 'ir'));
  } else if (/(?:ido|ida|idos|idas|iu)$/.test(word) && word.length >= 5) {
    add(word.replace(/(?:ido|ida|idos|idas|iu)$/, 'ir'));
    add(word.replace(/(?:ido|ida|idos|idas|iu)$/, 'er'));
  }

  return [...out].slice(0, 12);
}

export function generateEnglishLemmas(rawWord) {
  const word = cleanWord(rawWord);
  if (!word || word.length < 3) return [];
  const out = new Set();
  const add = cand => {
    const c = cleanWord(cand);
    if (c && c.length >= 2 && c !== word) out.add(c);
  };

  if (word.endsWith('ies') && word.length >= 5) add(word.slice(0, -3) + 'y');
  if (word.endsWith('ied') && word.length >= 5) add(word.slice(0, -3) + 'y');
  if (word.endsWith('es') && word.length >= 4 && /(?:sh|ch|ss|x|z|o)es$/.test(word)) {
    add(word.slice(0, -2));
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && word.length >= 4) {
    add(word.slice(0, -1));
  }
  if (word.endsWith('ing') && word.length >= 6) {
    const stem = word.slice(0, -3);
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }
  if (word.endsWith('ed') && word.length >= 5) {
    const stem = word.slice(0, -2);
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }
  if (word.endsWith('er') && word.length >= 5) {
    const stem = word.slice(0, -2);
    add(stem);
    add(stem + 'e');
  }
  if (word.endsWith('est') && word.length >= 6) {
    const stem = word.slice(0, -3);
    add(stem);
    add(stem + 'e');
  }
  if (word.endsWith('ly') && word.length >= 5) {
    const stem = word.slice(0, -2);
    add(stem);
    if (stem.endsWith('i')) add(stem.slice(0, -1) + 'y');
  }
  if (word.endsWith('d') && word.length >= 4) add(word.slice(0, -1));

  return [...out].slice(0, 10);
}

async function queryFreeDictionaryEn(word) {
  const normalized = String(word || '').replace(/[\u2018\u2019]/g, "'").trim();
  if (!normalized || normalized.includes("'")) return null;
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(normalized)}`;
  const data = await fetchJson(url, 4500);
  if (!Array.isArray(data) || !data.length) return null;
  const entry = data[0];
  let phonetic = String(entry.phonetic || '').trim();
  let audioUrl = '';
  for (const ph of (entry.phonetics || [])) {
    if (!phonetic && ph?.text) phonetic = String(ph.text).trim();
    if (!audioUrl && ph?.audio && /^https?:\/\//i.test(ph.audio)) audioUrl = String(ph.audio).trim();
  }
  const senses = [];
  const synonyms = [];
  const antonyms = [];
  const posMap = {
    noun: 'Substantivo',
    verb: 'Verbo',
    adjective: 'Adjetivo',
    adverb: 'Advérbio',
    pronoun: 'Pronome',
    preposition: 'Preposição',
    conjunction: 'Conjunção',
    interjection: 'Interjeição',
  };
  for (const m of (entry.meanings || [])) {
    const rawPos = String(m.partOfSpeech || '').toLowerCase();
    const pos = posMap[rawPos] || capitalizeFirst(rawPos);
    for (const s of (m.synonyms || []).slice(0, 4)) {
      if (s && !synonyms.includes(s)) synonyms.push(s);
    }
    for (const a of (m.antonyms || []).slice(0, 3)) {
      if (a && !antonyms.includes(a)) antonyms.push(a);
    }
    for (const d of (m.definitions || []).slice(0, 2)) {
      if (!d?.definition) continue;
      senses.push({
        pos,
        def: trimToLen(normalizeDefText(d.definition), 220),
        example: d.example ? trimToLen(normalizeDefText(d.example), 150) : '',
      });
      if (senses.length >= 4) break;
    }
    if (senses.length >= 4) break;
  }
  if (!senses.length) return null;
  return {
    word: String(entry.word || word).trim(),
    phonetic,
    audioUrl,
    senses,
    synonyms: synonyms.slice(0, 5),
    antonyms: antonyms.slice(0, 4),
    origin: entry.origin ? trimToLen(normalizeDefText(entry.origin), 160) : '',
    source: 'Free Dictionary',
  };
}

async function queryWikipediaByTitleLang(title, langCode = 'pt') {
  const host = `${normalizeLang(langCode)}.wikipedia.org`;
  const url = `https://${host}/w/api.php?action=query&titles=${encodeURIComponent(title)}&redirects=1&prop=pageimages|coordinates|description|extracts|pageprops&exintro=1&explaintext=1&exsentences=3&piprop=thumbnail&pithumbsize=520&ppprop=wikibase_item|disambiguation&format=json&origin=*`;
  const data = await fetchJson(url, 4500);
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  if (!page || page.missing !== undefined) return null;
  return page;
}

async function queryWikipediaSearchLang(query, langCode = 'pt') {
  const host = `${normalizeLang(langCode)}.wikipedia.org`;
  const url = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=4&format=json&origin=*`;
  const data = await fetchJson(url, 4500);
  return Array.isArray(data?.query?.search) ? data.query.search : [];
}

async function queryForeignWiktionary(word, langCode = 'en') {
  const host = `${normalizeLang(langCode)}.wiktionary.org`;
  const url = `https://${host}/w/api.php?action=query&titles=${encodeURIComponent(word)}&redirects=1&prop=extracts&explaintext=1&exintro=0&format=json&origin=*`;
  const data = await fetchJson(url, 4500);
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  if (!page || page.missing !== undefined || !page.extract) return null;
  const lines = String(page.extract).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('=') && l.length > 14);
  if (!lines.length) return null;
  return {
    word: page.title || word,
    phonetic: '',
    audioUrl: '',
    senses: lines.slice(0, 2).map(l => ({ pos: '', def: trimToLen(normalizeDefText(l), 220) })),
    synonyms: [],
    antonyms: [],
    origin: '',
    source: `Wiktionary (${normalizeLang(langCode).toUpperCase()})`,
  };
}

async function resolveWikipediaEntityLang(query, langCode = 'en', { preferEntity = false } = {}) {
  // Prefer Portuguese summary when available, fallback to source language and translate
  const isDisambig = p => Boolean(p?.pageprops && 'disambiguation' in p.pageprops);
  let page = await queryWikipediaByTitleLang(query, 'pt');
  let usedLang = 'pt';
  if (!page || isDisambig(page)) {
    page = await queryWikipediaByTitleLang(query, langCode);
    usedLang = normalizeLang(langCode);
  }
  if ((!page || isDisambig(page)) && preferEntity) {
    const hits = await queryWikipediaSearchLang(query, langCode);
    for (const h of hits.slice(0, 3)) {
      const cand = await queryWikipediaByTitleLang(h.title, langCode);
      if (!cand || isDisambig(cand)) continue;
      page = cand;
      usedLang = normalizeLang(langCode);
      break;
    }
  }
  if (!page || isDisambig(page)) return null;
  const rawExtract = cleanWikiExtract(page.extract || '', 2);
  let extract = rawExtract;
  if (usedLang !== 'pt' && rawExtract) {
    const tr = await translateText(rawExtract, { from: usedLang, to: 'pt' });
    if (tr?.text) extract = tr.text;
  }
  const title = page.title || query;
  const desc = page.description || '';
  const coord = page.coordinates?.[0] ? { lat: page.coordinates[0].lat, lon: page.coordinates[0].lon } : null;
  const qid = page.pageprops?.wikibase_item || '';
  let wdClaims = null;
  let wdDesc = desc;
  if (qid && (!coord || !desc || preferEntity)) {
    const ent = await queryWikidataEntity(qid);
    if (ent) {
      wdClaims = ent.claims || null;
      if (ent.descriptions?.pt?.value) wdDesc = ent.descriptions.pt.value;
    }
  }
  const classified = classifyEntity({
    title,
    description: wdDesc,
    extract,
    coordinates: coord,
    wdClaims,
    isProper: preferEntity,
  });
  const thumbUrl = page.thumbnail?.source || '';
  const visual = isGoodIllustrationUrl(thumbUrl, { allowPlacePhotos: classified.kind === 'lugar' })
    ? {
        src: thumbUrl,
        caption: wdDesc ? capitalizeFirst(wdDesc) : title,
        credit: 'Wikimedia Commons',
        kind: classified.imageKind,
      }
    : null;
  return {
    title,
    description: wdDesc,
    extract,
    kind: classified.kind,
    geo: classified.geo,
    personMeta: classified.personMeta,
    visual,
    source: usedLang === 'pt' ? 'Wikipédia' : `Wikipedia (${usedLang.toUpperCase()}) · Traduzido`,
  };
}

function isSyllableLine(line) {
  const head = line.split(',')[0].trim();
  return /^[a-zà-ÿ]+(?:\.[a-zà-ÿ]+)+$/i.test(head);
}

function cleanEtymology(raw) {
  let s = String(raw || '')
    .replace(/\((?:la|fr|grc|en|de|it|es|ru|ar|pt|he|nl)\)/gi, '')
    .replace(/\(Morfologia\)\s*/i, '')
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  const firstSent = s.split(/(?<=[.!?])\s+/)[0] || s;
  return trimToLen(firstSent, 140);
}

function cleanListItems(lines, limit) {
  const out = [];
  for (const raw of lines) {
    const cleaned = raw.replace(/^[*•\-\s]+/, '').trim();
    if (!cleaned || cleaned.length < 2 || cleaned.includes(':')) continue;
    for (const part of cleaned.split(/[,;]/)) {
      const p = part.trim();
      if (p.length >= 2 && p.length <= 42 && !out.includes(p)) {
        out.push(p);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

export function parseWiktionaryPtExtract(extract, word = '') {
  const raw = String(extract || '').trim();
  if (!raw) return null;

  let ptSection = raw;
  const ptMatch = raw.match(/(?:^|\n)=\s*Portugu[êe]s\s*=\s*\n/i);
  if (ptMatch) {
    ptSection = raw.slice(ptMatch.index + ptMatch[0].length);
  } else if (/(?:^|\n)=\s*[^=\n]+\s*=/.test(raw)) {
    return null;
  }
  const nextLang = ptSection.match(/\n=\s*[^=\n]+\s*=\s*(?:\n|$)/);
  if (nextLang) ptSection = ptSection.slice(0, nextLang.index);

  const lines = ptSection.split('\n');
  let curPos = '';
  let curSub = '';
  let inEtym = false;
  let syllables = '';
  let redirectTarget = '';
  const senses = [];
  const etymLines = [];
  const synLines = [];
  const antLines = [];
  const exprLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const h3 = line.match(/^===\s*(.+?)\s*===$/);
    if (h3) {
      curSub = h3[1].toLowerCase().trim();
      inEtym = false;
      continue;
    }
    const h2 = line.match(/^==\s*(.+?)\s*==$/);
    if (h2) {
      const title = h2[1].toLowerCase().trim();
      curSub = '';
      if (title.includes('etimologia')) {
        inEtym = true;
        curPos = '';
      } else if (POS_HEADINGS.has(title) || [...POS_HEADINGS].some(p => title.startsWith(p))) {
        inEtym = false;
        curPos = capitalizeFirst(h2[1].trim());
      } else {
        inEtym = false;
        if (SKIP_SUBSECTIONS.has(title)) curPos = '';
      }
      continue;
    }
    if (line.startsWith('=')) continue;

    if (inEtym) {
      if (line.length > 4) etymLines.push(line);
      continue;
    }
    if (curSub.startsWith('sinônimo') || curSub.startsWith('sinonimo')) {
      synLines.push(line);
      continue;
    }
    if (curSub.startsWith('antônimo') || curSub.startsWith('antonimo')) {
      antLines.push(line);
      continue;
    }
    if (curSub === 'expressões' || curSub === 'expressoes' || curSub === 'termos derivados') {
      if (exprLines.length < 2 && line.length > 3 && line.length <= 120) exprLines.push(normalizeDefText(line));
      continue;
    }
    if (curSub && SKIP_SUBSECTIONS.has(curSub)) continue;
    if (curSub && !['significados', 'definição', 'definições', 'acepções'].includes(curSub)) continue;

    if (isSyllableLine(line)) {
      if (!syllables) syllables = line.split(',')[0].trim().replace(/\./g, '·');
      continue;
    }

    // Skip embedded newspaper citations or long example sentences
    if (/\(not[íi]cia do jornal|\(in\s+|\(fonte:/i.test(line)) continue;
    if (line.length > 230 && /^[A-ZÀ-Ý].*\.$/.test(line)) continue;
    if (line.length < 4) continue;

    const cleanDef = normalizeDefText(line);
    if (!cleanDef) continue;

    const redir = cleanDef.match(REDIRECT_RE);
    if (redir && cleanDef.length < 65) {
      const candidate = redir[1].replace(/[.,;:!?]+$/, '').trim();
      if (candidate && candidate.toLowerCase() !== String(word || '').trim().toLowerCase() && !redirectTarget) {
        redirectTarget = candidate;
      }
      continue;
    }

    if (senses.length < 3) {
      senses.push({
        pos: curPos,
        def: capitalizeFirst(cleanDef),
      });
    }
  }

  const etymology = etymLines.length ? cleanEtymology(etymLines[0]) : '';
  const synonyms = cleanListItems(synLines, 4);
  const antonyms = cleanListItems(antLines, 3);
  const expressions = exprLines.slice(0, 2);

  if (!senses.length && !redirectTarget) return null;
  return {
    word: word || '',
    syllables,
    senses,
    etymology,
    synonyms,
    antonyms,
    expressions,
    redirectTarget,
    source: 'Wikcionário',
  };
}

export function detectCircularReference(senses = [], word = '') {
  const wf = fold(word);
  for (const s of senses.slice(0, 2)) {
    const def = String(s?.def || '').trim();
    if (!def || def.length > 150) continue;
    const m = def.match(CIRCULAR_RE);
    if (!m) continue;
    let target = m[1]
      .replace(/[.,;:!?()"]+$/g, '')
      .replace(/\s+(?:e|ou|em|no|na|com|para|que|por)\s*$/i, '')
      .trim();
    if (target.length < 4) continue;
    const tf = fold(target);
    if (tf === wf || TRIVIAL_ROOTS.has(tf)) continue;
    return target;
  }
  return '';
}

export function cleanWikiExtract(text, maxSentences = 2) {
  let s = String(text || '')
    // Strip parenthetical foreign-script / transliteration / IPA glosses
    .replace(/\([^)]*(?:em\s+(?:árabe|russo|grego|latim|francês|alemão|inglês|japonês|chinês|hebraico|persa|turco|polonês|italiano|espanhol)|transl\.|pron\.|IPA|AFI|[\u0400-\u04FF\u0600-\u06FF\u0370-\u03FF])[^)]*\)/gi, '')
    .replace(/\s+\)/g, ')')
    .replace(/\(\s*\)/g, '')
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  if (!s) return '';
  const sentences = s.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [s];
  const joined = sentences.slice(0, maxSentences).join(' ').trim();
  return trimToLen(joined, 280);
}

export function isGoodIllustrationUrl(url, { allowPlacePhotos = false } = {}) {
  const s = String(url || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return false;
  const cleanUrl = s.split('#')[0].split('?')[0];
  let pathPart = cleanUrl;
  try {
    const parsed = new URL(cleanUrl);
    pathPart = decodeURIComponent(parsed.pathname || '');
  } catch {}
  const re = allowPlacePhotos ? BAD_IMG_PLACE_RE : BAD_IMG_RE;
  return !re.test(pathPart);
}

function parseWdYear(timeStr) {
  const m = String(timeStr || '').match(/^([+-])(\d{1,5})-/);
  if (!m) return '';
  const year = Number(m[2]);
  if (!year) return '';
  return m[1] === '-' ? `${year} a.C.` : String(year);
}

function pickGeoZoom(description = '', p31Ids = []) {
  const d = fold(description);
  if (/\b(continente|oceano|mar|imperio|pais|nacao|republica|reino|cordilheira)\b/.test(d) || p31Ids.includes('Q6256') || p31Ids.includes('Q3624078')) {
    return 4;
  }
  if (/\b(regiao|provincia|estado|rio|ilha|arquipelago|peninsula|deserto|oblast|planalto|vale|golfo|baia|territorio)\b/.test(d) || p31Ids.includes('Q82794') || p31Ids.includes('Q4022')) {
    return 5;
  }
  if (/\b(bairro|praca|palacio|templo|catedral|igreja|universidade|avenida|rua|museu|fortaleza|castelo|estacao|teatro)\b/.test(d)) {
    return 10;
  }
  return 6;
}

export function classifyEntity({ title = '', description = '', extract = '', coordinates = null, wdClaims = null, isProper = false } = {}) {
  const p31Ids = (wdClaims?.P31 || [])
    .map(c => c?.mainsnak?.datavalue?.value?.id)
    .filter(Boolean);
  const wdCoord = wdClaims?.P625?.[0]?.mainsnak?.datavalue?.value || null;
  const coord = coordinates || (wdCoord ? { lat: wdCoord.latitude, lon: wdCoord.longitude } : null);
  const desc = String(description || '').trim();
  const textCheck = `${desc} ${String(extract || '').slice(0, 120)}`;

  const isPerson = p31Ids.some(id => PERSON_P31_IDS.has(id)) || (isProper && PERSON_DESC_RE.test(desc));
  if (isPerson) {
    const birth = parseWdYear(wdClaims?.P569?.[0]?.mainsnak?.datavalue?.value?.time);
    const death = parseWdYear(wdClaims?.P570?.[0]?.mainsnak?.datavalue?.value?.time);
    const years = birth ? (death ? `${birth} a ${death}` : `n. ${birth}`) : '';
    const shortDesc = desc ? capitalizeFirst(desc.replace(/\.$/, '')) : '';
    const personMeta = [years, shortDesc].filter(Boolean).join(' · ');
    return {
      kind: 'pessoa',
      geo: null,
      personMeta,
      imageKind: 'portrait',
    };
  }

  const isPlace = Boolean(coord && Number.isFinite(Number(coord.lat)) && Number.isFinite(Number(coord.lon)))
    || p31Ids.some(id => GEO_P31_IDS.has(id))
    || GEO_DESC_RE.test(textCheck);
  if (isPlace) {
    const geo = coord && Number.isFinite(Number(coord.lat)) && Number.isFinite(Number(coord.lon))
      ? {
          lat: Math.round(Number(coord.lat) * 10000) / 10000,
          lon: Math.round(Number(coord.lon) * 10000) / 10000,
          zoom: pickGeoZoom(desc, p31Ids),
          region: desc ? capitalizeFirst(trimToLen(desc, 48)) : '',
        }
      : null;
    return {
      kind: 'lugar',
      geo,
      personMeta: '',
      imageKind: 'photo',
    };
  }

  if (/\b(guerra|revolu[çc][ãa]o|tratado|batalha|imp[ée]rio|dinastia|crise|crash|s[ée]culo|evento)\b/i.test(desc)) {
    return { kind: 'historico', geo: null, personMeta: '', imageKind: 'photo' };
  }

  return {
    kind: /\b(livro|romance|ensaio|obra|poema|pe[çc]a|conto)\b/i.test(desc) ? 'referencia' : 'conceito',
    geo: null,
    personMeta: '',
    imageKind: 'photo',
  };
}

function parseDicionarioAbertoXml(xmlStr) {
  if (!xmlStr) return null;
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
      if (!doc.querySelector('parsererror')) {
        const word = normalizeDefText(doc.querySelector('orth')?.textContent || '');
        const senses = [];
        for (const senseEl of doc.querySelectorAll('sense')) {
          if (senses.length >= 3) break;
          const defEl = senseEl.querySelector('def');
          if (!defEl) continue;
          const rawGram = normalizeDefText(senseEl.querySelector('gramGrp')?.textContent || '');
          const defText = normalizeDefText(defEl.textContent || '');
          if (!defText) continue;
          senses.push({
            pos: GRAM_LABELS[rawGram.toLowerCase()] || rawGram || '',
            def: capitalizeFirst(defText),
          });
        }
        if (senses.length) return { word, senses, source: 'Dicionário Aberto' };
      }
    } catch {}
  }

  const orthMatch = xmlStr.match(/<orth[^>]*>([\s\S]*?)<\/orth>/i);
  const word = orthMatch ? orthMatch[1].replace(/<[^>]+>/g, '').trim() : '';
  const senses = [];
  const senseRe = /<sense[^>]*>([\s\S]*?)<\/sense>/gi;
  let m;
  while ((m = senseRe.exec(xmlStr)) !== null && senses.length < 3) {
    const block = m[1];
    const gramM = block.match(/<gramGrp[^>]*>([\s\S]*?)<\/gramGrp>/i);
    const defM = block.match(/<def[^>]*>([\s\S]*?)<\/def>/i);
    if (!defM) continue;
    const rawGram = gramM ? gramM[1].replace(/<[^>]+>/g, '').trim() : '';
    const defText = normalizeDefText(defM[1].replace(/<[^>]+>/g, ' '));
    if (!defText) continue;
    senses.push({
      pos: GRAM_LABELS[rawGram.toLowerCase()] || rawGram || '',
      def: capitalizeFirst(defText),
    });
  }
  if (!senses.length) return null;
  return { word, senses, source: 'Dicionário Aberto' };
}

async function fetchJson(url, timeoutMs = 4500) {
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

async function queryDicionarioAbertoExact(word) {
  const rows = await fetchJson(`https://api.dicionario-aberto.net/word/${encodeURIComponent(word)}`, 3200);
  if (Array.isArray(rows) && rows.length) {
    const parsed = parseDicionarioAbertoXml(rows[0]?.xml);
    if (parsed) return { ...parsed, word: parsed.word || word };
  }
  return null;
}

// IMPORTANT: Always fetch 1 title per Wiktionary extract request (batched extracts silently omit pages)
async function queryWiktionarySingle(word) {
  const url = `https://pt.wiktionary.org/w/api.php?action=query&titles=${encodeURIComponent(word)}&prop=extracts&explaintext=1&redirects=1&format=json&origin=*`;
  const data = await fetchJson(url, 4000);
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  if (!page || page.missing !== undefined || !page.extract) return null;
  return parseWiktionaryPtExtract(page.extract, page.title || word);
}

async function queryWikipediaByTitle(title) {
  const url = `https://pt.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(title)}&redirects=1&prop=pageimages|coordinates|description|extracts|pageprops&exintro=1&explaintext=1&exsentences=3&piprop=thumbnail&pithumbsize=520&ppprop=wikibase_item|disambiguation&format=json&origin=*`;
  const data = await fetchJson(url, 4500);
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  if (!page || page.missing !== undefined) return null;
  return page;
}

async function queryWikipediaSearch(query) {
  const url = `https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=4&format=json&origin=*`;
  const data = await fetchJson(url, 4500);
  return Array.isArray(data?.query?.search) ? data.query.search : [];
}

async function queryWikidataEntity(qid) {
  if (!qid) return null;
  const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims|descriptions&languages=pt&format=json&origin=*`;
  const data = await fetchJson(url, 3800);
  return data?.entities?.[qid] || null;
}

async function resolveWikipediaEntity(query, { preferEntity = false, allowLexical = false } = {}) {
  let page = await queryWikipediaByTitle(query);
  const isDisambig = p => Boolean(p?.pageprops && 'disambiguation' in p.pageprops);

  if ((!page || isDisambig(page)) && (preferEntity || !allowLexical)) {
    const hits = await queryWikipediaSearch(query);
    const qf = fold(query);
    const ordered = [...hits].sort((a, b) => {
      const am = fold(a.title).includes(qf) ? 0 : 1;
      const bm = fold(b.title).includes(qf) ? 0 : 1;
      return am - bm;
    });
    for (const h of ordered.slice(0, 3)) {
      const candidate = await queryWikipediaByTitle(h.title);
      if (!candidate || isDisambig(candidate)) continue;
      page = candidate;
      break;
    }
  }

  if (!page || isDisambig(page)) return null;

  const title = page.title || query;
  const desc = page.description || '';
  const extract = cleanWikiExtract(page.extract || '', 2);
  const coord = page.coordinates?.[0] ? { lat: page.coordinates[0].lat, lon: page.coordinates[0].lon } : null;
  const qid = page.pageprops?.wikibase_item || '';

  // Anti-false-positive guard for lowercase lexical enrichment
  if (allowLexical && !preferEntity) {
    if (!rootsSharePrefix(query, title)) return null;
    if (MEDIA_NOISE_RE.test(desc)) return null;
  }

  let wdClaims = null;
  let wdDesc = desc;
  const looksLikeEntity = preferEntity || GEO_DESC_RE.test(desc) || PERSON_DESC_RE.test(desc) || Boolean(coord);
  if (qid && looksLikeEntity && (!coord || !desc || PERSON_DESC_RE.test(desc) || preferEntity)) {
    const ent = await queryWikidataEntity(qid);
    if (ent) {
      wdClaims = ent.claims || null;
      if (!wdDesc && ent.descriptions?.pt?.value) wdDesc = ent.descriptions.pt.value;
    }
  }

  const classified = classifyEntity({
    title,
    description: wdDesc,
    extract,
    coordinates: coord,
    wdClaims,
    isProper: preferEntity,
  });

  const thumbUrl = page.thumbnail?.source || '';
  const visual = isGoodIllustrationUrl(thumbUrl, { allowPlacePhotos: classified.kind === 'lugar' })
    ? {
        src: thumbUrl,
        caption: wdDesc ? capitalizeFirst(wdDesc) : title,
        credit: 'Wikimedia Commons',
        kind: classified.imageKind,
      }
    : null;

  return {
    title,
    description: wdDesc,
    extract,
    kind: classified.kind,
    geo: classified.geo,
    personMeta: classified.personMeta,
    visual,
    qid,
  };
}

function lookupInBookGlossary(bookGlossary, queries = []) {
  const entries = bookGlossary?.entries;
  if (!Array.isArray(entries) || !entries.length) return null;
  const keys = queries.map(q => fold(q)).filter(Boolean);
  for (const k of keys) {
    const hit = entries.find(item => {
      if (fold(item.title) === k) return true;
      return (item.aliases || []).some(a => fold(a) === k);
    });
    if (hit) {
      return {
        word: hit.title,
        kind: hit.category || 'conceito',
        personMeta: hit.personMeta || '',
        senses: hit.definition ? [{ pos: '', def: hit.definition }] : [],
        geo: hit.geo || null,
        visual: hit.visual || null,
        etymology: hit.etymology || '',
        synonyms: hit.synonyms || [],
        rootConcept: hit.rootConcept || null,
        source: 'Glossário do livro',
      };
    }
  }
  return null;
}

async function resolveLexicalEntry(key) {
  let entry = await queryWiktionarySingle(key);
  let matchedLemma = '';

  if (entry?.redirectTarget && !entry.senses?.length) {
    const target = cleanWord(entry.redirectTarget);
    if (target && target !== key) {
      const resolved = await queryWiktionarySingle(target);
      if (resolved?.senses?.length) {
        const prevEtym = entry.etymology || '';
        entry = {
          ...resolved,
          word: fold(target) === fold(key) ? key : (resolved.word || target),
          etymology: resolved.etymology || prevEtym,
        };
        if (fold(target) !== fold(key)) matchedLemma = target;
      }
    }
  }

  if (!entry) {
    const lemmas = generatePortugueseLemmas(key);
    for (const lem of lemmas.slice(0, 4)) {
      const cand = await queryWiktionarySingle(lem);
      if (cand?.senses?.length) {
        entry = cand;
        matchedLemma = lem;
        break;
      }
      if (cand?.redirectTarget) {
        const redir = await queryWiktionarySingle(cleanWord(cand.redirectTarget));
        if (redir?.senses?.length) {
          entry = redir;
          matchedLemma = cleanWord(cand.redirectTarget) || lem;
          break;
        }
      }
    }
  }

  if (!entry) {
    let da = await queryDicionarioAbertoExact(key);
    if (!da) {
      for (const lem of generatePortugueseLemmas(key).slice(0, 3)) {
        da = await queryDicionarioAbertoExact(lem);
        if (da) { matchedLemma = lem; break; }
      }
    }
    if (da) entry = { ...da, syllables: '', etymology: '', synonyms: [], antonyms: [], expressions: [] };
  }

  if (!entry) return null;
  if (matchedLemma && fold(matchedLemma) !== fold(key)) entry.lemma = matchedLemma;
  return entry;
}

function buildLookupCacheKey(rawWord, opts = {}) {
  const {
    surface = '',
    properPhrase = '',
    isCapitalized = false,
    isSentenceStart = false,
    forceSingleWord = false,
    lang = 'pt-BR',
  } = opts || {};
  const langCode = normalizeLang(lang);
  const key = cleanWord(rawWord);
  if (!key || key.length < 2) return { key: '', langCode, foreign: langCode !== 'pt', phraseClean: '', hasProperSignal: false, cacheKey: '' };
  const phraseClean = !forceSingleWord && properPhrase && properPhrase.includes(' ')
    ? properPhrase.trim()
    : '';
  const hasProperSignal = !forceSingleWord && (Boolean(phraseClean) || (isCapitalized && !isSentenceStart));
  const cacheKey = phraseClean
    ? `${langCode}:p:${fold(phraseClean)}`
    : (hasProperSignal ? `${langCode}:e:${fold(surface || key)}` : `${langCode}:w:${key}`);
  return { key, langCode, foreign: langCode !== 'pt', phraseClean, hasProperSignal, cacheKey };
}

export function peekWordCache(rawWord, opts = {}) {
  const { surface = '', bookGlossary = null } = opts || {};
  const meta = buildLookupCacheKey(rawWord, opts);
  if (!meta.key) return null;
  const glossaryHit = lookupInBookGlossary(bookGlossary, [meta.phraseClean, surface, rawWord, meta.key]);
  if (glossaryHit) {
    return meta.foreign ? { ...glossaryHit, lang: meta.langCode } : glossaryHit;
  }
  const cache = loadCache();
  if (cache[meta.cacheKey]) return cache[meta.cacheKey];
  if (meta.foreign) {
    const trHit = peekTranslatedText(surface || rawWord, { from: meta.langCode, to: 'pt' });
    if (trHit?.text) {
      return {
        word: String(surface || rawWord).trim(),
        lang: meta.langCode,
        translation: trHit.text,
        translationAlts: trHit.alternatives || [],
        kind: 'vocabulario',
        personMeta: '',
        senses: [{ pos: '', def: trHit.text }],
        source: trHit.source || 'Google Tradutor',
        partial: true,
      };
    }
  }
  return null;
}

export async function lookupWord(rawWord, opts = {}) {
  const {
    surface = '',
    isCapitalized = false,
    bookGlossary = null,
    lang = 'pt-BR',
    contextSentence = '',
    onPartial = null,
  } = opts || {};

  const { key, langCode, foreign, phraseClean, hasProperSignal, cacheKey } = buildLookupCacheKey(rawWord, { ...opts, lang });
  if (!key || key.length < 2) return null;

  // 1. Instant offline per-book glossary match
  const glossaryHit = lookupInBookGlossary(bookGlossary, [phraseClean, surface, rawWord, key]);
  if (glossaryHit) {
    return foreign ? { ...glossaryHit, lang: langCode } : glossaryHit;
  }

  // 2. Cache check (language-scoped, L1 RAM backed)
  const cache = loadCache();
  if (cache[cacheKey]) return cache[cacheKey];

  // Fast-fail offline instead of hanging on network timeouts
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  const emitPartial = partial => {
    if (typeof onPartial === 'function' && partial) {
      try { onPartial(partial); } catch {}
    }
  };

  let result = null;

  // 2B. Foreign-language lookup (parallel GTX + Free Dictionary with instant partial emission)
  if (foreign) {
    if (hasProperSignal) {
      const targetQuery = phraseClean || String(surface || rawWord).trim();
      const wp = await resolveWikipediaEntityLang(targetQuery, langCode, { preferEntity: true });
      if (wp && wp.extract) {
        result = {
          word: wp.title,
          lang: langCode,
          kind: wp.kind,
          personMeta: wp.personMeta || '',
          senses: [{ pos: '', def: wp.extract }],
          geo: wp.geo || null,
          visual: wp.visual || null,
          etymology: '',
          synonyms: [],
          expressions: [],
          alternateWord: phraseClean && fold(phraseClean) !== fold(key) ? key : '',
          source: wp.source,
        };
      }
    }

    if (!result) {
      const dictAudioFallback = isForeignLang(langCode) && isSingleLookupWord(key)
        ? (buildDictionaryAudioCandidates(key, langCode)[0] || '')
        : '';

      const composeForeign = (tr, lex, partial = false) => {
        if (!tr && !lex) return null;
        const sourceParts = [];
        if (lex?.source) sourceParts.push(lex.source);
        if (tr?.source) sourceParts.push(tr.source);
        return {
          word: lex?.word || String(surface || rawWord).trim(),
          lang: langCode,
          lemma: lex?.lemma || '',
          phonetic: lex?.phonetic || '',
          audioUrl: lex?.audioUrl || dictAudioFallback,
          translation: tr?.text || '',
          translationAlts: tr?.alternatives || [],
          kind: 'vocabulario',
          personMeta: '',
          senses: lex?.senses || (tr?.text ? [{ pos: '', def: tr.text }] : []),
          etymology: lex?.origin || '',
          synonyms: lex?.synonyms || [],
          antonyms: lex?.antonyms || [],
          expressions: [],
          geo: null,
          visual: null,
          contextSentence: contextSentence || '',
          source: sourceParts.join(' · ') || 'Tradutor',
          ...(partial ? { partial: true } : {}),
        };
      };

      let latestTr = null;
      let latestLex = null;
      let bothDone = false;

      const trPromise = translateText(surface || rawWord, { from: langCode, to: 'pt' })
        .catch(() => null)
        .then(tr => {
          latestTr = tr;
          if (!bothDone && tr) {
            emitPartial(composeForeign(latestTr, latestLex, true));
          }
          return tr;
        });

      const dictPromise = (async () => {
        if (langCode === 'en') {
          let hit = await queryFreeDictionaryEn(key);
          let matchedLemma = '';
          if (!hit) {
            const batch = generateEnglishLemmas(key).slice(0, 3);
            if (batch.length) {
              const settled = await Promise.all(
                batch.map(lem => queryFreeDictionaryEn(lem).then(cand => (cand ? { cand, lem } : null)).catch(() => null))
              );
              const firstGood = settled.find(Boolean);
              if (firstGood) {
                hit = firstGood.cand;
                matchedLemma = firstGood.lem;
              }
            }
          }
          if (hit) return { ...hit, lemma: matchedLemma };
        }
        return queryForeignWiktionary(key, langCode);
      })()
        .catch(() => null)
        .then(lex => {
          latestLex = lex;
          if (!bothDone && lex) {
            emitPartial(composeForeign(latestTr, latestLex, true));
          }
          return lex;
        });

      const [tr, lex] = await Promise.all([trPromise, dictPromise]);
      bothDone = true;
      result = composeForeign(tr, lex, false);
      if (result && (!tr || !lex)) {
        result._partialCache = true;
      }
    }

    if (!result) {
      const wp = await resolveWikipediaEntityLang(String(surface || rawWord).trim(), langCode, { preferEntity: isCapitalized });
      if (wp && wp.extract) {
        result = {
          word: wp.title,
          lang: langCode,
          kind: wp.kind,
          personMeta: wp.personMeta || '',
          senses: [{ pos: '', def: wp.extract }],
          geo: wp.geo || null,
          visual: wp.visual || null,
          source: wp.source,
        };
      }
    }

    if (result) {
      if (result._partialCache) {
        delete result._partialCache;
      } else {
        cache[cacheKey] = result;
        saveCache(cache);
      }
    }
    return result;
  }

  // 3. Portuguese proper phrase or mid-sentence capitalized word -> prioritize Wikipedia/Wikidata entity lookup
  if (hasProperSignal) {
    const targetQuery = phraseClean || String(surface || rawWord).trim();
    const wp = await resolveWikipediaEntity(targetQuery, { preferEntity: true });
    if (wp && wp.extract) {
      result = {
        word: wp.title,
        kind: wp.kind,
        personMeta: wp.personMeta || '',
        senses: [{ pos: '', def: wp.extract }],
        geo: wp.geo || null,
        visual: wp.visual || null,
        etymology: '',
        synonyms: [],
        expressions: [],
        alternateWord: phraseClean && fold(phraseClean) !== fold(key) ? key : '',
        source: 'Wikipédia',
      };
    } else if (phraseClean) {
      // Fallback to single tapped word when multi-word phrase misses
      const singleWp = await resolveWikipediaEntity(String(surface || rawWord).trim(), { preferEntity: true });
      if (singleWp && singleWp.extract) {
        result = {
          word: singleWp.title,
          kind: singleWp.kind,
          personMeta: singleWp.personMeta || '',
          senses: [{ pos: '', def: singleWp.extract }],
          geo: singleWp.geo || null,
          visual: singleWp.visual || null,
          source: 'Wikipédia',
        };
      }
    }
  }

  // 4. Lexical dictionary lookup (emit immediately before Wikipedia/Wikidata enrichment)
  if (!result) {
    const lex = await resolveLexicalEntry(key);
    if (lex) {
      emitPartial({
        word: lex.word || key,
        lemma: lex.lemma || '',
        syllables: lex.syllables || '',
        kind: 'vocabulario',
        personMeta: '',
        senses: lex.senses || [],
        etymology: lex.etymology || '',
        synonyms: lex.synonyms || [],
        antonyms: lex.antonyms || [],
        expressions: lex.expressions || [],
        rootConcept: null,
        geo: null,
        visual: null,
        source: lex.source,
        partial: true,
      });

      const circularRef = detectCircularReference(lex.senses, lex.word || key);
      const wpTarget = circularRef || lex.lemma || lex.word || key;
      const wp = await resolveWikipediaEntity(wpTarget, {
        preferEntity: Boolean(circularRef && /^[A-ZÀ-Ý]/.test(circularRef)),
        allowLexical: !circularRef,
      });

      let rootConcept = null;
      if (circularRef && wp?.extract) {
        rootConcept = {
          title: wp.title,
          summary: wp.extract,
        };
      } else if (circularRef) {
        const rootLex = await queryWiktionarySingle(circularRef);
        if (rootLex?.senses?.[0]?.def) {
          rootConcept = {
            title: rootLex.word || capitalizeFirst(circularRef),
            summary: rootLex.senses[0].def,
          };
        }
      }

      const geo = !circularRef ? (wp?.geo || null) : null;
      const kind = geo ? 'lugar' : (!circularRef && wp?.kind === 'pessoa' && !lex.senses?.length ? 'pessoa' : 'vocabulario');

      result = {
        word: lex.word || key,
        lemma: lex.lemma || '',
        syllables: lex.syllables || '',
        kind,
        personMeta: kind === 'pessoa' ? (wp?.personMeta || '') : '',
        senses: lex.senses || [],
        etymology: lex.etymology || '',
        synonyms: lex.synonyms || [],
        antonyms: lex.antonyms || [],
        expressions: lex.expressions || [],
        rootConcept,
        geo,
        visual: wp?.visual || null,
        source: rootConcept ? `${lex.source} · Wikipédia` : lex.source,
      };
    }
  }

  // 5. Fallback to Wikipedia even for sentence-start or lowercase proper nouns/places (e.g. "beirute", "estribo", "saratov")
  if (!result) {
    const wp = await resolveWikipediaEntity(String(surface || rawWord).trim(), { preferEntity: isCapitalized });
    if (wp && wp.extract) {
      result = {
        word: wp.title,
        kind: wp.kind,
        personMeta: wp.personMeta || '',
        senses: [{ pos: '', def: wp.extract }],
        geo: wp.geo || null,
        visual: wp.visual || null,
        etymology: '',
        synonyms: [],
        source: 'Wikipédia',
      };
    }
  }

  if (result) {
    cache[cacheKey] = result;
    saveCache(cache);
  }
  return result;
}
