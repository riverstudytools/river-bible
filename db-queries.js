// db-queries.js
//
// All of River's actual SQL lives here, in one place, shared by both
// transports: server.js (website, over HTTP) and main.js (Electron, over
// IPC). Neither transport should ever build its own SQL — they just call
// these functions and translate the result (or a thrown error) into
// whatever their own protocol needs.
//
// createQueries(db) takes an already-open better-sqlite3 Database and
// returns { searchReady, lexiconReady, xrefsReady, listTranslations,
// getBookWords, getChapterWords, getAvailableBooks, getBookStructure, search,
// getLexiconEntry, searchLexicon, getWordOccurrences,
// getWordOccurrencesByQuery, getVersificationLinks, getCrossReferences }.
// Errors thrown from these functions carry a `statusCode` — server.js
// maps that straight onto the HTTP response; main.js's IPC handlers can
// ignore it (Electron just rejects the renderer's ipcRenderer.invoke()
// promise with the error's message either way).

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// ---------------------------------------------------------------------
// Versification conversion — pure functions, no `db` dependency, so they
// can be unit-tested directly and reused wherever a chapter/verse needs
// to move between numbering traditions.
//
// index.html carries its own copy of this same logic (compare mode's
// "Align verse numbers" resolves entirely client-side, since it's only
// ever converting between translations already loaded in the browser).
// Keep the two in sync if either changes — same function names and
// shapes on purpose, to make that easy to verify by eye.
//
// THE PIVOT: 'MT' names the English-standard *reference space* (TVTMS's
// StandardRef), not "the Masoretic Text" and not "the KJV". StandardRef
// assigns addresses to the deuterocanon too (Baruch, Sirach, the Greek
// Esther/Daniel additions, ...), so an LXX-vs-Vulgate comparison in
// Baruch still has a pivot address to route through even though no
// MT-tradition translation in River displays anything there. Kept
// spelled 'MT' rather than renamed to 'STD' to avoid a migration across
// translations.versification, cross_references.versification, and every
// saved tab/compare state — read it as "standard".
//
// Data model: versification_links is an EDGE list, not a diff-against-
// pivot list. Most edges are pivot-anchored (from_tradition='MT',
// generated wholesale from TVTMS by build_versification_index.py), but
// the shape also accepts hand-curated DIRECT edges between two non-pivot
// traditions (from_tradition='LXX', to_tradition='VUL') for the places
// where no pivot address reconciles them at all — Sirach's Greek/Latin
// block transposition, Vulgate Tobit's different recension. See
// build_versification_index.py's --manual.
const PIVOT_VERSIFICATION = 'MT';

// A translation's versification tag is either a single tradition ('MT',
// 'LXX', 'VUL') or "<OT>/<NT>" — e.g. 'LXX/MT' means the Old Testament
// text is Septuagint-numbered but the NT cross-references written in
// that Bible assume Masoretic/English numbering. The part after the slash
// is what OT references made *from NT books* are written in; with no
// slash the NT expects the same numbering the OT has. Anything
// unrecognized falls back to the pivot ('MT') for the OT part, and the NT
// part follows the OT part. index.html has its own copy — keep in sync.
// SWETE is Swete's Septuagint numbering (English chapters in Joel and
// Malachi, Psalm titles as verses), which differs from Brenton's LXX
// layout; both are Greek text type. index.html's VERS_FAMILY maps them.
const VERSIFICATION_TRADITIONS = ['MT', 'LXX', 'VUL', 'SWETE'];
const GREEK_STAND_IN = { esther: 'greek esther', daniel: 'greek daniel' };
function parseVersificationTag(tag) {
  const parts = String(tag || '').toUpperCase().split('/').map(s => s.trim());
  const ot = VERSIFICATION_TRADITIONS.includes(parts[0]) ? parts[0] : PIVOT_VERSIFICATION;
  const nt = VERSIFICATION_TRADITIONS.includes(parts[1]) ? parts[1] : ot;
  return { ot, nt };
}

// Parses a ref string relative to a known book — "6:1b" ->
// {chapter:6, verse:1, subverse:'b', approximate:false}. Ranges
// ("5:32-6:1"), free-text scrambles ("28:22*a-f [=28:23-28]") and "--"
// (no equivalent verse at all) are flagged `approximate` (a range) or
// return null (can't be resolved to one cell at all) — callers fall
// back to "not available" for those rather than guessing.
function parseVersificationRef(ref) {
  if (!ref || ref === '--' || /NotExist/i.test(ref)) return null;
  // "24:22+30:1-14": separate places that together hold this verse. The first
  // is the one address callers use; the rest are in `more`.
  const places = String(ref).split('+');
  if (places.length > 1) {
    const first = parseVersificationRef(places[0]);
    if (first) first.more = places.slice(1).map(parseVersificationRef).filter(Boolean);
    return first;
  }
  const s = String(ref).trim();
  const m = /^(\d+):(\d+)([a-z])?/.exec(s);
  if (!m) return null;
  // A same-chapter verse range right after the matched start ("21:1-2") is
  // a confident one-to-many correspondence — almost always a Psalm
  // superscription that one tradition counts as its own verse and the
  // other folds into the following verse — not a scramble. Captured as
  // verseEnd so callers can resolve/display every verse in the span
  // instead of only its first cell. Deliberately excludes anything where
  // the digits after the dash are themselves followed by ':' (a
  // chapter-crossing range like "5:32-6:1"), which stays approximate.
  const rangeM = /^-(\d+)(?!:)/.exec(s.slice(m[0].length));
  const verseEnd = rangeM ? parseInt(rangeM[1], 10) : null;
  const approximate = (s.indexOf('-') !== -1 && verseEnd == null) ||
    s.indexOf('[') !== -1 || s.indexOf(';') !== -1 || s.indexOf('*') !== -1;
  return { chapter: parseInt(m[1], 10), verse: parseInt(m[2], 10), verseEnd, subverse: m[3] || '', approximate };
}

function identityRef(chapter, verse) {
  return { chapter, verse, subverse: '', approximate: false, label: null };
}

// Builds forward/reverse lookup maps from one book's edge rows, once per
// request instead of re-scanning per verse.
//
//   fwd['MT>LXX|23|1']     -> parsed target ref, or null for '--'/unparseable
//   rev['MT>LXX|22|1']     -> { chapter:23, verse:1 }  (that same edge, backwards)
//   claimed['MT>LXX|23|1'] -> true: standard 23:1 IS renumbered in LXX
//
// 'manual' rows are applied after 'tvtms' rows and overwrite them for the
// same key, so a hand-curated edge always wins for the same address —
// see build_versification_index.py's --manual.
function buildVersificationIndex(rows) {
  const idx = { fwd: {}, rev: {}, claimed: {} };
  const ordered = (rows || []).slice().sort((a, b) =>
    (a.source === 'manual' ? 1 : 0) - (b.source === 'manual' ? 1 : 0));
  ordered.forEach((r) => {
    const pair = r.fromTradition + '>' + r.toTradition;
    const k = pair + '|' + r.fromChapter + '|' + r.fromVerse;
    idx.claimed[k] = true;
    const p = parseVersificationRef(r.toRef);
    idx.fwd[k] = null;
    if (!p) return; // '--' or unparseable: recorded as "no equivalent"
    p.label = String(r.toRef).replace(/\+/g, ', ');
    idx.fwd[k] = p;
    if (p.verseEnd != null) {
      // A same-chapter multi-verse span ("21:1-2") is a confident,
      // one-to-many correspondence, not a scramble — register a reverse
      // entry for EVERY verse in the span so converting any of them back
      // to the source verse works, not just the span's first verse.
      // Tagged `split` (not `approximate`) since we know exactly which
      // source verse this is, just not that it's the sole match.
      for (let v = p.verse; v <= p.verseEnd; v++) {
        idx.rev[pair + '|' + p.chapter + '|' + v] = { chapter: r.fromChapter, verse: r.fromVerse, split: true, spanStart: p.verse, spanEnd: p.verseEnd };
      }
    } else if (!p.approximate) {
      idx.rev[pair + '|' + p.chapter + '|' + p.verse] = { chapter: r.fromChapter, verse: r.fromVerse };
    }
    (p.more || []).forEach((q) => {
      for (let n = q.verse; n <= (q.verseEnd || q.verse); n++) {
        const key = pair + '|' + q.chapter + '|' + n;
        if (!idx.rev[key]) idx.rev[key] = { chapter: r.fromChapter, verse: r.fromVerse };
      }
    });
  });
  return idx;
}

// An explicit edge for exactly this address, in either orientation.
// Returns a resolved ref, { noEquivalent: true }, or undefined for "no
// edge recorded here at all" — the three cases are distinct and the
// caller needs to tell them apart.
function directEdge(idx, chapter, verse, from, to) {
  const k = from + '>' + to + '|' + chapter + '|' + verse;
  if (k in idx.fwd) {
    const p = idx.fwd[k];
    if (!p) return { noEquivalent: true };
    return { chapter: p.chapter, verse: p.verse, verseEnd: p.verseEnd, subverse: p.subverse, approximate: p.approximate, more: p.more, label: p.label };
  }
  const r = idx.rev[to + '>' + from + '|' + chapter + '|' + verse];
  if (r) return { chapter: r.chapter, verse: r.verse, subverse: '', approximate: false, split: !!r.split, spanStart: r.spanStart, spanEnd: r.spanEnd, label: r.chapter + ':' + r.verse };
  return undefined;
}

// One hop where exactly one side is the pivot. No recorded edge usually
// means "same number in both" — but NOT if the identically-numbered
// pivot address is itself renumbered in the other tradition, which
// proves the two aren't the same verse. Psalms is full of this: standard
// 23:1 is Vulgate 22:1, and nothing in the Vulgate is 23:1 by way of
// standard 23:1 — returning identity there would silently point at the
// wrong psalm.
function pivotStep(idx, chapter, verse, from, to) {
  const e = directEdge(idx, chapter, verse, from, to);
  if (e) return e.noEquivalent ? null : e;
  if (idx.claimed[to + '>' + from + '|' + chapter + '|' + verse]) return null;
  return identityRef(chapter, verse);
}

