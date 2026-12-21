#!/usr/bin/env python3
"""
align_versification.py — derive verse-numbering links by aligning the texts
themselves, instead of trusting a published table.

WHY
---
STEPBible's TVTMS (extract_versification.py -> versification_links.tsv)
describes several Greek numbering traditions, and the one the extractor
reads ("Greek=") is neither Brenton's nor Swete's. Brenton/HFB print
Malachi 4:1-6 as 3:19-24, put Laban's farewell (Gen 31:55) at 32:1, start
Exodus 8 four verses early, and so on, and TVTMS's main Greek column misses
or contradicts most of that. Swete (SLXX) follows yet another layout:
English chapters in Joel and Malachi, Psalm titles as their own verses.
No single published table fits River's texts, so this script measures them.

HOW
---
For every book, each verse of the TARGET text (an LXX edition) is scored
against every verse of the PIVOT (the English standard River converts
through: KJV + WEB, or WEB alone where KJV has no such book) by TF-IDF
cosine similarity of content-word stems. English targets (Brenton, HFB) are
compared word for word; Greek targets (Swete) go through a Greek->English
dictionary that this script learns from the verses whose numbers already
agree (Dice association, whole Old Testament).

A Viterbi pass then picks one pivot verse (or none) for each target verse.
It prefers moving forward one verse at a time but allows splits (two target
verses for one pivot verse), skips, and jumps, with a near jump (inside
~100 verses) cheaper than a far one. That is what lets reordered blocks
come out right: Jeremiah's oracles against the nations, the end of
Proverbs, the tabernacle chapters of Exodus 35-40, Psalms 9/10 and 114-116.

It runs twice: the first pass's confident matches teach a better dictionary
(hearken ~ listen, Elias ~ Elijah; for Greek, lemmas against the pivot's own
English), and the second pass uses it. The path is then tidied:
  - short swaps a jump can't pay for (Exodus 20:13-15, the commandments in
    LXX order) are found by trying every order of 2-3 neighbouring verses;
  - a pivot verse claimed from two places keeps the claim that sits in
    sequence with its neighbours (Ezra 2 vs the same list in Nehemiah 7);
  - unmatched verses on both sides between the same anchors are paired
    where they share any content, and a skip next to a split becomes two
    1:1 matches (Psalm 5: title, then "Hearken to my words" = MT 5:1);
  - in Psalms, title verses (LXX numbers most titles as verses 1-2; the
    pivot, WEB alone there, has none) point back at the psalm's verse 1.
Set ALIGN_DEBUG=Book:chapter to print one chapter's path and best scores.

The path then becomes edges in build_versification_index.py's 6-column
format, using River book keys:

    MT  -> <TRAD>  every pivot verse whose number differs in the target:
                   'c:v', 'c:v1-v2' (pivot verse split in two), or '--'
                   (no equivalent: the target text lacks it)
    <TRAD> -> MT   target verses the forward rows can't express: pluses
                   with no pivot verse ('--'), a target verse that holds
                   several pivot verses ('c:v1-v2'), and Psalm titles
                   (pointed at the psalm's first verse)

Verses whose numbers agree get no row (identity is the default).

Every edge comes with its similarity score, and --review writes the
weakest ones to a file to read by eye. Mapping a weak verse by position
between two strong neighbours is usually right; a weak verse that jumps
is the thing to check.

USAGE
-----
    # Brenton layout (BLXX, BLXXM, HFB), tradition LXX:
    python3 align_versification.py bible.sqlite --target BLXX,HFB,BLXXM \
        --tradition LXX --out lxx_aligned.tsv --review lxx_review.txt

    # Swete layout (SLXX, Greek), its own tradition:
    python3 align_versification.py bible.sqlite --target SLXX --greek \
        --seed BLXX,HFB --tradition SWETE --out swete_aligned.tsv

    # Vulgate layout (Douay-Rheims; the Clementine Vulgate has the same):
    python3 align_versification.py bible.sqlite --target DRA --nt \\
        --tradition VUL --out vulgate_aligned.tsv

Load the output with build_versification_index.py --aligned FILE.
Aligned rows replace TVTMS rows for the same book and tradition pair, and
--manual rows still win over both.

Needs numpy. Runs in a few minutes for the whole Old Testament.
"""
import argparse
import collections
import math
import os
import re
import sqlite3
import sys
import time

