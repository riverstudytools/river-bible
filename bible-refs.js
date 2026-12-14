/* Bible reference parsing, shared by River's page (index.html), its server
   (server.js: /api/passage) and the embed script (embed.js).

   In a browser this file defines one global, RiverRefs; under Node it is a
   CommonJS module. It has no dependencies and touches no DOM.

   A parsed reference looks like
     { book: 'John', bookKey: 'john', startKey: 3016, endKey: 3018, chapterStart: 3, chapterEnd: 3 }
   where a key is chapter * 1000 + verse (verse 999 = to the end of the chapter). */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RiverRefs = api;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

/* ---------------- canonical Protestant book order & abbreviations ---------------- */

var BOOKS = [
  'Genesis','Exodus','Leviticus','Numbers','Deuteronomy','Joshua','Judges','Ruth',
  '1 Samuel','2 Samuel','1 Kings','2 Kings','1 Chronicles','2 Chronicles','Ezra','Nehemiah',
  'Esther','Job','Psalms','Proverbs','Ecclesiastes','Song of Solomon','Isaiah','Jeremiah',
  'Lamentations','Ezekiel','Daniel','Hosea','Joel','Amos','Obadiah','Jonah','Micah','Nahum',
  'Habakkuk','Zephaniah','Haggai','Zechariah','Malachi',
  'Matthew','Mark','Luke','John','Acts','Romans','1 Corinthians','2 Corinthians','Galatians',
  'Ephesians','Philippians','Colossians','1 Thessalonians','2 Thessalonians','1 Timothy',
  '2 Timothy','Titus','Philemon','Hebrews','James','1 Peter','2 Peter','1 John','2 John',
  '3 John','Jude','Revelation'
];
var BOOK_ORDER = {};
BOOKS.forEach(function(b, i){ BOOK_ORDER[b.toLowerCase()] = i; });

// Books with only one chapter — chapter 1 is implied, so a number typed
// after the book name (with no colon) names a verse rather than a
// chapter, and a bare book name with nothing after it means the whole
// (single) chapter. See parseReference and the browse popover below.
var SINGLE_CHAPTER_BOOKS = { 'obadiah':true, 'philemon':true, '2 john':true, '3 john':true, 'jude':true };

// "Psalms" is the book's name, but a *specific* psalm is conventionally
// cited in the singular ("Psalm 23", not "Psalms 23") — everywhere a book
// name is paired with a chapter (or chapter:verse) number, run it through
// this first. Left as "Psalms" when the book stands alone (e.g. browse's
// book grid, or the chapters-step breadcrumb before a chapter is picked).
function bookChapterLabel(book){
  return book === 'Psalms' ? 'Psalm' : book;
}

// Finds "Book chapter:verse[-verse]" style references inside arbitrary
// text (footnotes, cross-reference lines, lexicon entries) and wraps
// each one in a clickable button, so clicking it can open that passage
// as a new tab instead of just being inert text. Matches either a
// canonical book spelled out in full ("Matthew 2:4") or a classical
// lexicon-style abbreviation ("Mt 2:4", "II Mac 1:10", "I Ki 2:10") —
// permissively enough that plain prose that merely looks book-shaped can
// match too, but linkifyReferences below only turns a match into a link
// once resolveCanonicalBook actually confirms it against every known
// alias (not just the ones spelled out here), so an accidental match
// that isn't really a book reference is left as plain text instead of
// becoming a broken link. A verse number may carry a trailing lettered
// subverse ("46a", "46b" — LXX 1 Kings 3 style); parseReference strips
// the letter when resolving, since the importer merges those into one
// printed verse rather than storing them as separate verse rows.
var VERSE_REF_RE = (function(){
  var names = BOOKS.slice().sort(function(a, b){ return b.length - a.length; })
    .map(function(b){ return b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); });
  var abbrev = '(?:[123]|I{1,3})?\\s*[A-Za-z]{1,20}\\.?';
  // After the first chapter:verse (with its own optional dash range),
  // allow further comma-separated pieces — "13", "22:5", "21-23" — with
  // an optional "and" before the last one, so "Ezekiel 20:11, 13, and 21"
  // is recognized (and linked) as a single reference; parseReferenceList
  // above understands the "and" the same way when this gets clicked.
  var tail = '(?:\\s*,\\s*(?:and\\s+)?\\d{1,3}(?::\\d{1,3})?[a-z]?(?:[-\u2013]\\d{1,3}(?::\\d{1,3})?[a-z]?)?)*';
  return new RegExp('\\b(' + names.join('|') + '|' + abbrev + ')\\s+(\\d{1,3}):(\\d{1,3}[a-z]?)(?:[-\u2013](?:\\d{1,3}:)?\\d{1,3}[a-z]?)?' + tail + '\\b', 'g');
})();


