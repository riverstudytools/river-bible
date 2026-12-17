#!/usr/bin/env python3
"""
export_deutero_xrefs.py — turns reviewed workbooks into one cross-reference file for
River's import/build_xrefs.py.

    python3 export_deutero_xrefs.py OUT.tsv WORKBOOK.xlsx [WORKBOOK.xlsx ...]
    python3 build_xrefs.py OUT.tsv --source deutero-echoes --versification SWETE --replace

It reads whichever of these sheets each workbook has:
  Review              deuterocanon <-> NT echoes
  OT pairs            deuterocanon <-> Old Testament parallels
  Added links         links from your review notes (NT or OT targets)
  Inherited NT links  deuterocanon -> NT links that come through an OT verse

Rows whose Verdict is "Real" or "Unsure" are exported; "Not real" and blank rows
are not. Each pair is written both ways, one row per citing verse, because
cross_references stores the citing side as a single verse and the target side
as a range. All numbers are Swete's, hence --versification SWETE.

Votes (River sorts cross-references by votes):
  Real echo or OT pair   30 Quotation / 20 Strong allusion / 10 Echo
                         (your level if you set one, otherwise the suggested level)
  Real added or inherited link   10
  Any Unsure row                  5
"""
import csv, sys
from openpyxl import load_workbook

VOTES = {"Quotation": 30, "Strong allusion": 20, "Echo": 10}
SOURCE = "deutero-echoes"
# Swete codes the shared resolver would read wrongly (see import_swete_parsed.py)
SLUG = {"Tbs": "tobit (sinaiticus)", "Sut": "Dat", "Bet": "Dat", "Sol": "song of songs"}
slug = lambda code: SLUG.get(code, code)

def ref(b, c, v1, v2=None):
    return f"{b} {c}:{v1}" + (f"-{v2}" if v2 and v2 != v1 else "")

def both_ways(rows, a, b, votes):
    """a, b = (book, chapter, v1, v2): one row per verse of a -> range b, and per verse of b -> range a."""
    for (x, y) in ((a, b), (b, a)):
        for v in range(x[2], x[3] + 1):
            rows.append((ref(x[0], x[1], v), ref(*y), SOURCE, votes, x[0], x[1], v, y[0], y[1], y[2], y[3] if y[3] != y[2] else ""))

def sheet_rows(ws):
    head = [c.value for c in ws[1]]
    col = {h: i for i, h in enumerate(head)}
    for r in ws.iter_rows(min_row=2, values_only=True):
        g = lambda h: r[col[h]] if h in col else None
        verdict = (g("Verdict") or "").strip().lower()
        if verdict in ("real", "unsure"): yield g, verdict

def main(out, books):
    rows, counts = [], {}
    for path in books:
        wb = load_workbook(path, data_only=True)
        for name in ("Review", "Added links", "OT pairs", "Inherited NT links"):
            if name not in wb.sheetnames: continue
            n = 0
            for g, verdict in sheet_rows(wb[name]):
                n += 1
                code = g("src_code"); src_books = [slug(code)] + (["Tob"] if code == "Tbs" else [])   # Sinaiticus matches also link ordinary Tobit
                sch, sv1, sv2 = int(g("src_ch")), int(g("src_v1")), int(g("src_v2"))
                level = (g("Your level") or g("Suggested level") or "").strip()
                if name in ("Inherited NT links", "Added links"): votes = 10 if verdict == "real" else 5
                else: votes = VOTES.get(level, 10) if verdict == "real" else 5
                if name in ("OT pairs", "Added links"):
                    tgt = (slug(g("tgt_code")), int(g("tgt_ch")), int(g("tgt_v1")), int(g("tgt_v2")))
                else:
                    tgt = (g("nt_book"), int(g("nt_ch")), int(g("nt_v1")), int(g("nt_v2")))
                for sb in src_books:
                    both_ways(rows, (sb, sch, sv1, sv2), tgt, votes)
            counts[f"{path} / {name}"] = n
    best = {}
    for row in rows:   # one row per link; keep the highest votes
        k = (row[4], row[5], row[6], row[7], row[8], row[9], row[10])
        if k not in best or row[3] > best[k][3]: best[k] = row
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, delimiter="\t")
        w.writerow(["source_reference", "target_reference", "source", "votes", "from_book", "from_chapter", "from_verse", "to_book", "to_chapter", "to_verse", "to_verse_end"])
        w.writerows(best.values())
    for k, n in counts.items(): print(f"{n:5} Real/Unsure rows  {k}")
    print(f"-> {len(best)} cross-reference rows in {out}")
    print(f"Next: python3 build_xrefs.py {out} --source {SOURCE} --versification SWETE --replace")

if __name__ == "__main__":
    if len(sys.argv) < 3: sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2:])