import numpy as np

PIVOT = 'MT'

# Target book name -> the pivot book(s) to align it against. River presents a
# translation's lone "Greek Esther" as Esther (index.html's GREEK_VARIANTS_OF),
# so references to Esther reach it through the 'esther' links; references to
# "Greek Esther" in WEB's numbering (additions as 10:4-16:24 and inline extra
# verses) go through 'greek esther'. Each pivot gets its own links.
TARGET_BOOK_AS = {'Greek Esther': ['Esther', 'Greek Esther']}

# Books whose target text is a different recension, or a book the pivot
# doesn't have in the same shape, are aligned anyway; the result is just
# mostly '--'. Books with no pivot text at all are skipped and reported.

# ------------------------------------------------------------------ text

STOP = set("""a an the and or but nor so yet for of to in on at by with from into unto upon onto out up down over
under about above after again against all also am are art as be been before being below between both can could
did do does doth done dost each even every had has hast hath have having he her hers herself him himself his how
i if is it its itself let may me might mine more most much must my myself no not now o oh off once only other our
ours ourselves own same shall shalt she should so some such than that thee their theirs them themselves then there
therefore these they thine this those thou though through thus thy thyself till too us very was we were what when
where whereas which while who whom whose why will wilt would ye yea you your yours yourself yourselves said say
saith says saying behold neither either because therein thereof wherefore whither""".split())


def stem(w):
    for suf in ('ings', 'ing', 'eth', 'edst', 'est', 'ed', 'es', 's', 'ly'):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            return w[:-len(suf)]
    return w


def en_tokens(text):
    text = re.sub(r'<[^>]+>', ' ', text or '')
    return [stem(w) for w in re.findall(r'[a-z]+', text.lower()) if w not in STOP and len(w) > 1]


class Corpus:
    def __init__(self, path):
        self.con = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
        self.books = {name: bid for bid, name in self.con.execute('SELECT id, name FROM books')}
        self.ids = {code: tid for tid, code in self.con.execute('SELECT id, code FROM translations')}

    def has(self, code):
        return code in self.ids

    def book_names(self, codes, testaments=('OT', 'AP')):
        q = ('SELECT DISTINCT b.name, b.book_order FROM verse_text v JOIN books b ON b.id = v.book_id '
             f'WHERE v.translation_id IN ({",".join("?" * len(codes))}) '
             f'AND b.testament IN ({",".join("?" * len(testaments))}) ORDER BY b.book_order')
        return [r[0] for r in self.con.execute(q, [self.ids[c] for c in codes] + list(testaments))]

    def english(self, codes, book):
        """Union of verse keys across editions; tokens concatenated."""
        d = {}
        for code in codes:
            if book not in self.books:
                continue
            for c, v, tx in self.con.execute(
                    'SELECT chapter, verse, text FROM verse_text WHERE translation_id = ? AND book_id = ?',
                    (self.ids[code], self.books[book])):
                d.setdefault((c, v), []).extend(en_tokens(tx))
        return sorted(d.items())

    def greek(self, code, book):
        """Verse -> lemma tokens (Strong's number where tagged, else lemma)."""
        if book not in self.books:
            return []
        q = ('SELECT v.chapter, v.verse, group_concat(coalesce(w.strong, w.lemma, w.original), char(31)) '
             'FROM verses v JOIN words w ON w.verse_id = v.id '
             'WHERE v.translation_id = ? AND v.book_id = ? GROUP BY v.id')
        out = {}
        for c, v, toks in self.con.execute(q, (self.ids[code], self.books[book])):
            out[(c, v)] = [t.lower() for t in (toks or '').split('\x1f') if t]
        # verses with text but no word rows still need a slot
        for c, v in self.con.execute('SELECT chapter, verse FROM verse_text WHERE translation_id = ? AND book_id = ?',
                                     (self.ids[code], self.books[book])):
            out.setdefault((c, v), [])
        return sorted(out.items())

