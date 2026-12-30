const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const COMBINING_RE = /^[\u0300-\u036f]$/;
const SPACE_RE = /^[\u00A0\s]$/;
const EDGE_NON_WORD_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const MULTI_SPACE_RE = /[\u00A0\s]+/g;

export function isWordChar(ch) {
  return Boolean(ch) && WORD_CHAR_RE.test(ch);
}

export function cleanTermText(raw) {
  return String(raw || '')
    .trim()
    .replace(MULTI_SPACE_RE, ' ')
    .replace(EDGE_NON_WORD_RE, '')
    .trim();
}

export function foldText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(MULTI_SPACE_RE, ' ')
    .toLowerCase()
    .trim();
}

export function normalizeTermKey(raw) {
  return foldText(cleanTermText(raw));
}

export function slugifyTerm(raw) {
  return normalizeTermKey(raw)
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function foldTextWithMap(text) {
  const src = String(text || '');
  const out = [];
  const origStarts = [];
  const origEnds = [];
  let prevSpace = false;

  for (let i = 0; i < src.length; ) {
    const cp = src.codePointAt(i);
    const charLen = cp > 0xFFFF ? 2 : 1;
    const ch = src.slice(i, i + charLen);
    const nextI = i + charLen;

    if (COMBINING_RE.test(ch)) {
      if (origEnds.length > 0) origEnds[origEnds.length - 1] = nextI;
      i = nextI;
      continue;
    }

    if (SPACE_RE.test(ch)) {
      if (!prevSpace && out.length > 0) {
        out.push(' ');
        origStarts.push(i);
        origEnds.push(nextI);
      } else if (prevSpace && origEnds.length > 0) {
        origEnds[origEnds.length - 1] = nextI;
      }
      prevSpace = true;
      i = nextI;
      continue;
    }

    prevSpace = false;
    const folded = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (let j = 0; j < folded.length; j++) {
      out.push(folded[j]);
      origStarts.push(i);
      origEnds.push(nextI);
    }
    i = nextI;
  }

  return {
    folded: out.join(''),
    origStarts,
    origEnds,
  };
}

function singularCandidatesPt(word) {
  const out = new Set();
  if (word.length < 4) return out;
  if (word.endsWith('oes') && word.length >= 5) {
    out.add(word.slice(0, -3) + 'ao');
  } else if (word.endsWith('aes') && word.length >= 5) {
    out.add(word.slice(0, -3) + 'ao');
  } else if (word.endsWith('aos') && word.length >= 5) {
    out.add(word.slice(0, -1));
  } else if (word.endsWith('ns') && word.length >= 4) {
    out.add(word.slice(0, -2) + 'm');
  } else if (word.endsWith('is') && word.length >= 4) {
    out.add(word.slice(0, -2) + 'l');
    out.add(word.slice(0, -1));
  } else if (word.endsWith('es') && word.length >= 5 && /[rz]$/.test(word.slice(-3, -2))) {
    out.add(word.slice(0, -2));
    out.add(word.slice(0, -1));
  } else if (word.endsWith('s') && !word.endsWith('ss')) {
    out.add(word.slice(0, -1));
  }
  return out;
}

function pluralCandidatesPt(word) {
  const out = new Set();
  if (word.length < 4) return out;
  if (word.endsWith('ao')) {
    out.add(word.slice(0, -2) + 'oes');
  } else if (word.endsWith('m')) {
    out.add(word.slice(0, -1) + 'ns');
  } else if (/[rz]$/.test(word)) {
    out.add(word + 'es');
  } else if (/[aeiou]$/.test(word)) {
    out.add(word + 's');
  } else if (word.endsWith('l') && word.length >= 4) {
    out.add(word.slice(0, -1) + 'is');
  } else if (!word.endsWith('s')) {
    out.add(word + 's');
  }
  return out;
}

export function singularCandidatesEn(word) {
  const out = new Set();
  if (!word || word.length < 4) return out;
  if (word.endsWith('ies') && word.length >= 5) {
    out.add(word.slice(0, -3) + 'y');
  } else if (word.endsWith('es') && word.length >= 5 && /(?:sh|ch|ss|x|z)es$/.test(word)) {
    out.add(word.slice(0, -2));
  } else if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) {
    out.add(word.slice(0, -1));
  }
  return out;
}

