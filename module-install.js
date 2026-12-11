// module-install.js — getting a module package onto disk safely.
//
// A module package is a .tar.gz holding the module folder (what
// fathers-lookup's build_river_module.sh makes), usually published with a
// .sha256 beside it. module-host.js uses these helpers to download it,
// check it, and unpack it into a staging folder before swapping it in.
//
// The unpacker is deliberately small. It writes only regular files and
// folders, and only inside the staging folder. It refuses links (symbolic or
// hard), devices, absolute paths, ".." and anything over the size limits,
// rather than trusting a general-purpose tar library with files from the
// internet.

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Readable } = require('stream');

const LIMITS = {
  maxEntries: 20000,
  maxFileBytes: 3 * 1024 ** 3,
  maxTotalBytes: 4 * 1024 ** 3,
  maxDownloadBytes: 2 * 1024 ** 3,   // the compressed package
};

function installError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

// ------------------------------------------------------------ checksums

const SHA_RE = /\b([a-f0-9]{64})\b/i;

function parseChecksum(text) {
  const m = SHA_RE.exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

// ------------------------------------------------------------ downloading

function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { throw installError('not a valid web address'); }
  if (u.protocol !== 'https:') throw installError('module packages must be downloaded over https');
  return u.href;
}

// The checksum published beside a package (<url>.sha256), or null if there isn't one.
async function fetchChecksum(url, fetchImpl) {
  let res;
  try { res = await fetchImpl(checkUrl(url) + '.sha256', { redirect: 'follow' }); } catch (e) { return null; }
  if (!res.ok) return null;
  const text = (await res.text()).slice(0, 4096);
  return parseChecksum(text);
}

// Downloads url to dest, hashing as it goes. Returns { sha256, bytes }.
async function downloadToFile(url, dest, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const res = await fetchImpl(checkUrl(url), { redirect: 'follow' });
  if (!res.ok) throw installError(`download failed: ${res.status} ${res.statusText || ''}`.trim());
  if (!res.body) throw installError('download failed: empty response');
  const total = Number(res.headers.get('content-length')) || 0;
  if (total > LIMITS.maxDownloadBytes) throw installError('the package is too large');
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest, { flags: 'wx' });
  let bytes = 0;
  let lastReport = 0;
  try {
    for await (const chunk of Readable.fromWeb(res.body)) {
      bytes += chunk.length;
      if (bytes > LIMITS.maxDownloadBytes) throw installError('the package is too large');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (opts.onProgress && Date.now() - lastReport > 250) {
        lastReport = Date.now();
        opts.onProgress({ bytes, total });
      }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  if (opts.onProgress) opts.onProgress({ bytes, total: total || bytes });
  return { sha256: hash.digest('hex'), bytes };
}

// ------------------------------------------------------------ unpacking

function safeEntryPath(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw installError('the package has an entry with no usable name');
  const clean = name.replace(/\\/g, '/');
  if (clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) throw installError(`the package has an absolute path: ${name}`);
  const parts = clean.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) throw installError(`the package has a path that leaves its folder: ${name}`);
  return parts.join('/');
}

function octal(buf, start, len) {
  const field = buf.subarray(start, start + len);
  if (field[0] & 0x80) {                 // GNU base-256 for big sizes
    let n = 0;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i];
    return n;
  }
  const s = field.toString('latin1').replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function headerString(buf, start, len) {
  return buf.subarray(start, start + len).toString('utf8').replace(/\0.*$/s, '');
}

function headerChecksumOk(h) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : h[i];
  return sum === octal(h, 148, 8);
}

function parsePax(text) {
  const out = {};
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp < 0) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!(len > 0)) break;
    const rec = text.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Unpacks a .tar.gz into destDir (which should be new and empty).
 * Regular files and folders only; anything else stops the install.
 */