// Common abbreviations, in addition to the canonical name itself (which is
// always accepted). These are matched after normalization (lowercased,
// periods stripped, whitespace collapsed), with and without the internal
// space, so "1 Cor", "1cor", "1 Cor.", "I Corinthians" all resolve.
var BOOK_ALIASES = {
  'Genesis':['gen','ge','gn'],
  'Exodus':['ex','exod','exo'],
  'Leviticus':['lev','le','lv'],
  'Numbers':['num','nu','nm','nb'],
  'Deuteronomy':['deut','dt'],
  'Joshua':['josh','jos','jsh'],
  'Judges':['judg','jdg','jg','jdgs'],
  'Ruth':['rth','ru'],
  '1 Samuel':['1sam','1sa','1s','1sm','i samuel','1st samuel'],
  '2 Samuel':['2sam','2sa','2s','2sm','ii samuel','2nd samuel'],
  '1 Kings':['1kgs','1ki','1k','i kings','1st kings'],
  '2 Kings':['2kgs','2ki','2k','ii kings','2nd kings'],
  '1 Chronicles':['1chr','1ch','i chronicles','1st chronicles'],
  '2 Chronicles':['2chr','2ch','ii chronicles','2nd chronicles'],
  'Ezra':['ezr'],
  'Nehemiah':['neh','ne'],
  'Esther':['esth','est','es'],
  'Job':['jb'],
  'Psalms':['ps','psa','psalm','pss'],
  'Proverbs':['prov','pr','prv'],
  'Ecclesiastes':['eccl','eccles','ecc','qoh'],
  'Song of Solomon':['song','songs','sos','song of songs','canticles','cant'],
  'Isaiah':['isa','is'],
  'Jeremiah':['jer','je'],
  'Lamentations':['lam','la'],
  'Ezekiel':['ezek','eze','ezk'],
  'Daniel':['dan','da','dn'],
  'Hosea':['hos','ho'],
  'Joel':['jl'],
  'Amos':['am'],
  'Obadiah':['obad','ob'],
  'Jonah':['jnh','jon'],
  'Micah':['mic','mc'],
  'Nahum':['nah','na'],
  'Habakkuk':['hab','hb'],
  'Zephaniah':['zeph','zep','zp'],
  'Haggai':['hag','hg'],
  'Zechariah':['zech','zec','zc'],
  'Malachi':['mal','ml'],
  'Matthew':['matt','mat','mt'],
  'Mark':['mrk','mar','mk','mr'],
  'Luke':['luk','lk'],
  'John':['jn','jhn','joh','jo'],
  'Acts':['act','ac'],
  'Romans':['rom','ro','rm'],
  '1 Corinthians':['1cor','1co','i corinthians','1st corinthians'],
  '2 Corinthians':['2cor','2co','ii corinthians','2nd corinthians'],
  'Galatians':['gal','ga'],
  'Ephesians':['eph','ephes'],
  'Philippians':['phil','php','pp'],
  'Colossians':['col','co'],
  '1 Thessalonians':['1thess','1th','i thessalonians','1st thessalonians'],
  '2 Thessalonians':['2thess','2th','ii thessalonians','2nd thessalonians'],
  '1 Timothy':['1tim','1ti','i timothy','1st timothy'],
  '2 Timothy':['2tim','2ti','ii timothy','2nd timothy'],
  'Titus':['tit','ti'],
  'Philemon':['philem','phm','phlm'],
  'Hebrews':['heb'],
  'James':['jas','jam','jm'],
  '1 Peter':['1pet','1pe','1pt','i peter','1st peter'],
  '2 Peter':['2pet','2pe','2pt','ii peter','2nd peter'],
  '1 John':['1jn','1jo','i john','1st john'],
  '2 John':['2jn','2jo','ii john','2nd john'],
  '3 John':['3jn','3jo','iii john','3rd john'],
  'Jude':['jud','jde'],
  'Revelation':['rev','re','rv','revelations','apocalypse']
};

var BOOK_ALIAS_LOOKUP = {}; // normalized-no-space alias -> canonical name
BOOKS.forEach(function(b){
  registerAlias(b, b);
  (BOOK_ALIASES[b] || []).forEach(function(a){ registerAlias(a, b); });
});

// Apocryphal/deuterocanonical books aren't part of the fixed 66-book
// BOOKS array (their availability varies by translation — see the
// browse popover's "Apocrypha" section, which just lists whatever a
// translation's own book keys don't match BOOK_ORDER), so there's no
// canonical name list to extend the way BOOK_ALIASES does above. This
// registers a best-effort set of classical-lexicon abbreviations
// directly into the same BOOK_ALIAS_LOOKUP table, resolving to the
// book's full name in Title Case — which becomes its bookKey once
// lowercased, same as every canonical book. That's a guess at the
// naming convention bible.sqlite actually uses for these (matching how
// every other book in this file is keyed: its full name, lowercased) —
// if a given translation's build used different keys for one of these,
// a reference to it will just quietly fail to open (same as any other
// unrecognized book) rather than break anything; adjust the canonical
// name strings below to match if that happens.
var APOCRYPHA_ALIASES = {
  '1 Maccabees': ['1mac','1macc','i maccabees','1st maccabees'],
  '2 Maccabees': ['2mac','2macc','ii maccabees','2nd maccabees'],
  '3 Maccabees': ['3mac','3macc','iii maccabees','3rd maccabees'],
  '4 Maccabees': ['4mac','4macc','iv maccabees','4th maccabees'],
  '1 Esdras': ['1esd','1esdr','i esdras','1st esdras'],
  '2 Esdras': ['2esd','2esdr','ii esdras','2nd esdras'],
  'Tobit': ['tob','tb'],
  'Judith': ['jdt','jth'],
  'Wisdom of Solomon': ['wis','wisd','wisdom'],
  'Sirach': ['sir','ecclus','ecclesiasticus'],
  'Baruch': ['bar'],
  'Letter of Jeremiah': ['letjer','epjer','lje','epistle of jeremiah','letter of jeremy','epistle of jeremy'],
  'Susanna': ['sus'],
  'Bel and the Dragon': ['bel'],
  'Prayer of Manasseh': ['prman','pr man','man'],
  'Additions to Esther': ['addesth','add esth','ade'],
  'Greek Esther': ['esg','esther (greek)','greek esth'],
  'Greek Daniel': ['dag','dat','daniel (greek)','greek dan']
};
Object.keys(APOCRYPHA_ALIASES).forEach(function(b){
  registerAlias(b, b);
  APOCRYPHA_ALIASES[b].forEach(function(a){ registerAlias(a, b); });
});

function registerAlias(alias, canonical){
  var key = normalizeBookText(alias).replace(/\s+/g,'');
  if (key) BOOK_ALIAS_LOOKUP[key] = canonical;
}

function normalizeBookText(s){
  s = s.trim().toLowerCase().replace(/\./g,'').replace(/\s+/g,' ');
  s = s.replace(/^iii\b/, '3').replace(/^ii\b/, '2').replace(/^i\b/, '1');
  s = s.replace(/^1st\b/, '1').replace(/^2nd\b/, '2').replace(/^3rd\b/, '3');
  return s.trim();
}

