#!/usr/bin/env python3
"""Compress bible.sqlite into the chunked .rbz file the Android app reads.

The original is not changed. The packed copy gets one extra index, on
words.original: without it, looking up a word by its spelling reads every word
in the database, which a computer's disk cache hides but a phone can't.

Usage: pack_db.py bible.sqlite bible.rbz [--level 19]

The format is described at the top of native/river_db.c. Needs the zstandard
module (python3-zstandard on Ubuntu/Debian, or pip install zstandard).
"""
import argparse, multiprocessing as mp, os, shutil, sqlite3, struct, sys, time
import zstandard

CHUNK = 64 * 1024
_file = _comp = None

def _init(path, level):
    global _file, _comp
    _file = open(path, 'rb')
    _comp = zstandard.ZstdCompressor(level=level, write_content_size=True)

def _pack(i):
    _file.seek(i * CHUNK)
    data = _file.read(CHUNK)
    if i == 0 and data[18:20] == b'\2\2':      # written in WAL mode: mark it as an ordinary database,
        data = data[:18] + b'\1\1' + data[20:]  # since a read-only file can't have a write-ahead log
    return _comp.compress(data)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src'); ap.add_argument('dst'); ap.add_argument('--level', type=int, default=19)
    a = ap.parse_args()
    with open(a.src, 'rb') as f:
        head = f.read(20)
    if head[:16] != b'SQLite format 3\0':
        sys.exit(f'{a.src} is not an SQLite database')
    if head[18] == 2 and os.path.exists(a.src + '-wal') and os.path.getsize(a.src + '-wal'):
        sys.exit(f'{a.src} has unsaved changes in its -wal file; close whatever has it open first')
    work = a.dst + '.sqlite'
    shutil.copyfile(a.src, work)
    try:
        db = sqlite3.connect(work)
        db.execute('CREATE INDEX IF NOT EXISTS idx_words_original ON words(original, strong, lang)')
        db.commit(); db.close()
        pack(work, a.dst, a.level)
    finally:
        os.remove(work)

def pack(src, dst, level):
    size = os.path.getsize(src)
    count = (size + CHUNK - 1) // CHUNK
    offsets, pos, t0, tmp = [], 24 + (count + 1) * 8, time.time(), dst + '.part'
    with open(tmp, 'wb') as out, mp.Pool(initializer=_init, initargs=(src, level)) as pool:
        out.seek(pos)
        for i, z in enumerate(pool.imap(_pack, range(count), chunksize=32)):
            offsets.append(pos); out.write(z); pos += len(z)
            if i % 2000 == 0:
                print(f'\r    {100 * i // count}%', end='', file=sys.stderr, flush=True)
        offsets.append(pos)
        out.seek(0)
        out.write(b'RVBZ0001' + struct.pack('<IIQ', CHUNK, count, size) + struct.pack(f'<{count + 1}Q', *offsets))
    os.replace(tmp, dst)
    print(f'\r    {size / 1e6:.0f} MB -> {pos / 1e6:.0f} MB in {time.time() - t0:.0f}s', file=sys.stderr)

if __name__ == '__main__':
    main()
