const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createQueries } = require('../db-queries');

// index.html's own query parser, so the words it asks for are tested too.
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const parserSource = html.slice(html.indexOf('function foldText('), html.indexOf('// Tiers, highest first:'));
const parse = new Function('resolveCanonicalBook', parserSource + '\nreturn parseSearchQuery;')(b => b === '1peter' ? '1 Peter' : null);

test('which words are looked for exactly as typed', () => {
  assert.deepStrictEqual(parse('Lording').exactWords, ['lording']);
  assert.deepStrictEqual(parse('"word of God" faith').exactWords, ['=word', '=of', '=god', 'faith']);
  assert.deepStrictEqual(parse('"word" OR faith').exactWords, ['word', 'faith']);
  assert.strictEqual(parse('faith OR works').exactNeeded, 1);
  assert.strictEqual(parse('faith works').exactNeeded, 2);
  assert.deepStrictEqual(parse('love NOT hate').exactWords, ['love']);
  assert.deepStrictEqual(parse('faith* ἀγάπη').exactWords, []);
});

const dbPath = path.join(__dirname, '..', 'bible.sqlite');
test('searching the real database', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, () => {
  const db = new (require('better-sqlite3'))(dbPath, { readonly: true });
  const q = createQueries(db);
  const id = code => db.prepare('SELECT id FROM translations WHERE code = ?').get(code).id;
  const search = (text, code) => {
    const p = parse(text);
    return q.search(p.ftsQuery, id(code), p.books, p.exactWords);
  };
  const ref = r => r.book + ' ' + r.chapter + ':' + r.verse;

  // The index stems "lording" to "lord"; the one verse that has it must still come first.
  for (const code of ['HFB', 'BSB', 'KJV']) assert.strictEqual(ref(search('lording', code)[0]), '1 Peter 5:3');
  assert.deepStrictEqual(search('"lording"', 'HFB').map(ref), ['1 Peter 5:3']);
  assert.deepStrictEqual(search('book:1peter "lording"', 'HFB').map(ref), ['1 Peter 5:3']);

  // Exact matches all come before the rest.
  const exact = search('loving', 'BSB').map(r => r.exact);
  assert.deepStrictEqual(exact, exact.slice().sort((a, b) => b - a));

  // A match is shown under the open translation's own number: Hebrew Psalm 113 is Greek 112.
  const praise = search('"praise you servants"', 'HFB').concat(search('servants praise name LORD', 'HFB'));
  assert.ok(praise.some(r => ref(r) === 'Psalms 112:1'));
  assert.ok(!praise.some(r => ref(r) === 'Psalms 113:1'));

  // No verse is listed twice.
  const refs = search('lord', 'HFB').map(ref);
  assert.strictEqual(new Set(refs).size, refs.length);
  db.close();
});