// Resolves sloppy/abbreviated input ("mat", "MATT", "matt.", "1 cor", "1cor",
// "I Corinthians"...) to a canonical book name, or null if it can't be
// resolved unambiguously.
function resolveCanonicalBook(raw){
  var norm = normalizeBookText(raw);
  if (!norm) return null;
  var noSpace = norm.replace(/\s+/g,'');

  if (BOOK_ALIAS_LOOKUP[noSpace]) return BOOK_ALIAS_LOOKUP[noSpace];

  // prefix fallback: split a leading numeral (if any) from the letters,
  // and find canonical books whose (numeral + name, no spaces) starts
  // with the same numeral + letters.
  var dm = norm.match(/^([123])\s?(.*)$/);
  var qDigit = dm ? dm[1] : null;
  var qLetters = (dm ? dm[2] : norm).replace(/\s+/g,'');
  if (qLetters.length < 2) return null;

  var matches = [];
  BOOKS.forEach(function(b){
    var bm = b.match(/^([123])\s(.*)$/);
    var bDigit = bm ? bm[1] : null;
    var bLetters = (bm ? bm[2] : b).toLowerCase().replace(/\s+/g,'');
    if (qDigit !== bDigit) return;
    if (bLetters.indexOf(qLetters) === 0) matches.push(b);
  });
  return matches.length === 1 ? matches[0] : null;
}

/* ---------------- reference parsing ----------------

   The reference bar takes anything from tidy citations to raw
   speech-to-text output, and works out the most likely meaning:

     "John 3:16"                        "Matthew 1:18-2:5, Mark 4"
     "jn3:16"   "1cor13"   "Jn 3.16"    "John 316"  (STT run-together)
     "john three sixteen"               "Psalm one hundred and nineteen"
     "Psalm one nineteen" (-> 119)      "Romans eight twenty eight"
     "Hebrews one, four, and three, two"  (-> Heb 1:4; Heb 3:2)
     "first Corinthians thirteen four through seven"
     "the gospel of John chapter three verse sixteen"
     "chapter 3 of John"   "go to Philippines four thirteen"

   It runs in three stages:

   1. lexReferenceText: lowercases, splits run-together text ("1cor13"),
      drops ordinal suffixes and lettered subverses ("46a"), and turns the
      text into tokens: numbers, punctuation separators and words.
      Spelled-out numbers ("twenty three", "one hundred and five",
      "first") are converted to number tokens here.

   2. tokenizeReference: finds book names (one to five words, optionally
      after a numeral: "1 john", "song of solomon", "first corinthians"),
      first exactly, then with fuzzy matching for misheard names
      ("Philippines", "Mathew", "Ecclesiastics"). It then sorts the other
      words into separators ("and", "through", "to", "comma"...), chapter
      and verse keywords ("chapter", "verses", "vv"), filler ("go to",
      "the gospel of", "please") and words it can't explain. If any word
      can't be explained, the whole input is treated as a search query
      rather than a reference, so "God is one" still searches.

   3. interpretNumberRun: for each book, the numbers after it (with the
      separators between them) can usually be read several ways. Is
      "1, 4" chapter 1 and verse 4, or chapters 1 and 4? Is "1 19" Psalm
      1:19 or Psalm 119? A small dynamic program scores every way of
      grouping the numbers into references and keeps the cheapest. The
      costs favour readings that exist in the Bible (VERSE_COUNTS), use
      separators naturally (":" and spaces join a chapter to its verse;
      "and" / ";" separate references), and stay consistent across a
      list (every item a chapter:verse pair, or every item a chapter).
*/