function pluralCandidatesEn(word) {
  const out = new Set();
  if (!word || word.length < 4) return out;
  if (/[^aeiou]y$/.test(word)) {
    out.add(word.slice(0, -1) + 'ies');
  } else if (/(?:s|sh|ch|x|z)$/.test(word)) {
    out.add(word + 'es');
  } else {
    out.add(word + 's');
  }
  return out;
}

export function expandPortugueseForms(phrase, inflectMode = 'none') {
  const clean = cleanTermText(phrase);
  if (!clean) return [];
  const base = foldText(clean);
  if (!base) return [];

  const forms = new Set([base]);
  if (inflectMode !== 'plural') return [...forms];
  // Only inflect single words or simple adjective/noun phrases without internal punctuation
  if (base.includes(' ') || /[^\p{L}]/u.test(base) || base.length < 4) return [...forms];

  for (const pl of pluralCandidatesPt(base)) forms.add(pl);
  for (const sg of singularCandidatesPt(base)) forms.add(sg);
  for (const pl of pluralCandidatesEn(base)) forms.add(pl);
  for (const sg of singularCandidatesEn(base)) forms.add(sg);
  return [...forms];
}

function firstTokenOf(folded) {
  let i = 0;
  while (i < folded.length && !isWordChar(folded[i])) i++;
  const start = i;
  while (i < folded.length && isWordChar(folded[i])) i++;
  return start < i ? folded.slice(start, i) : '';
}

function getInflectModeForConcept(con) {
  if (con?.match?.inflect) return con.match.inflect;
  return 'none';
}

function isUserVocabOrCustom(rec) {
  if (!rec?.id) return false;
  return rec.kind === 'vocab' || rec.kind === 'custom' || rec.id.startsWith('vocab:') || rec.id.startsWith('custom:');
}