// Resolves a verse from one versification family to another. from/to are
// 'MT' (pivot), 'LXX' or 'VUL'.
//
// Order matters: an explicit direct edge for this exact address wins,
// then the pivot hop. Checking per-address rather than per-tradition-pair
// is deliberate — a manual file holding a dozen LXX->VUL edges for
// Sirach 33-36 must not divert every other verse in the book away from
// the pivot route.
//
// Returns { chapter, verse, subverse, approximate, label } or null when
// there's no usable equivalent (a genuine content gap, or a passage too
// scrambled to point at one cell).
function convertVerse(idx, chapter, verse, from, to) {
  if (from === to) return identityRef(chapter, verse);

  const e = directEdge(idx, chapter, verse, from, to);
  if (e) return e.noEquivalent ? null : e;

  if (from === PIVOT_VERSIFICATION || to === PIVOT_VERSIFICATION) {
    return pivotStep(idx, chapter, verse, from, to);
  }

  const mid = pivotStep(idx, chapter, verse, from, PIVOT_VERSIFICATION);
  if (!mid) return null;
  const out = pivotStep(idx, mid.chapter, mid.verse, PIVOT_VERSIFICATION, to);
  if (!out) return null;
  // Uncertainty accumulates: if either leg was a range or a scramble,
  // the result is approximate even when the other leg was exact.
  out.approximate = !!(out.approximate || mid.approximate);
  return out;
}

// Whole-chapter references (build_xrefs.py's verse-0 sentinel). Probes
// the first few verses rather than just v.1 — in a psalm where the
// Vulgate counts the superscription separately, v.1 is exactly the verse
// that maps oddly while v.2 onward are a clean offset.
function convertChapter(idx, chapter, from, to) {
  if (from === to) return chapter;
  for (let v = 1; v <= 4; v++) {
    const r = convertVerse(idx, chapter, v, from, to);
    if (r && !r.approximate) return r.chapter;
  }
  return chapter; // nothing usable — assume the chapter number is shared
}

// Converts a stretch of verses inside one chapter, verse by verse (where the
// order differs, a verse between the ends can land outside them). Returns
// { chapter, verse, verseEnd, approximate }, verseEnd null for one verse, or
// null when nothing in the stretch has an equivalent. What lands in another
// chapter than the first convertible verse is left out and flagged.
function convertSpan(idx, chapter, verse, verseEnd, from, to) {
  const end = verseEnd && verseEnd > verse ? verseEnd : verse;
  if (from === to) return { chapter, verse, verseEnd: end > verse ? end : null, approximate: false };
  let out = null, approximate = false;
  for (let v = verse; v <= end; v++) {
    const c = convertVerse(idx, chapter, v, from, to);
    if (!c || (out && c.chapter !== out.chapter)) { approximate = true; continue; }
    if (c.approximate) approximate = true;
    const last = c.verseEnd || c.verse;
    if (!out) out = { chapter: c.chapter, lo: c.verse, hi: last };
    else { out.lo = Math.min(out.lo, c.verse); out.hi = Math.max(out.hi, last); }
  }
  if (!out) return null;
  return { chapter: out.chapter, verse: out.lo, verseEnd: out.hi > out.lo ? out.hi : null, approximate };
}

// One entry per place: references to overlapping verses of one chapter become
// a single reference covering all of them (a verse inside a span disappears
// into the span), which keeps every open-passage verse it is tied to in
// `from`. Whole-chapter references (verse 0) and ones with no equivalent verse
// are only merged with their own kind. Rows: { book, chapter, verse, verseEnd,
// votes, approximate, noEquivalent, versification, raw: {chapter, verse,
// verseEnd}, from: [...] }. Returns them best-voted first.
function mergeReferences(rows) {
  const groups = new Map();
  rows.forEach((r) => {
    const key = r.noEquivalent
      ? ['none', r.versification, r.book, r.raw.chapter].join('|')
      : [r.verse ? 'verse' : 'chapter', r.book, r.chapter].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  });
  const merged = [];
  groups.forEach((list) => {
    list.sort((a, b) => a.verse - b.verse);
    let cur = null;
    list.forEach((r) => {
      const end = r.verseEnd || r.verse;
      if (!cur || r.verse > cur.end) merged.push(cur = { first: r, end, rows: [] });
      cur.end = Math.max(cur.end, end);
      cur.rows.push(r);
    });
  });
  return merged.map(({ first, end, rows: list }) => {
    const top = list.reduce((a, b) => (b.votes > a.votes ? b : a));
    // The source's own numbering, over every row that shares the top row's.
    const raws = list.filter(r => r.versification === top.versification && r.raw.chapter === top.raw.chapter).map(r => r.raw);
    const seen = new Set(), from = [];
    list.forEach(r => r.from.forEach((f) => {
      const k = [f.bookKey, f.chapter, f.start, f.end, f.direction].join('|');
      if (!seen.has(k)) { seen.add(k); from.push(f); }
    }));
    return {
      book: first.book,
      chapter: first.chapter,
      verse: first.verse,
      verseEnd: end > first.verse ? end : null,
      votes: top.votes,
      approximate: list.some(r => r.approximate),
      noEquivalent: !!first.noEquivalent,
      versification: top.versification,
      raw: {
        chapter: top.raw.chapter,
        verse: Math.min(...raws.map(x => x.verse)),
        verseEnd: Math.max(...raws.map(x => x.verseEnd || x.verse)),
      },
      from,
    };
  }).sort((a, b) => b.votes - a.votes);
}

// Strong's numbers proper only ever look like G1234 / H1234, optionally
// with a trailing disambiguation letter (e.g. H1234a). L and S extend the
// same shape to synthetic IDs for languages Strong's never covered: L for
// Latin (Lewis & Short, sequential IDs assigned at import time) and S for
// Syriac (SEDRA's own lexeme IDs, reused as-is so they stay stable across
// re-imports). Everything downstream — lookup, lexeme matching, the
// occurrences index — treats these exactly like a real Strong's number;
// only the letter says which vocabulary/lexicon a given ID belongs to.
const STRONG_RE = /^[GHLS]\d{1,6}[A-Za-z]?$/;

const EMPTY_VERSIFICATION_INDEX = buildVersificationIndex([]);