// Verses per chapter for the 66 books (BSB / English versification).
// Used only as a plausibility signal when choosing between readings; a
// reading outside these counts is penalized, never refused, so other
// versifications (Hebrew Joel 4, LXX Psalm numbering...) still open.
var VERSE_COUNTS_PACKED = 'Genesis:31,25,24,26,32,22,24,22,29,32,32,20,18,24,21,16,27,33,38,18,34,24,20,67,34,35,46,22,35,43,55,32,20,31,29,43,36,30,23,23,57,38,34,34,28,34,31,22,33,26|Exodus:22,25,22,31,23,30,25,32,35,29,10,51,22,31,27,36,16,27,25,26,36,31,33,18,40,37,21,43,46,38,18,35,23,35,35,38,29,31,43,38|Leviticus:17,16,17,35,19,30,38,36,24,20,47,8,59,57,33,34,16,30,37,27,24,33,44,23,55,46,34|Numbers:54,34,51,49,31,27,89,26,23,36,35,16,33,45,41,50,13,32,22,29,35,41,30,25,18,65,23,31,40,16,54,42,56,29,34,13|Deuteronomy:46,37,29,49,33,25,26,20,29,22,32,32,18,29,23,22,20,22,21,20,23,30,25,22,19,19,26,68,29,20,30,52,29,12|Joshua:18,24,17,24,15,27,26,35,27,43,23,24,33,15,63,10,18,28,51,9,45,34,16,33|Judges:36,23,31,24,31,40,25,35,57,18,40,15,25,20,20,31,13,31,30,48,25|Ruth:22,23,18,22|1 Samuel:28,36,21,22,12,21,17,22,27,27,15,25,23,52,35,23,58,30,24,42,15,23,29,22,44,25,12,25,11,31,13|2 Samuel:27,32,39,12,25,23,29,18,13,19,27,31,39,33,37,23,29,33,43,26,22,51,39,25|1 Kings:53,46,28,34,18,38,51,66,28,29,43,33,34,31,34,34,24,46,21,43,29,53|2 Kings:18,25,27,44,27,33,20,29,37,36,21,21,25,29,38,20,41,37,37,21,26,20,37,20,30|1 Chronicles:54,55,24,43,26,81,40,40,44,14,47,40,14,17,29,43,27,17,19,8,30,19,32,31,31,32,34,21,30|2 Chronicles:17,18,17,22,14,42,22,18,31,19,23,16,22,15,19,14,19,34,11,37,20,12,21,27,28,23,9,27,36,27,21,33,25,33,27,23|Ezra:11,70,13,24,17,22,28,36,15,44|Nehemiah:11,20,32,23,19,19,73,18,38,39,36,47,31|Esther:22,23,15,17,14,14,10,17,32,3|Job:22,13,26,21,27,30,21,22,35,22,20,25,28,22,35,22,16,21,29,29,34,30,17,25,6,14,23,28,25,31,40,22,33,37,16,33,24,41,30,24,34,17|Psalms:6,12,8,8,12,10,17,9,20,18,7,8,6,7,5,11,15,50,14,9,13,31,6,10,22,12,14,9,11,12,24,11,22,22,28,12,40,22,13,17,13,11,5,26,17,11,9,14,20,23,19,9,6,7,23,13,11,11,17,12,8,12,11,10,13,20,7,35,36,5,24,20,28,23,10,12,20,72,13,19,16,8,18,12,13,17,7,18,52,17,16,15,5,23,11,13,12,9,9,5,8,28,22,35,45,48,43,13,31,7,10,10,9,8,18,19,2,29,176,7,8,9,4,8,5,6,5,6,8,8,3,18,3,3,21,26,9,8,24,13,10,7,12,15,21,10,20,14,9,6|Proverbs:33,22,35,27,23,35,27,36,18,32,31,28,25,35,33,33,28,24,29,30,31,29,35,34,28,28,27,28,27,33,31|Ecclesiastes:18,26,22,16,20,12,29,17,18,20,10,14|Song of Solomon:17,17,11,16,16,13,13,14|Isaiah:31,22,26,6,30,13,25,22,21,34,16,6,22,32,9,14,14,7,25,6,17,25,18,23,12,21,13,29,24,33,9,20,24,17,10,22,38,22,8,31,29,25,28,28,25,13,15,22,26,11,23,15,12,17,13,12,21,14,21,22,11,12,19,12,25,24|Jeremiah:19,37,25,31,31,30,34,22,26,25,23,17,27,22,21,21,27,23,15,18,14,30,40,10,38,24,22,17,32,24,40,44,26,22,19,32,21,28,18,16,18,22,13,30,5,28,7,47,39,46,64,34|Lamentations:22,22,66,22,22|Ezekiel:28,10,27,17,17,14,27,18,11,22,25,28,23,23,8,63,24,32,14,49,32,31,49,27,17,21,36,26,21,26,18,32,33,31,15,38,28,23,29,49,26,20,27,31,25,24,23,35|Daniel:21,49,30,37,31,28,28,27,27,21,45,13|Hosea:11,23,5,19,15,11,16,14,17,15,12,14,16,9|Joel:20,32,21|Amos:15,16,15,13,27,14,17,14,15|Obadiah:21|Jonah:17,10,10,11|Micah:16,13,12,13,15,16,20|Nahum:15,13,19|Habakkuk:17,20,19|Zephaniah:18,15,20|Haggai:15,23|Zechariah:21,13,10,14,11,15,14,23,17,12,17,14,9,21|Malachi:14,17,18,6|Matthew:25,23,17,25,48,34,29,34,38,42,30,50,58,36,39,28,27,35,30,34,46,46,39,51,46,75,66,20|Mark:45,28,35,41,43,56,37,38,50,52,33,44,37,72,47,20|Luke:80,52,38,44,39,49,50,56,62,42,54,59,35,35,32,31,37,43,48,47,38,71,56,53|John:51,25,36,54,47,71,53,59,41,42,57,50,38,31,27,33,26,40,42,31,25|Acts:26,47,26,37,42,15,60,40,43,48,30,25,52,28,41,40,34,28,41,38,40,30,35,27,27,32,44,31|Romans:32,29,31,25,21,23,25,39,33,21,36,21,14,23,33,27|1 Corinthians:31,16,23,21,13,20,40,13,27,33,34,31,13,40,58,24|2 Corinthians:24,17,18,18,21,18,16,24,15,18,33,21,14|Galatians:24,21,29,31,26,18|Ephesians:23,22,21,32,33,24|Philippians:30,30,21,23|Colossians:29,23,25,18|1 Thessalonians:10,20,13,18,28|2 Thessalonians:12,17,18|1 Timothy:20,15,16,16,25,21|2 Timothy:18,26,17,22|Titus:16,15,15|Philemon:25|Hebrews:14,18,19,16,14,20,28,13,28,39,40,29,25|James:27,26,18,17,20|1 Peter:25,25,22,19,14|2 Peter:21,22,18|1 John:10,29,24,21,21|2 John:13|3 John:14|Jude:25|Revelation:20,29,22,11,14,17,17,13,21,11,19,17,18,20,8,21,18,24,21,15,27,21';
var VERSE_COUNTS = {};
VERSE_COUNTS_PACKED.split('|').forEach(function(entry){
  var p = entry.split(':');
  VERSE_COUNTS[p[0].toLowerCase()] = p[1].split(',').map(Number);
});

// Extra whole-name forms people say aloud, on top of BOOK_ALIASES.
var SPOKEN_BOOK_ALIASES = {
  'Acts': ['acts of the apostles', 'the acts of the apostles'],
  'Revelation': ['revelation of john', 'revelation to john', 'revelation of jesus christ', 'revelation of saint john'],
  'Song of Solomon': ['songs of solomon', 'song of songs', 'canticle of canticles', 'canticles of canticles'],
  'Ecclesiastes': ['qoheleth', 'koheleth', 'the preacher'],
  'Lamentations': ['lamentations of jeremiah'],
  'Psalms': ['psalter', 'psalms of david']
};
Object.keys(SPOKEN_BOOK_ALIASES).forEach(function(b){
  SPOKEN_BOOK_ALIASES[b].forEach(function(a){ registerAlias(a, b); });
});

var NUMBER_WORDS = (function(){
  var t = {};
  function add(words, kind, ord, base){
    words.split(' ').forEach(function(w, i){ t[w] = { v: base(i), kind: kind, ord: ord }; });
  }
  add('one two three four five six seven eight nine', 'unit', false, function(i){ return i + 1; });
  add('first second third fourth fifth sixth seventh eighth ninth', 'unit', true, function(i){ return i + 1; });
  add('ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen', 'teen', false, function(i){ return i + 10; });
  add('tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth', 'teen', true, function(i){ return i + 10; });
  add('twenty thirty forty fifty sixty seventy eighty ninety', 'tens', false, function(i){ return (i + 2) * 10; });
  add('twentieth thirtieth fortieth fiftieth sixtieth seventieth eightieth ninetieth', 'tens', true, function(i){ return (i + 2) * 10; });
  t.fourty = { v: 40, kind: 'tens', ord: false };
  t.hundred = { v: 100, kind: 'hundred', ord: false };
  t.hundredth = { v: 100, kind: 'hundred', ord: true };
  return t;
})();

