import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Minimal localStorage shim for Node unit tests
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
  clear: () => store.clear(),
};

const { GistSync } = await import('../js/gist-sync.js');
const { gradeCard, previewIntervals, isCardDue, projectLatLon, pickConceptDrill, renderReviewDeck } = await import('../js/review.js');
const { renderRichText, renderBlockWithHighlights } = await import('../js/reader.js');
const { cleanWord } = await import('../js/dictionary.js');
const { formatStudyTime, computeStreak, last7DaysActivity } = await import('../js/telemetry.js');
const { catalogToFolioBooks, chapterLabel, chapterShortLabel, chapterBadge } = await import('../js/notebooklm-catalog.js');
const { buildLexicon, buildChapterConceptIndex, resolveTermInLexicon } = await import('../js/concept-engine.js');

const ROOT = path.resolve(import.meta.dirname, '..');

test('GistSync: unmarking a chapter stays unmarked after merging older remote', () => {
  store.clear();
  const sync = new GistSync();
  sync.setChapterCompleted('cisne-negro', 'cap-01', true);
  assert.equal(sync.isChapterCompleted('cisne-negro', 'cap-01'), true);

  const olderRemote = {
    version: 5,
    updatedAt: '2026-01-01T00:00:00Z',
    books: {
      'cisne-negro': {
        completedChapters: ['cap-01'],
        chapterStates: { 'cap-01': { completed: true, updatedAt: '2026-01-01T00:00:00Z' } },
        updatedAt: '2026-01-01T00:00:00Z',
      },
    },
  };

  sync.setChapterCompleted('cisne-negro', 'cap-01', false);
  sync._mergeRemote(olderRemote);
  assert.equal(sync.isChapterCompleted('cisne-negro', 'cap-01'), false);
  assert.deepEqual(sync.state.books['cisne-negro'].completedChapters, []);
});

test('GistSync: pairing hash extracts URL-encoded tokens cleanly', () => {
  store.clear();
  const sync = new GistSync();
  const ok = sync.checkPairingHash('#pair=github_pat_11ABC%2Bxyz_999&foo=bar');
  assert.equal(ok, true);
  assert.equal(sync.config.token, 'github_pat_11ABC+xyz_999');
});

test('GistSync: readerPositions merge keeps newest timestamp', () => {
  store.clear();
  const sync = new GistSync();
  sync.saveReaderPosition('cisne-negro', 'cap-01', { ratio: 0.42, blockIndex: 18 });
  sync._mergeRemote({
    readerPositions: {
      'cisne-negro': {
        'cap-01': { ratio: 0.1, blockIndex: 3, updatedAt: '2020-01-01T00:00:00Z' },
        'cap-02': { ratio: 0.8, blockIndex: 25, updatedAt: '2026-12-17T12:00:00Z' },
      },
    },
  });
  assert.equal(sync.getReaderPosition('cisne-negro', 'cap-01').blockIndex, 18);
  assert.equal(sync.getReaderPosition('cisne-negro', 'cap-02').blockIndex, 25);
});

test('GistSync: FSRS, highlight delete tombstones, and independent AI enrichment merge cleanly', () => {
  store.clear();
  const sync = new GistSync();
  const hl = sync.saveHighlight({
    bookId: 'cisne-negro',
    bookTitle: 'A Lógica do Cisne Negro',
    chapterCode: 'cap-01',
    chapterNumber: 1,
    section: 'Beirute',
    blockIndex: 4,
    quote: 'flâneur',
    isCard: false,
  });
  assert.equal(hl.kind, 'word');

  sync.setHighlightCard(hl.id, true);
  sync._mergeRemote({
    highlights: {
      [hl.id]: {
        ...hl,
        isCard: false,
        updatedAt: '2020-01-01T00:00:00Z',
        ai: {
          explanation: 'Observador urbano ocioso em francês.',
          connections: [],
          suggestedCard: { front: 'O que é flâneur?', back: 'Observador urbano que caminha sem pressa.' },
          updatedAt: '2026-12-17T12:00:00Z',
        },
      },
    },
    fsrs: {
      'cisne-negro:cap-01:r1': { due: '2026-12-20T10:00:00Z', reps: 2, updatedAt: '2026-12-17T12:00:00Z' },
    },
  });

  const mergedHl = sync.state.highlights[hl.id];
  assert.equal(mergedHl.isCard, true);
  assert.equal(mergedHl.ai?.explanation, 'Observador urbano ocioso em francês.');

  sync.deleteHighlight(hl.id);
  sync._mergeRemote({ highlights: { [hl.id]: { ...hl, deleted: false, updatedAt: '2020-01-01T00:00:00Z' } } });
  assert.equal(sync.listHighlights('cisne-negro', 'cap-01').length, 0);
  assert.equal(sync.getFsrsMap()['cisne-negro:cap-01:r1'].reps, 2);
});

test('Review FSRS: schedules multi-day intervals, rotates drills per rep, and projects map coordinates', () => {
  const now = new Date('2026-06-01T10:00:00Z');
  assert.equal(isCardDue(null, now), true);

  const preview = previewIntervals(null, now);
  assert.match(preview.again, /1 dia/);
  assert.match(preview.good, /\d+ dias/);

  const afterGood = gradeCard(null, true, now);
  assert.equal(isCardDue(afterGood, now), false);
  assert.ok(afterGood.reps >= 1);

  const afterAgain = gradeCard(null, false, now);
  assert.ok(new Date(afterAgain.due).getTime() < new Date(afterGood.due).getTime());

  const concept = { id: 'monte-libano', drills: [{ format: 'map-tap' }, { format: 'image-identify' }, { format: 'map-identify' }] };
  assert.equal(pickConceptDrill(concept, null).format, 'map-tap');
  assert.equal(pickConceptDrill(concept, { reps: 1 }).format, 'image-identify');
  assert.equal(pickConceptDrill(concept, { reps: 2 }).format, 'map-identify');
  assert.equal(pickConceptDrill(concept, { reps: 3 }).format, 'map-tap');

  const pos = projectLatLon(34.05, 35.85, {
    zoom: 6,
    bounds: { xMin: 37.155556, xMax: 39.324444, yMin: 24.731694, yMax: 26.445828 },
  });
  assert.ok(pos.left > 45 && pos.left < 70);
  assert.ok(pos.top > 35 && pos.top < 65);
});

test('Reader: renderRichText composes spans, footnotes, annotations, and highlights safely', () => {
  const raw = 'O flâneur leu <script> sobre elísio hoje.';
  const html = renderRichText(raw, {
    spans: [{ start: 2, end: 9, mark: 'italic' }],
    fnRefs: [{ offset: 9, id: 'ast1b', marker: '1' }],
    annotations: [{ id: 'a1', conceptId: 'elisio', anchor: 'elísio' }],
    highlights: [{ id: 'hl:1', quote: 'flâneur', isCard: true, ai: { explanation: 'Ok' }, aiSeen: false }],
    getConceptState: cid => (cid === 'elisio' ? 'learning' : 'new'),
  });
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<mark class="reader-hl is-card is-first is-last has-new-ai" data-hl-id="hl:1"><em>flâneur<\/em><\/mark>/);
  assert.match(html, /<button type="button" class="reader-fn" data-fn-id="ast1b" aria-label="Nota 1">1<\/button>/);
  assert.match(html, /<span class="reader-term is-learning" data-term-id="a1">elísio<\/span>/);

  const simple = renderBlockWithHighlights('A "frase" aqui', [{ id: 'h2', quote: '"frase"', isCard: false }]);
  assert.match(simple, /<mark class="reader-hl is-first is-last" data-hl-id="h2">&quot;frase&quot;<\/mark>/);

  // Offset-anchored duplicate words & nested highlights render cleanly without dropping
  const dup = 'Paz aqui e paz acolá no texto.';
  const dupHtml = renderBlockWithHighlights(dup, [
    { id: 'h-second', quote: 'paz', startOffset: 11, endOffset: 14, isCard: false },
    { id: 'h-outer', quote: 'paz acolá', startOffset: 11, endOffset: 20, isCard: false },
  ]);
  assert.ok(dupHtml.startsWith('Paz aqui e '), 'First duplicate word must stay untouched when offset targets 2nd');
  assert.match(dupHtml, /data-hl-id="h-second">paz<\/mark>/);
  assert.match(dupHtml, /data-hl-id="h-outer"> acolá<\/mark>/);
});

test('GistSync v6: per-device daily G-Counter sums PC + S20 FE, explicit beats implicit, bookmarks sync, revision-safe dirty', () => {
  store.clear();
  const sync = new GistSync();
  const d = new Date('2026-12-17T22:30:00');
  sync.addStudyTime({ readSec: 600, listenSec: 300 }, d);
  sync._mergeRemote({
    stats: {
      daily: {
        '2026-12-17': {
          readSec: 900,
          listenSec: 400,
          byDevice: { dev_other_s20fe: { readSec: 900, listenSec: 400, wordsRead: 0, cardsReviewed: 0 } },
        },
      },
      updatedAt: '2026-12-17T23:00:00Z',
    },
    concepts: {
      'monte-libano': { id: 'monte-libano', status: 'known', isCard: false, source: 'implicit', updatedAt: '2099-01-01T00:00:00Z' },
    },
    bookmarks: {
      'bm:1': { id: 'bm:1', bookId: 'cisne-negro', title: 'Cap 1', note: 'Nota', createdAt: 1000, updatedAt: '2026-12-17T22:00:00Z', deleted: false },
    },
  });
  assert.equal(sync.getStats().daily['2026-12-17'].readSec, 1500);
  assert.equal(sync.getStats().daily['2026-12-17'].listenSec, 700);
  assert.equal(sync.listBookmarks('cisne-negro').length, 1);

  // Explicit concept card beats newer implicit scroll-past
  sync.saveConceptState('monte-libano', { status: 'learning', isCard: true, source: 'explicit', bookId: 'cisne-negro' });
  sync._mergeRemote({
    concepts: {
      'monte-libano': { id: 'monte-libano', status: 'known', isCard: false, source: 'implicit', updatedAt: '2099-12-31T00:00:00Z' },
    },
  });
  assert.equal(sync.getConceptState('monte-libano'), 'learning');
  assert.equal(sync.getConceptRecord('monte-libano').isCard, true);

  // Mid-flight mutation stays dirty after older revision finishes pushing
  const revBefore = sync.localRevision;
  sync.saveBookmark({ id: 'bm:2', bookId: 'cisne-negro', title: 'Cap 1', note: 'Nova', createdAt: 2000 });
  sync._clearDirty(revBefore);
  assert.equal(sync.dirty, true);

  // Cloud Sync v7: preferences LWW + history merge + historyClearedAt tombstone
  const res = sync._mergeRemote({
    preferences: { values: { readerTheme: 'amoled', readerWidth: 'wide', darkMode: true }, updatedAt: '2026-12-17T23:10:00Z' },
    history: [
      { id: 'sess:1', bookId: 'cisne-negro', title: 'A Lógica do Cisne Negro', author: 'Taleb', startedAt: 1700000000000, updatedAt: 1700000060000, listened: 120 },
    ],
  });
  assert.equal(res.changed, true);
  assert.ok(res.changedKeys.includes('preferences'));
  assert.ok(res.changedKeys.includes('history'));
  assert.equal(sync.getPreferences().values.readerWidth, 'wide');
  assert.equal(sync.listHistory().length, 1);

  sync.clearHistory();
  assert.equal(sync.listHistory().length, 0);
  sync._mergeRemote({
    history: [
      { id: 'sess:1', bookId: 'cisne-negro', title: 'Old', author: 'Taleb', startedAt: 1700000000000, updatedAt: 1700000060000, listened: 120 },
    ],
  });
  assert.equal(sync.listHistory().length, 0, 'Cleared history must not resurrect older remote sessions');
});

