const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'bible.sqlite');
// words.no_hebrew comes from the \zgreek-s\* ... \zgreek-e\* marks in Brenton Modernized.
test('passages with no Hebrew are marked in the HFB', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, (t) => {
  const Database = require('better-sqlite3');
  const { createQueries } = require('../db-queries');
  const db = new Database(dbPath, { readonly: true });
  if (!db.prepare('PRAGMA table_info(words)').all().some(c => c.name === 'no_hebrew')) return t.skip('bible.sqlite predates words.no_hebrew');
  const q = createQueries(db);
  const hfb = q.listTranslations().translations.find(x => x.code === 'HFB').id;
  const marks = (book, chapter, verse) => {
    const w = q.getChapterWords(hfb, book, chapter, chapter).filter(r => r.verse === verse);
    assert.ok(w.length, `${book} ${chapter}:${verse}`);
    const n = w.filter(r => r.noHebrew).length;
    return n === 0 ? 'none' : n === w.length ? 'all' : 'part';
  };
  assert.equal(marks('daniel', 3, 23), 'none');
  assert.equal(marks('daniel', 3, 24), 'all');
  assert.equal(marks('daniel', 3, 90), 'all');
  assert.equal(marks('daniel', 3, 91), 'none');
  assert.equal(marks('greek esther', 1, 1), 'part');     // 1:1-1r is the dream, 1:1s is the Hebrew's 1:1
  assert.equal(marks('greek esther', 1, 2), 'none');
  assert.equal(marks('1 kings', 12, 24), 'part');
  assert.equal(marks('lamentations', 1, 1), 'part');     // the sentence before verse 1
  assert.equal(marks('jeremiah', 10, 9), 'none');        // 10:9a only stands elsewhere in the Hebrew
  assert.equal(marks('matthew', 1, 1), 'none');
});