export function buildLexicon({ conceptMap = new Map(), userRecords = [], bookId = '' } = {}) {
  const redirectMap = new Map();
  const byId = new Map();
  const byAlias = new Map();
  const patternsByFirstToken = new Map();
  const seenPatternKeys = new Set();

  const registerAliasLookup = (aliasRaw, entryId) => {
    const key = normalizeTermKey(aliasRaw);
    if (!key) return;
    if (!byAlias.has(key)) byAlias.set(key, entryId);
  };

  const addPattern = (formFolded, entry) => {
    if (!formFolded || formFolded.length < 2) return;
    const tok = firstTokenOf(formFolded);
    if (!tok) return;
    const dedup = `${tok}\u0000${formFolded}\u0000${entry.id}`;
    if (seenPatternKeys.has(dedup)) return;
    seenPatternKeys.add(dedup);
    if (!patternsByFirstToken.has(tok)) patternsByFirstToken.set(tok, []);
    patternsByFirstToken.get(tok).push({
      folded: formFolded,
      len: formFolded.length,
      entry,
    });
  };

  // 1. Catalog concepts (global + book-scoped)
  for (const con of conceptMap.values()) {
    if (!con?.id) continue;
    for (const oldId of (con.redirectIds || [])) {
      if (oldId && oldId !== con.id) redirectMap.set(oldId, con.id);
    }

    const allowedBooks = Array.isArray(con.match?.books) && con.match.books.length > 0
      ? con.match.books
      : null;
    const allowedInBook = !allowedBooks || !bookId || allowedBooks.includes(bookId);
    const mode = con.match?.mode || 'auto';
    const inflect = getInflectModeForConcept(con);

    const entry = {
      id: con.id,
      title: con.title || con.id,
      category: con.category || 'conceito',
      personMeta: con.personMeta || '',
      general: con.general || '',
      visual: con.visual || null,
      geo: con.geo || null,
      etymology: con.etymology || '',
      synonyms: con.synonyms || [],
      rootConcept: con.rootConcept || null,
      drills: con.drills || [],
      isUserTerm: false,
      userKind: '',
      allowedInBook,
      autoMatch: allowedInBook && mode !== 'curated-only',
      matchMode: mode,
      inflect,
      aliases: con.aliases || [],
    };
    byId.set(con.id, entry);

    const rawTerms = [con.title, ...(con.aliases || []), ...(con.forms || [])].filter(Boolean);
    for (const raw of rawTerms) {
      if (allowedInBook) registerAliasLookup(raw, con.id);
      if (entry.autoMatch) {
        for (const form of expandPortugueseForms(raw, inflect)) {
          addPattern(form, entry);
        }
      }
    }
    if (allowedInBook && inflect === 'plural') {
      for (const raw of rawTerms) {
        for (const form of expandPortugueseForms(raw, 'plural')) {
          if (!byAlias.has(form)) byAlias.set(form, con.id);
        }
      }
    }
  }

  // 2. User-saved vocab:* and custom:* records
  for (const rec of (userRecords || [])) {
    if (!isUserVocabOrCustom(rec)) continue;
    if (rec.conceptId && byId.has(redirectMap.get(rec.conceptId) || rec.conceptId)) {
      const targetId = redirectMap.get(rec.conceptId) || rec.conceptId;
      redirectMap.set(rec.id, targetId);
      continue;
    }
    if (byId.has(rec.id)) continue;

    const label = rec.word || rec.title || rec.id.replace(/^(vocab|custom):/, '');
    const cleanLabel = cleanTermText(label) || label;
    const kind = rec.kind === 'custom' || rec.id.startsWith('custom:') ? 'custom' : 'vocab';
    const isSingleWord = !cleanLabel.includes(' ');
    const inflect = kind === 'vocab' || isSingleWord ? 'plural' : 'none';

    const entry = {
      id: rec.id,
      title: cleanLabel,
      category: rec.category || (kind === 'vocab' ? 'vocabulario' : 'conceito'),
      personMeta: rec.personMeta || '',
      general: rec.definition || rec.general || '',
      visual: rec.visual || null,
      geo: rec.geo || null,
      etymology: rec.etymology || '',
      synonyms: rec.synonyms || [],
      rootConcept: rec.rootConcept || null,
      drills: rec.drills || [],
      isUserTerm: true,
      userKind: kind,
      allowedInBook: true,
      autoMatch: true,
      matchMode: 'auto',
      inflect,
      aliases: rec.aliases || [],
    };
    byId.set(rec.id, entry);

    const rawTerms = [cleanLabel, rec.word, rec.title, ...(rec.aliases || [])].filter(Boolean);
    for (const raw of rawTerms) {
      registerAliasLookup(raw, rec.id);
      for (const form of expandPortugueseForms(raw, inflect)) {
        addPattern(form, entry);
        if (!byAlias.has(form)) byAlias.set(form, rec.id);
      }
    }
  }

  // Sort longest match first within each first-token bucket
  for (const list of patternsByFirstToken.values()) {
    list.sort((a, b) => b.len - a.len || Number(b.entry.isUserTerm) - Number(a.entry.isUserTerm));
  }

  return {
    bookId,
    byId,
    byAlias,
    redirectMap,
    patternsByFirstToken,
    canonicalId(cid) {
      return redirectMap.get(cid) || cid;
    },
  };
}

export function resolveTermInLexicon(rawText, lexicon) {
  if (!rawText || !lexicon) return null;
  const key = normalizeTermKey(rawText);
  if (!key) return null;

  const directId = lexicon.byAlias.get(key);
  if (directId && lexicon.byId.has(directId)) return lexicon.byId.get(directId);

  if (!key.includes(' ')) {
    for (const sg of [...singularCandidatesPt(key), ...singularCandidatesEn(key)]) {
      const id = lexicon.byAlias.get(sg);
      if (id && lexicon.byId.has(id)) return lexicon.byId.get(id);
    }
    for (const pl of [...pluralCandidatesPt(key), ...pluralCandidatesEn(key)]) {
      const id = lexicon.byAlias.get(pl);
      if (id && lexicon.byId.has(id)) return lexicon.byId.get(id);
    }
  }
  return null;
}