// Words that separate numbers, mark them as chapters/verses, or carry no
// meaning in a reference. Anything else that isn't a book name is
// "unexplained" and makes the input read as a search instead.
var REF_SEP_WORDS = {
  'and': 'and', 'plus': 'and', 'also': 'and',
  'through': 'dash', 'thru': 'dash', 'to': 'dash', 'till': 'dash', 'til': 'dash', 'until': 'dash',
  'dash': 'dash', 'hyphen': 'dash',
  'colon': 'colon', 'point': 'colon', 'dot': 'colon',
  'comma': 'comma', 'semicolon': 'semi', 'then': 'semi'
};
var REF_KEYWORDS = {
  'chapter': 'ch', 'chapters': 'ch', 'ch': 'ch', 'chs': 'ch', 'chap': 'ch', 'chaps': 'ch', 'chapt': 'ch',
  'verse': 'v', 'verses': 'v', 'versus': 'v', 'vs': 'v', 'v': 'v', 'vv': 'v', 'ver': 'v', 'vers': 'v', 'vrs': 'v'
};
var REF_FILLER_WORDS = {};
('the a book books gospel epistle letter according saint st paul pauls apostle of in from at ' +
 'go goto open opening read reading turn show me please lets let us take find look up pull bring ' +
 'i id want wanna would like can could you we to um uh er okay ok hey so now just number no nr ' +
 'passage scripture bible')
  .split(' ').forEach(function(w){ REF_FILLER_WORDS[w] = true; });

function isReservedRefWord(w){
  return !!(REF_SEP_WORDS[w] || REF_KEYWORDS[w] || REF_FILLER_WORDS[w] || NUMBER_WORDS[w]);
}

// Stage 1: text -> [{type:'num'|'word'|'sep', ...}]
function lexReferenceText(str){
  var s = String(str || '').toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’ʼ]/g, "'")
    // ordinal suffixes on digits, but not the "1th"/"2th" Thessalonians
    // abbreviations: 1st 2nd 3rd 4th 11th 21st...
    .replace(/\b(\d*1)st\b|\b(\d*2)nd\b|\b(\d*3)rd\b|\b(\d*[04-9]|\d*1\d)th\b/g,
             function(m, a, b, c, d){ return a || b || c || d; })
    // lettered subverses / "following" marks: 3:46a, 3:16ff
    .replace(/(\d)(ff?|[a-e])\b/g, '$1')
    // 3.16 / 3/16 -> 3:16
    .replace(/(\d)\s*[.\/]\s*(?=\d)/g, '$1:')
    .replace(/([a-z])-(?=[a-z])/g, '$1 ')
    .replace(/'s\b/g, '').replace(/'/g, '')
    // run-together text: "1cor13" -> "1 cor 13", "jn3:16" -> "jn 3:16"
    .replace(/([a-z])(?=\d)/g, '$1 ').replace(/(\d)(?=[a-z])/g, '$1 ');

  var raw = s.match(/\d+|[a-z]+|[:,;&\-]/g) || [];
  var toks = raw.map(function(r){
    if (/^\d/.test(r)) return { type: 'num', n: parseInt(r, 10), digits: String(parseInt(r, 10)), spoken: false, raw: r };
    if (/^[a-z]/.test(r)) return { type: 'word', w: r, raw: r };
    return { type: 'sep', sep: { ':': 'colon', ',': 'comma', ';': 'semi', '-': 'dash', '&': 'and' }[r], raw: r };
  });

  // Spelled-out numbers -> number tokens.
  var out = [];
  for (var i = 0; i < toks.length; ){
    var num = readNumberWords(toks, i);
    if (num){
      var rawText = toks.slice(i, num.next).map(function(t){ return t.raw; }).join(' ');
      out.push({ type: 'num', n: num.value, digits: String(num.value), spoken: true, raw: rawText });
      i = num.next;
    } else {
      out.push(toks[i]); i++;
    }
  }
  return out;
}

// Reads a spelled-out number (1-999) starting at toks[i]: "seven",
// "twenty three", "one hundred and nineteen", "a hundred five", "third".
// Adjacent numbers that don't compound ("one nineteen", "three sixteen")
// stay separate tokens; interpretNumberRun decides what they mean.
function readNumberWords(toks, i){
  function nw(k){ return toks[k] && toks[k].type === 'word' ? NUMBER_WORDS[toks[k].w] : null; }
  function sub100(k){
    var w = nw(k);
    if (!w || w.kind === 'hundred') return null;
    if (w.kind === 'tens'){
      var u = !w.ord && nw(k + 1);
      if (u && u.kind === 'unit') return { value: w.v + u.v, next: k + 2 };
      return { value: w.v, next: k + 1 };
    }
    return { value: w.v, next: k + 1 };
  }
  var first = nw(i), j, total = 0;
  // "one oh five" / "one zero five" -> 105
  if (first && first.kind === 'unit' && !first.ord && toks[i + 1] && toks[i + 1].type === 'word' &&
      /^(oh|o|zero)$/.test(toks[i + 1].w)){
    var after0 = nw(i + 2);
    if (after0 && after0.kind === 'unit' && !after0.ord) return { value: first.v * 100 + after0.v, next: i + 3 };
  }
  var isA = toks[i] && toks[i].type === 'word' && toks[i].w === 'a';
  var nextNw = nw(i + 1);
  if ((first && first.kind === 'unit' && !first.ord || isA) && nextNw && nextNw.kind === 'hundred'){
    total = (isA ? 1 : first.v) * 100; j = i + 2;
  } else if (first && first.kind === 'hundred'){
    total = 100; j = i + 1;
  }
  if (total){
    var k = j;
    if (toks[k] && toks[k].type === 'word' && toks[k].w === 'and' && sub100(k + 1)) k++;
    var rest = sub100(k);
    if (rest) return { value: total + rest.value, next: rest.next };
    return { value: total, next: j };
  }
  return sub100(i);
}

