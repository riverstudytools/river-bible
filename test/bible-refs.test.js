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