function createQueries(db) {
  const translationCols = db.prepare('PRAGMA table_info(translations)').all().map(c => c.name);
  const hasCopyrightCols = translationCols.includes('copyright_short') && translationCols.includes('license_text');
  // 'MT' (English/KJV-standard chapter:verse — KJV, ESV, NASB, etc. —
  // read as "standard", not "Masoretic"; see PIVOT_VERSIFICATION above),
  // 'LXX' (Septuagint-tradition, Greek chapter:verse — Brenton, NETS,
  // Swete, etc.), or 'VUL' (Vulgate/Douay-Rheims chapter:verse). NULL for
  // anything else (NT-only translations, or a bible.sqlite built before
  // this column existed) — a missing value is treated as 'MT' throughout
  // (translationVersification below), since that's the overwhelming
  // majority.
  const hasVersificationCol = translationCols.includes('versification');

  // Optional per-translation "About this translation" HTML — shown on
  // the new-tab page for whichever translation the new tab defaults to.
  // Same graceful-degradation pattern as the columns above: a
  // bible.sqlite built before this existed just won't have anything to
  // show there, rather than breaking startup.
  const hasInfoHtmlCol = translationCols.includes('info_html');

  // Distinguishes a psalm superscription/descriptive title (USFM \d, MT
  // style) from an ordinary section heading, both of which otherwise share
  // the words.hdg column — see build_db.py's migration and import_usfm.py.
  // Same graceful-degradation pattern: a bible.sqlite built before this
  // existed just renders every heading as a plain section heading.
  const wordCols = db.prepare('PRAGMA table_info(words)').all().map(c => c.name);
  const hasHdgTypeCol = wordCols.includes('hdg_type');
  // Words in passages with no Hebrew behind them (see build_db.py). Same: an
  // older database just has nothing to color.
  const hasNoHebrewCol = wordCols.includes('no_hebrew');

  const searchReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'verses_fts'"
  ).get().n > 0;

  const lexiconReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name IN ('lexicon_words', 'lexicon_entries', 'lexicon_sources')"
  ).get().n === 3;

  // Built by build_word_index.py — powers the "All occurrences" sidebar.
  // Optional like verses_fts: a bible.sqlite built before this existed
  // just won't offer the feature rather than breaking everything else.
  const occurrencesReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name IN ('lexicon_word_occurrences', 'lexicon_gloss_stats')"
  ).get().n === 2;

  // Built by build_word_relations.py + build_word_families.py from open
  // lexicon data (Strong's derivations, Abbott-Smith, Wiktionary via
  // kaikki.org) — powers the Occurrences sidebar's opt-in "Include related
  // words" panel. Optional like the tables above: without it
  // getWordOccurrences simply returns family: null and the panel never
  // appears. lexicon_word_pos (token-derived part of speech) is optional
  // on top of that; members just show no POS label without it.
  const familyReady = occurrencesReady && db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name = 'lexicon_word_family'"
  ).get().n > 0;
  const posReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name = 'lexicon_word_pos'"
  ).get().n > 0;

  // Built by build_versification_index.py from STEPBible's TVTMS data
  // (CC BY 4.0) — powers the compare view's "Align verse numbers" option
  // and versification-aware cross references for translations whose
  // chapter:verse numbering diverges (MT/LXX/VUL). Optional like the
  // tables above: a bible.sqlite built before this existed just won't
  // offer the feature.
  //
  // Two shapes are recognized. `versification_links` is the current
  // edge-list table. `versification_diffs` may be either an old (v0/v1)
  // real table from a bible.sqlite that hasn't been rebuilt since, or —
  // on a database that HAS been rebuilt — a compat VIEW that
  // build_versification_index.py leaves in place over versification_links
  // (pivot-anchored rows only, no direct LXX<->VUL edges) for any query
  // that still uses the old name. Prefer the real edge table when both
  // exist.
  const hasVersificationLinks = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'versification_links'"
  ).get().n === 1;
  const hasVersificationDiffsCompat = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type IN ('table','view') AND name = 'versification_diffs'"
  ).get().n === 1;
  const versificationReady = hasVersificationLinks || hasVersificationDiffsCompat;

  // Built by build_xrefs.py from a book/chapter/verse cross-reference
  // dataset (e.g. openbible.info) — powers the reading pane's Cross
  // References sidebar tab. Optional like the tables above: a
  // bible.sqlite that never had build_xrefs.py run against it just
  // won't offer the feature.
  const xrefsReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name = 'cross_references'"
  ).get().n > 0;

  // verse_text (built by build_search_index.py, same as verses_fts) is
  // what lets a cross-reference target actually show its own verse text
  // rather than just a bare reference — but it's a *separate* optional
  // table from cross_references itself: a bible.sqlite can easily have
  // one pipeline run and not the other. Checked independently so xrefsReady
  // (whether the feature exists at all) doesn't get tangled up with
  // whether readable snippets happen to be available too — see
  // crossReferences below, which drops the text subquery (and, to keep
  // its placeholder count matching, the translationId argument) entirely
  // when this is false rather than erroring on a missing table.
  const verseTextReady = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
    "AND name = 'verse_text'"
  ).get().n > 0;

  // words.strong is sometimes stored bare ('3056') rather than prefixed
  // ('G3056') — words.lang already disambiguates Greek/Hebrew, so some
  // interlinear source data skips the letter on the token table even
  // though lexicon_words.strong is always prefixed. This normalizes
  // words.strong to the prefixed form at query time, both for the
  // lexicon join and for the value actually returned to callers.
  const NORMALIZED_WORD_STRONG =
    "(CASE WHEN words.strong LIKE 'G%' OR words.strong LIKE 'H%' THEN words.strong " +
    "ELSE (CASE WHEN words.lang = 'Hebrew' THEN 'H' ELSE 'G' END) || words.strong END)";
  // Same expression, aliased for the "w" table alias used in the
  // per-occurrence exact-gloss subquery below (see wordOccurrences).
  const NORMALIZED_WORD_STRONG_W = NORMALIZED_WORD_STRONG.replace(/words\./g, 'w.');

  // Separates individual glosses within the GROUP_CONCAT'd string built by
  // the wordOccurrences query below. Uses the ASCII Unit Separator (0x1F)
  // rather than a printable character like ',' or ';' since those can
  // legitimately appear inside a gloss/short phrase itself.
  const GLOSS_SEP = '\u001f';

  // A gloss cell in words/edits can carry a bracket- or brace-wrapped
  // "supplied" portion (e.g. "the [one]", "sun {to rise}") — see
  // renderGlossHtml in index.html. build_word_index.py strips these
  // (and normalizes whitespace) before aggregating into
  // lexicon_gloss_stats, so the gloss-filter chips shown in the
  // Occurrences sidebar are always bracket-free. The per-occurrence
  // glosses returned below come straight from words/edits instead, so
  // they need the same stripping applied here — otherwise a chip like
  // "one" never matches an occurrence whose raw gloss is "the [one]",
  // and the filter silently shows zero matches for every occurrence.
  function stripGlossBrackets(s){
    return s.replace(/[[\]{}]/g, '').replace(/\s+/g, ' ').trim();
  }

  // Builds the word-level SELECT shared by bookWords and chapterWords.
  // extraWhere is '' or an extra AND-clause with its own placeholders,
  // appended after the translation/book conditions.
  function bookWordsSql(extraWhere) {
    return (
      'SELECT verses.chapter AS chapter, verses.verse AS verse, books.name AS book, ' +
      '       words.lang AS lang, words.original AS original, words.translit AS translit, ' +
      '       words.parsing AS parsing, ' + NORMALIZED_WORD_STRONG + ' AS strong, words.gloss AS gloss, ' +
      '       words.lemma AS wordLemma, ' +
      '       words.beg_q AS begQ, words.pnc AS pnc, words.end_q AS endQ, words.end_text AS endText, ' +
      '       words.footnote AS footnote, words.hdg AS hdg, ' +
      (hasHdgTypeCol ? 'words.hdg_type AS hdgType, ' : '') +
      (hasNoHebrewCol ? 'words.no_hebrew AS noHebrew, ' : '') +
      'words.crossref AS crossref, ' +
      '       words.par_classes AS parClasses, edits.gloss AS editGloss' +
      (lexiconReady ?
        ', lw.lexeme AS lexLexeme, lw.translit AS lexTranslit, ' +
        'lw.pronunciation AS lexPronunciation, lw.short_gloss AS lexShortGloss'
        : '') + ' ' +
      'FROM verses ' +
      'JOIN books ON books.id = verses.book_id ' +
      'JOIN words ON words.verse_id = verses.id ' +
      'LEFT JOIN edits ON edits.word_id = words.id ' +
      (lexiconReady ? 'LEFT JOIN lexicon_words lw ON lw.strong = ' + NORMALIZED_WORD_STRONG + ' ' : '') +
      'WHERE verses.translation_id = ? ' +
      '  AND verses.book_id IN (SELECT id FROM books WHERE lower(name) = ?) ' +
      extraWhere +
      'ORDER BY verses.chapter, verses.verse, words.position'
    );
  }

  const stmts = {
    listTranslations: db.prepare(
      'SELECT id, code, name, language' +
      (hasCopyrightCols ? ', copyright_short, license_text' : '') +
      (hasVersificationCol ? ', versification' : '') +
      (hasInfoHtmlCol ? ', info_html' : '') +
      ' FROM translations ORDER BY id'
    ),

    // Every word of a book (bookWords) or of a chapter range within it
    // (chapterWords, which takes two extra bound parameters: first and
    // last chapter). The book is matched with `book_id IN (SELECT ...)`
    // rather than `lower(books.name) = ?` directly on the joined rows:
    // wrapping a column in lower() makes it impossible for SQLite to use
    // an index on it, so the old form had to look at every verse row in
    // the table for the translation. Resolving the (tiny) books table
    // first turns that into a plain book_id lookup — same rows out, far
    // fewer read. IN rather than = so a books table that ever holds two
    // rows with the same name still returns both.
    bookWords: db.prepare(bookWordsSql('')),
    chapterWords: db.prepare(bookWordsSql('AND verses.chapter BETWEEN ? AND ? ')),

    availableBooks: db.prepare(
      'SELECT books.name AS name FROM books ' +
      'JOIN verses ON verses.book_id = books.id ' +
      'WHERE verses.translation_id = ? ' +
      'GROUP BY books.id ORDER BY books.book_order'
    ),

    // Every (chapter, verse) that actually exists for one book+translation,
    // straight off the verses table (one row per verse) rather than words
    // (one row per *word*, often 10-20x more rows). Backs the browse-by-
    // book popover's chapter grid and per-chapter verse grid, both of
    // which only ever needed chapter/verse *numbers* and previously had
    // to pull through getBookWords/ensureBookLoaded (every word of the
    // whole book) just to derive them client-side. Deliberately not
    // collapsed to a per-chapter MAX(verse) here — verse numbers aren't
    // guaranteed gap-free, so the client still needs the exact list (see
    // ensureVerseList's comment in index.html). Order matches bookWords'
    // own (chapter, verse) ordering.
    bookStructure: db.prepare(
      'SELECT verses.chapter AS chapter, verses.verse AS verse ' +
      'FROM verses ' +
      'WHERE verses.translation_id = ? ' +
      '  AND verses.book_id IN (SELECT id FROM books WHERE lower(name) = ?) ' +
      '  AND EXISTS (SELECT 1 FROM words WHERE words.verse_id = verses.id) ' +
      'ORDER BY verses.chapter, verses.verse'
    ),

    // search is intentionally NOT a single fixed prepared statement — see
    // getSearchStmt below. A bible.sqlite built before search support
    // existed just won't offer the feature (searchReady stays false)
    // rather than breaking everything else.

    // Only prepared when the lexicon tables exist. One lemma can have
    // several dictionary entries (one per source); this returns one row
    // per entry, grouped into { lemma, entries[] } below.
    lexiconEntry: lexiconReady ? db.prepare(
      'SELECT lw.strong AS strong, lw.lexeme AS lexeme, lw.translit AS translit, ' +
      '       lw.pronunciation AS pronunciation, lw.short_gloss AS shortGloss, ' +
      '       ls.code AS lexiconCode, ls.name AS lexiconName, ls.copyright AS lexiconCopyright, le.entry_html AS entryHtml ' +
      'FROM lexicon_words lw ' +
      'LEFT JOIN lexicon_entries le ON le.strong_id = lw.id ' +
      'LEFT JOIN lexicon_sources ls ON ls.id = le.source_id ' +
      'WHERE lw.strong = ?'
    ) : null,

    // Exact match against a dictionary lexeme (the lemma spelling
    // lexicon_words.lexeme itself carries, e.g. "\u03bb\u03cc\u03b3\u03bf\u03c2" or
    // "\u05d0\u05b1\u05dc\u05b9\u05d4\u05b4\u05d9\u05dd") — powers the "paste a lexeme" half of
    // resolveLexicalQuery below. Usually one row; more than one only
    // when two Strong's numbers happen to share an identical spelling
    // (homographs), which the caller surfaces as a pick-one list rather
    // than guessing. totalOccurrences is only meaningful once
    // occurrencesReady — NULL otherwise, and toCandidate() below treats
    // that as 0 for sorting purposes.
    lexemeExact: lexiconReady ? db.prepare(
      'SELECT lw.strong AS strong, lw.lexeme AS lexeme, lw.translit AS translit, ' +
      '       lw.short_gloss AS shortGloss' +
      (occurrencesReady ?
        ', (SELECT SUM(o.occurrence_count) FROM lexicon_word_occurrences o WHERE o.strong = lw.strong) AS totalOccurrences'
        : ', NULL AS totalOccurrences') + ' ' +
      'FROM lexicon_words lw WHERE lw.lexeme = ? ' +
      'ORDER BY totalOccurrences DESC'
    ) : null,

    // A word with no Strong's number of its own (e.g. a supplied word,
    // or interlinear data that simply never tagged it) can\u2019t be looked
    // up by strong or matched against a dictionary lexeme directly \u2014
    // but its own literal spelling (words.original) may recur elsewhere
    // in the text on tokens that *do* carry a Strong's number. This
    // finds every Strong's number that literal spelling maps to
    // elsewhere, most-attested first, so the caller can either jump
    // straight to the one clear match or offer the handful of
    // candidates to pick from \u2014 see resolveLexicalQuery.
    strongsByLiteralText: lexiconReady ? db.prepare(
      'WITH matches AS (' +
      '  SELECT ' + NORMALIZED_WORD_STRONG + ' AS strong, COUNT(*) AS matchCount ' +
      '  FROM words WHERE words.original = ? ' +
      '  GROUP BY ' + NORMALIZED_WORD_STRONG +
      ') ' +
      'SELECT m.strong AS strong, m.matchCount AS matchCount, lw.lexeme AS lexeme, ' +
      '       lw.translit AS translit, lw.short_gloss AS shortGloss' +
      (occurrencesReady ?
        ', (SELECT SUM(o.occurrence_count) FROM lexicon_word_occurrences o WHERE o.strong = m.strong) AS totalOccurrences'
        : ', NULL AS totalOccurrences') + ' ' +
      'FROM matches m LEFT JOIN lexicon_words lw ON lw.strong = m.strong ' +
      'WHERE m.strong IS NOT NULL ' +
      'ORDER BY COALESCE(totalOccurrences, m.matchCount) DESC ' +
      'LIMIT 25'
    ) : null,

    // Substring search across lexicon_words — the fallback of last resort
    // in resolveLexicalQuery, used when a pasted query isn't a Strong's
    // number, doesn't match a lexeme exactly, and doesn't match any
    // words.original text either. Matches lexeme, translit, or
    // short_gloss so "search by lexeme" also works for someone typing a
    // partial spelling, a transliteration, or an English gloss word they
    // remember rather than the exact original-language spelling. Ranked
    // by total occurrences (falling back to 0 for lexicon entries that
    // predate the occurrences index) so common words surface first.
    // LIMIT is deliberately tighter than strongsByLiteralText's 25 — a
    // substring match against a whole lexicon can return far more
    // plausible-looking hits than an exact literal-text match can.
    lexiconFuzzySearch: lexiconReady ? db.prepare(
      'SELECT lw.strong AS strong, lw.lexeme AS lexeme, lw.translit AS translit, ' +
      '       lw.short_gloss AS shortGloss' +
      (occurrencesReady ?
        ', (SELECT SUM(o.occurrence_count) FROM lexicon_word_occurrences o WHERE o.strong = lw.strong) AS totalOccurrences'
        : ', NULL AS totalOccurrences') + ' ' +
      'FROM lexicon_words lw ' +
      'WHERE lw.lexeme LIKE ? ESCAPE \'\\\' ' +
      '   OR lw.translit LIKE ? ESCAPE \'\\\' ' +
      '   OR lw.short_gloss LIKE ? ESCAPE \'\\\' ' +
      'ORDER BY totalOccurrences DESC, lw.lexeme ASC ' +
      'LIMIT 20'
    ) : null,

    // Every distinct verse location a Strong's number occurs at, already
    // deduplicated across translations and ordered in canonical Bible
    // order by build_word_index.py. glossesAtOccurrence is the exact
    // English gloss(es) actually used for that Strong's number at that
    // specific verse in the *requested* translation (an edit's gloss
    // wins over the interlinear word's own gloss, same precedence as
    // bookWords/editGloss above) — not a guess from aggregate frequency
    // data, so the client can filter/highlight exactly rather than by
    // testing whether some plausible-looking gloss word merely appears
    // somewhere in the verse text. Not DISTINCT here — SQLite's
    // GROUP_CONCAT only allows DISTINCT with the single-argument,
    // default-separator form — so getWordOccurrences() below dedupes
    // after splitting instead.
    wordOccurrences: occurrencesReady ? db.prepare(
      'SELECT o.book_name AS book, o.book_order AS bookOrder, o.testament, o.chapter, o.verse, o.occurrence_count AS occurrenceCount, ' +
      "       COALESCE(vt.text, 'not available') AS text, " +
      '       (SELECT GROUP_CONCAT(COALESCE(e.gloss, w.gloss), \'' + GLOSS_SEP + '\') ' +
      '        FROM verses v2 ' +
      '        JOIN words w ON w.verse_id = v2.id ' +
      '        LEFT JOIN edits e ON e.word_id = w.id ' +
      '        WHERE v2.translation_id = ? AND v2.book_id = o.book_id ' +
      '          AND v2.chapter = o.chapter AND v2.verse = o.verse ' +
      '          AND ' + NORMALIZED_WORD_STRONG_W + ' = o.strong' +
      '       ) AS glossesAtOccurrence ' +
      'FROM lexicon_word_occurrences o ' +
      'LEFT JOIN verse_text vt ON vt.book_id = o.book_id AND vt.chapter = o.chapter AND vt.verse = o.verse AND vt.translation_id = ? ' +
      'WHERE o.strong = ? ' +
      'ORDER BY o.book_order, o.chapter, o.verse'
    ) : null,

    // Per-translation gloss frequency for a Strong's number, highest
    // frequency first; ties broken by translation so a given translation's
    // glosses stay grouped together.
    wordGlossStats: occurrencesReady ? db.prepare(
      'SELECT gs.translation_id AS translationId, tr.code AS translationCode, tr.name AS translationName, ' +
      '       gs.gloss AS gloss, gs.occurrence_count AS count ' +
      'FROM lexicon_gloss_stats gs ' +
      'LEFT JOIN translations tr ON tr.id = gs.translation_id ' +
      'WHERE gs.strong = ? ' +
      'ORDER BY gs.translation_id, gs.occurrence_count DESC'
    ) : null,

    // Related words for one Strong's number (see build_word_families.py for
    // what each tier means), limited to members that actually occur in the
    // occurrence index — a family member with no occurrences would be an
    // empty chip. Best part-of-speech source wins: token-derived
    // ('tokens', from the interlinear's own morphology) over Wiktionary.
    // Ordered tier first, then most frequent, so the client can cap chips
    // per tier and still show the most useful ones.
    wordFamily: familyReady ? db.prepare(
      'SELECT f.member_strong AS strong, lw.lexeme AS lexeme, f.tier AS tier, ' +
      '       f.support AS support, f.kind AS kind, f.sources AS sources, ' +
      '       (SELECT SUM(o.occurrence_count) FROM lexicon_word_occurrences o WHERE o.strong = f.member_strong) AS total' +
      (posReady
        ? ', (SELECT p.pos FROM lexicon_word_pos p WHERE p.strong = f.member_strong ' +
          "   ORDER BY CASE p.source WHEN 'tokens' THEN 0 ELSE 1 END LIMIT 1) AS pos"
        : ', NULL AS pos') + ' ' +
      'FROM lexicon_word_family f ' +
      'JOIN lexicon_words lw ON lw.strong = f.member_strong ' +
      'WHERE f.strong = ? ' +
      '  AND EXISTS (SELECT 1 FROM lexicon_word_occurrences o2 WHERE o2.strong = f.member_strong) ' +
      'ORDER BY f.tier, total DESC, lw.lexeme'
    ) : null,

    wordSelfPos: (familyReady && posReady) ? db.prepare(
      'SELECT p.pos AS pos FROM lexicon_word_pos p WHERE p.strong = ? ' +
      "ORDER BY CASE p.source WHEN 'tokens' THEN 0 ELSE 1 END LIMIT 1"
    ) : null,

    // Every recorded versification edge for one book, as { fromTradition,
    // fromChapter, fromVerse, toTradition, toRef, source }. Small (a few
    // dozen to a couple thousand rows per book) — both this server-side
    // use (getCrossReferences below) and the client (compare mode's
    // "Align verse numbers", via ensureVersificationDiffs/
    // buildVersificationIndex in index.html) load a whole book's worth
    // at once and resolve individual verses against it locally.
    //
    // Reads straight from versification_links when it exists (the
    // current, edge-list shape — see build_versification_index.py).
    // Falls back to reading through the versification_diffs compat view
    // ONLY when versification_links doesn't exist at all — i.e. this
    // bible.sqlite hasn't been rebuilt since the edge-list migration —
    // in which case only pivot-anchored (MT->tradition) rows are
    // available; there's no way to expose a direct LXX<->VUL edge
    // through the old 5-column shape.
    versificationLinks: hasVersificationLinks ? db.prepare(
      'SELECT from_tradition AS fromTradition, from_chapter AS fromChapter, from_verse AS fromVerse, ' +
      '       to_tradition AS toTradition, to_ref AS toRef, source AS source ' +
      'FROM versification_links WHERE book = ? ' +
      'ORDER BY (source = \'manual\'), from_chapter, from_verse'
    ) : (hasVersificationDiffsCompat ? db.prepare(
      "SELECT 'MT' AS fromTradition, std_chapter AS fromChapter, std_verse AS fromVerse, " +
      "       tradition AS toTradition, ref AS toRef, 'tvtms' AS source " +
      'FROM versification_diffs WHERE book = ? ORDER BY std_chapter, std_verse'
    ) : null),

    // Cross-references FROM verses [lo, hi] of one book/chapter ("outbound")
    // and those whose target overlaps them ("inbound"), all in ONE DATASET'S
    // OWN numbering (`cr.versification = ?`): getCrossReferences converts the
    // open verses into each dataset's numbering, and the results back. A
    // to_verse of 0 is build_xrefs.py's sentinel for a whole-chapter target,
    // which touches every verse of that chapter. from_verse is never a range.
    crossReferencesOutbound: xrefsReady ? db.prepare(
      'SELECT cr.rowid AS id, b.name AS book, cr.to_chapter AS chapter, cr.to_verse AS verse, ' +
      '       cr.to_verse_end AS verseEnd, cr.from_verse AS sourceVerse, cr.votes AS votes ' +
      'FROM cross_references cr ' +
      'JOIN books b ON lower(b.name) = cr.to_book ' +
      'WHERE cr.versification = ? AND cr.from_book = ? AND cr.from_chapter = ? AND cr.from_verse BETWEEN ? AND ? ' +
      'ORDER BY cr.votes DESC'
    ) : null,
    crossReferencesInbound: xrefsReady ? db.prepare(
      'SELECT cr.rowid AS id, b.name AS book, cr.from_chapter AS chapter, cr.from_verse AS verse, ' +
      '       cr.votes AS votes, ' +
      '       cr.to_verse AS targetVerseStart, COALESCE(cr.to_verse_end, cr.to_verse) AS targetVerseEnd ' +
      'FROM cross_references cr ' +
      'JOIN books b ON lower(b.name) = cr.from_book ' +
      'WHERE cr.versification = ? AND cr.to_book = ? AND cr.to_chapter = ? ' +
      '  AND (cr.to_verse = 0 OR (cr.to_verse <= ? AND ? <= COALESCE(cr.to_verse_end, cr.to_verse))) ' +
      'ORDER BY cr.votes DESC'
    ) : null,
    verseExists: db.prepare(
      'SELECT 1 FROM verses v JOIN books b ON b.id = v.book_id ' +
      'WHERE v.translation_id = ? AND lower(b.name) = ? AND v.chapter = ? AND v.verse = ?'
    ),
    lastVerseOfChapter: db.prepare(
      'SELECT max(v.verse) AS n FROM verses v JOIN books b ON b.id = v.book_id ' +
      'WHERE v.translation_id = ? AND lower(b.name) = ? AND v.chapter = ?'
    ),

    // Every distinct versification tag actually present in
    // cross_references, read once at startup rather than per request —
    // this table is populated by an offline import pipeline
    // (build_xrefs.py), not written to at runtime, so it can't go stale
    // during a server process's lifetime. Drives which datasets
    // getCrossReferences below has to query and convert.
    xrefVersifications: xrefsReady ? db.prepare(
      'SELECT DISTINCT versification FROM cross_references'
    ) : null,

    // A translation's own versification tag, defaulting 'MT' for a NULL
    // or missing value (NT-only translations, or a bible.sqlite built
    // before the column existed) — the overwhelming majority of
    // translations are English/KJV-numbered, so that's the safe default
    // rather than guessing 'LXX' or 'VUL'.
    translationByCode: db.prepare(
      'SELECT id, code, name' + (hasCopyrightCols ? ', copyright_short' : '') +
      ' FROM translations WHERE lower(code) = lower(?)'
    ),
    bookByName: db.prepare('SELECT id, name, testament FROM books WHERE lower(name) = ?'),
    translationHasBook: verseTextReady ? db.prepare(
      'SELECT 1 FROM verse_text WHERE translation_id = ? AND book_id = ? LIMIT 1'
    ) : null,
    passageVerses: verseTextReady ? db.prepare(
      'SELECT chapter, verse, text FROM verse_text WHERE translation_id = ? AND book_id = ? ' +
      '  AND chapter * 1000 + verse BETWEEN ? AND ? ORDER BY chapter, verse LIMIT ?'
    ) : null,

    translationVersification: hasVersificationCol ? db.prepare(
      'SELECT versification FROM translations WHERE id = ?'
    ) : null,

    // The text of a cross-reference's verse or span, at its place in the
    // pane's own numbering.
    verseTextAt: verseTextReady ? db.prepare(
      'SELECT vt.text AS text FROM verse_text vt JOIN books b ON b.id = vt.book_id ' +
      'WHERE vt.translation_id = ? AND lower(b.name) = ? AND vt.chapter = ? AND vt.verse = ?'
    ) : null,

    verseTextRange: verseTextReady ? db.prepare(
      'SELECT group_concat(text, \' \') AS text FROM (' +
      '  SELECT vt.text AS text FROM verse_text vt JOIN books b ON b.id = vt.book_id ' +
      '  WHERE vt.translation_id = ? AND lower(b.name) = ? AND vt.chapter = ? ' +
      '    AND vt.verse BETWEEN ? AND ? ' +
      '  ORDER BY vt.verse' +
      ')'
    ) : null
  };

  // The search statement isn't fixed like the others above because an
  // optional book: filter (see extractBookFilters in index.html) needs
  // one "?" placeholder per book in its IN clause, and that count varies
  // call to call, as does the number of words tested for an exact match.
  // Rather than reprepare from scratch on every search, this caches one
  // prepared statement per distinct combination of counts seen so far.
  //
  // verses_fts.text / .orig / .orig_x hold *folded* text (diacritics
  // stripped, or — orig_x — encoded; see build_search_index.py), so they're
  // for matching only. The text shown to the user comes from verse_text,
  // which keeps the original spelling (see mergeSearchHits). bm25
  // weights are per column in declaration order: text, orig, orig_x — the
  // exact-diacritics copy (orig_x) is match-only and doesn't affect rank.
  //
  // bm25() still ranks purely on text relevance; the book filter narrows
  // which rows verses_fts hands to bm25() in the first place; it's not
  // part of the ranking itself.
  //
  // The index stems English words, so "love" also finds "loved" — but by the
  // same rule "lording" becomes "lord" and matches every verse with "LORD" in
  // it. So a verse is ranked first by how many of the searched words it has
  // exactly as typed (exact), then by bm25. That has to happen here, before
  // LIMIT, or the exact matches are cut off among thousands of others. Each
  // word is tested against the folded text with GLOB.
  const SEARCH_LIMIT = 1000;
  const searchStmtCache = new Map();
  const EXACT_WORD_SQL = "((' ' || text || ' ' || orig || ' ') GLOB ?)";
  function getSearchStmt(bookCount, wordCount, requiredCount) {
    if (!searchReady) return null;
    const cacheKey = bookCount + ',' + wordCount + ',' + requiredCount;
    let stmt = searchStmtCache.get(cacheKey);
    if (stmt) return stmt;
    const exactSql = wordCount ? new Array(wordCount).fill(EXACT_WORD_SQL).join(' + ') : '0';
    const requiredClause = new Array(requiredCount).fill(' AND ' + EXACT_WORD_SQL).join('');
    const bookClause = bookCount > 0
      ? ' AND lower(book_name) IN (' + new Array(bookCount).fill('?').join(',') + ')'
      : '';
    stmt = db.prepare(
      'WITH hits AS MATERIALIZED (' +
      '  SELECT book_id, book_name, chapter, verse, testament, translation_id, ' + exactSql + ' AS exact, bm25(verses_fts, 1.0, 1.0, 0.0) AS rnk' +
      '  FROM verses_fts WHERE verses_fts MATCH ?' + bookClause + requiredClause +
      // The best translation's row for each verse: most exact words, then best rank.
      // Translations that number verses differently are kept apart here, since the
      // same number can be another verse in them; mergeSearchHits sorts that out,
      // which is why this returns more rows than a search shows.
      '), best AS (' +
      '  SELECT hits.*, row_number() OVER (PARTITION BY book_id, chapter, verse' + (hasVersificationCol ? ', t.versification' : '') +
      '    ORDER BY exact DESC, rnk ASC) AS nth ' +
      '  FROM hits LEFT JOIN translations t ON t.id = hits.translation_id' +
      ') ' +
      'SELECT book_id AS bookId, book_name AS book, chapter, verse, testament, translation_id AS hitTranslationId, exact, rnk AS rank ' +
      'FROM best WHERE nth = 1 ORDER BY exact DESC, rnk ASC LIMIT ' + (SEARCH_LIMIT * 4)
    );
    searchStmtCache.set(cacheKey, stmt);
    return stmt;
  }

  // The text of many verses at once: [[translationId, bookId, chapter, verse], ...]
  // in, an array of texts (or null) in the same order out. One query, because on
  // Android each one crosses from the page into the app and back.
  let versesTextStmt = null;
  function fetchVerseTexts(refs) {
    versesTextStmt = versesTextStmt || db.prepare(
      "SELECT j.key AS i, vt.text AS text FROM json_each(?) j JOIN verse_text vt " +
      "ON vt.translation_id = json_extract(j.value, '$[0]') AND vt.book_id = json_extract(j.value, '$[1]') " +
      "AND vt.chapter = json_extract(j.value, '$[2]') AND vt.verse = json_extract(j.value, '$[3]')"
    );
    const out = new Array(refs.length).fill(null);
    versesTextStmt.all(JSON.stringify(refs)).forEach(r => { out[r.i] = r.text; });
    return out;
  }

  // Search matches, best first, as verses of the open translation (tid). A match
  // in a translation with another numbering (the Hebrew Psalm 113 is the Greek
  // 112) is moved to the open one's own number for that verse, and a verse
  // matched under both numbers is listed once.
  function mergeSearchHits(hits, tid) {
    const out = [], seen = new Set(), bookIds = new Map();
    // A translation whose only Daniel is the Greek one stores it as another book (see storedBookKey).
    const ownBookId = (bk, id) => {
      if (!bookIds.has(bk)) {
        const stored = storedBookKey(tid, bk);
        bookIds.set(bk, stored === bk ? id : stmts.bookByName.get(stored).id);
      }
      return bookIds.get(bk);
    };
    for (const h of hits) {
      if (out.length === SEARCH_LIMIT + 200) break;      // a few to spare, for the ones dropped below
      const bk = h.book.toLowerCase();
      const from = bookVersification(h.hitTranslationId, bk), to = bookVersification(tid, bk);
      const at = from === to ? h : convertVerse(versificationIndexFor(bk), h.chapter, h.verse, from, to);
      // null: the open translation has no such verse, so it keeps the number it was found under.
      const bookId = ownBookId(bk, h.bookId);
      const key = at ? [bookId, at.chapter, at.verse].join('|') : [from, h.bookId, h.chapter, h.verse].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ h, at, bookId });
    }
    const active = fetchVerseTexts(out.map(({ at, bookId }) => at ? [tid, bookId, at.chapter, at.verse] : [0, 0, 0, 0]));
    const hit = fetchVerseTexts(out.map(({ h }) => [h.hitTranslationId, h.bookId, h.chapter, h.verse]));
    const rows = out.map(({ h, at }, i) => {
      const own = active[i] != null;
      return {
        book: h.book, testament: h.testament, rank: h.rank, exact: h.exact,
        chapter: own ? at.chapter : h.chapter, verse: own ? at.verse : h.verse,
        activeText: active[i], hitText: hit[i], hitTranslationCode: translationCode(h.hitTranslationId),
      };
    });
    // A verse the open translation lacks keeps another's number, which can be one
    // already listed. Best first, so what's dropped is never a better match.
    const listed = new Map();
    rows.forEach(r => { if (r.activeText != null) listed.set(r.book + '|' + r.chapter + '|' + r.verse, r); });
    return rows.filter(r => {
      if (r.activeText != null) return true;
      const ref = r.book + '|' + r.chapter + '|' + r.verse, other = listed.get(ref);
      if (other && other.exact >= r.exact) return false;
      listed.set(ref, r);
      return true;
    }).slice(0, SEARCH_LIMIT);
  }
  const translationCodes = new Map();
  function translationCode(id) {
    if (!translationCodes.has(id)) {
      const t = db.prepare('SELECT code FROM translations WHERE id = ?').get(id);
      translationCodes.set(id, t ? t.code : null);
    }
    return translationCodes.get(id);
  }

  function requireInt(value, label) {
    const n = Number(value);
    if (!Number.isInteger(n)) throw httpError(label + ' must be an integer', 400);
    return n;
  }

  // Cached once — see the comment on the xrefVersifications prepared
  // statement above for why this is safe to compute at startup rather
  // than per request.
  const xrefVersificationsCache = stmts.xrefVersifications
    ? stmts.xrefVersifications.all().map(r => r.versification)
    : [];

  // The numbering of one book of a translation: its tag's, except in Romans
  // where the closing doxology stands at 14:24-26, as in the Byzantine text
  // (HFB, MSB, WEB), instead of the standard 16:25-27. Seen from the verses
  // themselves, so no translation has to be tagged for it.
  const byzantineRomans = new Map();
  function hasByzantineRomans(tid) {
    if (!byzantineRomans.has(tid)) {
      const has = (c, v) => !!stmts.verseExists.get(tid, 'romans', c, v);
      byzantineRomans.set(tid, has(14, 24) && !has(16, 25));
    }
    return byzantineRomans.get(tid);
  }
  function bookVersification(tid, bookKey) {
    return bookKey === 'romans' && hasByzantineRomans(tid) ? 'BYZ' : translationVersification(tid);
  }

  function translationVersification(tid) {
    if (!stmts.translationVersification) return PIVOT_VERSIFICATION;
    const row = stmts.translationVersification.get(tid);
    // The numbering of this translation's own OT text ('LXX/MT' -> 'LXX');
    // the NT-expectation half of the tag only matters to reference links
    // in the client.
    return parseVersificationTag(row && row.versification).ot;
  }

  // A translation whose only Esther/Daniel is the Greek one (Brenton, HFB)
  // presents it as Esther/Daniel — see getPassage and index.html's
  // GREEK_VARIANTS_OF. Returns the key its text is stored under.
  function storedBookKey(tid, bookKey) {
    const alt = GREEK_STAND_IN[bookKey];
    if (!alt || !verseTextReady) return bookKey;
    const book = stmts.bookByName.get(bookKey);
    if (book && stmts.translationHasBook.get(tid, book.id)) return bookKey;
    const altBook = stmts.bookByName.get(alt);
    return altBook && stmts.translationHasBook.get(tid, altBook.id) ? alt : bookKey;
  }

  function fetchVerseText(tid, bookName, chapter, verseStart, verseEnd) {
    if (!verseTextReady || tid == null) return null;
    const bk = storedBookKey(tid, String(bookName).toLowerCase());
    if (verseStart === verseEnd) {
      const row = stmts.verseTextAt.get(tid, bk, chapter, verseStart);
      return row ? row.text : null;
    }
    const row = stmts.verseTextRange.get(tid, bk, chapter, verseStart, verseEnd);
    return row && row.text ? row.text : null;
  }

  // One numbering index per book, built once: versification_links comes from
  // the offline import pipeline and doesn't change while the app runs.
  const versificationIndexes = new Map();
  function versificationIndexFor(bookKey) {
    if (!versificationReady) return EMPTY_VERSIFICATION_INDEX;
    if (!versificationIndexes.has(bookKey)) {
      versificationIndexes.set(bookKey, buildVersificationIndex(stmts.versificationLinks.all(bookKey)));
    }
    return versificationIndexes.get(bookKey);
  }

  // Trims whitespace only \u2014 the original-language text itself (accents,
  // breathing marks, Hebrew niqqud) is left exactly as pasted, since
  // those distinguish one lexeme from another rather than being noise
  // to normalize away.
  function normalizeLexicalQuery(q) {
    return String(q == null ? '' : q).trim();
  }

  function looksLikeStrong(q) {
    return STRONG_RE.test(q.toUpperCase());
  }

  // Escapes SQLite LIKE wildcards (% and _) in user-typed text before it
  // goes into a LIKE pattern, so pasting something like "de_us" searches
  // for that literal underscore instead of matching any single character.
  function likeSubstring(q) {
    return '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  }

  // Shapes one row from lexemeExact/strongsByLiteralText into the
  // candidate form returned to callers: totalOccurrences falls back to
  // the row's own matchCount (how many times *this* literal spelling
  // matched, from strongsByLiteralText) when occurrencesReady is false
  // or the aggregate is otherwise unavailable, so candidates still sort
  // sensibly without the occurrence-index tables.
  function toCandidate(r) {
    return {
      strong: r.strong,
      lexeme: r.lexeme || null,
      translit: r.translit || null,
      shortGloss: r.shortGloss || null,
      totalOccurrences: r.totalOccurrences != null ? r.totalOccurrences : (r.matchCount || 0)
    };
  }

  // The shared resolution behind both searchLexicon and
  // getWordOccurrencesByQuery, so a pasted word always resolves to the
  // same Strong's number (or the same ambiguity) in either sidebar:
  //   1. A Strong's number (e.g. "G26", lowercase/whitespace tolerated)
  //      resolves directly, same as the strong-only lookups always have.
  //   2. Otherwise, an exact match against a dictionary lexeme (the
  //      lemma spelling lexicon_words.lexeme carries) \u2014 what a word
  //      *without* its own Strong's number falls back to (see
  //      db-queries.js module comment / the client's popover), and also
  //      what pasting a lemma copied from a lexicon entry hits.
  //   3. Otherwise, the literal interlinear spelling (words.original)
  //      is searched for that exact text, surfacing whichever Strong's
  //      number(s) it maps to elsewhere in the text \u2014 covers pasting an
  //      inflected form copied straight out of the reading pane, and is
  //      also exactly how a click on a strongless word resolves (its own
  //      words.original text stands in for a lexeme it doesn't have).
  //   4. Otherwise, a substring search across the lexicon's lexeme,
  //      transliteration, and short_gloss columns \u2014 this is what makes
  //      "search by lexeme" actually usable for browsing rather than
  //      requiring an exact spelling: type part of a word, a
  //      transliteration, or a remembered English gloss ("love", "agap")
  //      and get a pick-list back, the same candidate-card UI already
  //      used for homograph disambiguation in steps 2\u20133. Always returned
  //      as candidates (never auto-resolved) since a substring match
  //      inherently can't claim to be the one exact answer the way an
  //      exact lexeme/text match can.
  // Returns { query, resolved, candidates }: resolved is a single
  // Strong's number when the query was unambiguous, null otherwise (with
  // candidates listing 0 or more possibilities, most-attested first).
  function resolveLexicalQuery(rawQuery) {
    const q = normalizeLexicalQuery(rawQuery);
    if (!q) throw httpError('A word, lexeme, or Strong\u2019s number is required', 400);
    if (looksLikeStrong(q)) return { query: q, resolved: q.toUpperCase(), candidates: [] };
    if (!lexiconReady) throw httpError('Lexicon data is not available', 503);

    const lexemeRows = stmts.lexemeExact.all(q);
    if (lexemeRows.length === 1) return { query: q, resolved: lexemeRows[0].strong, candidates: [] };
    if (lexemeRows.length > 1) return { query: q, resolved: null, candidates: lexemeRows.map(toCandidate) };

    const textRows = stmts.strongsByLiteralText.all(q);
    if (textRows.length === 1) return { query: q, resolved: textRows[0].strong, candidates: [] };
    if (textRows.length > 1) return { query: q, resolved: null, candidates: textRows.map(toCandidate) };

    if (q.length >= 2) {
      const pattern = likeSubstring(q);
      const fuzzyRows = stmts.lexiconFuzzySearch.all(pattern, pattern, pattern);
      if (fuzzyRows.length) return { query: q, resolved: null, candidates: fuzzyRows.map(toCandidate) };
    }

    return { query: q, resolved: null, candidates: [] };
  }

  // Built as a named local (rather than an inline object literal returned
  // directly) purely so searchLexicon/getWordOccurrencesByQuery below can
  // call back into getLexiconEntry/getWordOccurrences via `queries.` —
  // safe regardless of whether a caller invokes the returned object's
  // methods directly or destructures them first (`this` wouldn't survive
  // the latter).
  const queries = {
    searchReady,
    lexiconReady,
    occurrencesReady,
    familyReady,
    versificationReady,
    xrefsReady,

    listTranslations() {
      const translations = stmts.listTranslations.all()
        .map(t => (hasByzantineRomans(t.id) ? { ...t, byzantineRomans: true } : t));
      return { translations, searchReady };
    },

    getBookWords(translationId, bookKey) {
      const tid = requireInt(translationId, 'translationId');
      return stmts.bookWords.all(tid, String(bookKey).toLowerCase());
    },

    // Same rows as getBookWords, but only for chapters fromChapter..toChapter
    // (inclusive). What the reading view actually asks for: a verse or a
    // chapter needs a few hundred words, not every word of Psalms.
    getChapterWords(translationId, bookKey, fromChapter, toChapter) {
      const tid = requireInt(translationId, 'translationId');
      const from = requireInt(fromChapter, 'fromChapter');
      const to = requireInt(toChapter, 'toChapter');
      if (from < 1 || to < from) throw httpError('Invalid chapter range', 400);
      return stmts.chapterWords.all(tid, String(bookKey).toLowerCase(), from, to);
    },

    getAvailableBooks(translationId) {
      const tid = requireInt(translationId, 'translationId');
      return stmts.availableBooks.all(tid).map(r => r.name.toLowerCase());
    },

    // Cheap counterpart to getBookWords for callers that only need to
    // know what chapters/verses exist, not the text itself (the browse
    // popover's chapter grid and verse grid). Returns a flat array of
    // { chapter, verse } pairs, one per verse that actually exists, in
    // canonical order.
    getBookStructure(translationId, bookKey) {
      const tid = requireInt(translationId, 'translationId');
      return stmts.bookStructure.all(tid, String(bookKey).toLowerCase());
    },

    // bookFilters is an optional array of book names (any case; matched
    // case-insensitively against verses_fts.book_name) pulled from
    // book: filters in the query — see extractBookFilters/parseSearchQuery
    // in index.html. Omit it, or pass an empty array, to search every
    // book. Several names are OR'd together (search in Genesis OR Exodus),
    // matching how book: filters are documented in the search box's help
    // tooltip.
    //
    // exactWords is an optional array of the searched words, folded like the
    // index, that should count as better matches when a verse has them exactly
    // as typed (see getSearchStmt). One starting with "=" (from a "quoted
    // phrase") must be there exactly, or the verse isn't a result. Each row's
    // `exact` says how many of them it has.
    search(matchQuery, translationId, bookFilters, exactWords) {
      if (!searchReady) throw httpError('Search index is not available', 503);
      if (!matchQuery || typeof matchQuery !== 'string') throw httpError('q is required', 400);
      const tid = requireInt(translationId, 'translationId');
      const books = Array.isArray(bookFilters)
        ? bookFilters.filter(Boolean).map(b => String(b).toLowerCase())
        : [];
      // Letters and digits only, so nothing in a word can act as a GLOB wildcard.
      const words = (Array.isArray(exactWords) ? exactWords : [])
        .map(String).filter(w => /^=?[\p{L}\p{N}]+$/u.test(w)).slice(0, 20);
      const pattern = w => '*[^a-z0-9]' + w.replace('=', '') + '[^a-z0-9]*';
      const required = words.filter(w => w[0] === '=');
      const stmt = getSearchStmt(books.length, words.length, required.length);
      try {
        return mergeSearchHits(stmt.all(...words.map(pattern), matchQuery, ...books, ...required.map(pattern)), tid);
      } catch (err) {
        // A verses_fts built before the orig/orig_x columns existed fails
        // with "no such column" — that's a stale index, not a bad query.
        if (/no such column/i.test(err.message)) {
          throw httpError('Search index is out of date \u2014 rerun build_search_index.py', 503);
        }
        // Malformed FTS5 MATCH syntax lands here as a normal SQLite error.
        err.statusCode = 400;
        throw err;
      }
    },

    getLexiconEntry(strong) {
      if (!lexiconReady) throw httpError('Lexicon data is not available', 503);
      const s = String(strong).toUpperCase();
      if (!STRONG_RE.test(s)) throw httpError('Malformed Strong\u2019s number', 400);
      const rows = stmts.lexiconEntry.all(s);
      if (!rows.length) throw httpError('No lexicon entry for ' + s, 404);
      const { strong: normalized, lexeme, translit, pronunciation, shortGloss } = rows[0];
      const entries = rows
        .filter(r => r.entryHtml)
        .map(r => ({ 
          code: r.lexiconCode, 
          name: r.lexiconName, 
          copyright: r.lexiconCopyright, 
          html: r.entryHtml 
        }));
      return { lemma: { strong: normalized, lexeme, translit, pronunciation, shortGloss }, entries };
    },

    // Unified entry point for the sidebar's lexicon search box (see
    // resolveLexicalQuery above for the three-step resolution a pasted
    // word goes through) and for looking up a word that has no Strong's
    // number of its own \u2014 the client passes that word's own literal text
    // in place of a Strong's number, which step 3 of resolveLexicalQuery
    // is exactly built to handle. Returns one of:
    //   { query, mode: 'entry', entry: {lemma, entries}, candidates: [] }
    //   { query, mode: 'candidates', entry: null, candidates: [...] }
    //   { query, mode: 'notFound', entry: null, candidates: [] }
    searchLexicon(rawQuery) {
      if (!lexiconReady) throw httpError('Lexicon data is not available', 503);
      const resolution = resolveLexicalQuery(rawQuery);
      if (resolution.resolved) {
        try {
          return { query: resolution.query, mode: 'entry', entry: queries.getLexiconEntry(resolution.resolved), candidates: [] };
        } catch (err) {
          if (err.statusCode === 404) return { query: resolution.query, mode: 'notFound', entry: null, candidates: [] };
          throw err;
        }
      }
      return {
        query: resolution.query,
        mode: resolution.candidates.length ? 'candidates' : 'notFound',
        entry: null,
        candidates: resolution.candidates
      };
    },

    // Occurrences counterpart of searchLexicon \u2014 same resolution, so the
    // Word Study and Occurrences tabs always agree on what a pasted word
    // or a strongless word's text resolves to. Returns one of:
    //   { query, mode: 'entry', data: {...getWordOccurrences result}, candidates: [] }
    //   { query, mode: 'candidates', data: null, candidates: [...] }
    //   { query, mode: 'notFound', data: null, candidates: [] }
    getWordOccurrencesByQuery(rawQuery, translationId) {
      if (!occurrencesReady) throw httpError('Occurrence index is not available', 503);
      const resolution = resolveLexicalQuery(rawQuery);
      if (resolution.resolved) {
        return { query: resolution.query, mode: 'entry', data: queries.getWordOccurrences(resolution.resolved, translationId), candidates: [] };
      }
      return {
        query: resolution.query,
        mode: resolution.candidates.length ? 'candidates' : 'notFound',
        data: null,
        candidates: resolution.candidates
      };
    },

    // Every occurrence location for a Strong's number, plus per-translation
    // gloss frequency — powers the "All occurrences" word-study sidebar.
    // Returns { strong, totalOccurrences, occurrences, glosses, family }, where
    // each occurrence now also carries a `glosses` array: the exact
    // gloss(es) used for this word at that specific verse in the
    // requested translation (see wordOccurrences above), empty if this
    // translation has no aligned word there.
    getWordOccurrences(strong, translationId) {
      if (!occurrencesReady) throw httpError('Occurrence index is not available', 503);
      const s = String(strong).toUpperCase();
      if (!STRONG_RE.test(s)) throw httpError('Malformed Strong\u2019s number', 400);
      const tid = requireInt(translationId, 'translationId');

      const occurrences = stmts.wordOccurrences.all(tid, tid, s).map(o => {
        const { glossesAtOccurrence, ...rest } = o;
        return {
          ...rest,
          glosses: glossesAtOccurrence
            ? [...new Set(glossesAtOccurrence.split(GLOSS_SEP).map(stripGlossBrackets).filter(Boolean))]
            : []
        };
      });
      const glosses = stmts.wordGlossStats.all(s);
      const totalOccurrences = occurrences.reduce((sum, o) => sum + o.occurrenceCount, 0);
      // Additive field: null when the family tables were never built (or
      // this word has no relatives), so older clients ignore it and the
      // Occurrences sidebar shows no "Include related words" panel.
      // members are { strong, lexeme, tier, support, kind, sources, total,
      // pos }; the client fetches each member's own occurrences through
      // this same function when the person opts in.
      let family = null;
      if (familyReady) {
        const members = stmts.wordFamily.all(s);
        if (members.length) {
          const selfPosRow = stmts.wordSelfPos ? stmts.wordSelfPos.get(s) : null;
          family = { selfPos: selfPosRow ? selfPosRow.pos : null, members };
        }
      }
      return { strong: s, totalOccurrences, occurrences, glosses, family };
    },

    // Every recorded versification edge for one book, as { fromTradition,
    // fromChapter, fromVerse, toTradition, toRef, source }. fromTradition
    // is almost always 'MT' (the pivot — see PIVOT_VERSIFICATION above);
    // a 'source':'manual' row may instead run directly between two
    // non-pivot traditions (e.g. LXX -> VUL) where no pivot address
    // reconciles them at all. toRef is a verbatim string from TVTMS (or
    // a manual file) — most often a plain "6:1b"/"5:32-6:1" form,
    // occasionally free text or '--' for a handful of badly-scrambled or
    // unmatched passages that the client falls back to "not available"
    // for rather than guessing. bookKey is the same lowercase book name
    // used elsewhere. (Was getVersificationDiffs before the table became
    // an edge list — renamed to match; db-client.js/index.html need the
    // matching rename.)
    getVersificationLinks(bookKey) {
      if (!versificationReady) throw httpError('Versification data is not available', 503);
      return stmts.versificationLinks.all(String(bookKey));
    },

    /* Plain verse text for parsed references (bible-refs.js parseReferenceList),
       for the embed script's popups. The references are in standard (English)
       numbering, as people cite them; for a translation whose Old Testament
       is numbered otherwise (HFB, Brenton: LXX) each end is converted first,
       so "Psalm 23" shows the shepherd psalm, not LXX Psalm 23. */
    getPassage(translationCode, refs, maxVerses = 200) {
      if (!verseTextReady) throw httpError('Verse text is not available', 503);
      const t = stmts.translationByCode.get(String(translationCode || ''));
      if (!t) throw httpError(`No translation with the code ${translationCode}`, 404);
      let left = maxVerses, truncated = false;
      const passages = refs.map((ref) => {
        const display = bookVersification(t.id, ref.bookKey);
        let book = stmts.bookByName.get(ref.bookKey);
        if (!book) return { ref, verses: [], error: `${ref.book} is not in ${t.code}` };
        // A translation whose only Esther/Daniel is the Greek one (Brenton,
        // HFB) presents it as Esther/Daniel, like index.html's
        // GREEK_VARIANTS_OF; the numbering links stay keyed on 'esther'.
        if (GREEK_STAND_IN[ref.bookKey] && !stmts.translationHasBook.get(t.id, book.id)) {
          const alt = stmts.bookByName.get(GREEK_STAND_IN[ref.bookKey]);
          if (alt && stmts.translationHasBook.get(t.id, alt.id)) book = alt;
        }
        let lo = ref.startKey, hi = ref.endKey, approximate = false, runs = null;
        if (display !== PIVOT_VERSIFICATION) {
          const idx = buildVersificationIndex(versificationReady ? queries.getVersificationLinks(ref.bookKey) : []);
          const end = (key, isEnd) => {
            const c = Math.floor(key / 1000), v = key % 1000;
            if ((isEnd && v === 999) || (!isEnd && v === 1 && ref.endKey % 1000 === 999)) {
              return convertChapter(idx, c, PIVOT_VERSIFICATION, display) * 1000 + v;
            }
            const r = convertVerse(idx, c, v, PIVOT_VERSIFICATION, display);
            if (!r) return null;
            if (r.approximate) approximate = true;
            return r.chapter * 1000 + (isEnd && r.verseEnd != null ? r.verseEnd : r.verse);
          };
          const a = end(lo, false), b = end(hi, true);
          if (a == null || b == null) return { ref, verses: [], error: `${t.code} has no equivalent of this passage` };
          let min = Math.min(a, b), max = Math.max(a, b);
          // Inside one chapter, a verse between the ends can land outside
          // them where the order differs (Malachi 4:4-6 is 3:24, 3:22, 3:23
          // in LXX numbering), so convert each one, not just the ends.
          const c1 = Math.floor(lo / 1000);
          if (c1 === Math.floor(hi / 1000) && hi % 1000 !== 999) {
            for (let v = lo % 1000 + 1; v < hi % 1000; v++) {
              const r = convertVerse(idx, c1, v, PIVOT_VERSIFICATION, display);
              if (!r) continue;
              const k = r.chapter * 1000 + r.verse, kEnd = r.chapter * 1000 + (r.verseEnd || r.verse);
              if (Math.floor(k / 1000) !== Math.floor(min / 1000) && Math.floor(k / 1000) !== Math.floor(max / 1000)) continue;
              min = Math.min(min, k); max = Math.max(max, kEnd);
            }
          }
          // A whole chapter that starts partway into a chapter of this
          // numbering (Malachi 4 is LXX 3:19-24) is that stretch, not the
          // whole of the other chapter.
          if (c1 === Math.floor(hi / 1000) && lo % 1000 === 1 && hi % 1000 === 999) {
            const first = convertVerse(idx, c1, 1, PIVOT_VERSIFICATION, display);
            if (first && first.verse > 1) {
              min = first.chapter * 1000 + first.verse; max = min;
              // ...but keeping what belongs to it before that point: a Psalm
              // title the LXX numbers as verses 1-2 links back to verse 1.
              for (let v = first.verse - 1; v >= 1; v--) {
                const back = convertVerse(idx, first.chapter, v, display, PIVOT_VERSIFICATION);
                if (!back || back.chapter !== c1) break;
                min = first.chapter * 1000 + v;
              }
              for (let v = 2; v <= 200; v++) {
                const r = convertVerse(idx, c1, v, PIVOT_VERSIFICATION, display);
                if (r && r.chapter === first.chapter) max = Math.max(max, r.chapter * 1000 + (r.verseEnd || r.verse));
              }
            }
          }
          // The end landing in an earlier chapter than the start (Romans
          // 16:20-27, where 16:25-27 are 14:24-26) makes separate stretches:
          // what lies between them isn't part of the passage.
          if (Math.floor(b / 1000) < Math.floor(a / 1000)) {
            runs = [];
            for (let c = c1; c <= Math.floor(hi / 1000); c++) {
              const from = c === c1 ? lo % 1000 : 1, to = c === Math.floor(hi / 1000) ? Math.min(hi % 1000, 200) : 200;
              for (let v = from; v <= to; v++) {
                const r = convertVerse(idx, c, v, PIVOT_VERSIFICATION, display);
                if (!r) continue;
                const k = r.chapter * 1000 + r.verse, kEnd = r.chapter * 1000 + (r.verseEnd || r.verse), run = runs[runs.length - 1];
                if (run && k >= run[0] && k <= run[1] + 1) run[1] = Math.max(run[1], kEnd);
                else runs.push([k, kEnd]);
              }
            }
            min = runs[0][0]; max = runs[0][1];
          }
          lo = min; hi = max;
        }
        const verses = left > 0
          ? (runs || [[lo, hi]]).flatMap(([from, to]) => stmts.passageVerses.all(t.id, book.id, from, to, left + 1)) : [];
        if (verses.length > left) { verses.length = left; truncated = true; }
        left -= verses.length;
        const out = { ref, verses };
        if (!verses.length && !truncated && left > 0) out.error = `${t.code} has no text for this passage`;
        if (lo !== ref.startKey || hi !== ref.endKey) {
          out.numbered = { chapter: Math.floor(lo / 1000), verse: lo % 1000, versification: display };
        }
        if (approximate) out.approximate = true;
        return out;
      });
      return {
        translation: { code: t.code, name: t.name, copyright: t.copyright_short || '' },
        passages,
        truncated,
      };
    },

    // Cross-references touching the open (or selected) verses. `passages` is
    // [{ bookKey, chapter, fromVerse, toVerse }], each inside one chapter and
    // in the translation's own numbering. Returns { references }, best-voted
    // first, each place once (see mergeReferences), in that same numbering:
    //   { book, chapter, verse, verseEnd, votes, text, approximate,
    //     noEquivalent, sourceLabel, from }
    // `from` lists the verses of the open passage it is tied to: { bookKey,
    // chapter, start, end, direction }, direction 'out' (the open verse has
    // the reference) or 'in' (the other passage refers here); start 0 is the
    // whole chapter. verse 0 is a whole-chapter reference. `sourceLabel` is
    // the reference as the source numbers it, when that numbering is another.
    //
    // cross_references holds rows in several numbering traditions, so every
    // dataset is queried in its own numbering and converted back. The two
    // sides of a reference are different books, and each is converted with ITS
    // OWN book's numbering links: Matthew 6:6 -> Psalm 145:18 (MT) needs the
    // Psalms table to become 144:18 in an LXX-numbered Old Testament.
    getCrossReferences(translationId, passages) {
      if (!xrefsReady) throw httpError('Cross-reference data is not available', 503);
      const tid = requireInt(translationId, 'translationId');
      if (!Array.isArray(passages) || !passages.length) throw httpError('No passage given', 400);
      const rows = [];

      passages.forEach((p) => {
        const bk = String(p.bookKey).toLowerCase();
        const ch = requireInt(p.chapter, 'chapter');
        const fv = requireInt(p.fromVerse, 'fromVerse');
        const tv = requireInt(p.toVerse, 'toVerse');
        const idx = versificationIndexFor(bk);
        const display = bookVersification(tid, bk);

        xrefVersificationsCache.forEach((ds) => {
          // The passage in the dataset's numbering, as runs of verses: one
          // Psalm of the LXX can be two of the MT (9 = 9-10).
          let runs = [];
          if (ds === display) runs = [{ chapter: ch, lo: fv, hi: tv }];
          else {
            const last = stmts.lastVerseOfChapter.get(tid, storedBookKey(tid, bk), ch).n;
            const hi = Math.min(tv, last || 200);
            for (let v = fv; v <= hi; v++) {
              const c = convertVerse(idx, ch, v, display, ds);
              if (!c) continue;
              const end = c.verseEnd || c.verse, run = runs[runs.length - 1];
              if (run && run.chapter === c.chapter && c.verse >= run.lo && c.verse <= run.hi + 1) run.hi = Math.max(run.hi, end);
              else runs.push({ chapter: c.chapter, lo: c.verse, hi: end });
            }
          }

          const seenOut = new Set(), seenIn = new Set();
          const add = (r, from) => {
            const other = versificationIndexFor(r.book.toLowerCase());
            const shown = bookVersification(tid, r.book.toLowerCase());
            const raw = { chapter: r.chapter, verse: r.verse, verseEnd: r.verseEnd > r.verse ? r.verseEnd : null };
            const to = r.verse
              ? convertSpan(other, r.chapter, r.verse, raw.verseEnd, ds, shown)
              : { chapter: convertChapter(other, r.chapter, ds, shown), verse: 0, verseEnd: null, approximate: false };
            rows.push({
              book: r.book, votes: r.votes, versification: ds, raw,
              ...(to || { chapter: raw.chapter, verse: raw.verse, verseEnd: raw.verseEnd, approximate: false }),
              noEquivalent: !to,
              from: [from],
            });
          };

          runs.forEach((run) => {
            stmts.crossReferencesOutbound.all(ds, bk, run.chapter, run.lo, run.hi).forEach((r) => {
              if (seenOut.has(r.id)) return;
              seenOut.add(r.id);
              const src = convertSpan(idx, run.chapter, r.sourceVerse, null, ds, display);
              const ok = src && src.chapter === ch;
              // Only the open part, where one verse of the source is several here.
              const start = ok ? Math.max(src.verse, fv) : fv;
              const end = ok ? Math.min(src.verseEnd || src.verse, tv) : tv;
              add(r, { bookKey: bk, chapter: ch, start, end: Math.max(start, end), direction: 'out' });
            });
            stmts.crossReferencesInbound.all(ds, bk, run.chapter, run.hi, run.lo).forEach((r) => {
              if (seenIn.has(r.id)) return;
              seenIn.add(r.id);
              const target = r.targetVerseStart
                ? convertSpan(idx, run.chapter, r.targetVerseStart, r.targetVerseEnd, ds, display) : null;
              const from = !r.targetVerseStart ? { chapter: ch, start: 0, end: 0 }
                : target ? { chapter: target.chapter, start: target.verse, end: target.verseEnd || target.verse }
                : { chapter: ch, start: fv, end: tv };
              add(r, { bookKey: bk, ...from, direction: 'in' });
            });
          });
        });
      });

      return {
        references: mergeReferences(rows).map(({ raw, versification, ...r }) => ({
          ...r,
          sourceLabel: versification === bookVersification(tid, r.book.toLowerCase()) ? null
            : raw.chapter + (raw.verse ? ':' + raw.verse + (raw.verseEnd > raw.verse ? '–' + raw.verseEnd : '') : ''),
          text: r.verse && !r.noEquivalent ? fetchVerseText(tid, r.book, r.chapter, r.verse, r.verseEnd || r.verse) : null,
        })),
      };
    }
  };

  return queries;
}

module.exports = {
  createQueries,
  STRONG_RE,
  // Pure versification helpers, exported for unit testing (and in case
  // main.js/server.js ever need to convert a reference outside the
  // context of a getCrossReferences call). index.html carries its own
  // copy for compare mode's client-side resolution — see the block
  // comment above PIVOT_VERSIFICATION.
  PIVOT_VERSIFICATION,
  parseVersificationTag,
  parseVersificationRef,
  buildVersificationIndex,
  convertVerse,
  convertSpan,
  convertChapter,
  mergeReferences
};
