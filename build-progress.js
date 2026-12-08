#!/usr/bin/env node
// Progress-reporting helpers for build.sh (not part of the app).
//
//   node build-progress.js copy <src> <dest>   copy one (large) file with a progress bar
//   node build-progress.js sha512 <file>       print the file's sha512 (base64), with a progress bar
//
// The bar goes to stderr: redrawn in place on a terminal, one line per 10% otherwise.
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

function human(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : String(n)) + ' ' + u[i];
}

function progressStream(label, total) {
  const tty = process.stderr.isTTY;
  const start = Date.now();
  let done = 0, lastDraw = 0, lastDecile = -1;
  function draw(final) {
    const now = Date.now();
    if (!final && tty && now - lastDraw < 100) return;
    lastDraw = now;
    const frac = total ? Math.min(1, done / total) : 1;
    const secs = Math.max(0.001, (now - start) / 1000);
    const rate = done / secs;
    const eta = rate > 0 && total ? Math.round((total - done) / rate) : 0;
    const width = 30;
    const filled = Math.round(frac * width);
    const line = `   ${label} [${'#'.repeat(filled)}${'-'.repeat(width - filled)}] ` +
      `${String(Math.floor(frac * 100)).padStart(3)}%  ${human(done)} / ${human(total)}  ` +
      `${human(rate)}/s  ${final ? 'done in ' + Math.round(secs) + 's' : 'ETA ' + eta + 's'}`;
    if (tty) {
      process.stderr.write('\r\x1b[K' + line + (final ? '\n' : ''));
    } else {
      const decile = Math.floor(frac * 10);
      if (decile !== lastDecile || final) { lastDecile = decile; process.stderr.write(line + '\n'); }
    }
  }
  const t = new Transform({
    transform(chunk, _enc, cb) { done += chunk.length; draw(false); cb(null, chunk); },
    flush(cb) { draw(true); cb(); },
  });
  return t;
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'copy' && a && b) {
    const size = fs.statSync(a).size;
    await pipeline(fs.createReadStream(a, { highWaterMark: 4 << 20 }), progressStream('copying', size),
      fs.createWriteStream(b));
    if (fs.statSync(b).size !== size) throw new Error(`copy of ${a} is incomplete`);
  } else if (cmd === 'sha512' && a) {
    const size = fs.statSync(a).size;
    const hash = crypto.createHash('sha512');
    await pipeline(fs.createReadStream(a, { highWaterMark: 4 << 20 }), progressStream('hashing', size), hash);
    process.stdout.write(hash.digest('base64') + '\n');
  } else {
    process.stderr.write('usage: build-progress.js copy <src> <dest> | sha512 <file>\n');
    process.exit(2);
  }
}

main().catch((err) => { process.stderr.write('\nError: ' + err.message + '\n'); process.exit(1); });
