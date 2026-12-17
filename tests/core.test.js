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
const { gradeCard, previewIntervals, isCardDue, formatCardsForRemNote } = await import('../js/review.js');
const { renderBlockWithHighlights } = await import('../js/reader.js');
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

test('GistSync: FSRS records and highlight delete tombstones merge by newest timestamp', () => {
  store.clear();
  const sync = new GistSync();
  const hl = sync.saveHighlight({
    bookId: 'cisne-negro',
    bookTitle: 'A Lógica do Cisne Negro',
    chapterCode: 'cap-01',
    chapterNumber: 1,
    section: 'Beirute',
    blockIndex: 4,
    quote: 'Trecho de teste literal',
    isCard: true,
  });
  assert.equal(sync.listHighlights('cisne-negro', 'cap-01').length, 1);

  sync.deleteHighlight(hl.id);
  sync._mergeRemote({
    highlights: {
      [hl.id]: { ...hl, deleted: false, updatedAt: '2020-01-01T00:00:00Z' },
      'hl:remote:1': {
        id: 'hl:remote:1',
        bookId: 'cisne-negro',
        chapterCode: 'cap-01',
        blockIndex: 7,
        quote: 'Grifo vindo do celular',
        isCard: false,
        deleted: false,
        createdAt: '2026-12-17T12:00:00Z',
        updatedAt: '2026-12-17T12:00:00Z',
      },
    },
    fsrs: {
      'cisne-negro:cap-01:01': { due: '2026-12-20T10:00:00Z', reps: 2, updatedAt: '2026-12-17T12:00:00Z' },
    },
  });

  const active = sync.listHighlights('cisne-negro', 'cap-01');
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'hl:remote:1');
  assert.equal(sync.getFsrsMap()['cisne-negro:cap-01:01'].reps, 2);
});

test('Review FSRS: schedules multi-day intervals and exports clean RemNote text', () => {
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

  const remnote = formatCardsForRemNote([
    { type: 'remnote', front: 'O que é Mediocristão?', back: 'Domínio sem extremos dominantes.', detail: 'Exemplo: altura humana.' },
    { type: 'passage', bookTitle: 'A Lógica do Cisne Negro', quote: 'A história não rasteja, ela salta.', context: 'Tese central sobre saltos.' },
  ]);
  assert.match(remnote, />> Domínio sem extremos dominantes\./);
  assert.match(remnote, /#\[\[Extra Card Detail\]\]/);
  assert.doesNotMatch(remnote, /[—–]/);
});

test('Reader: renderBlockWithHighlights safely escapes HTML and marks quotes', () => {
  const raw = 'Texto com <script> e "frase literal" no meio.';
  const html = renderBlockWithHighlights(raw, [
    { id: 'hl:1', quote: '"frase literal"', isCard: true },
  ]);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<mark class="reader-hl is-card" data-hl-id="hl:1">&quot;frase literal&quot;<\/mark>/);
});

test('Catalog, 21 text chapters, and Cap 01 cards are valid and grounded in text', () => {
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
  }

  const cap1 = books[0].chapters.find(c => c.code === 'cap-01');
  assert.ok(cap1.cardsUrl);
  const cardsJson = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.cardsUrl.replace(/^\.\//, '')), 'utf8'));
  const cap1Text = JSON.parse(fs.readFileSync(path.join(ROOT, cap1.textUrl.replace(/^\.\//, '')), 'utf8'));
  assert.ok(cardsJson.cards.length >= 10);

  for (const card of cardsJson.cards) {
    assert.doesNotMatch(JSON.stringify(card), /[—–]/, `Em-dash found in ${card.id}`);
    if (card.type === 'remnote') {
      assert.doesNotMatch(card.front, /[()]/, `Parentheses in front of ${card.id}`);
      assert.doesNotMatch(card.back, /[()]/, `Parentheses in back of ${card.id}`);
    } else if (card.type === 'passage') {
      assert.ok(Number.isInteger(card.blockIndex), `Missing blockIndex on ${card.id}`);
      const blockText = cap1Text.blocks[card.blockIndex]?.text || '';
      assert.ok(blockText.toLowerCase().includes(card.quote.toLowerCase()), `Quote not literally in block ${card.blockIndex} for ${card.id}`);
    }
  }
});
