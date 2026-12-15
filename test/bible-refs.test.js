const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const R = require('../bible-refs');

test('parses references the address bar accepts', () => {
  const one = (s) => R.parseReference(s);
  assert.deepEqual(one('John 3:16-18'), { book: 'John', bookKey: 'john', startKey: 3016, endKey: 3018, chapterStart: 3, chapterEnd: 3 });
  assert.equal(one('1 Cor 13').book, '1 Corinthians');
  assert.equal(one('Jude 5').startKey, 1005);
  assert.equal(one('Mt 5:3-7:27').endKey, 7027);
  assert.equal(R.parseReferenceList('Rom 8:28, 31').refs.length, 2);
  assert.equal(one('not a reference'), null);
});

test('only known books resolve canonically', () => {
  assert.equal(R.resolveCanonicalBook('Ps'), 'Psalms');
  assert.equal(R.resolveCanonicalBook('Barnabas'), null);
});

const dbPath = path.join(__dirname, '..', 'bible.sqlite');
test('getPassage converts standard numbering for LXX-numbered translations', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, () => {
  const Database = require('better-sqlite3');
  const { createQueries } = require('../db-queries');
  const q = createQueries(new Database(dbPath, { readonly: true }));
  const refs = R.parseReferenceList('Psalm 23:1').refs;
  const hfb = q.getPassage('HFB', refs).passages[0];
  assert.equal(hfb.verses[0].chapter, 22);                 // LXX Psalm 22 is the shepherd psalm
  assert.match(hfb.verses[0].text, /shepherd/);
  const bsb = q.getPassage('bsb', refs).passages[0];
  assert.equal(bsb.verses[0].chapter, 23);
  assert.equal(bsb.numbered, undefined);
  assert.throws(() => q.getPassage('NOPE', refs), /No translation/);
});

// The aligned numbering tables (import/versification/align_versification.py):
// Brenton/HFB and Swete number these passages differently from English and
// from each other. Each case is [translation, reference, expected first..last].
test('aligned numbering reaches the right verses in Brenton/HFB and Swete', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, () => {
  const Database = require('better-sqlite3');
  const { createQueries } = require('../db-queries');
  const q = createQueries(new Database(dbPath, { readonly: true }));
  const span = (t, r) => {
    const p = q.getPassage(t, R.parseReferenceList(r).refs).passages[0];
    assert.ok(p.verses.length, `${t} ${r}: ${p.error}`);
    const f = p.verses[0], l = p.verses[p.verses.length - 1];
    return `${f.chapter}:${f.verse}..${l.chapter}:${l.verse}`;
  };
  const cases = [
    ['HFB', 'Malachi 4:4-6', '3:22..3:24'],     // Elijah, turn, Moses: reordered
    ['HFB', 'Malachi 4', '3:19..3:24'],
    ['SLXX', 'Malachi 4:5', '4:4..4:4'],         // Swete keeps chapter 4
    ['HFB', 'Joel 2:28', '3:1..3:1'],
    ['SLXX', 'Joel 2:28', '2:28..2:28'],         // Swete keeps three chapters
    ['HFB', 'Genesis 31:55', '32:1..32:1'],
    ['HFB', 'Exodus 20:13', '20:15..20:15'],     // "kill" comes third in the LXX
    ['HFB', 'Psalm 51:1', '50:3..50:3'],         // after the two title verses
    ['HFB', 'Psalm 51', '50:1..50:21'],          // the whole psalm keeps its title
    ['HFB', 'Jeremiah 31:31', '38:31..38:31'],
    ['HFB', 'Esther 3:1', '3:1..3:1'],           // HFB's Esther is filed as Greek Esther
  ];
  for (const [t, r, want] of cases) assert.equal(span(t, r), want, `${t} ${r}`);
});
