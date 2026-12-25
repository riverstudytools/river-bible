#!/usr/bin/env python3
import argparse
import sqlite3
import sys
import build_db as db_builder
from merge_translations import merge_testament_verses

def get_translation_info(con, code):
    row = con.execute('SELECT id, name, language FROM translations WHERE UPPER(code) = UPPER(?)', (code,)).fetchone()
    if not row:
        sys.exit(f"Error: Translation code '{code}' not found in database.")
    return {'id': row[0], 'code': code.upper(), 'name': row[1], 'language': row[2]}

def clear_testament_verses(con, target_trans_id, testament_code):
    """Deletes existing verses (and cascading words) for a specific testament."""
    con.execute("""
        DELETE FROM verses 
        WHERE translation_id = ? 
          AND book_id IN (SELECT id FROM books WHERE testament = ?)
    """, (target_trans_id, testament_code))

def main():
    parser = argparse.ArgumentParser(description="In-place testament merger")
    parser.add_argument('--ot', help="Translation code for Old Testament source")
    parser.add_argument('--nt', help="Translation code for New Testament source")
    parser.add_argument('--ap', help="Translation code for Apocrypha source (Greek Esther is filed there)")
    parser.add_argument('--target', required=True, help="Target translation code to update in-place")
    parser.add_argument('--db', default="bible.sqlite", help="SQLite database file")

    args = parser.parse_args()
    con = sqlite3.connect(args.db, timeout=20.0)
    con.execute('PRAGMA foreign_keys = ON')

    try:
        with con:
            db_builder.ensure_schema(con)
            target_info = get_translation_info(con, args.target)
            target_id = target_info['id']

            # Overwrite OT in target if --ot is provided and different
            if args.ot:
                ot_info = get_translation_info(con, args.ot)
                if ot_info['id'] != target_id:
                    clear_testament_verses(con, target_id, 'OT')
                    v, w = merge_testament_verses(con, ot_info['id'], target_id, 'OT')
                    print(f"Replaced OT in '{args.target}' using '{args.ot}': {v} verses copied.")

            # Overwrite NT in target if --nt is provided and different
            if args.nt:
                nt_info = get_translation_info(con, args.nt)
                if nt_info['id'] != target_id:
                    clear_testament_verses(con, target_id, 'NT')
                    v, w = merge_testament_verses(con, nt_info['id'], target_id, 'NT')
                    print(f"Replaced NT in '{args.target}' using '{args.nt}': {v} verses copied.")

            # Overwrite the Apocrypha in target if --ap is provided and different
            if args.ap:
                ap_info = get_translation_info(con, args.ap)
                if ap_info['id'] != target_id:
                    clear_testament_verses(con, target_id, 'AP')
                    v, w = merge_testament_verses(con, ap_info['id'], target_id, 'AP')
                    print(f"Replaced Apocrypha in '{args.target}' using '{args.ap}': {v} verses copied.")

        print(f"\nIn-place update completed for '{args.target}'.")
    finally:
        con.close()

if __name__ == '__main__':
    main()