function isBoundaryRange(text, start, end) {
  if (start < 0 || end <= start || end > text.length) return false;
  const before = start > 0 ? text[start - 1] : '';
  const after = end < text.length ? text[end] : '';
  return !isWordChar(before) && !isWordChar(after);
}

function findAllWordBoundaryMatches(text, foldedInfo, query) {
  const { folded, origStarts, origEnds } = foldedInfo;
  const qClean = String(query || '').trim();
  if (!qClean) return [];

  const qFolded = foldText(qClean);
  if (!qFolded) return [];

  const results = [];
  let from = 0;
  while (from <= folded.length - qFolded.length) {
    const hit = folded.indexOf(qFolded, from);
    if (hit < 0) break;
    const hitEnd = hit + qFolded.length;
    const beforeOk = hit === 0 || !isWordChar(folded[hit - 1]);
    const afterOk = hitEnd >= folded.length || !isWordChar(folded[hitEnd]);
    if (beforeOk && afterOk) {
      const origStart = origStarts[hit];
      const origEnd = origEnds[Math.min(origEnds.length - 1, hitEnd - 1)];
      if (origEnd > origStart && isBoundaryRange(text, origStart, origEnd)) {
        results.push({ start: origStart, end: origEnd });
      }
    }
    from = hit + 1;
  }
  return results;
}

function overlapsAny(start, end, occupied) {
  for (const r of occupied) {
    if (start < r.end && end > r.start) return true;
  }
  return false;
}

export function matchBlockOccurrences(
  rawText,
  lexicon,
  curatedAnns = [],
  {
    blockIndex = 0,
    subKey = '',
    chapterBookContextByConcept = new Map(),
    chapterPrimaryBlockByConcept = new Map(),
    occCounter = { n: 0 },
  } = {}
) {
  const text = String(rawText || '');
  if (!text || !lexicon) return [];

  const foldedInfo = foldTextWithMap(text);
  const { folded, origStarts, origEnds } = foldedInfo;
  const occupied = [];
  const occurrences = [];

  const pushOcc = ({ start, end, entry, curated, rawAnn, bookContext, primaryBlockIndex }) => {
    const occId = `occ:${occCounter.n++}`;
    const cid = entry.id;
    const resolvedContext = bookContext || chapterBookContextByConcept.get(cid) || '';
    const resolvedPrimary = primaryBlockIndex ?? chapterPrimaryBlockByConcept.get(cid) ?? blockIndex;
    const surface = text.slice(start, end);
    const annId = curated && rawAnn?.id ? rawAnn.id : `auto:${cid}:${blockIndex}:${start}`;
    occupied.push({ start, end });
    occurrences.push({
      occId,
      id: annId,
      conceptId: cid,
      blockIndex,
      subKey,
      startOffset: start,
      endOffset: end,
      anchor: surface,
      surface,
      title: entry.title || rawAnn?.title || surface,
      category: entry.category || rawAnn?.category || 'conceito',
      personMeta: entry.personMeta || '',
      general: entry.general || rawAnn?.body || '',
      bookContext: resolvedContext,
      primaryBlockIndex: resolvedPrimary,
      visual: rawAnn?.visual || entry.visual || null,
      curated: Boolean(curated),
      isUserTerm: Boolean(entry.isUserTerm),
    });
  };

  // Pass 1: Curated annotations anchored to this block (longest anchor first)
  const sortedCurated = [...(curatedAnns || [])].sort(
    (a, b) => String(b.anchor || '').length - String(a.anchor || '').length
  );

  for (const raw of sortedCurated) {
    if (!raw?.anchor) continue;
    const rawCid = raw.conceptId || raw.id;
    const cid = lexicon.canonicalId(rawCid);
    const entry = lexicon.byId.get(cid) || {
      id: cid,
      title: raw.title || raw.anchor,
      category: raw.category || 'conceito',
      personMeta: '',
      general: raw.body || '',
      visual: raw.visual || null,
      isUserTerm: false,
    };

    const hits = findAllWordBoundaryMatches(text, foldedInfo, raw.anchor);
    if (!hits.length) continue;

    // First non-overlapping hit carries the curated ID; subsequent hits in same block inherit bookContext
    let placedPrimary = false;
    for (const h of hits) {
      if (overlapsAny(h.start, h.end, occupied)) continue;
      pushOcc({
        start: h.start,
        end: h.end,
        entry,
        curated: !placedPrimary,
        rawAnn: raw,
        bookContext: raw.bookContext || raw.note || '',
        primaryBlockIndex: blockIndex,
      });
      placedPrimary = true;
    }
  }

  // Pass 2: Full-block token-indexed lexicon matching (all remaining occurrences, longest-match-first)
  let pos = 0;
  while (pos < folded.length) {
    if (!isWordChar(folded[pos])) {
      pos++;
      continue;
    }
    const startTok = pos;
    while (pos < folded.length && isWordChar(folded[pos])) pos++;
    const token = folded.slice(startTok, pos);

    const candidates = lexicon.patternsByFirstToken.get(token);
    if (!candidates?.length) continue;

    for (const pat of candidates) {
      const endPos = startTok + pat.len;
      if (endPos > folded.length) continue;
      if (endPos < folded.length && isWordChar(folded[endPos])) continue;
      if (folded.slice(startTok, endPos) !== pat.folded) continue;

      const origStart = origStarts[startTok];
      const origEnd = origEnds[Math.min(origEnds.length - 1, endPos - 1)];
      if (origEnd <= origStart) continue;
      if (!isBoundaryRange(text, origStart, origEnd)) continue;
      if (overlapsAny(origStart, origEnd, occupied)) continue;

      pushOcc({
        start: origStart,
        end: origEnd,
        entry: pat.entry,
        curated: false,
        rawAnn: null,
        bookContext: '',
      });
      pos = endPos;
      break;
    }
  }

  occurrences.sort((a, b) => a.startOffset - b.startOffset);
  return occurrences;
}