# ------------------------------------------------------------ similarity


def sim_matrix(tgt, piv, dictionary):
    """Cosine similarity of TF-IDF vectors, target translated into the pivot
    vocabulary. tgt/piv are lists of token lists; dictionary(token) returns
    [(pivot_token, weight)]."""
    df = collections.Counter()
    for toks in piv:
        df.update(set(toks))
    K = len(piv)
    vocab = {t: i for i, t in enumerate(df)}
    idf = {t: math.log((K + 1) / (n + 0.5)) for t, n in df.items()}
    P = np.zeros((K, len(vocab)), dtype=np.float32)
    for k, toks in enumerate(piv):
        for t, n in collections.Counter(toks).items():
            P[k, vocab[t]] = (1 + math.log(n)) * idf[t]
    T = np.zeros((len(tgt), len(vocab)), dtype=np.float32)
    for b, toks in enumerate(tgt):
        for s, n in collections.Counter(toks).items():
            for t, w in dictionary(s):
                j = vocab.get(t)
                if j is not None:
                    T[b, j] += w * (1 + math.log(n)) * idf[t]
    for M in (P, T):
        nrm = np.linalg.norm(M, axis=1, keepdims=True)
        nrm[nrm == 0] = 1
        M /= nrm
    return T @ P.T

# --------------------------------------------------------------- viterbi


PEN = dict(split=0.10, skip1=0.10, skipd=0.22, near_jump=0.45, jump=0.75,
           block=40, near_blocks=2, null_em=0.07, null_tr=0.02)
NEG = -1e9


def _shift(a, d, fill=NEG):
    out = np.full(a.shape[0], fill)
    if d > 0:
        out[d:] = a[:-d]
    elif d < 0:
        out[:d] = a[-d:]
    else:
        out[:] = a
    return out


