#!/usr/bin/env python3
"""
import_interlinear.py — Attaches Swete's Greek to an English Septuagint already in bible.sqlite.

The English words come from import_usfm.py; this fills in the Greek word, transliteration, parsing,
Strong's number and lemma behind each one, from an alignment file made in github.com/riverstudytools/
brenton-modernized (modernize/align_brenton_swete.py --interlinear). One line per verse:

    1ES 4:7 <tab> And=273088 yet he=273089? is=273090? -=273091 ... if=273093?+ ...

    king=52      the word and the Swete word_id behind it ("?" after it = a weaker guess, imported all the same)
    if=273093+   a second piece of a Greek word whose main piece is elsewhere in the verse
    -=273091     a Greek word with nothing in the English: stored as a "-" row, which River shows as a dot,
                 the same as Berean's untranslated words
    yet          no Greek word

Neighbouring English words with the same Greek word become one row ("shall want"), as in the Berean texts,
unless a line break, footnote or punctuation comes between them. If the text has been edited since the
alignment was made, the words that still match keep their Greek, and changed words take a neighbour's place.

    python3 import/import_interlinear.py import/sources/swete_interlinear.tsv --code BLXXM \\
        --swete import/sources/swete_parsed.tsv \\
        --translit import/sources/LXX-Swete-1930-master/03-Swete_SBL_transliterations.csv

Run it before build_search_index.py and the word index. Running it twice on the same text is refused;
re-import the text first.
"""
import argparse
import csv
import difflib
import re
import sqlite3
import sys
from collections import Counter

import book_codes
import build_db as db_builder
from import_swete_parsed import load_transliteration_map

WORD_RE = re.compile(r"[^\W\d_]+(?:['\u2019][^\W\d_]+)*")      # the aligner's idea of a word
LINK_RE = re.compile(r'^(.+?)=(\d+)(\??)(\+?)$')
COLS = ['lang', 'original', 'translit', 'parsing', 'strong', 'lemma', 'gloss', 'beg_q', 'pnc', 'end_q', 'end_text',
        'footnote', 'hdg', 'hdg_type', 'crossref', 'par_classes', 'cont', 'no_hebrew']


def load_swete(path):
    """word_id -> the Greek columns of a words row (formatted as import_swete_parsed.py does)."""
    greek = {}
    with open(path, encoding='utf-8', errors='replace', newline='') as f:
        for r in csv.DictReader(f, delimiter='\t', quoting=csv.QUOTE_NONE):
            try:
                wid = int(r['word_id'])
            except (TypeError, ValueError):
                continue
            strong = (r['strongs'] or '').strip()
            greek[wid] = {
                'lang': 'Greek', 'original': (r['surface'] or '').strip(),
                'parsing': f"{(r['pos'] or '').strip()} {(r['parse'] or '').strip()}".strip() or None,
                'strong': 'G' + strong if strong.isdigit() else strong or None,
                'lemma': (r['lemma'] or '').strip() or None,
            }
    return greek


def load_alignment(path):
    """{(book name, chapter, verse): [(word, word_id or None, second piece?)]}. Lettered verses (46a, 46b)
    are joined under their number, as import_usfm.py stores them."""
    out = {}
    with open(path, encoding='utf-8') as f:
        for line in f:
            ref, _, body = line.rstrip('\n').partition('\t')
            m = re.match(r'^(\S+) (\d+):(\d+)', ref)
            book = m and book_codes.resolve_canonical_name(m[1])
            if not book:
                continue
            items = out.setdefault((book, int(m[2]), int(m[3])), [])
            for tok in body.split():
                k = LINK_RE.match(tok)
                items.append((k[1], int(k[2]), bool(k[4])) if k else (tok, None, False))
    return out


def align_verse(rows, items):
    """Match the verse's rows with the alignment's words. Returns ([(word_id, second piece?) or None per row],
    {row index: [word_ids of dots after that row]}); index -1 holds dots at the start of the verse."""
    owner, words = [], []                       # aligner words found in the rows, and the row of each
    for i, r in enumerate(rows):
        for w in WORD_RE.findall(r['gloss'] or ''):
            owner.append(i)
            words.append(w.lower().replace('\u2019', "'"))
    theirs = [(w.lower().replace('\u2019', "'"), wid, second, n) for n, (w, wid, second) in enumerate(items) if w != '-']
    row_of = {}                                 # position in items -> row
    if words == [t[0] for t in theirs]:
        row_of = {t[3]: owner[k] for k, t in enumerate(theirs)}
    else:
        sm = difflib.SequenceMatcher(None, [t[0] for t in theirs], words, autojunk=False)
        for op, i1, i2, j1, j2 in sm.get_opcodes():
            for k in range(i1, i2):
                if j2 > j1:                     # equal, or an edited word in the same place
                    row_of[theirs[k][3]] = owner[min(j1 + (k - i1), j2 - 1)]
    links, dots, at = [None] * len(rows), {}, -1
    spare = []                                  # Greek words whose row already has one
    for n, (w, wid, second) in enumerate(items):
        if n in row_of:
            at = max(at, row_of[n])
        if wid is None:
            continue
        i = row_of.get(n)
        if i is None:
            if not second:
                spare.append((wid, at))
        elif links[i] is None or links[i][1] and not second:
            links[i] = (wid, second)
        elif links[i][0] != wid and not second:
            spare.append((wid, i))
    have = {k[0] for k in links if k and not k[1]}
    for wid, i in spare:
        if wid not in have:
            have.add(wid)
            dots.setdefault(i, []).append(wid)
    for group in dots.values():
        group.sort()
    return links, dots