export function buildChapterConceptIndex({
  blocks = [],
  footnotes = [],
  rawAnnotations = [],
  conceptMap = new Map(),
  userRecords = [],
  bookId = '',
  chapterCode = '',
} = {}) {
  const lexicon = buildLexicon({ conceptMap, userRecords, bookId });
  const curatedByBlock = new Map();
  const chapterBookContextByConcept = new Map();
  const chapterPrimaryBlockByConcept = new Map();

  for (const raw of (rawAnnotations || [])) {
    if (!raw) continue;
    const cid = lexicon.canonicalId(raw.conceptId || raw.id);
    const ctx = raw.bookContext || raw.note || '';
    if (ctx && !chapterBookContextByConcept.has(cid)) {
      chapterBookContextByConcept.set(cid, ctx);
    }
    const idx = Number(raw.blockIndex);
    if (Number.isFinite(idx)) {
      if (!chapterPrimaryBlockByConcept.has(cid)) {
        chapterPrimaryBlockByConcept.set(cid, idx);
      }
      if (!curatedByBlock.has(idx)) curatedByBlock.set(idx, []);
      curatedByBlock.get(idx).push({ ...raw, conceptId: cid });
    }
  }

  const byBlock = new Map();
  const byTableCell = new Map();
  const bySynopsisItem = new Map();
  const byFootnotePara = new Map();
  const byConcept = new Map();
  const byOccId = new Map();
  const allOccurrences = [];
  const occCounter = { n: 0 };

  const recordOccs = (occs) => {
    for (const occ of occs) {
      allOccurrences.push(occ);
      byOccId.set(occ.occId, occ);
      if (!byConcept.has(occ.conceptId)) byConcept.set(occ.conceptId, []);
      byConcept.get(occ.conceptId).push(occ);
    }
  };

  for (let idx = 0; idx < (blocks || []).length; idx++) {
    const b = blocks[idx];
    if (!b) continue;
    const blockCurated = curatedByBlock.get(idx) || [];

    if (b.type === 'synopsis') {
      const items = b.items || [];
      for (let i = 0; i < items.length; i++) {
        const subKey = `syn:${idx}:${i}`;
        const occs = matchBlockOccurrences(items[i], lexicon, [], {
          blockIndex: idx,
          subKey,
          chapterBookContextByConcept,
          chapterPrimaryBlockByConcept,
          occCounter,
        });
        if (occs.length) {
          bySynopsisItem.set(`${idx}:${i}`, occs);
          recordOccs(occs);
        }
      }
      continue;
    }

    if (b.type === 'table') {
      const headers = b.headers || [];
      for (let c = 0; c < headers.length; c++) {
        const key = `${idx}:h:${c}`;
        const occs = matchBlockOccurrences(headers[c], lexicon, blockCurated, {
          blockIndex: idx,
          subKey: key,
          chapterBookContextByConcept,
          chapterPrimaryBlockByConcept,
          occCounter,
        });
        if (occs.length) {
          byTableCell.set(key, occs);
          recordOccs(occs);
        }
      }
      const rows = b.rows || [];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r] || [];
        for (let c = 0; c < row.length; c++) {
          const key = `${idx}:r:${r}:${c}`;
          const occs = matchBlockOccurrences(row[c], lexicon, blockCurated, {
            blockIndex: idx,
            subKey: key,
            chapterBookContextByConcept,
            chapterPrimaryBlockByConcept,
            occCounter,
          });
          if (occs.length) {
            byTableCell.set(key, occs);
            recordOccs(occs);
          }
        }
      }
      if (b.note) {
        const key = `${idx}:note`;
        const occs = matchBlockOccurrences(b.note, lexicon, blockCurated, {
          blockIndex: idx,
          subKey: key,
          chapterBookContextByConcept,
          chapterPrimaryBlockByConcept,
          occCounter,
        });
        if (occs.length) {
          byTableCell.set(key, occs);
          recordOccs(occs);
        }
      }
      continue;
    }

    if (b.text) {
      const occs = matchBlockOccurrences(b.text, lexicon, blockCurated, {
        blockIndex: idx,
        subKey: '',
        chapterBookContextByConcept,
        chapterPrimaryBlockByConcept,
        occCounter,
      });
      if (occs.length) {
        byBlock.set(idx, occs);
        recordOccs(occs);
      }
    }
  }

  for (const fn of (footnotes || [])) {
    if (!fn?.id) continue;
    const paras = fn.paragraphs || [];
    for (let p = 0; p < paras.length; p++) {
      const text = paras[p]?.text || '';
      if (!text) continue;
      const key = `${fn.id}:${p}`;
      const occs = matchBlockOccurrences(text, lexicon, [], {
        blockIndex: -1,
        subKey: `fn:${key}`,
        chapterBookContextByConcept,
        chapterPrimaryBlockByConcept,
        occCounter,
      });
      if (occs.length) {
        byFootnotePara.set(key, occs);
        recordOccs(occs);
      }
    }
  }

  const uniqueConcepts = [];
  for (const [conceptId, occs] of byConcept.entries()) {
    const first = occs[0];
    const hasCurated = occs.some(o => o.curated);
    uniqueConcepts.push({
      conceptId,
      title: first.title,
      category: first.category,
      general: first.general,
      bookContext: first.bookContext,
      count: occs.length,
      curated: hasCurated,
      isUserTerm: Boolean(first.isUserTerm),
      firstBlock: first.blockIndex,
      firstOccId: first.occId,
      occurrences: occs,
    });
  }
  uniqueConcepts.sort((a, b) => {
    const ab = a.firstBlock >= 0 ? a.firstBlock : 999999;
    const bb = b.firstBlock >= 0 ? b.firstBlock : 999999;
    return ab - bb || a.title.localeCompare(b.title, 'pt-BR');
  });

  return {
    bookId,
    chapterCode,
    lexicon,
    byBlock,
    byTableCell,
    bySynopsisItem,
    byFootnotePara,
    byConcept,
    byOccId,
    allOccurrences,
    uniqueConcepts,
    resolveTerm: rawText => resolveTermInLexicon(rawText, lexicon),
  };
}
