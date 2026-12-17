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
const { checkBlankAnswer, formatRemNoteText } = await import('../js/study.js');
const { catalogToFolioBooks, chapterLabel } = await import('../js/notebooklm-catalog.js');

const ROOT = path.resolve(import.meta.dirname, '..');

test('GistSync: unmarking a chapter stays unmarked after merging older remote', () => {
  store.clear();
  const sync = new GistSync();
  sync.setChapterCompleted('cisne-negro', 'cap-01', true);
  assert.equal(sync.isChapterCompleted('cisne-negro', 'cap-01'), true);

  // Simulate older remote still having cap-01 completed
  const olderRemote = {
    version: 2,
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

test('Study: blank answer matching ignores accents, case, and punctuation', () => {
  const q = { bestAnswer: 'dobra platônica', acceptableAnswers: ['Platonic fold'] };
  assert.equal(checkBlankAnswer(q, '  Dobra Platonica! '), true);
  assert.equal(checkBlankAnswer(q, 'platonic fold'), true);
  assert.equal(checkBlankAnswer(q, ''), false);
  assert.equal(checkBlankAnswer(q, 'curva em sino'), false);
});

test('Study: RemNote export formats prologue, chapters, and epilogue accurately', () => {
  const txt = formatRemNoteText(
    { title: 'A Lógica do Cisne Negro' },
    { chapterCode: 'epilogo', number: 20, title: 'Os Cisnes Brancos', flashcards: [{ front: 'P1', back: 'R1' }] },
  );
  assert.match(txt, /Epílogo: Os Cisnes Brancos/);
  assert.match(txt, /P1 >> R1/);
  assert.equal(chapterLabel({ code: 'prologo', number: 0, title: 'Aves' }), 'Prólogo: Aves');
});

test('Catalog & 21 extracted chapter text files are valid and complete', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
  const books = catalogToFolioBooks(catalog);
  assert.equal(books.length, 1);
  assert.equal(books[0].chapters.length, 21);
  assert.equal(books[0].tracks.length, 1);

  for (const ch of books[0].chapters) {
    assert.ok(ch.textUrl, `Missing textUrl on ${ch.code}`);
    const fullPath = path.join(ROOT, ch.textUrl.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(fullPath), `Missing file ${fullPath}`);
    const textJson = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    assert.ok(textJson.wordCount > 200, `Too short: ${ch.code}`);
    assert.ok(Array.isArray(textJson.blocks) && textJson.blocks.length > 0);
  }
});
