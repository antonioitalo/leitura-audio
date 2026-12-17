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
const { gradeCard, previewIntervals, isCardDue, projectLatLon, pickConceptDrill } = await import('../js/review.js');
const { renderRichText, renderBlockWithHighlights } = await import('../js/reader.js');
const { catalogToFolioBooks, chapterLabel } = await import('../js/notebooklm-catalog.js');

const ROOT = path.resolve(import.meta.dirname, '..');

test('GistSync: unmarking a chapter stays unmarked after merging older remote', () => {
  store.clear();
  const sync = new GistSync();
  sync.setChapterCompleted('cisne-negro', 'cap-01', true);
  assert.equal(sync.isChapterCompleted('cisne-negro', 'cap-01'), true);

  const olderRemote = {
    version: 3,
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

  // Local phone marks isCard=true AFTER remote Windows script wrote ai note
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
  assert.equal(mergedHl.isCard, true, 'Local isCard edit preserved');
  assert.equal(mergedHl.ai?.explanation, 'Observador urbano ocioso em francês.', 'Remote AI note preserved');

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

  // Concept drill rotation across reps (never repetitive)
  const concept = { id: 'monte-libano', drills: [{ format: 'map-tap' }, { format: 'image-identify' }, { format: 'map-identify' }] };
  assert.equal(pickConceptDrill(concept, null).format, 'map-tap');
  assert.equal(pickConceptDrill(concept, { reps: 1 }).format, 'image-identify');
  assert.equal(pickConceptDrill(concept, { reps: 2 }).format, 'map-identify');
  assert.equal(pickConceptDrill(concept, { reps: 3 }).format, 'map-tap');

  // Web Mercator projection stays cleanly inside [4..96] bounds for Mount Lebanon on Levante map
  const pos = projectLatLon(34.05, 35.85, {
    zoom: 6,
    bounds: { xMin: 37.155556, xMax: 39.324444, yMin: 24.731694, yMax: 26.445828 },
  });
  assert.ok(pos.left > 45 && pos.left < 70, `Unexpected left% ${pos.left}`);
  assert.ok(pos.top > 35 && pos.top < 65, `Unexpected top% ${pos.top}`);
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
  assert.match(html, /<mark class="reader-hl is-card has-new-ai" data-hl-id="hl:1"><em>flâneur<\/em><\/mark>/);
  assert.match(html, /<button type="button" class="reader-fn" data-fn-id="ast1b" aria-label="Nota 1">1<\/button>/);
  assert.match(html, /<span class="reader-term is-learning" data-term-id="a1">elísio<\/span>/);

  const htmlNew = renderRichText('Sobre Monte Líbano hoje.', {
    annotations: [{ id: 'a2', conceptId: 'monte-libano', anchor: 'Monte Líbano' }],
    getConceptState: () => 'new',
  });
  assert.match(htmlNew, /<span class="reader-term is-new" data-term-id="a2">Monte Líbano<\/span>/);

  const simple = renderBlockWithHighlights('A "frase" aqui', [{ id: 'h2', quote: '"frase"', isCard: false }]);
  assert.match(simple, /<mark class="reader-hl" data-hl-id="h2">&quot;frase&quot;<\/mark>/);
});

test('GistSync: LingQ concept states (new -> learning | passive known) and cross-book merge', () => {
  store.clear();
  const sync = new GistSync();
  assert.equal(sync.getConceptState('monte-libano'), 'new');

  sync.saveConceptState('monte-libano', { status: 'learning', isCard: true, bookId: 'cisne-negro' });
  assert.equal(sync.getConceptState('monte-libano'), 'learning');

  // Passive pass over ['monte-libano', 'elisio'] promotes only untouched 'elisio' to implicit known
  sync.markConceptsPassed(['monte-libano', 'elisio'], 'cisne-negro');
  assert.equal(sync.getConceptState('monte-libano'), 'learning');
  assert.equal(sync.getConceptState('elisio'), 'known');
  assert.equal(sync.getConceptRecord('elisio').source, 'implicit');

  // Merge remote adding another book keeps union of books
  sync._mergeRemote({
    concepts: {
      'monte-libano': { id: 'monte-libano', status: 'learning', isCard: true, books: ['antifragil'], updatedAt: '2026-12-17T12:00:00Z' },
    },
  });
  assert.deepEqual(sync.getConceptRecord('monte-libano').books.sort(), ['antifragil', 'cisne-negro']);
});

test('Catalog, 21 editorial chapters, Cap 01 annotations, visuals, and cards are valid', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const books = catalogToFolioBooks(catalog);
  assert.equal(books.length, 1);
  assert.equal(books[0].chapters.length, 21);
  assert.equal(books[0].tracks.length, 1);
  assert.equal(chapterLabel({ code: 'prologo', number: 0, title: 'Aves' }), 'Prólogo: Aves');

  for (const ch of books[0].chapters) {
    assert.ok(ch.textUrl, `Missing textUrl on ${ch.code}`);
    assert.equal(ch.studyUrl, undefined, `Legacy studyUrl still present on ${ch.code}`);
    const fullPath = path.join(ROOT, ch.textUrl.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(fullPath), `Missing file ${fullPath}`);
    const textJson = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    assert.ok(textJson.wordCount > 200, `Too short: ${ch.code}`);
    assert.ok(Array.isArray(textJson.blocks) && textJson.blocks.length > 0);
    assert.ok(Array.isArray(textJson.footnotes), `Missing footnotes array on ${ch.code}`);
  }

  const cap1 = books[0].chapters.find(c => c.code === 'cap-01');
  const cap1Text = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.textUrl.replace(/^\.\//, '')), 'utf8'));
  assert.equal(cap1Text.blocks[0].type, 'synopsis');
  assert.equal(cap1Text.footnotes.length, 7);
  assert.ok(cap1Text.blocks.some(b => b.type === 'list-item'), 'Expected structured list-item blocks');
  assert.ok(cap1Text.blocks.some(b => b.spans?.length > 0), 'Expected preserved italic spans');

  // Verify global concepts DB, real maps, rotating drills, Cap 01 links & assets
  const conceptsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/concepts.json'), 'utf8'));
  const mapById = new Map(Object.entries(conceptsJson.maps || {}));
  assert.ok(mapById.size >= 3);
  for (const m of mapById.values()) {
    const mapPath = path.join(ROOT, m.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(mapPath), `Missing map file: ${mapPath}`);
  }

  const conceptById = new Map(conceptsJson.concepts.map(c => [c.id, c]));
  assert.ok(conceptById.size >= 10);
  for (const con of conceptsJson.concepts) {
    assert.doesNotMatch(JSON.stringify(con), /[—–]/, `Em-dash in concept ${con.id}`);
    assert.ok(Array.isArray(con.drills) && con.drills.length >= 1, `Missing drills on ${con.id}`);
    if (con.visual?.src) {
      const visPath = path.join(ROOT, con.visual.src.replace(/^\.\//, ''));
      assert.ok(fs.existsSync(visPath), `Missing visual asset: ${visPath}`);
    }
    for (const dr of con.drills) {
      if (dr.mapId) assert.ok(mapById.has(dr.mapId), `Unknown mapId ${dr.mapId} on ${con.id}`);
      if (dr.image) assert.ok(fs.existsSync(path.join(ROOT, dr.image.replace(/^\.\//, ''))), `Missing drill image ${dr.image}`);
      if (dr.revealImage) assert.ok(fs.existsSync(path.join(ROOT, dr.revealImage.replace(/^\.\//, ''))), `Missing revealImage ${dr.revealImage}`);
    }
  }

  assert.ok(cap1.annotationsUrl);
  const annJson = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.annotationsUrl.replace(/^\.\//, '')), 'utf8'));
  assert.ok(annJson.annotations.length >= 10);
  for (const ann of annJson.annotations) {
    assert.doesNotMatch(JSON.stringify(ann), /[—–]/, `Em-dash in annotation ${ann.id}`);
    assert.ok(conceptById.has(ann.conceptId), `Missing conceptId ${ann.conceptId} in data/concepts.json`);
    const blockText = cap1Text.blocks[ann.blockIndex]?.text || '';
    assert.ok(blockText.toLowerCase().includes(ann.anchor.toLowerCase()), `Anchor not in block ${ann.blockIndex}: ${ann.anchor}`);
  }

  // Verify Cap 01 cards: ONLY literal passages + starterConcepts (zero V/F, zero RemNote)
  assert.ok(cap1.cardsUrl);
  const cardsJson = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.cardsUrl.replace(/^\.\//, '')), 'utf8'));
  assert.ok(cardsJson.cards.length >= 5);
  assert.ok(Array.isArray(cardsJson.starterConcepts) && cardsJson.starterConcepts.length >= 4);
  for (const card of cardsJson.cards) {
    assert.equal(card.type, 'passage', `Unexpected non-passage card ${card.id}`);
    assert.doesNotMatch(JSON.stringify(card), /[—–]|VERDADEIRO ou FALSO/i, `Forbidden content in ${card.id}`);
    const blockText = cap1Text.blocks[card.blockIndex]?.text || '';
    assert.ok(blockText.toLowerCase().includes(card.quote.toLowerCase()), `Quote not literally in block ${card.blockIndex} for ${card.id}`);
  }
});