def viterbi(S, pen=PEN, null_bonus=None):
    """Returns, per target verse, the index of its pivot verse or None.
    null_bonus: optional per-target-verse addition to the score of leaving
    that verse unmatched (Psalm titles)."""
    B, K = S.shape
    idx = np.arange(K)
    M = np.full(K, NEG)          # this target verse matched pivot k
    N = np.full(K + 1, NEG)      # unmatched; last matched pivot = j-1
    bpM = np.zeros((B, K), dtype=np.int64)       # prev state: index*2 + (0=M, 1=N); -1 = start
    bpN = np.zeros((B, K + 1), dtype=np.int64)
    W, nb = pen['block'], (K + pen['block'] - 1) // pen['block']
    for b in range(B):
        if b == 0:
            best = np.full(K, -pen['jump']); best[0] = 0.0
            bp = np.full(K, -1, dtype=np.int64)
        else:
            best = np.full(K, NEG); bp = np.full(K, -1, dtype=np.int64)

            def consider(val, code):
                nonlocal best, bp
                m = val > best
                best = np.where(m, val, best)
                bp = np.where(m, code, bp)

            consider(_shift(M, 1), (idx - 1) * 2)                 # next verse
            consider(M - pen['split'], idx * 2)                    # same pivot verse again
            for d in range(2, 7):                                  # skip d-1 pivot verses
                consider(_shift(M, d) - (pen['skip1'] if d == 2 else pen['skipd'] + 0.03 * d), (idx - d) * 2)
            consider(N[:K].copy(), idx * 2 + 1)                    # after an unmatched verse
            for d in range(1, 6):
                consider(_shift(N[:K], d) - (pen['skip1'] if d == 1 else pen['skipd'] + 0.03 * d),
                         (idx - d) * 2 + 1)
            jm, jn = int(np.argmax(M)), int(np.argmax(N))         # far jump
            if M[jm] >= N[jn]:
                consider(np.full(K, M[jm] - pen['jump']), np.full(K, jm * 2))
            else:
                consider(np.full(K, N[jn] - pen['jump']), np.full(K, jn * 2 + 1))
            Mp = np.full(nb * W, NEG); Mp[:K] = M                  # near jump (block maxima)
            blk = Mp.reshape(nb, W)
            bmax, barg = blk.max(axis=1), blk.argmax(axis=1) + np.arange(nb) * W
            nv, na = np.full(nb, NEG), np.zeros(nb, dtype=np.int64)
            for o in range(-pen['near_blocks'], pen['near_blocks'] + 1):
                sv, sa = _shift(bmax, -o), _shift(barg.astype(float), -o, 0).astype(np.int64)
                m = sv > nv
                nv, na = np.where(m, sv, nv), np.where(m, sa, na)
            consider(np.repeat(nv, W)[:K] - pen['near_jump'], np.repeat(na, W)[:K] * 2)
        bpM[b] = bp
        newM = best + S[b]
        if b == 0:
            newN = np.full(K + 1, NEG); newN[0] = pen['null_em']
            bpN[b] = -1
        else:
            fromM = np.full(K + 1, NEG); fromM[1:] = M
            m = fromM >= N
            newN = np.where(m, fromM, N) + pen['null_em'] - pen['null_tr'] + \
                (null_bonus[b] if null_bonus is not None else 0.0)
            bpN[b] = np.where(m, (np.arange(K + 1) - 1) * 2, np.arange(K + 1) * 2 + 1)
        M, N = newM, newN
    st, i = (0, int(np.argmax(M))) if M.max() >= N.max() else (1, int(np.argmax(N)))
    path = [None] * B
    for b in range(B - 1, -1, -1):
        path[b] = i if st == 0 else None
        code = bpM[b, i] if st == 0 else bpN[b, i]
        if code < 0:
            break
        st, i = int(code % 2), int(code // 2)
    return path

def reorder_locally(path, S, window=3, gain=0.25, floor=0.3):
    """Short runs whose order differs between the texts (Exodus 20:13-15,
    the commandments) cost the Viterbi pass a jump back and a jump forward,
    which a single short verse can't pay for. Try every order of up to
    `window` consecutive target verses matched to consecutive pivot verses."""
    from itertools import permutations
    path = list(path)
    claimed = set(k for k in path if k is not None)
    b = 0
    while b < len(path):
        done = False
        for w in range(window, 1, -1):
            seg = path[b:b + w]
            if len(seg) < w:
                continue
            ks = sorted(k for k in seg if k is not None)
            if not ks:
                continue
            if len(ks) == w - 1:
                # one verse here matched nothing: let it take the pivot verse
                # next to this run that nothing else claimed
                free = [k for k in (ks[0] - 1, ks[-1] + 1) if 0 <= k < S.shape[1] and k not in claimed]
                if len(free) != 1:
                    continue
                ks = sorted(ks + free)
                seg = [k if k is not None else -1 for k in seg]
            elif len(ks) != w:
                continue
            if ks != list(range(ks[0], ks[0] + w)):
                continue
            cur = sum(S[b + i, seg[i]] if seg[i] >= 0 else PEN['null_em'] for i in range(w))
            best, best_p = cur, None
            for perm in permutations(ks):
                val = sum(S[b + i, perm[i]] for i in range(w))
                if val > best + gain and all(S[b + i, perm[i]] >= floor for i in range(w)):
                    best, best_p = val, perm
            if best_p:
                path[b:b + w] = list(best_p)
                claimed.update(best_p)
                b += w
                done = True
                break
        if not done:
            b += 1
    return path


# ---------------------------------------------------- dictionary learning


def learn_dictionary(pairs, min_pair=3, min_dice=0.12, topn=3, max_df=0.08):
    """Dice association between target tokens and pivot tokens over aligned
    verse pairs. Very frequent target tokens (articles, particles) are left
    out: they associate with everything."""
    pairs = list(pairs)
    cs, cp, csp = collections.Counter(), collections.Counter(), collections.Counter()
    for tt, pp in pairs:
        st, sp = set(tt), set(pp)
        cs.update(st)
        cp.update(sp)
        for s in st:
            for p in sp:
                csp[(s, p)] += 1
    limit = max_df * len(pairs)
    by_s = collections.defaultdict(list)
    for (s, p), n in csp.items():
        if n < min_pair or cs[s] > limit:
            continue
        d = 2 * n / (cs[s] + cp[p])
        if d >= min_dice:
            by_s[s].append((d, p))
    out = {}
    for s, lst in by_s.items():
        lst.sort(reverse=True)
        top = lst[0][0]
        out[s] = [(p, d / top) for d, p in lst[:topn] if d >= 0.5 * top]
    return out

def same_number_prior(S, tgt, piv, weight=0.12, margin=0.05):
    """Most verses keep their number across editions. Where the words can't
    tell verses apart (an itinerary: every "departed from X, encamped in Y"
    scores the same against every other, since Brenton spells the names the
    Greek way, Mathecca for Mithcah), prefer the same chapter:verse. Only
    where BOTH verses are ambiguous (best match within `margin` of the
    runner-up): a verse with one clear match elsewhere (Daniel 3:24 = LXX
    3:91) must not be pulled back to its old number."""
    def ambiguous(M):
        if M.shape[1] < 2:
            return np.ones(M.shape[0], dtype=bool)
        top2 = -np.partition(-M, 1, axis=1)[:, :2]
        return (top2[:, 0] - top2[:, 1]) < margin
    amb_row, amb_col = ambiguous(S), ambiguous(S.T)
    pos = {key: k for k, (key, _) in enumerate(piv)}
    out = S.copy()
    for b, (key, _) in enumerate(tgt):
        k = pos.get(key)
        if k is not None and amb_row[b] and amb_col[k]:
            out[b, k] += weight
    return out


def title_bonus(pivot_book, tgt):
    """LXX editions number most Psalm titles as verses 1-2 of their own;
    the pivot (WEB) has no titles. Make leaving those slots unmatched a
    little cheaper, so a title doesn't get paired with verse 1 by position."""
    if pivot_book != 'Psalms':
        return None
    return np.array([0.2 if v <= 2 else 0.0 for (c, v), _ in tgt])


# ----------------------------------------------------------- path -> edges


def ref(cv):
    return f'{cv[0]}:{cv[1]}'


def span(cvs):
    """'c:v' for one verse, 'c:v1-v2' for a same-chapter run, else
    'c1:v1-c2:v2' (River reads that last form as approximate)."""
    cvs = sorted(cvs)
    if len(cvs) == 1:
        return ref(cvs[0])
    a, z = cvs[0], cvs[-1]
    return f'{a[0]}:{a[1]}-{z[1]}' if a[0] == z[0] else f'{ref(a)}-{ref(z)}'


def path_edges(book, tgt_keys, piv_keys, path, S, tradition, psalms=False):
    """Turns a Viterbi path into (rows, scored) where rows are 6-column
    edges and scored are (sim, description) for review."""
    K = len(piv_keys)
    path = list(path)
    targets = collections.defaultdict(list)          # pivot index -> [target index]
    for b, k in enumerate(path):
        if k is not None:
            targets[k].append(b)

    # One pivot verse claimed by target verses that aren't next to each
    # other: a doxology in an addition jumping onto a similar doxology, a
    # duplicated passage. Keep the best-matching adjacent group; the rest
    # match nothing.
    for k, bs in list(targets.items()):
        if len(bs) < 2:
            continue
        groups, cur = [], [bs[0]]
        for b in bs[1:]:
            if b == cur[-1] + 1:
                cur.append(b)
            else:
                groups.append(cur)
                cur = [b]
        groups.append(cur)
        if len(groups) == 1:
            continue
        def fit(g):
            # does the group sit in sequence with its neighbours' matches?
            before = path[g[0] - 1] if g[0] > 0 else None
            after = path[g[-1] + 1] if g[-1] + 1 < len(path) else None
            ctx = (before is not None and 0 <= k - before <= 3) + (after is not None and 0 <= after - k <= 3)
            return (ctx, max(S[b, k] for b in g))
        keep = max(groups, key=fit)
        for g in groups:
            if g is not keep:
                for b in g:
                    path[b] = None
        targets[k] = keep

    # Unmatched target verses and unclaimed pivot verses between the same two
    # anchors: pair them in order where they share any real content. (A
    # Psalm title shares nothing with the verse beside it and stays out.)
    claimed = set(targets)
    matched = [b for b in range(len(path)) if path[b] is not None]
    for b in range(len(path)):
        if path[b] is not None:
            continue
        prev = max((m for m in matched if m < b), default=None)
        nxt = min((m for m in matched if m > b), default=None)
        lo = path[prev] if prev is not None else -1
        hi = path[nxt] if nxt is not None else K
        if hi <= lo + 1:
            continue
        cands = [k for k in range(lo + 1, hi) if k not in claimed and S[b, k] >= 0.1]
        if cands:
            k = max(cands, key=lambda j: S[b, j])
            path[b] = k
            targets[k] = [b]
            claimed.add(k)
            matched = sorted(matched + [b])

    # A pivot verse nothing chose, next to one that two target verses chose,
    # is almost always one verse misplaced (Ps 5: title, then "Hearken to my
    # words" paired with v.2 instead of v.1). Two 1:1 matches beat a skip
    # plus a split whenever the moved verse fits its new place at all.
    changed = True
    while changed:
        changed = False
        for k in range(K):
            if targets.get(k):
                continue
            for nb, end in ((k + 1, 0), (k - 1, -1)):
                bs = targets.get(nb, [])
                if len(bs) >= 2 and S[bs[end], k] >= 0.08:
                    b = bs.pop(end)
                    targets[k] = [b]
                    path[b] = k
                    changed = True
                    break

    # A pivot verse no target verse chose: either the target merged it into
    # a neighbour (that neighbour also covers it) or the target lacks it.
    merged_into = {}
    for k in range(K):
        if targets.get(k):
            continue
        cands = []
        for kk in (k - 1, k + 1):
            for b in targets.get(kk, []):
                own = S[b, path[b]]
                if S[b, k] >= max(0.12, 0.35 * own):
                    cands.append((S[b, k], b))
        if cands:
            merged_into[k] = max(cands)[1]

    rows, scored = [], []
    pivots_of = collections.defaultdict(list)        # target index -> [pivot index]
    for k in range(K):
        bs = targets.get(k) or ([merged_into[k]] if k in merged_into else [])
        for b in bs:
            pivots_of[b].append(k)

    # Psalm titles: leading target verses of a chapter that matched nothing,
    # or matched the same pivot verse as the body verse right after them.
    title = set()
    if psalms:
        by_ch = collections.defaultdict(list)
        for b, key in enumerate(tgt_keys):
            by_ch[key[0]].append(b)
        for bs in by_ch.values():
            lead = []
            for i, b in enumerate(bs):
                nxt = bs[i + 1] if i + 1 < len(bs) else None
                if path[b] is None:
                    lead.append(b)
                elif nxt is not None and path[nxt] == path[b] and S[b, path[b]] < 0.5 * S[nxt, path[b]]:
                    lead.append(b)      # title the path put on verse 1 alongside the body
                else:
                    if lead and len(lead) <= 3:
                        for t in lead:
                            title.add(t)
                            pivots_of[t] = [path[b]]
                    break

    # MT -> TRAD
    for k in range(K):
        bs = sorted(b for b in (targets.get(k) or ([merged_into[k]] if k in merged_into else []))
                    if b not in title)
        pk = piv_keys[k]
        if not bs:
            rows.append((book, PIVOT, pk[0], pk[1], tradition, '--'))
            scored.append((0.0, f'{book} {PIVOT} {ref(pk)} -> --'))
            continue
        keys = [tgt_keys[b] for b in bs]
        sim = float(max(S[b, k] for b in bs))
        if keys == [pk]:
            continue
        rows.append((book, PIVOT, pk[0], pk[1], tradition, span(keys)))
        scored.append((sim, f'{book} {PIVOT} {ref(pk)} -> {tradition} {span(keys)}'))

    # TRAD -> MT: pluses, titles, and target verses holding several pivot verses
    for b, tk in enumerate(tgt_keys):
        ks = sorted(set(pivots_of.get(b, [])))
        if not ks:
            rows.append((book, tradition, tk[0], tk[1], PIVOT, '--'))
            scored.append((0.0, f'{book} {tradition} {ref(tk)} -> --'))
        elif len(ks) > 1 or b in title:
            keys = [piv_keys[k] for k in ks]
            if b in title or keys != [tk]:
                rows.append((book, tradition, tk[0], tk[1], PIVOT, span(keys)))
    return rows, scored

# -------------------------------------------------------------------- main


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('db')
    ap.add_argument('--target', required=True, help='Comma-separated codes of ONE text in one numbering, '
                    'e.g. BLXX,HFB,BLXXM (editions are merged: union of verses, tokens pooled)')
    ap.add_argument('--tradition', required=True, help='Tradition name to write, e.g. LXX or SWETE')
    ap.add_argument('--pivot', default='KJV,WEB', help='English-standard texts (default KJV,WEB)')
    ap.add_argument('--greek', action='store_true', help='Target is Greek with word rows (Strong\'s/lemma)')
    ap.add_argument('--seed', help='For --greek: English LXX edition(s) in (mostly) the same numbering, '
                    'used to learn the Greek->English dictionary, e.g. BLXX,HFB')
    ap.add_argument('--books', help='Comma-separated book names to limit to (target names)')
    ap.add_argument('--nt', action='store_true', help='Align the New Testament too (the Vulgate divides a few chapters differently)')
    ap.add_argument('--out', required=True)
    ap.add_argument('--review', help='Write the weakest edges here for reading by eye')
    args = ap.parse_args()

    corpus = Corpus(args.db)
    tcodes = args.target.split(',')
    pcodes = args.pivot.split(',')
    # A build may not have every edition (build_database.sh removes BLXXM
    # once HFB is made from it): use the ones that are there.
    def present(codes, what):
        have = [c for c in codes if corpus.has(c)]
        for c in codes:
            if c not in have:
                print(f'Note: no {what} translation {c!r} in {args.db}; continuing without it.')
        if not have:
            sys.exit(f'None of the {what} translations {",".join(codes)} are in {args.db}')
        return have
    tcodes = present(tcodes, 'target')
    pcodes = present(pcodes, 'pivot')
    if args.seed:
        args.seed = ','.join(present(args.seed.split(','), 'seed'))

    books = corpus.book_names(tcodes, ('OT', 'AP', 'NT') if args.nt else ('OT', 'AP'))
    if args.books:
        want = set(args.books.split(','))
        books = [b for b in books if b in want]

    def load_target(book):
        if args.greek:
            return corpus.greek(tcodes[0], book)
        return corpus.english(tcodes, book)

    def load_pivot(pb):
        codes = pcodes
        if pb == 'Psalms':
            codes = [c for c in pcodes if c != 'KJV'] or pcodes   # KJV prints titles inside verse 1
        verses = corpus.english(codes, pb)
        if pb == 'Romans':   # WEB's doxology is at 14:24-26, not a standard address (KJV has it at 16:25-27)
            verses = [x for x in verses if tuple(x[0]) not in ((14, 24), (14, 25), (14, 26))]
        return verses

    identity = lambda s: [(s, 1.0)]
    dictionary = identity
    if args.greek:
        if not args.seed:
            sys.exit('--greek needs --seed (an English edition to learn the dictionary from)')
        print('Learning Greek -> English dictionary from same-numbered verses...')
        scodes = args.seed.split(',')
        pairs = []
        for book in books:
            g = dict(load_target(book))
            e = dict(corpus.english(scodes, book))
            pairs.extend((g[k], e[k]) for k in g.keys() & e.keys())
        lex = learn_dictionary(pairs)
        print(f'  {len(lex)} Greek tokens from {len(pairs)} verse pairs')
        dictionary = lambda s: lex.get(s, ())

    texts = {}                    # (target book, pivot book) -> (pivot verses, target verses)
    for book in books:
        tgt = load_target(book)
        for pb in TARGET_BOOK_AS.get(book, [book]):
            piv = load_pivot(pb)
            if piv and tgt:
                texts[(book, pb)] = (piv, tgt)

    # Pass 1 aligns with the starting dictionary; its confident matches
    # teach a better one (hearken ~ listen, Elias ~ Elijah, and for Greek a
    # dictionary learned against the pivot itself), and pass 2 re-aligns.
    print('Pass 1...')
    pairs = []
    t0 = time.time()
    for (book, pb), (piv, tgt) in texts.items():
        S = sim_matrix([t for _, t in tgt], [t for _, t in piv], dictionary)
        for b, k in enumerate(viterbi(same_number_prior(S, tgt, piv), null_bonus=title_bonus(pb, tgt))):
            if k is not None and S[b, k] >= 0.25:
                pairs.append((tgt[b][1], piv[k][1]))
    lex2 = learn_dictionary(pairs)
    print(f'  {len(pairs)} confident verse pairs, {len(lex2)} learned tokens ({time.time() - t0:.0f}s)')
    if args.greek:
        dictionary = lambda s: lex2.get(s, ())
    else:
        def dictionary(s):
            return [(s, 1.0)] + [(p, 0.6 * w) for p, w in lex2.get(s, ()) if p != s]

    print('Pass 2...')
    all_rows, all_scored = [], []
    skipped = [b for b in books if not any(key[0] == b for key in texts)]
    for (book, pb), (piv, tgt) in texts.items():
        t0 = time.time()
        S = sim_matrix([t for _, t in tgt], [t for _, t in piv], dictionary)
        path = reorder_locally(viterbi(same_number_prior(S, tgt, piv), null_bonus=title_bonus(pb, tgt)), S)
        key = pb.lower()
        if os.environ.get('ALIGN_DEBUG', '').startswith(book + ':'):     # e.g. ALIGN_DEBUG=Psalms:5
            ch = int(os.environ['ALIGN_DEBUG'].split(':')[1])
            pks = [i for i, (k, _) in enumerate(piv) if abs(k[0] - ch) <= 1]
            for b, (k, toks) in enumerate(tgt):
                if k[0] == ch:
                    best = sorted(pks, key=lambda j: -S[b, j])[:3]
                    print('   ', ref(k), '->', path[b] is not None and ref(piv[path[b]][0]),
                          ' best:', ', '.join(f'{ref(piv[j][0])}={S[b, j]:.2f}' for j in best))
        rows, scored = path_edges(key, [k for k, _ in tgt], [k for k, _ in piv], path, S,
                                  args.tradition, psalms=(pb == 'Psalms'))
        all_rows.extend(rows)
        all_scored.extend(scored)
        fwd = sum(1 for r in rows if r[1] == PIVOT)
        label = book if pb == book else f'{book} ~ {pb}'
        print(f'  {label:<22} {len(tgt):>5} target / {len(piv):>5} pivot verses: '
              f'{fwd:>4} renumbered or missing, {len(rows) - fwd:>3} reverse rows  ({time.time() - t0:.1f}s)')

    with open(args.out, 'w', encoding='utf-8') as f:
        f.write('# Generated by align_versification.py — do not edit; put corrections in manual_links.tsv.\n')
        f.write(f'# target={args.target} tradition={args.tradition} pivot={args.pivot}'
                f'{" greek seed=" + args.seed if args.greek else ""}\n')
        f.write('book\tfrom_tradition\tfrom_chapter\tfrom_verse\tto_tradition\tto_ref\n')
        for r in all_rows:
            f.write('\t'.join(str(x) for x in r) + '\n')
    print(f'Wrote {len(all_rows)} rows to {args.out}')
    if skipped:
        print(f'  no pivot text, skipped: {", ".join(skipped)}')
    if args.review:
        with open(args.review, 'w', encoding='utf-8') as f:
            for sim, desc in sorted(s for s in all_scored if s[0] < 0.15):
                f.write(f'{sim:.2f}\t{desc}\n')
        print(f'Wrote weakest edges to {args.review}')


if __name__ == '__main__':
    main()