async function extractTarGz(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const gunzip = fs.createReadStream(file).pipe(zlib.createGunzip());
  let buf = Buffer.alloc(0);
  let mode = 'header';
  let remaining = 0;
  let pad = 0;
  let entry = null;           // { kind: 'file'|'pax'|'longname', fd?, chunks? }
  let nextName = null;        // from a pax "path" or GNU long-name record
  let entries = 0;
  let total = 0;
  let ended = false;

  function startEntry(h) {
    if (!headerChecksumOk(h)) throw installError('the package is damaged (bad tar header)');
    const type = String.fromCharCode(h[156] || 48);
    const size = octal(h, 124, 12);
    let name = headerString(h, 0, 100);
    const magic = headerString(h, 257, 6);
    if (magic.startsWith('ustar')) {
      const prefix = headerString(h, 345, 155);
      if (prefix) name = prefix + '/' + name;
    }
    if (type === 'x' || type === 'L') { entry = { kind: type === 'x' ? 'pax' : 'longname', chunks: [] }; return size; }
    if (type === 'g') { entry = { kind: 'skip' }; return size; }   // global pax header: nothing we need
    if (nextName) { name = nextName; nextName = null; }
    if (++entries > LIMITS.maxEntries) throw installError('the package has too many files');
    const rel = safeEntryPath(name);
    if (type === '5') {
      if (rel) fs.mkdirSync(path.join(destDir, rel), { recursive: true });
      entry = { kind: 'skip' };
      return size;
    }
    if (type !== '0' && type !== '7') {
      throw installError(`the package contains a ${type === '2' ? 'symbolic link' : type === '1' ? 'hard link' : 'special file'} (${name}); modules may only contain ordinary files`);
    }
    if (!rel) throw installError('the package has a file with no name');
    if (size > LIMITS.maxFileBytes) throw installError(`${rel} is too large`);
    total += size;
    if (total > LIMITS.maxTotalBytes) throw installError('the package is too large unpacked');
    const target = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    entry = { kind: 'file', fd: fs.openSync(target, 'w', 0o644) };
    return size;
  }

  function finishEntry() {
    if (entry.kind === 'file') fs.closeSync(entry.fd);
    else if (entry.kind === 'pax') {
      const pax = parsePax(Buffer.concat(entry.chunks).toString('utf8'));
      if (pax.path) nextName = pax.path;
    } else if (entry.kind === 'longname') {
      nextName = Buffer.concat(entry.chunks).toString('utf8').replace(/\0.*$/s, '');
    }
    entry = null;
  }

  try {
    for await (const chunk of gunzip) {
      if (ended) continue;                       // trailing padding after the end-of-archive blocks
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (mode === 'header') {
          if (buf.length < 512) break;
          const h = buf.subarray(0, 512);
          buf = buf.subarray(512);
          if (h.every((b) => b === 0)) { ended = true; break; }
          remaining = startEntry(h);
          pad = (512 - (remaining % 512)) % 512;
          mode = remaining > 0 ? 'data' : 'pad';
          if (mode === 'pad' && pad === 0) { finishEntry(); mode = 'header'; }
        } else if (mode === 'data') {
          if (!buf.length) break;
          const n = Math.min(remaining, buf.length);
          const part = buf.subarray(0, n);
          if (entry.kind === 'file') fs.writeSync(entry.fd, part);
          else if (entry.kind === 'pax' || entry.kind === 'longname') {
            if (entry.chunks.reduce((a, c) => a + c.length, 0) + n > 1024 * 1024) throw installError('the package has an oversized header');
            entry.chunks.push(Buffer.from(part));
          }
          buf = buf.subarray(n);
          remaining -= n;
          if (remaining > 0) break;
          mode = 'pad';
          if (pad === 0) { finishEntry(); mode = 'header'; }
        } else {                                  // pad
          if (buf.length < pad) break;
          buf = buf.subarray(pad);
          finishEntry();
          mode = 'header';
        }
      }
    }
  } catch (err) {
    if (entry && entry.kind === 'file') { try { fs.closeSync(entry.fd); } catch (e) { /* ignore */ } }
    if (err.code === 'Z_DATA_ERROR' || err.code === 'Z_BUF_ERROR') throw installError('the package is not a valid .tar.gz file');
    throw err;
  }
  if (entry || mode !== 'header') throw installError('the package is incomplete (it ends partway through a file)');
  if (!entries) throw installError('the package is empty');
}

// The module folder inside an unpacked package: either the package's single
// top-level folder, or the package root itself if manifest.json sits there.
function findUnpackedModule(stagingDir) {
  if (fs.existsSync(path.join(stagingDir, 'manifest.json'))) return stagingDir;
  const dirs = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((d) => !d.name.startsWith('.'));
  if (dirs.length === 1 && dirs[0].isDirectory() && fs.existsSync(path.join(stagingDir, dirs[0].name, 'manifest.json'))) {
    return path.join(stagingDir, dirs[0].name);
  }
  throw installError('the package has no manifest.json — is it a River module?');
}

module.exports = { LIMITS, parseChecksum, sha256File, fetchChecksum, downloadToFile, extractTarGz, findUnpackedModule, checkUrl };
