const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createQueries, convertSpan, mergeReferences, convertVerse, buildVersificationIndex } = require('../db-queries');

const row = (verse, verseEnd, votes, start, extra) => ({
  book: 'Luke', chapter: 11, verse, verseEnd, votes, approximate: false, versification: 'MT',
  raw: { chapter: 11, verse, verseEnd },
  from: [{ bookKey: 'matthew', chapter: 6, start, end: start, direction: 'out' }], ...extra,
});

test('a verse is shown once, inside the span that covers it, with every open verse it is tied to', () => {
  const out = mergeReferences([row(2, null, 25, 6), row(1, 4, 10, 9), row(2, null, 3, 6), row(5, null, 7, 7)]);
  assert.deepStrictEqual(out.map(r => [r.verse, r.verseEnd, r.votes, r.from.map(f => f.start)]),
    [[1, 4, 25, [9, 6]], [5, null, 7, [7]]]);
});

test('partly overlapping spans join; a whole-chapter reference stays apart', () => {
  const out = mergeReferences([row(1, 4, 5, 6), row(3, 8, 4, 6), row(0, null, 1, 6)]);
  assert.deepStrictEqual(out.map(r => [r.verse, r.verseEnd]), [[1, 8], [0, null]]);
});

test('convertSpan covers a psalm title counted as its own verse', () => {
  const idx = buildVersificationIndex([
    { fromTradition: 'MT', fromChapter: 77, fromVerse: 1, toTradition: 'LXX', toRef: '76:1-2' },
    { fromTradition: 'MT', fromChapter: 77, fromVerse: 2, toTradition: 'LXX', toRef: '76:3' },
  ]);
  assert.deepStrictEqual(convertSpan(idx, 77, 1, 2, 'MT', 'LXX'), { chapter: 76, verse: 1, verseEnd: 3, approximate: false });
});

const dbPath = path.join(__dirname, '..', 'bible.sqlite');
test('references in the real database', { skip: !fs.existsSync(dbPath) && 'no bible.sqlite' }, () => {
  const db = new (require('better-sqlite3'))(dbPath, { readonly: true });
  const q = createQueries(db);
  const id = code => db.prepare('SELECT id FROM translations WHERE code = ?').get(code).id;
  const refs = (code, bookKey, chapter, fromVerse, toVerse = fromVerse) =>
    q.getCrossReferences(id(code), [{ bookKey, chapter, fromVerse, toVerse }]).references;
  const psalm = (list, label) => list.find(r => r.book === 'Psalms' && r.sourceLabel === label);

  // Matthew's references into the HFB's Septuagint Psalms are renumbered with the Psalms' own table.
  const hfb = refs('HFB', 'matthew', 6, 6);
  assert.match(psalm(hfb, '145:18').text, /near to all (?:that|who) call upon him/);
  assert.strictEqual(psalm(hfb, '145:18').chapter, 144);
  assert.match(psalm(hfb, '34:15').text, /eyes of the Lord are over the righteous/);
  // One LXX psalm that is two in English numbering is covered to its end (Psalm 10 = LXX 9:22-39).
  assert.ok(refs('HFB', 'psalms', 9, 1, 39).some(r => r.from.some(f => f.start >= 22)));
  // The Douay-Rheims' own references: Vulgate numbers, and "1 Kings" is 1 Samuel.
  assert.ok(refs('MSB', 'acts', 13, 21).some(r => r.book === '1 Samuel' && r.chapter === 8));
  assert.ok(refs('MSB', 'hebrews', 1, 8).some(r => r.book === 'Psalms' && r.chapter === 45 && r.verse <= 6));
  // The Douay-Rheims text is Vulgate-numbered, like its tag, and complete.
  const shepherd = refs('DRA', 'john', 10, 11).find(r => r.book === 'Psalms' && r.chapter === 22);
  assert.match(shepherd.text, /The Lord ruleth me/);
  assert.match(refs('DRA', 'matthew', 6, 6).find(r => r.book === 'Psalms' && r.chapter === 144).text, /nigh unto all them that call/);
  const count = (book, ch) => db.prepare('SELECT count(*) n FROM verses v JOIN books b ON b.id = v.book_id WHERE v.translation_id = ? AND b.name = ? AND v.chapter = ?').get(id('DRA'), book, ch).n;
  assert.deepStrictEqual([count('Psalms', 9), count('Psalms', 151), count('Romans', 9), count('Wisdom of Solomon', 1)], [39, 0, 33, 16]);

  // The Vulgate divides some chapters as English Bibles do, not as the Hebrew, and Mark 9 a verse earlier.
  const vul = (book, c, v) => { const r = convertVerse(buildVersificationIndex(q.getVersificationLinks(book)), c, v, 'MT', 'VUL'); return `${r.chapter}:${r.verse}`; };
  assert.deepStrictEqual([vul('malachi', 4, 1), vul('joel', 2, 28), vul('mark', 9, 1), vul('psalms', 23, 2), vul('matthew', 5, 4)],
    ['4:1', '2:28', '8:39', '22:2', '5:5']);

  // Hand-corrected verses convert both ways.
  const psalms = buildVersificationIndex(q.getVersificationLinks('psalms'));
  for (const [t, c, v, mt] of [['LXX', 138, 1, '139:1'], ['LXX', 94, 1, '95:1'], ['VUL', 22, 2, '23:2'], ['VUL', 138, 1, '139:1']]) {
    const r = convertVerse(psalms, c, v, t, 'MT');
    assert.strictEqual(`${r.chapter}:${r.verse}`, mt);
  }

  // The Romans doxology: 16:25-27, but 14:24-26 in the Byzantine text's order.
  assert.deepStrictEqual(['HFB', 'MSB', 'WEB', 'KJV', 'BSB', 'DRA'].map((c) => {
    const r = refs(c, 'ephesians', 3, 20).find(x => x.book === 'Romans' && (x.chapter === 14 || x.chapter === 16));
    return `${r.chapter}:${r.verse} ${r.text ? 'text' : 'none'}`;
  }), ['14:24 text', '14:24 text', '14:24 text', '16:25 text', '16:25 text', '16:25 text']);
  assert.ok(refs('HFB', 'romans', 14, 24).some(r => r.book === 'Ephesians' && r.chapter === 3));
  const { parseReferenceList } = require('../bible-refs');
  const passage = (code, text) => q.getPassage(code, parseReferenceList(text).refs).passages[0].verses.map(v => `${v.chapter}:${v.verse}`).join(' ');
  assert.strictEqual(passage('HFB', 'Romans 16:25-27'), '14:24 14:25 14:26');
  assert.strictEqual(passage('HFB', 'Romans 16:23-27'), '16:23 16:24 14:24 14:25 14:26');
  assert.strictEqual(passage('KJV', 'Romans 16:25-27'), '16:25 16:26 16:27');
  assert.deepStrictEqual(q.listTranslations().translations.filter(t => t.byzantineRomans).map(t => t.code).sort(), ['BYZ', 'HFB', 'MSB', 'WEB']);

  for (const code of ['MSB', 'HFB']) {
    for (const [book, ch, last] of [['matthew', 6, 34], ['psalms', 118, 100], ['genesis', 1, 31], ['romans', 8, 39]]) {
      const seen = new Set();
      for (const r of refs(code, book, ch, 1, last)) {
        if (!r.verse || r.noEquivalent) continue;
        for (let v = r.verse; v <= (r.verseEnd || r.verse); v++) {
          const k = `${r.book} ${r.chapter}:${v}`;
          assert.ok(!seen.has(k), `${code} ${book} ${ch} lists ${k} twice`);
          seen.add(k);
        }
      }
    }
  }
});
