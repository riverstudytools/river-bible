const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'bible.sqlite');
// Verses that stand far from their neighbours in the Greek (align_versification.py's place_strays and manual_links.tsv).
test('moved verses in Proverbs, Jeremiah, Joshua, 1 Kings and Exodus find each other', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, () => {
  const Database = require('better-sqlite3');
  const { createQueries, buildVersificationIndex, convertVerse } = require('../db-queries');
  const q = createQueries(new Database(dbPath, { readonly: true }));
  const index = {};
  const at = (book, ref, from, to) => {
    index[book] = index[book] || buildVersificationIndex(q.getVersificationLinks(book));
    const [c, v] = ref.split(':').map(Number);
    const r = convertVerse(index[book], c, v, from, to);
    return r ? r.label || `${r.chapter}:${r.verse}` : '--';
  };
  for (const [book, mt, lxx] of [
    ['proverbs', '30:1', '24:22f'], ['proverbs', '30:5', '24:22k'], ['proverbs', '20:21', '20:9b'],
    ['proverbs', '16:8', '15:29a'], ['proverbs', '31:9', '24:62'], ['proverbs', '31:10', '31:10'],
    ['jeremiah', '23:7', '23:40a'], ['jeremiah', '10:5', '10:5, 10:9a'], ['jeremiah', '49:34', '25:20'],
    ['jeremiah', '30:11', '--'], ['jeremiah', '30:12', '37:12'], ['jeremiah', '33:14', '--'], ['jeremiah', '31:31', '38:31'],
    ['joshua', '8:30', '9:2a'], ['joshua', '9:1', '9:1'], ['1 kings', '9:22', '10:22c'], ['1 kings', '4:29', '5:9'],
    ['1 kings', '14:3', '--'], ['exodus', '38:8', '38:26'], ['exodus', '39:32', '39:11'], ['psalms', '107:38', '106:38'],
  ]) assert.strictEqual(at(book, mt, 'MT', 'LXX'), lxx, `${book} ${mt}`);
  for (const [book, lxx, mt] of [
    ['proverbs', '24:22', '24:22, 30:1-14'], ['proverbs', '20:9', '20:9, 20:20-22'], ['jeremiah', '23:40', '23:40, 23:7-8'],
    ['joshua', '9:2', '9:2, 8:30-35'], ['jeremiah', '25:20', '49:34'], ['exodus', '38:26', '38:8'],
  ]) assert.strictEqual(at(book, lxx, 'LXX', 'MT'), mt, `${book} LXX ${lxx}`);
  assert.strictEqual(at('proverbs', '20:21', 'MT', 'SWETE'), '20:11');
  // the main place comes first and is an exact address, so cross-references still use it
  const r = convertVerse(index.proverbs, 24, 22, 'LXX', 'MT');
  assert.deepStrictEqual([r.chapter, r.verse, r.approximate, r.more.length], [24, 22, false, 1]);
});