test('GistSync: LingQ concept states (new -> learning | passive known) and cross-book merge', () => {
  store.clear();
  const sync = new GistSync();
  assert.equal(sync.getConceptState('monte-libano'), 'new');

  sync.saveConceptState('monte-libano', { status: 'learning', isCard: true, bookId: 'cisne-negro' });
  assert.equal(sync.getConceptState('monte-libano'), 'learning');

  sync.markConceptsPassed(['monte-libano', 'elisio'], 'cisne-negro');
  assert.equal(sync.getConceptState('monte-libano'), 'learning');
  assert.equal(sync.getConceptState('elisio'), 'known');
  assert.equal(sync.getConceptRecord('elisio').source, 'implicit');

  sync._mergeRemote({
    concepts: {
      'monte-libano': { id: 'monte-libano', status: 'learning', isCard: true, books: ['antifragil'], updatedAt: '2026-12-17T12:00:00Z' },
    },
  });
  assert.deepEqual(sync.getConceptRecord('monte-libano').books.sort(), ['antifragil', 'cisne-negro']);
});

test('Telemetry & Dictionary: tracks reading/listening time, PPM, streak, Gist stats merge, and cleans words', () => {
  store.clear();
  const sync = new GistSync();
  const d1 = new Date('2026-12-17T10:00:00');
  const d0 = new Date('2026-12-16T10:00:00');
  sync.addStudyTime({ readSec: 180, listenSec: 600 }, d0);
  sync.addStudyTime({ readSec: 240, listenSec: 300 }, d1);
  sync.recordReadingSpeed(240, 480, d1);
  sync.recordCardReview(d1);

  const st = sync.getStats();
  assert.equal(st.totalReadSec, 420);
  assert.equal(st.totalListenSec, 900);
  assert.equal(st.avgWpm, 240);
  assert.equal(computeStreak(st.daily, d1), 2);
  assert.equal(last7DaysActivity(st.daily, d1).length, 7);
  assert.equal(formatStudyTime(3900), '1h 5m');

  sync._mergeRemote({
    stats: {
      daily: { '2026-12-17': { readSec: 600, listenSec: 100, wordsRead: 1000, cardsReviewed: 5 } },
      avgWpm: 260,
      updatedAt: '2026-12-17T18:00:00Z',
    },
  });
  assert.equal(sync.getStats().daily['2026-12-17'].readSec, 600);
  assert.equal(sync.getStats().daily['2026-12-17'].listenSec, 300);
  assert.equal(cleanWord('“elísio”,'), 'elísio');
});