def joinable(a, b):
    """Can row b's word join row a's? Only when nothing stands between them on the page."""
    return not (a['pnc'] or a['end_q'] or a['end_text'] or a['footnote'] or b['beg_q'] or b['hdg'] or b['crossref'] or b['par_classes']
                or a['no_hebrew'] != b['no_hebrew'])


def build_rows(rows, links, dots, greek, translit):
    def fill(wid):
        return dict(greek[wid], translit=translit.get(wid), wid=wid)

    def dot(wid, beside):
        return dict(dict.fromkeys(COLS), gloss='-', beg_q='', pnc='', end_q='', end_text='',
                    no_hebrew=beside['no_hebrew'], **fill(wid))

    out, prev = [dot(w, rows[0]) for w in dots.get(-1, [])], None
    lead = bool(out)
    for i, r in enumerate(rows):
        link = links[i]
        if link and prev == link and joinable(out[-1], r):
            # "[the] [strain]" -> "[the strain]", one supplied phrase as in the Berean texts
            out[-1]['gloss'] = f"{out[-1]['gloss']} {r['gloss']}".replace('] [', ' ')
            for c in ('pnc', 'end_q', 'end_text', 'footnote'):
                out[-1][c] = r[c]
        else:
            r = dict(r)
            r.update(dict(fill(link[0]), cont=1 if link[1] else None) if link else dict(lang='English', original=None))
            out.append(r)
        prev = link
        for w in dots.get(i, []):
            out.append(dot(w, r))
            prev = None
        if i == 0 and lead:                 # a dot that opens the verse takes over the line start and heading
            first = out[len(dots[-1])]
            for c in ('hdg', 'hdg_type', 'crossref', 'par_classes'):
                out[0][c], first[c] = first[c], None
    seen = set()                            # a Greek word split by punctuation is still one occurrence
    for r in out:
        if r.get('wid') in seen:
            r['cont'] = 1
        elif r.get('wid') and not r['cont']:
            seen.add(r['wid'])
    return out


def main():
    ap = argparse.ArgumentParser(description="Attach Swete's Greek to an English Septuagint")
    ap.add_argument('alignment')
    ap.add_argument('--code', required=True, help='Translation to attach it to, e.g. BLXXM')
    ap.add_argument('--swete', required=True, help='swete_parsed.tsv')
    ap.add_argument('--translit', required=True, help='03-Swete_SBL_transliterations.csv')
    ap.add_argument('--db', default='bible.sqlite')
    args = ap.parse_args()

    greek, translit = load_swete(args.swete), load_transliteration_map(args.translit)
    alignment = load_alignment(args.alignment)
    con = sqlite3.connect(args.db, timeout=20.0)
    con.execute('PRAGMA foreign_keys = ON')
    n = Counter()
    with con:
        db_builder.ensure_schema(con)
        t = con.execute('SELECT id FROM translations WHERE code=?', (args.code,)).fetchone()
        if not t:
            sys.exit(f'Error: translation "{args.code}" is not in {args.db}.')
        if con.execute("SELECT 1 FROM words w JOIN verses v ON v.id=w.verse_id WHERE v.translation_id=? "
                       "AND w.lang='Greek' AND w.strong IS NOT NULL LIMIT 1", t).fetchone():
            sys.exit(f'Error: "{args.code}" already has Greek attached. Re-import the text first.')
        verses = con.execute('SELECT v.id, b.name, v.chapter, v.verse FROM verses v JOIN books b ON b.id=v.book_id '
                             'WHERE v.translation_id=?', t).fetchall()
        cols = ', '.join(COLS)
        for vid, book, ch, v in verses:
            rows = [dict(zip(COLS, r)) for r in con.execute(f'SELECT {cols} FROM words WHERE verse_id=? ORDER BY position', (vid,))]
            items = alignment.get((book, ch, v))
            if not items or not any(x[1] for x in items):
                n['verses without Greek'] += 1
                links, dots = [None] * len(rows), {}
            else:
                links, dots = align_verse(rows, items)
                n['verses with Greek'] += 1
                want = {x[1] for x in items if x[1] and not x[2]}
                got = {k[0] for k in links if k and not k[1]} | {w for d in dots.values() for w in d}
                n['Greek words'] += len(got)
                n['Greek words lost'] += len(want - got)
                n['Greek words shown as dots'] += sum(map(len, dots.values()))
            new = build_rows(rows, links, dots, greek, translit)
            con.execute('DELETE FROM words WHERE verse_id=?', (vid,))
            con.executemany(f"INSERT INTO words(verse_id, position, {cols}) VALUES ({','.join('?' * (len(COLS) + 2))})",
                            [(vid, p, *(r[c] for c in COLS)) for p, r in enumerate(new)])
            n['rows'] += len(new)
    con.close()
    print(f'Interlinear attached to "{args.code}": ' + ', '.join(f'{c:,} {k}' for k, c in n.items()))


if __name__ == '__main__':
    main()