// Damerau-Levenshtein (optimal string alignment) distance, capped.
function refEditDistance(a, b, cap){
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  var prev2 = null, prev = [], cur, i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++){
    cur = [i];
    var rowMin = i;
    for (j = 1; j <= b.length; j++){
      var cost = a[i - 1] === b[j - 1] ? 0 : 1;
      var v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
}

// Best-guess book for a (possibly misheard) name: exact alias or unique
// prefix first (resolveCanonicalBook), then a fuzzy match against every
// known name and alias of five letters or more, accepted only when one
// book is clearly closest.
function resolveBookFuzzy(text){
  var norm = normalizeBookText(text);
  var key = norm.replace(/\s+/g, '');
  var letters = key.replace(/^\d/, '');
  if (letters.length < 5) return null;
  var cap = letters.length >= 7 ? 2 : 1;
  var best = null, bestD = cap + 1, tie = false;
  Object.keys(BOOK_ALIAS_LOOKUP).forEach(function(alias){
    if (alias.replace(/^\d/, '').length < 5) return;
    if (/^\d/.test(alias) !== /^\d/.test(key)) return;
    var d = refEditDistance(key, alias, cap);
    if (d < bestD){ bestD = d; best = BOOK_ALIAS_LOOKUP[alias]; tie = false; }
    else if (d === bestD && best && BOOK_ALIAS_LOOKUP[alias] !== best) tie = true;
  });
  return best && !tie ? best : null;
}

// Stage 2: tokens -> [{type:'book'|'num'|'sep'|'kw'|'of'|'unknown', ...}]
function tokenizeReference(str){
  var toks = lexReferenceText(str);
  var out = [];
  var MAX_SPAN = 5;

  function prevSignificant(){
    for (var k = out.length - 1; k >= 0; k--) if (out[k].type !== 'filler') return out[k];
    return null;
  }
  // Tries to read a book name starting at toks[i]; returns {book, next} or null.
  function bookAt(i, fuzzy){
    var t = toks[i];
    var hasNumeral = t.type === 'num' && t.n >= 1 && t.n <= 4;
    if (hasNumeral){
      // A number straight after a book that hasn't got a number yet is
      // that book's chapter ("John 3 John" is John 3 + John), not a
      // numbered book's prefix.
      var p = prevSignificant();
      if (p && p.type === 'book') return null;
    } else if (t.type !== 'word') return null;
    var startWord = hasNumeral ? i + 1 : i;
    if (!toks[startWord] || toks[startWord].type !== 'word') return null;
    for (var len = MAX_SPAN; len >= 1; len--){
      var end = startWord + len;
      if (end > toks.length) continue;
      var words = [], ok = true;
      for (var k = startWord; k < end; k++){
        if (toks[k].type !== 'word'){ ok = false; break; }
        words.push(toks[k].w);
      }
      if (!ok) continue;
      // A one-word name can't be a reserved word ("to", "the", "verse"...);
      // a longer one may start with one only on an exact match
      // ("letter of jeremiah", "the acts of the apostles").
      if (isReservedRefWord(words[0]) && (len === 1 || fuzzy)) continue;
      var text = (hasNumeral ? t.digits + ' ' : '') + words.join(' ');
      var book = fuzzy ? resolveBookFuzzy(text) : resolveCanonicalBook(text);
      if (book) return { book: book, next: end };
    }
    return null;
  }

  for (var i = 0; i < toks.length; ){
    var t = toks[i];
    var hit = bookAt(i, false) || bookAt(i, true);
    if (hit){
      out.push({ type: 'book', book: hit.book, resolved: true,
                 raw: toks.slice(i, hit.next).map(function(x){ return x.raw; }).join(' ') });
      i = hit.next; continue;
    }
    if (t.type !== 'word'){ out.push(t); i++; continue; }
    var w = t.w;
    if (REF_SEP_WORDS[w]) out.push({ type: 'sep', sep: REF_SEP_WORDS[w], raw: w, word: true });
    else if (REF_KEYWORDS[w]) out.push({ type: 'kw', kw: REF_KEYWORDS[w], raw: w });
    else if (w === 'of') out.push({ type: 'of', raw: w });
    else if (REF_FILLER_WORDS[w]) out.push({ type: 'filler', raw: w });
    else out.push({ type: 'unknown', raw: w });
    i++;
  }

  // Unknown words right before a typed (digit) number, at the start or
  // after a separator, are kept as an unrecognized book name ("Esdras A
  // 3"), so a translation's own book naming still gets a chance to open.
  for (var u = 0; u < out.length; u++){
    if (out[u].type !== 'unknown') continue;
    var e = u;
    while (e < out.length && (out[e].type === 'unknown' || out[e].type === 'filler')) e++;
    var before = null;
    for (var b = u - 1; b >= 0; b--) if (out[b].type !== 'filler'){ before = out[b]; break; }
    var after = out[e];
    if ((!before || before.type === 'sep') && after && after.type === 'num' && !after.spoken){
      var name = out.slice(u, e).map(function(x){ return x.raw; }).join(' ');
      // Keep the name as it was typed ("Esdras A"), not lowercased.
      var at = String(str).toLowerCase().indexOf(name);
      if (at >= 0) name = String(str).substr(at, name.length);
      out.splice(u, e - u, { type: 'book', book: name, resolved: false, raw: name });
    }
  }

  out = out.filter(function(x){ return x.type !== 'filler'; });

  // "chapter 3 of John" / "verse 16 of John 3": numbers spoken before
  // "of <book>" belong after the book (and after its own numbers).
  var firstBook = -1;
  for (var f = 0; f < out.length; f++) if (out[f].type === 'book'){ firstBook = f; break; }
  if (firstBook > 0 && out[firstBook - 1].type === 'of'){
    var pre = out.slice(0, firstBook - 1);
    if (pre.length && pre.every(function(x){ return x.type === 'num' || x.type === 'sep' || x.type === 'kw'; })){
      var endOfRun = firstBook + 1;
      while (endOfRun < out.length && out[endOfRun].type !== 'book') endOfRun++;
      out = [out[firstBook]].concat(out.slice(firstBook + 1, endOfRun), pre, out.slice(endOfRun));
    }
  }
  return out.filter(function(x){ return x.type !== 'of'; });
}

function makeRef(book, c1, v1, c2, v2){
  return {
    book: book,
    bookKey: book.toLowerCase(),
    startKey: c1 * 1000 + (v1 == null ? 1 : v1),
    endKey: c2 * 1000 + (v2 == null ? 999 : v2),
    chapterStart: c1,
    chapterEnd: c2
  };
}

// Stage 3: the numbers after one book -> the cheapest list of references.
// items: [{n, digits, sep, role}], where sep is the separator before the
// item (sp = only whitespace) and role is 'ch'/'v' when a keyword said so.
// Returns an array of refs, or null when nothing sensible fits.
function interpretNumberRun(book, items){
  var key = book.toLowerCase();
  var counts = VERSE_COUNTS[key] || null;
  var single = !!SINGLE_CHAPTER_BOOKS[key];
  var INVALID = 5;
  // Separator cost when it joins a chapter to its verse, and when it
  // falls between two references. Anything missing is not allowed.
  var JOIN = { colon: 0, sp: 0, comma: 0.6 };
  var BOUND = { comma: 0, and: 0, semi: 0, sp: 0.8 };

  function chBad(c){ return (c < 1 || (counts && c > counts.length)) ? INVALID : 0; }
  function vBad(c, v){
    if (v < 1) return INVALID;
    if (!counts || c < 1 || c > counts.length) return 0;
    return v > counts[c - 1] ? INVALID : 0;
  }
  function canCh(it){ return it.role !== 'v'; }
  function canV(it){ return it.role !== 'ch'; }
  function join(it){
    if (!it || !canV(it)) return Infinity;
    var c = JOIN[it.sep];
    return c === undefined ? Infinity : c;
  }

  var memo = {};
  // shape of the previous reference: 'ch' (whole chapters) or 'cv'
  // (verses); 'cvc' is a verse reference whose chapter and verse were
  // joined by a comma, as speech-to-text writes "Hebrews 1, 4".
  function best(i, ctx, shape){
    if (i === items.length) return { cost: 0, refs: [] };
    var mk = i + '|' + ctx + '|' + shape;
    if (memo[mk]) return memo[mk];
    var res = { cost: Infinity, refs: null };
    var family = shape === 'cvc' ? 'cv' : shape;

    function consider(next, cost, ref, newCtx, newShape){
      if (!(cost < Infinity)) return;
      if (next < items.length){
        var b = BOUND[items[next].sep];
        if (b === undefined) return;
        cost += b;
      }
      var newFamily = newShape === 'cvc' ? 'cv' : newShape;
      if (family && family !== newFamily) cost += 1;
      var rest = best(next, newCtx, newShape);
      if (cost + rest.cost < res.cost) res = { cost: cost + rest.cost, refs: [ref].concat(rest.refs) };
    }

    var a = items[i], b = items[i + 1], c = items[i + 2], d = items[i + 3];

    // Whole chapter: "Matthew 5". Consecutive chapters in a list read
    // naturally as chapters ("Matthew 5, 6, and 7").
    if (canCh(a)){
      var cost = 1 + chBad(a.n) + (single && a.role !== 'ch' ? 3 : 0);
      if (family === 'ch' && ctx != null && a.n === ctx + 1) cost -= 0.45;
      consider(i + 1, cost, makeRef(book, a.n, null, a.n, null), a.n, 'ch');
    }
    // Chapter range: "Matthew 5-7".
    if (b && b.sep === 'dash' && canCh(a) && canCh(b)){
      consider(i + 2, 1 + chBad(a.n) + chBad(b.n) + (b.n <= a.n ? 3 : 0) + (single ? 3 : 0),
               makeRef(book, a.n, null, b.n, null), b.n, 'ch');
    }
    // Two spoken numbers forming one chapter: "Psalm one nineteen" (119).
    if (b && b.sep === 'sp' && canCh(a) && canCh(b) && !a.role && !b.role && (a.digits + b.digits).length <= 3){
      var cat = parseInt(a.digits + b.digits, 10);
      consider(i + 2, 1.5 + chBad(cat) + (single ? 3 : 0), makeRef(book, cat, null, cat, null), cat, 'ch');
      // ...followed by its verse: "Psalm one forty five three" (145:3).
      var jc = join(c);
      if (jc < Infinity){
        consider(i + 3, 1.5 + jc + chBad(cat) + vBad(cat, c.n), makeRef(book, cat, c.n, cat, c.n), cat, 'cv');
      }
    }
    // One number that is really chapter+verse run together: "John 316".
    if (!a.role && a.digits.length >= 2 && a.digits.length <= 5){
      for (var k = 1; k < a.digits.length; k++){
        var vs = a.digits.slice(k);
        if (vs[0] === '0') continue;
        var sc = parseInt(a.digits.slice(0, k), 10), sv = parseInt(vs, 10);
        consider(i + 1, 1.7 + chBad(sc) + vBad(sc, sv), makeRef(book, sc, sv, sc, sv), sc, 'cv');
      }
    }
    // Chapter:verse, with an optional verse or chapter:verse range end.
    var j1 = join(b);
    if (canCh(a) && j1 < Infinity){
      var pairShape = b.sep === 'comma' ? 'cvc' : 'cv';
      var pc = 1 + j1 + chBad(a.n) + vBad(a.n, b.n);
      if (pairShape === 'cvc' && shape === 'cvc') pc -= 0.5;
      consider(i + 2, pc, makeRef(book, a.n, b.n, a.n, b.n), a.n, pairShape);
      if (c && c.sep === 'dash' && canV(c)){
        consider(i + 3, pc + (c.n <= b.n ? 3 : 0) + vBad(a.n, c.n),
                 makeRef(book, a.n, b.n, a.n, c.n), a.n, pairShape);
      }
      // The end's chapter:verse joiner must match the start's style: in
      // "3:16-18, 19" the comma starts a new item, it doesn't join 18 to 19.
      var j2 = (d && d.sep === 'comma' && b.sep !== 'comma') ? Infinity : join(d);
      if (c && d && c.sep === 'dash' && canCh(c) && j2 < Infinity){
        consider(i + 4, pc + j2 + chBad(c.n) + vBad(c.n, d.n) + (c.n <= a.n ? 3 : 0),
                 makeRef(book, a.n, b.n, c.n, d.n), c.n, pairShape);
      }
    }
    // A verse (or verse range) in the chapter already in context:
    // "John 3:16, 18", "Jude 5", "Ezekiel 20:11, 13, and 21".
    if (ctx != null && canV(a)){
      var vc = 1;
      if (family === 'cv') vc = 0.8;
      else if (family === 'ch' && !single) vc = 2.5;
      consider(i + 1, vc + vBad(ctx, a.n), makeRef(book, ctx, a.n, ctx, a.n), ctx, 'cv');
      if (b && b.sep === 'dash' && canV(b)){
        consider(i + 2, vc + vBad(ctx, a.n) + vBad(ctx, b.n) + (b.n <= a.n ? 3 : 0),
                 makeRef(book, ctx, a.n, ctx, b.n), ctx, 'cv');
      }
    }

    memo[mk] = res;
    return res;
  }

  var r = best(0, single ? 1 : null, null);
  return r.refs;
}

// Joins references that continue straight on from each other into one
// passage: "verses seven and eight" -> 5:7-8, "chapters three and four"
// -> chapters 3-4, "Matthew 5, 6, and 7" -> 5-7. Whole chapters join
// only whole chapters; verses join only verses in the same chapter.
function mergeAdjacentRefs(refs){
  var out = [];
  refs.forEach(function(r){
    var p = out[out.length - 1];
    if (p && p.bookKey === r.bookKey){
      var pWhole = p.startKey % 1000 === 1 && p.endKey % 1000 === 999;
      var rWhole = r.startKey % 1000 === 1 && r.endKey % 1000 === 999;
      var joins = pWhole && rWhole
        ? r.chapterStart === p.chapterEnd + 1
        : (!pWhole && !rWhole && r.chapterStart === p.chapterEnd && r.startKey === p.endKey + 1);
      if (joins){
        out[out.length - 1] = makeRef(p.book, p.chapterStart, p.startKey % 1000,
                                      r.chapterEnd, r.endKey % 1000);
        if (pWhole) out[out.length - 1].startKey = p.chapterStart * 1000 + 1;
        return;
      }
    }
    out.push(r);
  });
  return out;
}

// Separators that mean more win when several sit between two numbers
// ("3, and 4" is an "and"; "3 - 4" a range).
var REF_SEP_RANK = { comma: 1, and: 2, semi: 3, dash: 4, colon: 5 };

// Parses free-form reference text into { refs, badParts }: refs in the
// order given, badParts the pieces that couldn't be read (a book whose
// numbers make no sense, numbers with no book before them). When the
// text has words that are neither book names nor reference vocabulary,
// it isn't a reference at all: refs comes back empty, so the reference
// bar searches for it instead.
function parseReferenceList(str){
  var toks = tokenizeReference(str);
  if (!toks.length) return { refs: [], badParts: [] };
  if (toks.some(function(t){ return t.type === 'unknown'; })){
    return { refs: [], badParts: [String(str).trim()] };
  }

  var refs = [], badParts = [];
  var groups = [], cur = { book: null, toks: [] };
  toks.forEach(function(t){
    if (t.type === 'book'){
      if (cur.book || cur.toks.length) groups.push(cur);
      cur = { book: t, toks: [] };
    } else {
      cur.toks.push(t);
    }
  });
  groups.push(cur);

  groups.forEach(function(g){
    var rawText = (g.book ? [g.book.raw] : []).concat(g.toks.map(function(t){ return t.raw; })).join(' ');
    var items = [], sep = null, role = null;
    g.toks.forEach(function(t){
      if (t.type === 'num'){
        items.push({ n: t.n, digits: t.digits, sep: items.length ? (sep || 'sp') : null, role: role });
        sep = null; role = null;
      } else if (t.type === 'sep'){
        if (!sep || REF_SEP_RANK[t.sep] > REF_SEP_RANK[sep]) sep = t.sep;
      } else if (t.type === 'kw'){
        role = t.kw;
      }
    });
    if (!g.book){
      if (items.length) badParts.push(rawText);
      return;
    }
    var name = g.book.book;
    if (!items.length){
      // A lone single-chapter book name ("Jude", "Obadiah") means the
      // whole (only) chapter; a lone multi-chapter one isn't a reference.
      if (SINGLE_CHAPTER_BOOKS[name.toLowerCase()]) refs.push(makeRef(name, 1, null, 1, null));
      else badParts.push(rawText);
      return;
    }
    var got = interpretNumberRun(name, items);
    if (got && got.length) refs.push.apply(refs, mergeAdjacentRefs(got));
    else badParts.push(rawText);
  });
  return { refs: refs, badParts: badParts };
}

// A single reference ("John 3:16", "Matthew 1-3", "jude five"), or null
// when the text is not exactly one reference.
function parseReference(str){
  var r = parseReferenceList(str);
  return (r.refs.length === 1 && !r.badParts.length) ? r.refs[0] : null;
}

return {
  BOOKS,
  BOOK_ORDER,
  SINGLE_CHAPTER_BOOKS,
  bookChapterLabel,
  VERSE_REF_RE,
  BOOK_ALIASES,
  BOOK_ALIAS_LOOKUP,
  APOCRYPHA_ALIASES,
  registerAlias,
  normalizeBookText,
  resolveCanonicalBook,
  VERSE_COUNTS_PACKED,
  VERSE_COUNTS,
  SPOKEN_BOOK_ALIASES,
  NUMBER_WORDS,
  REF_SEP_WORDS,
  REF_KEYWORDS,
  REF_FILLER_WORDS,
  isReservedRefWord,
  lexReferenceText,
  readNumberWords,
  refEditDistance,
  resolveBookFuzzy,
  tokenizeReference,
  makeRef,
  interpretNumberRun,
  mergeAdjacentRefs,
  REF_SEP_RANK,
  parseReferenceList,
  parseReference
};
});