test('Catalog, 21 editorial chapters, Pessoa concepts, maps, drills, visual summaries, and cards are valid', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const books = catalogToFolioBooks(catalog);
  assert.equal(books.length, catalog.books.length);
  assert.ok(books.length >= 1);
  assert.equal(books[0].chapters.length, catalog.books[0].chapters.length);
  assert.equal(books[0].tracks.length, catalog.books[0].chapters.filter(c => c.audioUrl).length);
  assert.equal(chapterLabel({ code: 'prologo', number: 0, title: 'Aves' }), 'Prólogo: Aves');
  assert.equal(chapterShortLabel({ code: 'cap-01', number: 4 }), 'Cap 01');
  assert.equal(chapterBadge({ code: 'cap-01', number: 4 }), '01');
  assert.equal(chapterShortLabel({ code: 'foreword', number: 0 }), 'Prefácio');
  assert.equal(chapterBadge({ code: 'part-02', number: 9 }), 'P2');
  assert.equal(chapterBadge({ code: 'conclusion', number: 14 }), 'CL');

  for (const ch of books[0].chapters) {
    assert.ok(ch.textUrl, `Missing textUrl on ${ch.code}`);
    const fullPath = path.join(ROOT, ch.textUrl.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(fullPath), `Missing file ${fullPath}`);
    const textJson = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    assert.ok(textJson.wordCount > 200);
    assert.ok(Array.isArray(textJson.footnotes));
  }

  const cap1 = books[0].chapters.find(c => c.code === 'cap-01');
  const cap1Text = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.textUrl.replace(/^\.\//, '')), 'utf8'));
  assert.equal(cap1Text.blocks[0].type, 'synopsis');
  assert.equal(cap1Text.footnotes.length, 7);

  // Verify 3 Nano Banana 16:9 visual summary slides exist on disk
  assert.ok(Array.isArray(cap1.visualSummary) && cap1.visualSummary.length === 3);
  for (const slide of cap1.visualSummary) {
    assert.ok(fs.existsSync(path.join(ROOT, slide.src.replace(/^\.\//, ''))), `Missing summary slide ${slide.src}`);
  }

  // Verify global concepts DB, Pessoa concepts, real maps & rotating drills
  const conceptsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/concepts.json'), 'utf8'));
  const mapById = new Map(Object.entries(conceptsJson.maps || {}));
  assert.ok(mapById.size >= 3);
  for (const m of mapById.values()) {
    assert.ok(fs.existsSync(path.join(ROOT, m.src.replace(/^\.\//, ''))), `Missing map ${m.src}`);
  }

  const conceptById = new Map(conceptsJson.concepts.map(c => [c.id, c]));
  const personConcepts = conceptsJson.concepts.filter(c => c.category === 'pessoa');
  assert.ok(personConcepts.length >= 4);
  for (const pc of personConcepts) {
    assert.ok(pc.personMeta);
    const fmts = new Set(pc.drills.map(d => d.format));
    assert.ok(fmts.has('person-deed') && fmts.has('person-who'), `Missing deed/who drill on ${pc.id}`);
    if (pc.visual?.src) {
      assert.ok(fmts.has('person-portrait'), `Missing person-portrait drill on ${pc.id} despite having visual`);
    }
  }

  for (const con of conceptsJson.concepts) {
    assert.doesNotMatch(JSON.stringify(con), /[—–]/, `Em-dash in ${con.id}`);
    if (con.visual?.src) assert.ok(fs.existsSync(path.join(ROOT, con.visual.src.replace(/^\.\//, ''))));
    for (const dr of con.drills) {
      if (dr.mapId) assert.ok(mapById.has(dr.mapId));
      if (dr.image) assert.ok(fs.existsSync(path.join(ROOT, dr.image.replace(/^\.\//, ''))));
      if (dr.revealImage) assert.ok(fs.existsSync(path.join(ROOT, dr.revealImage.replace(/^\.\//, ''))));
    }
  }

  const annJson = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.annotationsUrl.replace(/^\.\//, '')), 'utf8'));
  for (const ann of annJson.annotations) {
    assert.ok(conceptById.has(ann.conceptId));
    const blockText = cap1Text.blocks[ann.blockIndex]?.text || '';
    assert.ok(blockText.toLowerCase().includes(ann.anchor.toLowerCase()));
  }

  const cardsJson = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.cardsUrl.replace(/^\.\//, '')), 'utf8'));
  assert.ok(cardsJson.cards.length >= 5);
  for (const card of cardsJson.cards) {
    assert.equal(card.type, 'passage');
    assert.doesNotMatch(JSON.stringify(card), /[—–]|VERDADEIRO ou FALSO/i);
    const blockText = cap1Text.blocks[card.blockIndex]?.text || '';
    assert.ok(blockText.toLowerCase().includes(card.quote.toLowerCase()));
  }
});

test('Vocabulary: explicit saved words become cards, can be removed, and keep agent cards on merge', () => {
  const sync = new GistSync();
  const rec = sync.saveVocabWord('Estribo', { definition: 'Apoio para o pé', bookId: 'b1' });
  assert.equal(rec.id, 'vocab:estribo');
  assert.equal(rec.isCard, true);
  assert.equal(rec.source, 'explicit');
  sync.state.concepts['vocab:estribo'].cards = [{ type: 'qa', front: 'a', back: 'b' }];
  sync.saveVocabWord('estribo', { bookId: 'b2' });
  const again = sync.getConceptRecord('vocab:estribo');
  assert.deepEqual(again.books, ['b1', 'b2']);
  assert.equal(again.cards.length, 1);
  sync.removeVocabWord('estribo');
  assert.equal(sync.getConceptRecord('vocab:estribo').isCard, false);
});

test('Review deck renders cloze drill blank before reveal and filled answer after reveal', () => {
  const card = {
    id: 'concept:vocab:estribo',
    type: 'drill',
    bookTitle: 'Vocabulário',
    section: 'Vocabulário',
    conceptTitle: 'Estribo',
    drillCount: 3,
    drill: {
      format: 'cloze',
      prompt: 'O cavaleiro firmou o pé no ___ antes de galopar.',
      options: ['estribo', 'bússola', 'sextante', 'leme'],
      answer: 0,
      explain: 'Estribo é o suporte lateral da sela onde o cavaleiro apoia o pé.',
    },
  };
  const hidden = renderReviewDeck({ cards: [card], dueCards: [card], revealed: false, icon: () => '' });
  assert.ok(hidden.includes('cloze-blank'));
  assert.ok(!hidden.includes('cloze-filled'));
  const shown = renderReviewDeck({ cards: [card], dueCards: [card], revealed: true, picked: 0, icon: () => '' });
  assert.ok(shown.includes('cloze-filled'));
  assert.ok(shown.includes('suporte lateral'));
});

test('Editorial tables: cap-03 Tabela 1 is structured as a native table block', () => {
  const cap03 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/text/cap-03.json'), 'utf8'));
  const tbl = cap03.blocks.find(b => b.type === 'table');
  assert.ok(tbl, 'Expected a table block in cap-03');
  assert.equal(tbl.caption, 'Tabela 1');
  assert.deepEqual(tbl.headers, ['Mediocristão', 'Extremistão']);
  assert.ok(tbl.rows.length >= 15);
  assert.ok(tbl.note && tbl.note.includes('distribuição de probabilidade'));
});

test('Review deck renders delete button for removing unwanted cards', () => {
  const card = { id: 'concept:vocab:teste', conceptId: 'vocab:teste', type: 'qa', front: 'A', back: 'B', bookTitle: 'Vocabulário' };
  const html = renderReviewDeck({ cards: [card], dueCards: [card], revealed: false, icon: () => '<i></i>' });
  assert.ok(html.includes('data-act="review-delete"'));
  assert.ok(html.includes('data-concept-id="vocab:teste"'));
});

test('All library books: text files, wired annotations, block bounds, and unique concept IDs are valid', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const conceptsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/concepts.json'), 'utf8'));
  const ids = conceptsJson.concepts.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate concept IDs detected in data/concepts.json');
  const conceptMap = new Map(conceptsJson.concepts.map(c => [c.id, c]));

  for (const book of catalog.books) {
    assert.ok(book.id && book.title, 'Every book needs id and title');
    for (const ch of book.chapters || []) {
      if (!ch.textUrl) continue;
      const textPath = path.join(ROOT, ch.textUrl.replace(/^\.\//, ''));
      assert.ok(fs.existsSync(textPath), `Missing text file ${textPath}`);
      const textJson = JSON.parse(fs.readFileSync(textPath, 'utf8'));
      assert.ok(Array.isArray(textJson.blocks) && textJson.blocks.length > 0);
      if (ch.annotationsUrl) {
        const annPath = path.join(ROOT, ch.annotationsUrl.replace(/^\.\//, ''));
        assert.ok(fs.existsSync(annPath), `Missing annotations file ${annPath}`);
        const annJson = JSON.parse(fs.readFileSync(annPath, 'utf8'));
        for (const ann of annJson.annotations || []) {
          assert.ok(conceptMap.has(ann.conceptId), `Unknown conceptId ${ann.conceptId} in ${book.id}/${ch.code}`);
          assert.ok(ann.blockIndex >= 0 && ann.blockIndex < textJson.blocks.length, `Out-of-bounds blockIndex ${ann.blockIndex} in ${book.id}/${ch.code}`);
        }
      }
    }
  }
});

test('Concept Engine: multi-occurrence matching, word boundaries, book scoping, redirects, user terms, and table indexing', () => {
  const conceptsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/concepts.json'), 'utf8'));
  const conceptMap = new Map(conceptsJson.concepts.map(c => [c.id, c]));
  const cap01 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/text/cap-01.json'), 'utf8'));
  const ann01 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/annotations/cap-01.json'), 'utf8')).annotations;

  const userRecords = [
    { id: 'vocab:libano', title: 'Líbano', definition: 'País no Levante', category: 'vocabulario', status: 'learning', isCard: true },
    { id: 'custom:distorcao-retrospectiva', title: 'distorção retrospectiva', definition: 'Ilusão após o fato', category: 'conceito', status: 'learning', isCard: false },
  ];

  const idx = buildChapterConceptIndex({
    blocks: cap01.blocks,
    footnotes: cap01.footnotes,
    rawAnnotations: ann01,
    conceptMap,
    userRecords,
    bookId: 'cisne-negro',
    chapterCode: 'cap-01',
  });

  // Multi-occurrence matching for curated concepts in cisne-negro/cap-01
  const quantOccs = idx.byConcept.get('quant') || [];
  assert.ok(quantOccs.length >= 2, `Expected >=2 occurrences of quant, got ${quantOccs.length}`);
  const b70Quant = quantOccs.filter(o => o.blockIndex === 70);
  assert.ok(b70Quant.length >= 1, 'Expected quant in block 70');
  for (const o of b70Quant) {
    const matched = cap01.blocks[70].text.slice(o.startOffset, o.endOffset);
    assert.equal(o.surface, matched);
    assert.match(matched, /^quants?$/i, `quant matched substring "${matched}" instead of standalone word`);
  }
  assert.ok((idx.byConcept.get('monte-libano') || []).length >= 2);
  assert.ok((idx.byConcept.get('flaneur') || []).length >= 1);

  // Cross-book scoping blocks ivan-ilitch-only concepts from leaking into cisne-negro
  for (const forbidden of ['icone-ortodoxo', 'secretaria-escrivaninha', 'comunhao-ortodoxa', 'ilusao-movimento-trem', 'tribunal-da-consciencia']) {
    assert.equal((idx.byConcept.get(forbidden) || []).length, 0, `${forbidden} leaked into cisne-negro`);
  }

  // User vocab:* and multi-word custom:* highlight ALL occurrences across chapter
  assert.ok((idx.byConcept.get('vocab:libano') || []).length >= 2, 'Expected user vocab word to highlight multiple occurrences');
  assert.ok((idx.byConcept.get('custom:distorcao-retrospectiva') || []).length >= 1, 'Expected custom multi-word term to match');

  // Inside ivan-ilitch, scoped concepts DO match
  const ivanIdx = buildChapterConceptIndex({
    blocks: [{ type: 'paragraph', text: 'Ele olhou para o ícone, sentou-se à escrivaninha e lembrou do julgamento.' }],
    footnotes: [],
    rawAnnotations: [{ conceptId: 'tribunal-da-consciencia', blockIndex: 0, anchor: 'julgamento' }],
    conceptMap,
    userRecords: [],
    bookId: 'ivan-ilitch',
    chapterCode: 'cap-01',
  });
  assert.ok((ivanIdx.byConcept.get('icone-ortodoxo') || []).length >= 1);
  assert.ok((ivanIdx.byConcept.get('secretaria-escrivaninha') || []).length >= 1);
  assert.ok((ivanIdx.byConcept.get('tribunal-da-consciencia') || []).length >= 1);

  // Redirect IDs resolve transparently
  const lex = buildLexicon({ conceptMap, userRecords: [], bookId: 'ivan-ilitch' });
  assert.equal(lex.canonicalId('ceco-anatomia'), 'ceco-intestino');
  assert.ok(resolveTermInLexicon('quants', lex));

  // Table note indexing (cap-03 C. F. Gauss) and table cell indexing (cap-17 dobra platônica)
  const cap03 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/text/cap-03.json'), 'utf8'));
  const ann03 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/annotations/cap-03.json'), 'utf8')).annotations;
  const idx03 = buildChapterConceptIndex({ blocks: cap03.blocks, rawAnnotations: ann03, conceptMap, bookId: 'cisne-negro', chapterCode: 'cap-03' });
  assert.ok(idx03.byTableCell.has('56:note'), 'Expected table note at block 56 to be indexed');

  const cap17 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/text/cap-17.json'), 'utf8'));
  const ann17 = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/cisne-negro/annotations/cap-17.json'), 'utf8')).annotations;
  const idx17 = buildChapterConceptIndex({ blocks: cap17.blocks, rawAnnotations: ann17, conceptMap, bookId: 'cisne-negro', chapterCode: 'cap-17' });
  const cellHits = Array.from(idx17.byTableCell.entries()).filter(([k, occs]) => k.startsWith('45:') && occs.some(o => o.conceptId === 'dobra-platonica'));
  assert.ok(cellHits.length >= 1, 'Expected dobra-platonica inside cap-17 table row at block 45');
});

test('Reader: renderRichText nests .reader-term INSIDE <mark class="reader-hl"> without dropping concepts', () => {
  const raw = 'O conceito de Cisne Negro mudou tudo.';
  const html = renderRichText(raw, {
    occurrences: [{ occId: 'occ:1', id: 'auto:cisne-negro:0:14', conceptId: 'cisne-negro', startOffset: 14, endOffset: 25 }],
    highlights: [{ id: 'hl:1', quote: 'Cisne Negro mudou', startOffset: 14, endOffset: 31, isCard: false }],
    getConceptState: () => 'learning',
  });
  assert.match(html, /<mark class="reader-hl is-first is-mid-right" data-hl-id="hl:1"><span class="reader-term is-learning"[^>]*data-concept-id="cisne-negro"[^>]*data-occ-id="occ:1"[^>]*>Cisne Negro<\/span><\/mark><mark class="reader-hl is-mid-left is-last" data-hl-id="hl:1"> mudou<\/mark>/);
});

test('GistSync regressions: preserves vocab metadata, ignored state, seenIn, userNote merge, enrichmentUpdatedAt, and non-starving scheduleSync', () => {
  store.clear();
  const sync = new GistSync();
  sync.saveVocabWord('Estratagema', { definition: 'Artifício hábil', bookId: 'cisne-negro', chapterCode: 'cap-01', chapterNumber: 1 });
  sync.state.concepts['vocab:estratagema'].cards = [{ type: 'qa', front: 'Q', back: 'A' }];
  sync.saveConceptState('vocab:estratagema', { status: 'ignored', bookId: 'cisne-negro', chapterCode: 'cap-01', chapterNumber: 1, userNote: 'Nota local' });

  const localRec = sync.getConceptRecord('vocab:estratagema');
  assert.equal(localRec.status, 'ignored');
  assert.equal(localRec.definition, 'Artifício hábil');
  assert.equal(localRec.cards.length, 1);
  assert.equal(localRec.userNote, 'Nota local');
  assert.ok(localRec.seenIn?.['cisne-negro']?.chapters?.includes('cap-01'), 'Expected seenIn map entry for cisne-negro/cap-01');

  sync._mergeRemote({
    concepts: {
      'vocab:estratagema': {
        id: 'vocab:estratagema',
        status: 'known',
        updatedAt: '2020-01-01T00:00:00Z',
        userNote: 'Nota remota mais nova',
        userNoteUpdatedAt: '2099-01-01T00:00:00Z',
        seenIn: { 'ivan-ilitch': { chapters: ['cap-02'], firstChapter: 'cap-02', firstChapterNumber: 2, firstBlock: null } },
        enrichmentUpdatedAt: '2099-01-01T00:00:00Z',
        drills: [{ format: 'cloze', prompt: 'x', options: ['a', 'b'], answer: 0 }],
        conceptId: 'estratagema',
      },
    },
  });
  const merged = sync.getConceptRecord('vocab:estratagema');
  assert.equal(merged.status, 'ignored', 'Newer local status must win');
  assert.equal(merged.userNote, 'Nota remota mais nova', 'Independent userNoteUpdatedAt must win');
  assert.equal(merged.cards.length, 1, 'Existing cards must be preserved');
  assert.equal(merged.drills.length, 1, 'Newer enrichment drills must merge in');
  assert.equal(merged.conceptId, 'estratagema');
  assert.ok(
    merged.seenIn['cisne-negro']?.chapters?.includes('cap-01') && merged.seenIn['ivan-ilitch']?.chapters?.includes('cap-02'),
    'seenIn must union across devices'
  );

  // scheduleSync must not starve pushDueAt on repeated calls
  sync.config.token = 'tok';
  sync.config.gistId = 'gist';
  sync.scheduleSync(500);
  const firstDue = sync.pushDueAt;
  sync.scheduleSync(500);
  assert.equal(sync.pushDueAt, firstDue, 'Repeated scheduleSync calls must not push deadline forward indefinitely');
  clearTimeout(sync.pushTimer);
  sync.pushTimer = null;
});

test('Dictionary cleanWord trims trailing hyphens and Review cloze without options renders reveal fallback', () => {
  assert.equal(cleanWord('palavra-'), 'palavra');
  assert.equal(cleanWord('“auto-referência”,'), 'auto-referência');

  const card = {
    id: 'concept:vocab:sem-opcoes',
    conceptId: 'vocab:sem-opcoes',
    type: 'drill',
    bookTitle: 'Vocabulário',
    conceptTitle: 'Sem Opções',
    drill: {
      format: 'cloze',
      prompt: 'Texto com ___ lacuna.',
      options: [],
      explain: 'Explicação direta.',
    },
  };
  const html = renderReviewDeck({ cards: [card], dueCards: [card], revealed: false, icon: () => '' });
  assert.ok(html.includes('data-act="review-reveal"'), 'Expected reveal fallback when drill has no options');
});

test('GistSync: handles HTTP 403 secondary rate limit, fatal 403 permissions, passive coalescing, and push gap throttling', async () => {
  store.clear();
  const origFetch = globalThis.fetch;
  const sync = new GistSync();
  sync.config.token = 'tok-test';
  sync.config.gistId = 'gist-test';
  sync.config.gistFile = 'leitura-progress.json';

  const makeHeaders = obj => ({
    get(name) {
      const k = String(name || '').toLowerCase();
      return Object.prototype.hasOwnProperty.call(obj, k) ? String(obj[k]) : null;
    },
  });

  const clearTimers = () => {
    clearTimeout(sync.pushTimer);
    sync.pushTimer = null;
    clearTimeout(sync.retryTimer);
    sync.retryTimer = null;
  };

  try {
    // 1. Passive savePosition coalesces with delay >= 40s
    const beforePassive = Date.now();
    sync.savePosition('cisne-negro', { trackIndex: 0, chapterCode: 'cap-01', position: 42, duration: 600 });
    assert.ok(sync.pushDueAt - beforePassive >= 40_000, `Expected passive delay >= 40000ms, got ${sync.pushDueAt - beforePassive}`);
    clearTimers();

    // 2. MIN_PUSH_GAP_MS throttles immediate re-scheduling after a recent push
    sync.lastPushAt = Date.now();
    sync.pushDueAt = 0;
    sync.scheduleSync(500);
    assert.ok(sync.pushDueAt - sync.lastPushAt >= 15_000, `Expected push gap >= 15000ms, got ${sync.pushDueAt - sync.lastPushAt}`);
    clearTimers();

    // 3. HTTP 403 secondary rate limit sets non-fatal ratelimit cooldown
    let patchCalls = 0;
    globalThis.fetch = async (_url, opts = {}) => {
      if (opts.method === 'PATCH') {
        patchCalls += 1;
        return {
          ok: false,
          status: 403,
          headers: makeHeaders({ 'x-ratelimit-remaining': '4971', 'retry-after': '120' }),
          text: async () => JSON.stringify({ message: 'You have exceeded a secondary rate limit' }),
        };
      }
      return {
        ok: true,
        status: 304,
        headers: makeHeaders({ etag: '"e1"' }),
        text: async () => '',
      };
    };

    const okFirst = await sync.push();
    assert.equal(okFirst, false);
    assert.equal(sync.fatalError, false);
    assert.equal(sync.getStatus().status, 'ratelimit');
    assert.ok(sync.pushCooldownUntil > Date.now() + 60_000);
    assert.match(sync.lastError, /Limite temporário/);
    assert.equal(patchCalls, 1);

    // 4. Subsequent 304 pull during cooldown must NOT clear cooldown or trigger another PATCH
    const savedCooldown = sync.pushCooldownUntil;
    const syncWhileCooling = await sync.sync();
    assert.equal(syncWhileCooling, false);
    assert.equal(sync.pushCooldownUntil, savedCooldown);
    assert.equal(sync.getStatus().status, 'ratelimit');
    assert.equal(patchCalls, 1, 'Must not send PATCH while in secondary rate-limit cooldown');

    // 5. Explicit forcePush overrides cooldown and recovers cleanly
    globalThis.fetch = async (_url, opts = {}) => {
      if (opts.method === 'PATCH') {
        patchCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ etag: '"e2"' }),
          json: async () => ({}),
        };
      }
      return {
        ok: true,
        status: 304,
        headers: makeHeaders({ etag: '"e1"' }),
        text: async () => '',
      };
    };

    const recovered = await sync.sync({ forcePush: true });
    assert.equal(recovered, true);
    assert.equal(patchCalls, 2);
    assert.equal(sync.pushCooldownUntil, 0);
    assert.equal(sync.fatalError, false);
    assert.equal(sync.lastError, '');
    assert.equal(sync.getStatus().status, 'idle');

    // 6. Non-rate-limit HTTP 403 is classified as fatal permission error
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      headers: makeHeaders({ 'x-ratelimit-remaining': '4970' }),
      text: async () => JSON.stringify({ message: 'Resource not accessible by personal access token' }),
    });

    const okPerm = await sync.push({ force: true });
    assert.equal(okPerm, false);
    assert.equal(sync.fatalError, true);
    assert.equal(sync.getStatus().status, 'error');
    assert.match(sync.lastError, /permissão/i);
  } finally {
    clearTimers();
    globalThis.fetch = origFetch;
  }
});

test('Dictionary engine: lemmas, Wiktionary parser, circular refs, entity classification, context sentences, and lookupWord flows', async () => {
  const {
    generatePortugueseLemmas,
    parseWiktionaryPtExtract,
    detectCircularReference,
    cleanWikiExtract,
    isGoodIllustrationUrl,
    classifyEntity,
    extractContextSentence,
    lookupWord,
  } = await import('../js/dictionary.js');

  // 1. Lemmas
  const inexLemmas = generatePortugueseLemmas('inexoravelmente');
  assert.ok(inexLemmas.includes('inexorável'), `Expected inexorável in ${inexLemmas.join(',')}`);
  assert.ok(generatePortugueseLemmas('estribos').includes('estribo'));
  assert.ok(generatePortugueseLemmas('céticos').includes('cético'));
  assert.ok(generatePortugueseLemmas('epistemicamente').some(l => l === 'epistêmico' || l === 'epistemico'));

  // 2. Wiktionary PT parser skips syllables & newspaper quotes, extracts etymology/synonyms/redirect
  const wiktSample = `
= Português =

== Substantivo ==

da.da.ís.ta

artista pertencente à corrente do dadaísmo;
Pesquisadores do jornal falaram do tema hoje em uma nota longa. (notícia do jornal O Estado de S. Paulo de 03 de setembro de 2006)

=== Sinônimo ===
vanguardista, iconoclasta

=== Tradução ===
dadaist

== Etimologia ==
Do francês dadaïste (fr).
`;
  const parsed = parseWiktionaryPtExtract(wiktSample, 'dadaísta');
  assert.equal(parsed.syllables, 'da·da·ís·ta');
  assert.equal(parsed.senses.length, 1);
  assert.match(parsed.senses[0].def, /Artista pertencente/);
  assert.deepEqual(parsed.synonyms, ['vanguardista', 'iconoclasta']);
  assert.match(parsed.etymology, /Do francês dadaïste/);
  assert.equal(detectCircularReference(parsed.senses, 'dadaísta'), 'dadaísmo');

  const parsedRedir = parseWiktionaryPtExtract('= Português =\n== Adjetivo ==\npla.tô.ni.co\nvide platónico', 'platônico');
  assert.equal(parsedRedir.redirectTarget, 'platónico');

  // 3. Extract cleaning, illustration filter & entity classification
  assert.doesNotMatch(cleanWikiExtract('Amioun (em árabe: أميون, transl. Amyūn) é uma cidade do Líbano.'), /أميون|transl/);
  assert.equal(isGoodIllustrationUrl('https://upload.wikimedia.org/commons/Flag_of_Lebanon.svg'), false);
  assert.equal(isGoodIllustrationUrl('https://upload.wikimedia.org/commons/Beirut_skyline.jpg', { allowPlacePhotos: true }), true);

  const placeEnt = classifyEntity({
    title: 'Beirute',
    description: 'capital e maior cidade do Líbano',
    wdClaims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q1549591' } } } }], P625: [{ mainsnak: { datavalue: { value: { latitude: 33.8869, longitude: 35.5131 } } } }] },
  });
  assert.equal(placeEnt.kind, 'lugar');
  assert.equal(placeEnt.geo.lat, 33.8869);
  assert.equal(placeEnt.geo.zoom, 6);

  const personEnt = classifyEntity({
    title: 'Umberto Eco',
    description: 'filósofo e escritor italiano',
    isProper: true,
    wdClaims: {
      P31: [{ mainsnak: { datavalue: { value: { id: 'Q5' } } } }],
      P569: [{ mainsnak: { datavalue: { value: { time: '+1932-01-05T00:00:00Z' } } } }],
      P570: [{ mainsnak: { datavalue: { value: { time: '+2016-02-19T00:00:00Z' } } } }],
    },
  });
  assert.equal(personEnt.kind, 'pessoa');
  assert.match(personEnt.personMeta, /1932 a 2016/);

  // 4. Context sentence extraction preserves abbreviations
  const sent = extractContextSentence('Dr. João visitou Beirute ontem. Depois seguiu viagem.', 'Beirute');
  assert.equal(sent, 'Dr. João visitou Beirute ontem.');

  // 5. Offline book glossary hit returns immediately without fetch
  const glHit = await lookupWord('Amioun', {
    surface: 'Amioun',
    isCapitalized: true,
    bookGlossary: { entries: [{ title: 'Amioun', category: 'lugar', definition: 'Cidade no Líbano.', geo: { lat: 34.2994, lon: 35.8097, zoom: 8 } }] },
  });
  assert.equal(glHit.source, 'Glossário do livro');
  assert.equal(glHit.kind, 'lugar');
  assert.equal(glHit.geo.lat, 34.2994);

  // 6. Mocked network lookupWord flows: circular dadaísta, Beirute via Wikidata P625, Umberto Eco proper phrase, calma image guard
  store.clear();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      const u = decodeURIComponent(String(url));
      const okJson = obj => ({ ok: true, status: 200, json: async () => obj });
      if (u.includes('pt.wiktionary.org') && u.includes('titles=dadaísta')) {
        return okJson({ query: { pages: { 1: { title: 'dadaísta', extract: wiktSample } } } });
      }
      if (u.includes('pt.wikipedia.org') && u.includes('titles=dadaísmo')) {
        return okJson({ query: { pages: { 2: { title: 'Dadaísmo', description: 'movimento artístico do século XX', extract: 'O dadaísmo foi uma vanguarda europeia de 1916 que rejeitava a lógica tradicional.', thumbnail: { source: 'https://upload.wikimedia.org/commons/Dada_poster.jpg' }, pageprops: { wikibase_item: 'Q6034' } } } } });
      }
      if (u.includes('pt.wikipedia.org') && u.includes('titles=Beirute')) {
        return okJson({ query: { pages: { 3: { title: 'Beirute', description: 'capital e maior cidade do Líbano', extract: 'Beirute é a capital e maior cidade do Líbano.', thumbnail: { source: 'https://upload.wikimedia.org/commons/Beirut.jpg' }, pageprops: { wikibase_item: 'Q3820' } } } } });
      }
      if (u.includes('www.wikidata.org') && u.includes('ids=Q3820')) {
        return okJson({ entities: { Q3820: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q1549591' } } } }], P625: [{ mainsnak: { datavalue: { value: { latitude: 33.8869, longitude: 35.5131 } } } }] } } } });
      }
      if (u.includes('pt.wikipedia.org') && u.includes('titles=Umberto Eco')) {
        return okJson({ query: { pages: { 4: { title: 'Umberto Eco', description: 'filósofo e escritor italiano', extract: 'Umberto Eco foi um escritor, filósofo e semiólogo italiano.', thumbnail: { source: 'https://upload.wikimedia.org/commons/Umberto_Eco.jpg' }, pageprops: { wikibase_item: 'Q12807' } } } } });
      }
      if (u.includes('www.wikidata.org') && u.includes('ids=Q12807')) {
        return okJson({ entities: { Q12807: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q5' } } } }], P569: [{ mainsnak: { datavalue: { value: { time: '+1932-01-05T00:00:00Z' } } } }], P570: [{ mainsnak: { datavalue: { value: { time: '+2016-02-19T00:00:00Z' } } } }] } } } });
      }
      if (u.includes('pt.wiktionary.org') && u.includes('titles=estribo')) {
        return okJson({ query: { pages: { 5: { title: 'estribo', extract: '= Português =\n== Substantivo ==\nes.tri.bo\nPeça metálica da sela onde a pessoa põe o pé.' } } } });
      }
      if (u.includes('pt.wikipedia.org') && u.includes('titles=estribo')) {
        return okJson({ query: { pages: { 6: { title: 'Estribo', description: 'componente de montaria', extract: 'Um estribo segura o pé do cavaleiro.', thumbnail: { source: 'https://upload.wikimedia.org/commons/Stirrup.jpg' }, pageprops: { wikibase_item: 'Q191657' } } } } });
      }
      if (u.includes('pt.wiktionary.org') && u.includes('titles=calma')) {
        return okJson({ query: { pages: { 7: { title: 'calma', extract: '= Português =\n== Substantivo ==\ncal.ma\nAusência de agitação ou vento.' } } } });
      }
      if (u.includes('pt.wikipedia.org') && u.includes('titles=calma')) {
        return okJson({ query: { pages: { 8: { title: 'Paciência', description: 'virtude humana', extract: 'Paciência é...', thumbnail: { source: 'https://upload.wikimedia.org/commons/Patience.jpg' } } } } });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const resDada = await lookupWord('dadaísta');
    assert.equal(resDada.rootConcept.title, 'Dadaísmo');
    assert.match(resDada.rootConcept.summary, /vanguarda europeia/);
    assert.ok(resDada.visual?.src?.includes('Dada_poster.jpg'));

    const resBeirute = await lookupWord('Beirute', { surface: 'Beirute', isCapitalized: true, isSentenceStart: false });
    assert.equal(resBeirute.kind, 'lugar');
    assert.equal(resBeirute.geo.lat, 33.8869);
    assert.ok(resBeirute.visual?.src?.includes('Beirut.jpg'));

    const resEco = await lookupWord('Eco', { surface: 'Eco', properPhrase: 'Umberto Eco', isCapitalized: true });
    assert.equal(resEco.kind, 'pessoa');
    assert.equal(resEco.alternateWord, 'eco');
    assert.match(resEco.personMeta, /1932 a 2016/);
    assert.equal(resEco.visual.kind, 'portrait');

    const resEstribo = await lookupWord('estribo');
    assert.ok(resEstribo.visual?.src?.includes('Stirrup.jpg'));

    const resCalma = await lookupWord('calma');
    assert.equal(resCalma.visual, null, 'Unrelated Wikipedia redirect calma -> Paciência must be rejected');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Live map renderer, GistSync rich vocab metadata, new review recall cards, and per-book glossaries are valid', async () => {
  const { latLonToTile, buildTileUrl, renderLiveMapHTML } = await import('../js/live-map.js');

  const t = latLonToTile(33.8869, 35.5131, 6);
  assert.ok(t.x > 37 && t.x < 39);
  assert.ok(t.y > 24 && t.y < 27);

  // Esri ArcGIS axis order sanity: all modes strictly use z/y/x
  assert.match(buildTileUrl(38, 25, 6, { mode: 'labeled', theme: 'amoled' }), /Canvas\/World_Dark_Gray_Base\/MapServer\/tile\/6\/25\/38$/);
  assert.match(buildTileUrl(38, 25, 6, { mode: 'labeled', theme: 'amoled', layer: 'ref' }), /Canvas\/World_Dark_Gray_Reference\/MapServer\/tile\/6\/25\/38$/);
  assert.match(buildTileUrl(38, 25, 6, { mode: 'labeled', theme: 'paper' }), /World_Topo_Map\/MapServer\/tile\/6\/25\/38$/);
  assert.match(buildTileUrl(38, 25, 6, { mode: 'unlabeled' }), /World_Physical_Map\/MapServer\/tile\/6\/25\/38$/);

  const mapHtml = renderLiveMapHTML({ lat: 33.8869, lon: 35.5131, zoom: 6, mode: 'labeled', interactive: true, region: 'Líbano' });
  assert.match(mapHtml, /live-map-canvas/);
  assert.match(mapHtml, /pop-map-zoom/);
  assert.equal((mapHtml.match(/live-map-cell/g) || []).length, 9);

  // GistSync rich metadata persist & merge
  store.clear();
  const sync = new GistSync();
  sync.saveVocabWord('Beirute', {
    definition: 'Capital do Líbano.',
    category: 'lugar',
    geo: { lat: 33.8869, lon: 35.5131, zoom: 6, region: 'Líbano' },
    contextSentence: 'Cresci em Beirute antes da guerra.',
    etymology: 'Do fenício Berot.',
    synonyms: ['capital'],
    visual: { src: 'https://upload.wikimedia.org/commons/Beirut.jpg', caption: 'Beirute', credit: 'Wikimedia', kind: 'photo' },
    bookId: 'cisne-negro',
  });
  sync._mergeRemote({
    concepts: {
      'vocab:beirute': {
        id: 'vocab:beirute',
        status: 'learning',
        updatedAt: '2099-01-01T00:00:00Z',
        source: 'explicit',
        synonyms: ['metrópole'],
      },
    },
  });
  const saved = sync.getConceptRecord('vocab:beirute');
  assert.equal(saved.category, 'lugar');
  assert.equal(saved.geo.lat, 33.8869);
  assert.equal(saved.contextSentence, 'Cresci em Beirute antes da guerra.');
  assert.ok(saved.synonyms.includes('capital') && saved.synonyms.includes('metrópole'));

  // Review deck renders live-map-recall (unlabeled before reveal, name after), visual-recall, and contextual cloze
  const mapCard = {
    id: 'concept:vocab:beirute',
    type: 'drill',
    bookTitle: 'Cisne Negro',
    conceptTitle: 'Beirute',
    drill: { format: 'live-map-recall', geo: { lat: 33.8869, lon: 35.5131, zoom: 6, region: 'Líbano' }, answerText: 'Beirute', explain: 'Capital do Líbano.' },
  };
  const mapHidden = renderReviewDeck({ cards: [mapCard], dueCards: [mapCard], revealed: false, icon: () => '' });
  assert.match(mapHidden, /World_Physical_Map/);
  assert.doesNotMatch(mapHidden, /rc-answer-reveal/);
  const mapShown = renderReviewDeck({ cards: [mapCard], dueCards: [mapCard], revealed: true, icon: () => '' });
  assert.match(mapShown, /rc-answer-reveal/);
  assert.match(mapShown, /Capital do Líbano/);

  const visCard = {
    id: 'concept:vocab:estribo',
    type: 'drill',
    bookTitle: 'Vocabulário',
    conceptTitle: 'Estribo',
    drill: { format: 'visual-recall', image: 'https://upload.wikimedia.org/commons/Stirrup.jpg', imageKind: 'photo', answerText: 'Estribo', explain: 'Suporte do pé na sela.' },
  };
  assert.match(renderReviewDeck({ cards: [visCard], dueCards: [visCard], revealed: true, icon: () => '' }), /Suporte do pé/);

  const clozeCard = {
    id: 'concept:vocab:dadaista',
    type: 'drill',
    bookTitle: 'Cisne Negro',
    conceptTitle: 'Dadaísta',
    drill: { format: 'cloze', prompt: 'Um artista ___ rejeita a lógica.', answerText: 'dadaísta', options: [], explain: 'Relativo ao dadaísmo.', etymology: 'Do francês dadaïste.', synonyms: ['vanguardista'] },
  };
  const clozeShown = renderReviewDeck({ cards: [clozeCard], dueCards: [clozeCard], revealed: true, icon: () => '' });
  assert.match(clozeShown, /rc-etym/);
  assert.match(clozeShown, /vanguardista/);

  // Validate both per-book glossary JSON files
  for (const bid of ['cisne-negro', 'ivan-ilitch']) {
    const raw = fs.readFileSync(path.join(ROOT, `chapters/${bid}/glossary.json`), 'utf8');
    assert.doesNotMatch(raw, /[—–]/, `Forbidden dash in ${bid}/glossary.json`);
    const g = JSON.parse(raw);
    assert.equal(g.bookId, bid);
    assert.ok(Array.isArray(g.entries) && g.entries.length >= 15);
    for (const ent of g.entries) {
      assert.ok(ent.title && ent.category && ent.definition);
      if (ent.geo) {
        assert.ok(ent.geo.lat >= -85 && ent.geo.lat <= 85);
        assert.ok(ent.geo.lon >= -180 && ent.geo.lon <= 180);
      }
    }
  }
});

test('AudioSync: binary search, commentary state, usability threshold, and block timestamps', async () => {
  const { isSyncUsable, findActiveSyncSegment, findBlockTimestamp } = await import('../js/audio-sync.js');
  const sync = {
    version: 1,
    duration: 120,
    segments: [
      { start: 0, end: 18, blockIndex: 0, kind: 'text', score: 0.62 },
      { start: 19, end: 36, blockIndex: 1, kind: 'text', score: 0.58 },
      { start: 37, end: 52, blockIndex: 1, kind: 'commentary', score: 0.12 },
      { start: 53, end: 78, blockIndex: 2, kind: 'text', score: 0.71 },
      { start: 79, end: 110, blockIndex: 3, kind: 'text', score: 0.65 },
    ],
    blockStart: { '0': 0, '1': 19, '2': 53, '3': 79 },
    stats: { confidence: 0.61, coverage: 0.8 },
  };
  assert.equal(isSyncUsable(sync), true);
  assert.equal(isSyncUsable({ ...sync, stats: { confidence: 0.15 } }), false);
  assert.equal(findActiveSyncSegment(sync, 10).blockIndex, 0);
  assert.equal(findActiveSyncSegment(sync, 44).kind, 'commentary');
  assert.equal(findActiveSyncSegment(sync, 44).blockIndex, 1);
  // Gap <= 3.5s keeps previous segment
  assert.equal(findActiveSyncSegment(sync, 18.5).blockIndex, 0);
  assert.deepEqual(findBlockTimestamp(sync, 2), { time: 53, blockIndex: 2, exact: true });
  assert.deepEqual(findBlockTimestamp(sync, 5, { maxDistance: 2 }), { time: 79, blockIndex: 3, exact: false });
  assert.equal(findBlockTimestamp(sync, 10, { maxDistance: 2 }), null);
});

test('AudioSync: word-level and sentence-level lookups, pause-hold window, and offset jump fallback', async () => {
  const {
    hasWordSync,
    findActiveSyncSentence,
    findActiveSyncWord,
    findOffsetTimestamp,
  } = await import('../js/audio-sync.js');
  const legacy = {
    blockStart: { '0': 0, '1': 12 },
    segments: [
      { start: 0, end: 11, blockIndex: 0, kind: 'text', score: 1.0 },
      { start: 12, end: 24, blockIndex: 1, kind: 'text', score: 1.0 },
    ],
    stats: { confidence: 1.0, coverage: 1.0 },
  };
  assert.equal(hasWordSync(legacy), false);
  assert.deepEqual(findOffsetTimestamp(legacy, 1, 25), { time: 12, blockIndex: 1, exact: true });

  const syncV3 = {
    schemaVersion: 3,
    blockStart: { '0': 0.0, '1': 3.0 },
    sentences: [
      [0, 0, 12, 0.0, 1.4],
      [0, 13, 25, 1.8, 2.8],
      [1, 0, 10, 3.0, 4.2],
    ],
    words: [
      [0, 0, 5, 0.0, 0.5],
      [0, 6, 11, 0.6, 1.3],
      [0, 13, 18, 1.8, 2.2],
      [0, 19, 24, 2.3, 2.8],
      [1, 0, 9, 3.0, 4.2],
    ],
  };
  assert.equal(hasWordSync(syncV3), true);
  assert.equal(findActiveSyncWord(syncV3, 0.7).startOffset, 6);
  // Pause hold <= 0.35s keeps previous word
  assert.equal(findActiveSyncWord(syncV3, 1.55).startOffset, 6);
  assert.equal(findActiveSyncWord(syncV3, 1.75), null);
  assert.equal(findActiveSyncSentence(syncV3, 1.0).endOffset, 12);
  // Sentence pause hold <= 1.2s keeps previous sentence
  assert.equal(findActiveSyncSentence(syncV3, 1.6).endOffset, 12);
  assert.deepEqual(findOffsetTimestamp(syncV3, 0, 15), { time: 1.8, blockIndex: 0, exact: true, wordLevel: true });
  assert.deepEqual(findOffsetTimestamp(syncV3, 0, 200), { time: 2.3, blockIndex: 0, exact: true, wordLevel: true });
});

test('AudioStudio: catalog propagates syncUrl and show.json specs remain clean without dashes', () => {
  const mapped = catalogToFolioBooks({
    books: [{
      id: 'b1',
      title: 'Livro',
      chapters: [{
        number: 1,
        code: 'cap-01',
        title: 'Um',
        status: 'ready',
        duration: 120,
        audioUrl: './audio/b1/cap-01.m4a',
        textUrl: './chapters/b1/text/cap-01.json',
        syncUrl: './chapters/b1/sync/cap-01.json',
      }],
    }],
  });
  assert.equal(mapped[0].tracks[0].syncUrl, './chapters/b1/sync/cap-01.json');

  for (const bid of ['cisne-negro', 'ivan-ilitch']) {
    const raw = fs.readFileSync(path.join(ROOT, `chapters/${bid}/show.json`), 'utf8');
    assert.doesNotMatch(raw, /[—–]/, `Forbidden dash in ${bid}/show.json`);
    const spec = JSON.parse(raw);
    assert.ok(spec.title && spec.speaker_summary && spec.sound_summary && Array.isArray(spec.preview_spec));
  }
});

test('AudioSync: generated chapter sync files keep monotonic timestamps and valid blockIndex bounds', () => {
  const lib = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  for (const [bid, code] of [['ivan-ilitch', 'cap-01'], ['cisne-negro', 'cap-01']]) {
    const syncPath = path.join(ROOT, `chapters/${bid}/sync/${code}.json`);
    if (!fs.existsSync(syncPath)) continue;
    const ch = lib.books.find(b => b.id === bid)?.chapters.find(c => c.code === code);
    assert.equal(ch?.syncUrl, `./chapters/${bid}/sync/${code}.json`, `Missing syncUrl in library.json for ${bid}/${code}`);
    const raw = fs.readFileSync(syncPath, 'utf8');
    assert.doesNotMatch(raw, /[—–]/, `Forbidden dash in ${bid}/sync/${code}.json`);
    const sync = JSON.parse(raw);
    const text = JSON.parse(fs.readFileSync(path.join(ROOT, `chapters/${bid}/text/${code}.json`), 'utf8'));
    const maxIdx = (text.blocks?.length || 1) - 1;
    assert.ok(Array.isArray(sync.segments) && sync.segments.length > 0);
    let prevStart = -1;
    for (const seg of sync.segments) {
      assert.ok(seg.start >= prevStart, `Non-monotonic start in ${bid}/${code}`);
      assert.ok(seg.end >= seg.start, `Invalid end < start in ${bid}/${code}`);
      assert.ok(seg.blockIndex >= 0 && seg.blockIndex <= maxIdx, `Out-of-bounds blockIndex ${seg.blockIndex} in ${bid}/${code}`);
      assert.ok(seg.kind === 'text' || seg.kind === 'commentary');
      prevStart = seg.start;
    }
    for (const [k, v] of Object.entries(sync.blockStart || {})) {
      const bi = Number(k);
      assert.ok(bi >= 0 && bi <= maxIdx, `Out-of-bounds blockStart key ${k} in ${bid}/${code}`);
      assert.ok(Number.isFinite(Number(v)) && Number(v) >= 0);
    }
  }
});

test('Workspace rules: AGENTS.md, PROMPT-PC-LOCAL.md, and Audio Studio SKILL.md are valid, clean, and within size cap', () => {
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u;
  const targets = [
    'AGENTS.md',
    'docs/PROMPT-PC-LOCAL.md',
    '.agents/skills/leitura-audio-studio/SKILL.md',
  ];
  for (const rel of targets) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing ${rel}`);
    const raw = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(raw, /[—–]/, `Forbidden dash in ${rel}`);
    assert.doesNotMatch(raw, emojiRe, `Forbidden emoji in ${rel}`);
    if (rel === 'AGENTS.md') {
      assert.ok(Buffer.byteLength(raw, 'utf8') < 24000, 'AGENTS.md exceeds 24 KB Antigravity limit');
    }
  }
});

test('Multilingual dictionary & concept helpers: language normalization, English lemmas, translation cache, and bilingual lookup', async () => {
  const { normalizeLang, isForeignLang, generateEnglishLemmas, translateText, lookupWord } = await import('../js/dictionary.js');
  const { singularCandidatesEn, expandPortugueseForms } = await import('../js/concept-engine.js');

  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang('pt-BR'), 'pt');
  assert.equal(normalizeLang('fr_FR'), 'fr');
  assert.equal(isForeignLang('en'), true);
  assert.equal(isForeignLang('en-US'), true);
  assert.equal(isForeignLang('pt-BR'), false);
  assert.equal(isForeignLang(''), false);

  const enLemmas = generateEnglishLemmas('trading');
  assert.ok(enLemmas.includes('trade') || enLemmas.includes('trading'));
  assert.ok(generateEnglishLemmas('losses').includes('loss'));
  assert.ok(generateEnglishLemmas('commodities').includes('commodity'));
  assert.ok(generateEnglishLemmas('stopped').includes('stop'));

  assert.ok(singularCandidatesEn('commodities').has('commodity'));
  assert.ok(singularCandidatesEn('losses').has('loss'));
  assert.ok(expandPortugueseForms('commodity', 'plural').includes('commodities'));

  // Mocked translateText with primary Google GTX + cache hit + MyMemory fallback
  store.clear();
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  try {
    globalThis.fetch = async url => {
      fetchCount += 1;
      const u = String(url);
      if (u.includes('translate.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [[['Nunca personalize uma perda.', 'Never personalize a loss.']], [['verbo', ['individualizar']]], 'en'],
        };
      }
      if (u.includes('api.mymemory.translated.net')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ responseData: { translatedText: 'risco criado' } }),
        };
      }
      if (u.includes('api.dictionaryapi.dev/api/v2/entries/en/hubris')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{
            word: 'hubris',
            phonetic: '/ˈhjuːbrɪs/',
            phonetics: [{ text: '/ˈhjuːbrɪs/', audio: 'https://api.dictionaryapi.dev/media/hubris.mp3' }],
            meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'Excessive pride or self-confidence.', example: 'His hubris led to ruin.' }], synonyms: ['arrogance'] }],
          }],
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const tr1 = await translateText('Never personalize a loss.', { from: 'en', to: 'pt' });
    assert.equal(tr1.text, 'Nunca personalize uma perda.');
    assert.equal(tr1.source, 'Google Tradutor');
    assert.equal(fetchCount, 1);

    const tr2 = await translateText('Never personalize a loss.', { from: 'en', to: 'pt' });
    assert.equal(tr2.text, tr1.text);
    assert.equal(fetchCount, 1, 'Expected translation cache hit');

    // Bilingual English lookup with Free Dictionary API + translation
    const enRes = await lookupWord('hubris', { lang: 'en', surface: 'hubris' });
    assert.equal(enRes.phonetic, '/ˈhjuːbrɪs/');
    assert.equal(enRes.audioUrl, 'https://api.dictionaryapi.dev/media/hubris.mp3');
    assert.ok(enRes.translation && enRes.translation.length > 0);
    assert.ok(enRes.senses.length >= 1);

    // Offline book glossary hit in English book
    const glRes = await lookupWord('bean-oil', {
      lang: 'en',
      surface: 'bean-oil',
      bookGlossary: { entries: [{ title: 'bean-oil', category: 'vocabulario', definition: 'Óleo de soja: commodity agrícola.' }] },
    });
    assert.equal(glRes.source, 'Glossário do livro');
    assert.match(glRes.senses[0].def, /Óleo de soja/);

    // Fallback to MyMemory when Google GTX fails
    store.clear();
    globalThis.fetch = async url => {
      if (String(url).includes('translate.googleapis.com')) throw new Error('CORS blocked');
      return { ok: true, status: 200, json: async () => ({ responseData: { translatedText: 'risco criado' } }) };
    };
    const fb = await translateText('created risk', { from: 'en', to: 'pt' });
    assert.equal(fb.text, 'risco criado');
    assert.equal(fb.source, 'MyMemory');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Catalog losing-a-million: 17 EN chapters, 84 footnotes, embedded fig-09-01, glossary, mind maps, and clean annotations/cards', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const conceptsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/concepts.json'), 'utf8'));
  const book = catalog.books.find(b => b.id === 'losing-a-million');
  assert.ok(book, 'Expected losing-a-million in data/library.json');
  assert.equal(book.language, 'en');
  assert.equal(book.chapters.length, 17);
  assert.ok(fs.existsSync(path.join(ROOT, book.cover.replace(/^\.\//, ''))));
  assert.ok(conceptsJson.maps['eua-midwest'], 'Expected eua-midwest map in data/concepts.json');

  const glossaryRaw = fs.readFileSync(path.join(ROOT, book.glossaryUrl.replace(/^\.\//, '')), 'utf8');
  assert.doesNotMatch(glossaryRaw, /[—–]/);
  const glossary = JSON.parse(glossaryRaw);
  assert.equal(glossary.entries.length, 55);

  const conceptById = new Map(conceptsJson.concepts.map(c => [c.id, c]));
  let totalFootnotes = 0;
  let mindMapCount = 0;
  let figureFound = false;

  for (const ch of book.chapters) {
    const td = JSON.parse(fs.readFileSync(path.join(ROOT, ch.textUrl.replace(/^\.\//, '')), 'utf8'));
    totalFootnotes += (td.footnotes || []).length;
    for (const b of td.blocks || []) {
      if (b.type === 'figure') {
        assert.ok(fs.existsSync(path.join(ROOT, b.src.replace(/^\.\//, ''))));
        if (ch.code === 'cap-09' && b.src.includes('fig-09-01.webp')) figureFound = true;
      }
    }
    if (ch.visualSummary?.length) {
      mindMapCount += ch.visualSummary.length;
      for (const vs of ch.visualSummary) {
        assert.ok(fs.existsSync(path.join(ROOT, vs.src.replace(/^\.\//, ''))), `Missing mind map ${vs.src}`);
      }
    }
    const ad = JSON.parse(fs.readFileSync(path.join(ROOT, ch.annotationsUrl.replace(/^\.\//, '')), 'utf8'));
    for (const a of ad.annotations || []) {
      assert.ok(conceptById.has(a.conceptId), `Missing concept ${a.conceptId}`);
      const blk = td.blocks[a.blockIndex];
      const hay = blk.text || (blk.items || []).map(it => (typeof it === 'string' ? it : it.text || '')).join(' ');
      assert.ok(hay.includes(a.anchor), `Missing anchor "${a.anchor}" in ${ch.code} block ${a.blockIndex}`);
    }
    const cd = JSON.parse(fs.readFileSync(path.join(ROOT, ch.cardsUrl.replace(/^\.\//, '')), 'utf8'));
    for (const card of cd.cards || []) {
      assert.equal(card.type, 'passage');
      const blk = td.blocks[card.blockIndex];
      const hay = blk.text || (blk.items || []).map(it => (typeof it === 'string' ? it : it.text || '')).join(' ');
      assert.ok(hay.includes(card.quote), `Missing quote in ${ch.code} block ${card.blockIndex}`);
    }
  }
  assert.equal(totalFootnotes, 84);
  assert.equal(figureFound, true, 'Expected fig-09-01.webp embedded in cap-09');
  assert.equal(mindMapCount, 10, 'Expected 10 square mind maps for losing-a-million');
});

test('losing-a-million all 17 chapters: Higgs TTS 3 audio registered, schemaVersion 3 word/sentence sync valid, dash-free screenplays', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const book = catalog.books.find(b => b.id === 'losing-a-million');
  assert.ok(book, 'Expected losing-a-million in data/library.json');
  assert.equal(book.chapters.length, 17, 'Expected all 17 chapters in losing-a-million');

  const skipTypes = new Set(['figure', 'table', 'divider', 'synopsis']);
  for (const ch of book.chapters) {
    const code = ch.code;
    assert.equal(ch.status, 'ready', `${code}: expected status ready`);
    assert.equal(ch.audioUrl, `./audio/losing-a-million/${code}.m4a`, `${code}: bad audioUrl`);
    assert.equal(ch.syncUrl, `./chapters/losing-a-million/sync/${code}.json`, `${code}: bad syncUrl`);
    assert.ok(ch.duration > 10, `${code}: expected duration > 10, got ${ch.duration}`);
    const m4aPath = path.join(ROOT, `audio/losing-a-million/${code}.m4a`);
    assert.ok(fs.existsSync(m4aPath) && fs.statSync(m4aPath).size > 50000, `${code}: missing or tiny m4a`);

    const td = JSON.parse(fs.readFileSync(path.join(ROOT, ch.textUrl.replace(/^\.\//, '')), 'utf8'));
    const sync = JSON.parse(fs.readFileSync(path.join(ROOT, ch.syncUrl.replace(/^\.\//, '')), 'utf8'));
    assert.equal(sync.schemaVersion, 3, `${code}: expected schemaVersion 3`);
    assert.equal(sync.stats.coverage, 1.0, `${code}: expected coverage 1.0`);
    assert.equal(sync.stats.confidence, 1.0, `${code}: expected confidence 1.0`);
    assert.equal(sync.stats.wordCoverage, 1.0, `${code}: expected wordCoverage 1.0`);

    const spokenBlocks = td.blocks.filter(b => !skipTypes.has(b.type) && String(b.text || '').trim().length > 0);
    assert.equal(Object.keys(sync.blockStart).length, spokenBlocks.length, `${code}: blockStart count mismatch`);
    assert.ok(Array.isArray(sync.words) && sync.words.length > 0, `${code}: empty words`);
    assert.ok(Array.isArray(sync.sentences) && sync.sentences.length > 0, `${code}: empty sentences`);

    let prevEnd = -1;
    for (const [bi, s, e, ws, we] of sync.words) {
      assert.ok(bi >= 0 && bi < td.blocks.length, `${code}: bad word blockIndex ${bi}`);
      const txt = td.blocks[bi].text || '';
      assert.ok(s >= 0 && e > s && e <= txt.length, `${code}: invalid UTF-16 offset ${s}:${e} in block ${bi}`);
      assert.ok(ws >= prevEnd - 1e-6 && we >= ws, `${code}: non-monotonic word ts ${ws}..${we} after ${prevEnd}`);
      prevEnd = we;
    }
    let prevSentEnd = -1;
    for (const [bi, s, e, ws, we] of sync.sentences) {
      assert.ok(bi >= 0 && bi < td.blocks.length, `${code}: bad sentence blockIndex ${bi}`);
      const txt = td.blocks[bi].text || '';
      assert.ok(s >= 0 && e > s && e <= txt.length, `${code}: invalid sentence offset ${s}:${e} in block ${bi}`);
      assert.ok(ws >= prevSentEnd - 1e-6 && we >= ws, `${code}: non-monotonic sentence ts ${ws}..${we} after ${prevSentEnd}`);
      prevSentEnd = we;
    }

    const spPath = path.join(ROOT, `chapters/losing-a-million/audio-script/${code}.screenplay.json`);
    assert.ok(fs.existsSync(spPath), `${code}: missing screenplay`);
    const spRaw = fs.readFileSync(spPath, 'utf8');
    assert.equal(/[\u2014\u2013]/.test(spRaw), false, `${code}: screenplay must not contain em/en dashes`);
  }
});

test('NeuralTTS: voice selection, abbreviation-safe chunking, chapter speech queue, and synced prefs', async () => {
  const { pickEngineAndVoice, splitIntoChunks, buildChapterSpeechQueue, DEFAULT_VOICES } = await import('../js/neural-tts.js');
  const { SYNCED_PREF_KEYS } = await import('../js/gist-sync.js');

  assert.deepEqual(
    pickEngineAndVoice('en-US', {}),
    { engine: 'piper', voiceId: DEFAULT_VOICES.en, langCode: 'en', label: 'Lessac (EUA)' }
  );
  assert.deepEqual(
    pickEngineAndVoice('en-US', { ttsVoiceEn: 'af_heart' }),
    { engine: 'kokoro', voiceId: 'af_heart', langCode: 'en', label: 'Heart · Estúdio' }
  );
  assert.deepEqual(
    pickEngineAndVoice('pt-BR', {}),
    { engine: 'piper', voiceId: DEFAULT_VOICES.pt, langCode: 'pt', label: 'Faber (PT-BR)' }
  );
  assert.equal(pickEngineAndVoice('en-GB', { ttsVoiceEn: 'en_GB-alan-medium' }).voiceId, 'en_GB-alan-medium');
  assert.equal(pickEngineAndVoice('en', { ttsVoiceEn: 'invalida' }).voiceId, DEFAULT_VOICES.en);
  assert.equal(pickEngineAndVoice('pt', { ttsVoicePt: 'pt_BR-edresson-low' }).voiceId, 'pt_BR-edresson-low');

  const fastChunks = splitIntoChunks('I got my first job when I was nine years old at a local country club near Elsmere, Kentucky. One of my classmates asked me if I wanted to be a caddy too, and I said sure.', 190, { firstMaxChars: 75 });
  assert.ok(fastChunks.length >= 2);
  assert.ok(fastChunks[0].length <= 75, `Expected fast-start first chunk <= 75 chars, got ${fastChunks[0].length}: ${fastChunks[0]}`);

  const chunks = splitIntoChunks('Mr. Paul lost $4,000.50 in Fig. 9.1 on a single trade. Then Dr. Schwager interviewed him about discipline and risk management across futures markets in Chicago and New York over the following decade of trading careers.', 140);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].startsWith('Mr. Paul lost $4,000.50 in Fig. 9.1'));
  for (const c of chunks) {
    assert.ok(c.length <= 140, `Chunk exceeded maxChars: ${c.length}`);
  }

  const queue = buildChapterSpeechQueue([
    { type: 'synopsis', text: 'Roteiro oculto.' },
    { type: 'heading', text: 'From Hunger' },
    { type: 'figure', src: './assets/visuals/losing-a-million/fig-09-01.webp', caption: 'Figura' },
    { type: 'table', headers: ['A'], rows: [['B']] },
    { type: 'paragraph', text: 'I got my first job when I was nine years old at a country club near Elsmere, Kentucky, and learned the value of a dollar early on.' },
    { type: 'list', items: [{ text: 'First rule' }, { text: 'Second rule' }] },
  ], 0);
  assert.deepEqual(queue.map(q => q.blockIndex), [1, 4, 5]);
  assert.ok(queue[0].text.length <= 75);
  assert.match(queue[2].text, /First rule\. Second rule/);

  const queueFromBody = buildChapterSpeechQueue([
    { type: 'paragraph', text: 'I got my first job when I was nine years old at a country club near Elsmere, Kentucky, and learned the value of a dollar early on.' },
  ], 0);
  assert.ok(queueFromBody.length >= 2, 'Expected fast-start split on long opening paragraph');
  assert.ok(queueFromBody[0].text.length <= 75);

  assert.ok(SYNCED_PREF_KEYS.includes('ttsSpeed'));
  assert.ok(!SYNCED_PREF_KEYS.includes('ttsVoiceEn') && !SYNCED_PREF_KEYS.includes('ttsVoicePt'));
});

test('Pronunciation: single-word guard, dictionary candidates, Wiktionary selector, and instant bridge URL', async () => {
  const {
    isSingleLookupWord,
    buildDictionaryAudioCandidates,
    selectBestWiktionaryAudioFile,
    buildInstantBridgeUrl,
  } = await import('../js/pronunciation.js');

  assert.equal(isSingleLookupWord('surveyor'), true);
  assert.equal(isSingleLookupWord('well-known'), true);
  assert.equal(isSingleLookupWord('hello world'), false);
  assert.equal(isSingleLookupWord('a'), false);

  const candidates = buildDictionaryAudioCandidates('commodity', 'en');
  assert.deepEqual(candidates, [
    'https://ssl.gstatic.com/dictionary/static/sounds/oxford/commodity--_us_1.mp3',
    'https://ssl.gstatic.com/dictionary/static/sounds/20200429/commodity--_us_1.mp3',
    'https://ssl.gstatic.com/dictionary/static/sounds/oxford/commodity--_gb_1.mp3',
  ]);
  const deduped = buildDictionaryAudioCandidates(
    'commodity',
    'en',
    'https://ssl.gstatic.com/dictionary/static/sounds/oxford/commodity--_us_1.mp3'
  );
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0], 'https://ssl.gstatic.com/dictionary/static/sounds/oxford/commodity--_us_1.mp3');

  assert.equal(
    selectBestWiktionaryAudioFile([
      'File:LL-Q150 (fra)-Jérémy-Günther-Heinz Jähnick-caddy.wav',
      'File:LL-Q1860 (eng)-Vealhurl-caddy.wav',
    ], 'en'),
    'File:LL-Q1860 (eng)-Vealhurl-caddy.wav'
  );
  assert.equal(
    selectBestWiktionaryAudioFile(['File:Pt-pt-casa.ogg', 'File:Pt-br-casa.ogg'], 'pt'),
    'File:Pt-br-casa.ogg'
  );

  const bridgeUrl = buildInstantBridgeUrl('Never personalize a loss', 'en');
  assert.ok(bridgeUrl.startsWith('https://translate.googleapis.com/translate_tts?'));
  assert.ok(bridgeUrl.includes('tl=en'));
  assert.ok(bridgeUrl.includes(encodeURIComponent('Never personalize a loss')));
  assert.equal(buildInstantBridgeUrl('', 'en'), '');
});

test('Zero-wait audio and cache: computeTrimOffsets, trimPcmSilenceBounds, peekWordCache, peekTranslatedText, lookupWord onPartial, and warmChapterNeighbors', async () => {
  const { computeTrimOffsets } = await import('../js/pronunciation.js');
  const { trimPcmSilenceBounds } = await import('../js/neural-tts.js');
  const { peekWordCache, peekTranslatedText, lookupWord } = await import('../js/dictionary.js');
  const { PredictivePreloader } = await import('../js/preloader.js');

  // 1. computeTrimOffsets
  const sr = 24000;
  const samples = new Float32Array(sr); // 1.0s
  for (let i = Math.round(sr * 0.25); i < Math.round(sr * 0.75); i += 1) {
    samples[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  const trimmed = computeTrimOffsets(samples, sr, { threshold: 0.0125, leadKeepMs: 8, tailKeepMs: 45 });
  assert.ok(trimmed.startOffset >= 0.23 && trimmed.startOffset <= 0.25, `Unexpected startOffset ${trimmed.startOffset}`);
  assert.ok(trimmed.duration >= 0.52 && trimmed.duration <= 0.57, `Unexpected duration ${trimmed.duration}`);
  assert.ok(trimmed.trimmedLeadMs > 200);
  assert.ok(trimmed.trimmedTailMs > 180);

  const silent = computeTrimOffsets(new Float32Array(12000), sr);
  assert.equal(silent.startOffset, 0);
  assert.equal(silent.duration, 0.5);
  assert.equal(silent.trimmedLeadMs, 0);

  // 2. trimPcmSilenceBounds
  const neuralBounds = trimPcmSilenceBounds(samples, sr, { threshold: 0.0056, leadKeepMs: 20, tailKeepMs: 45 });
  assert.ok(neuralBounds.startOffset >= 0.22 && neuralBounds.startOffset <= 0.24);
  assert.ok(neuralBounds.duration >= 0.54 && neuralBounds.duration <= 0.59);
  assert.deepEqual(trimPcmSilenceBounds(new Float32Array(0), sr), { startOffset: 0, duration: 0 });

  // 3. peekWordCache, peekTranslatedText, and lookupWord onPartial
  store.clear();
  const origFetch = globalThis.fetch;
  const partialEvents = [];
  try {
    const bookGlossary = {
      entries: [
        { title: 'caddy', category: 'vocabulario', definition: 'Assistente que carrega os tacos de golfe.' },
      ],
    };
    const glHit = peekWordCache('caddy', { lang: 'en-US', bookGlossary });
    assert.ok(glHit && glHit.lang === 'en' && glHit.source === 'Glossário do livro');

    assert.equal(peekTranslatedText('Brand new sentence for cache test', { from: 'en', to: 'pt' }), null);

    globalThis.fetch = async url => {
      const u = String(url);
      if (u.includes('translate.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [[['alavancagem', 'leverage']], [], 'en'],
        };
      }
      if (u.includes('api.dictionaryapi.dev/api/v2/entries/en/leverage')) {
        await new Promise(r => setTimeout(r, 15));
        return {
          ok: true,
          status: 200,
          json: async () => [{
            word: 'leverage',
            phonetic: '/ˈlɛvərɪdʒ/',
            meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'Use of borrowed capital to magnify returns.' }] }],
          }],
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const full = await lookupWord('leverage', {
      lang: 'en-US',
      onPartial: p => partialEvents.push(p),
    });
    assert.ok(full && full.translation === 'alavancagem');
    assert.ok(partialEvents.length >= 1, 'Expected at least one onPartial emission during parallel lookup');

    const cachedWord = peekWordCache('leverage', { lang: 'en-US' });
    assert.ok(cachedWord && cachedWord.translation === 'alavancagem');
    const cachedTr = peekTranslatedText('leverage', { from: 'en', to: 'pt' });
    assert.ok(cachedTr && cachedTr.text === 'alavancagem');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. warmChapterNeighbors
  const preloader = new PredictivePreloader({ rootUrl: 'https://example.test/' });
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ blocks: [], annotations: [], entries: [] }) });
    const book = {
      id: 'demo-book',
      glossaryUrl: './chapters/demo/glossary.json',
      chapters: [
        { code: 'cap-01', textUrl: './chapters/demo/text/cap-01.json', annotationsUrl: './chapters/demo/annotations/cap-01.json' },
        { code: 'cap-02', textUrl: './chapters/demo/text/cap-02.json', annotationsUrl: './chapters/demo/annotations/cap-02.json' },
        { code: 'cap-03', textUrl: './chapters/demo/text/cap-03.json', annotationsUrl: './chapters/demo/annotations/cap-03.json', syncUrl: './chapters/demo/sync/cap-03.json' },
      ],
    };
    preloader.warmChapterNeighbors(book, book.chapters[1], { priority: 'low' });
    assert.equal(preloader.warmedGlossaries.has('demo-book'), true);
    assert.equal(preloader.warmedChapters.has('demo-book:cap-03:vc'), true);
    assert.equal(preloader.warmedChapters.has('demo-book:cap-01:v'), true);
    assert.equal(preloader.warmedSyncs.has('demo-book:cap-03'), true);
    await new Promise(r => setTimeout(r, 30));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Bugfix regressions: short sync, overlap highlights, Wiktionary guard, cloze $, non-spoiler zoom, tombstones, translation meta, and EN inflection', async () => {
  const { isSyncUsable, findActiveSyncWord, findActiveSyncSentence } = await import('../js/audio-sync.js');
  const { parseWiktionaryPtExtract } = await import('../js/dictionary.js');

  // 1. Short chapter sync (preface-columbia 3/3 blocks) must be usable
  const shortSync = JSON.parse(fs.readFileSync(path.join(ROOT, 'chapters/losing-a-million/sync/preface-columbia.json'), 'utf8'));
  assert.equal(isSyncUsable(shortSync), true);

  // 2. Optional holdGapSec keeps highlights steady across natural pauses
  const demoSync = {
    words: [[0, 0, 4, 0.0, 0.5], [0, 5, 10, 1.3, 1.8]],
    sentences: [[0, 0, 10, 0.0, 1.8], [1, 0, 8, 3.6, 4.5]],
  };
  assert.equal(findActiveSyncWord(demoSync, 1.0, 0.35), null);
  assert.equal(findActiveSyncWord(demoSync, 1.0, 0.85)?.startOffset, 0);
  assert.equal(findActiveSyncSentence(demoSync, 3.4, 1.2), null);
  assert.equal(findActiveSyncSentence(demoSync, 3.4, 2.0)?.blockIndex, 0);

  // 3. Shorter non-card highlight inside longer isCard highlight stays visible
  const overlapHtml = renderRichText('One two three four five', {
    highlights: [
      { id: 'hl-long', startOffset: 0, endOffset: 23, quote: 'One two three four five', isCard: true },
      { id: 'hl-short', startOffset: 4, endOffset: 7, quote: 'two', isCard: false },
    ],
  });
  assert.match(overlapHtml, /data-hl-id="hl-short"[^>]*>two<\/mark>/);
  assert.match(overlapHtml, /data-hl-id="hl-long"/);

  // 4. Foreign-only Wiktionary extract returns null for PT
  assert.equal(parseWiktionaryPtExtract('= Inglês =\n== Substantivo ==\n# A bird\n', 'swan'), null);

  // 5. Cloze handles $ amounts without corruption, image zoom hides title pre-reveal, invalid due is due
  assert.equal(isCardDue({ due: 'not-a-date' }), true);
  const c1 = {
    id: 'c1',
    type: 'drill',
    conceptTitle: 'Secret Answer',
    bookId: 'losing-a-million',
    chapterCode: 'cap-01',
    blockIndex: -1,
    drill: { format: 'image-identify', prompt: 'Who?', image: './assets/icon.svg', options: ['A', 'B'], answer: 0 },
  };
  const deckHidden = renderReviewDeck({
    cards: [c1],
    dueCards: [c1],
    fsrsMap: {},
    mode: 'due',
    index: 0,
    revealed: false,
    picked: null,
    icon: () => '',
  });
  assert.match(deckHidden, /data-act="zoom-img"/);
  assert.doesNotMatch(deckHidden, /data-title="Secret Answer"/);
  assert.doesNotMatch(deckHidden, /data-act="open-reader-block"/);

  const c2 = {
    id: 'c2',
    type: 'drill',
    conceptTitle: 'Cash',
    bookId: 'losing-a-million',
    chapterCode: 'cap-01',
    blockIndex: 0,
    drill: { format: 'cloze', prompt: 'He lost ______.', options: ['$100 & $&', '$50'], answer: 0 },
  };
  const clozeRevealed = renderReviewDeck({
    cards: [c2],
    dueCards: [c2],
    fsrsMap: {},
    mode: 'due',
    index: 0,
    revealed: true,
    picked: 0,
    icon: () => '',
  });
  assert.match(clozeRevealed, /class="cloze-filled">\$100 &amp; \$&amp;<\/span>/);

  // 6. GistSync preserves translation/phonetic/lang and writes reset tombstone on null undo
  store.clear();
  const gs = new GistSync();
  const savedVocab = gs.saveVocabWord('leverage', {
    definition: 'Alavanca financeira',
    translation: 'alavancagem',
    phonetic: '/ˈliːvərɪdʒ/',
    lang: 'en',
    bookId: 'losing-a-million',
  });
  assert.equal(savedVocab.translation, 'alavancagem');
  assert.equal(savedVocab.phonetic, '/ˈliːvərɪdʒ/');
  assert.equal(savedVocab.lang, 'en');
  gs.restoreConceptSnapshot('c-undo', null);
  gs._mergeRemote({
    concepts: {
      'c-undo': { id: 'c-undo', status: 'known', source: 'explicit', updatedAt: '2020-01-01T00:00:00Z' },
    },
  });
  assert.equal(gs.getConceptState('c-undo'), 'new');

  // 7. buildLexicon preserves geo and resolveTermInLexicon resolves English plural -> singular
  const lex = buildLexicon({
    conceptMap: new Map([['place-x', { id: 'place-x', title: 'Saratov', category: 'lugar', geo: { lat: 51.5, lon: 46.0, zoom: 6 } }]]),
    userRecords: [{ id: 'vocab:city', kind: 'vocab', word: 'city', title: 'city', status: 'learning' }],
    bookId: 'losing-a-million',
  });
  assert.deepEqual(lex.byId.get('place-x').geo, { lat: 51.5, lon: 46.0, zoom: 6 });
  assert.equal(resolveTermInLexicon('cities', lex)?.id, 'vocab:city');
});





