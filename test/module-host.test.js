// npm test — module-host.js: one process per module, deadlines, crashes,
// enabling/disabling, and installing, updating and removing packages.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createModuleHost, forkSpawn } = require('../module-host');
const { extractTarGz } = require('../module-install');

const quiet = { log() {}, warn() {}, error() {} };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------- fixtures

function moduleFiles(id, { version = '1.0.0', server = null } = {}) {
  return {
    'manifest.json': JSON.stringify({ id, name: id, version, riverApi: 1, server: 'server.js', ui: 'ui.js', databases: { main: 'data.sqlite' } }),
    'server.js': server || `
      const db = river.db('main');
      exports.ops = {
        ping: () => ({ id: river.moduleId, version: ${JSON.stringify(version)} }),
        echo: (a) => a,
        slow: (a) => { const end = Date.now() + a.ms; while (Date.now() < end) {} return a.ms; },
        runaway: () => db.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) AS n FROM c').get(),
      };`,
    'ui.js': 'document.getElementById("root").textContent = "hi";',
  };
}

function writeModule(dir, id, opts) {
  const root = path.join(dir, opts && opts.folder || id);
  fs.mkdirSync(root, { recursive: true });
  for (const [f, src] of Object.entries(moduleFiles(id, opts))) fs.writeFileSync(path.join(root, f), src);
  const db = new Database(path.join(root, 'data.sqlite'));
  db.exec('CREATE TABLE t(x)');
  db.close();
  return root;
}

// A minimal ustar writer, so tests can build both honest and hostile packages.
function tarHeader(name, size, type, linkname) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  if (linkname) h.write(linkname, 157, 100);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
function tarGz(entries) {   // [{ name, data?, type?, link? }]
  const parts = [];
  for (const e of entries) {
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    parts.push(tarHeader(e.name, e.type === '5' || e.type === '2' ? 0 : data.length, e.type || '0', e.link));
    if (e.type !== '5' && e.type !== '2') {
      parts.push(data);
      parts.push(Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}
function packModule(id, opts) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
  writeModule(tmp, id, opts);
  const entries = [{ name: id + '/', type: '5' }];
  for (const f of fs.readdirSync(path.join(tmp, id))) entries.push({ name: id + '/' + f, data: fs.readFileSync(path.join(tmp, id, f)) });
  fs.rmSync(tmp, { recursive: true, force: true });
  return tarGz(entries);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(50);
  }
}
const statusOf = (host, id) => (host.list().find((m) => m.id === id) || {}).status;

// ---------------------------------------------------------------- running

let tmp, host, children;
test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'river-host-'));
  const bundled = path.join(tmp, 'bundled');
  writeModule(bundled, 'good');
  writeModule(bundled, 'other');
  writeModule(bundled, 'broken', { server: 'throw new Error("boom")' });
  writeModule(bundled, 'misnamed', { folder: 'not-the-id' });
  children = [];
  const spawn = (script, id) => { const c = forkSpawn(script, id); children.push({ id, c }); return c; };
  host = await createModuleHost({ dirs: [bundled], userDir: path.join(tmp, 'user'), spawn, log: quiet, callDeadlineMs: 2000 });
  await until(() => statusOf(host, 'good') === 'ready' && statusOf(host, 'other') === 'ready' && statusOf(host, 'broken') === 'failed');
});
test.after(() => { host && host.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('each module gets its own process; broken ones are listed with the reason', async () => {
  assert.deepStrictEqual(await host.call('good', 'ping', {}), { id: 'good', version: '1.0.0' });
  const ids = new Set(children.map((c) => c.id));
  assert.ok(ids.has('good') && ids.has('other') && ids.has('broken'));
  const broken = host.list().find((m) => m.id === 'broken');
  assert.strictEqual(broken.status, 'failed');
  assert.match(broken.error, /boom/);
  const misnamed = host.list().find((m) => m.name === 'not-the-id');
  assert.strictEqual(misnamed.status, 'failed');
  assert.match(misnamed.error, /folder name must match/);
  await assert.rejects(host.call('broken', 'ping', {}), (e) => e.statusCode === 503);
  await assert.rejects(host.call('ghost', 'ping', {}), (e) => e.statusCode === 404);
});

test('a query stuck inside SQLite is ended by killing its process; River and other modules carry on', async () => {
  let ticks = 0;
  const iv = setInterval(() => ticks++, 50);
  const t0 = Date.now();
  const stuck = host.call('good', 'runaway', {});
  await wait(300);
  const t1 = Date.now();
  assert.deepStrictEqual(await host.call('other', 'ping', {}), { id: 'other', version: '1.0.0' });
  assert.ok(Date.now() - t1 < 1000, 'the other module answered straight away');
  await assert.rejects(stuck, (e) => e.statusCode === 504 && /took too long/.test(e.message));
  clearInterval(iv);
  assert.ok(ticks > (Date.now() - t0) / 50 * 0.6, 'River\'s own event loop kept running (' + ticks + ' ticks)');
  assert.deepStrictEqual(await host.call('good', 'ping', {}), { id: 'good', version: '1.0.0' }, 'restarted on the next call');
});

test('calls to one module run in order', async () => {
  const results = await Promise.all([100, 10, 50].map((ms) => host.call('good', 'slow', { ms })));
  assert.deepStrictEqual(results, [100, 10, 50]);
});

test('a crashed process restarts; one that keeps crashing is marked failed until re-enabled', async () => {
  const killLatest = () => children.filter((c) => c.id === 'other').pop().c.kill();
  const inFlight = host.call('other', 'slow', { ms: 500 });
  await wait(100);
  killLatest();
  await assert.rejects(inFlight, (e) => e.statusCode === 500 && /stopped unexpectedly/.test(e.message));
  assert.ok(await host.call('other', 'ping', {}));
  for (let i = 0; i < 2; i++) {
    const p = host.call('other', 'slow', { ms: 500 });
    await wait(100);
    killLatest();
    await assert.rejects(p);
  }
  assert.strictEqual(statusOf(host, 'other'), 'failed');
  await assert.rejects(host.call('other', 'ping', {}), (e) => e.statusCode === 503);
  host.setEnabled('other', true);
  assert.ok(await host.call('other', 'ping', {}));
});

test('a disabled module has no process and no pane', async () => {
  host.setEnabled('good', false);
  assert.strictEqual(statusOf(host, 'good'), 'disabled');
  await assert.rejects(host.call('good', 'ping', {}), (e) => e.statusCode === 404);
  assert.throws(() => host.getUi('good'), (e) => e.statusCode === 404);
  host.setEnabled('good', true);
  assert.ok(await host.call('good', 'ping', {}));
  assert.match(host.getUi('good').script, /hi/);
});

// ---------------------------------------------------------------- installing

test('install from a file: checked against its .sha256, test-loaded, then swapped in', async () => {
  const pkg = path.join(tmp, 'notes-1.0.0.tar.gz');
  const bytes = packModule('notes', { version: '1.0.0' });
  fs.writeFileSync(pkg, bytes);
  fs.writeFileSync(pkg + '.sha256', sha(bytes) + '  notes-1.0.0.tar.gz\n');
  const stages = [];
  const r = await host.install({ file: pkg }, (p) => stages.push(p.stage));
  assert.deepStrictEqual(r, { id: 'notes', name: 'notes', version: '1.0.0', previousVersion: null, verified: true });
  assert.deepStrictEqual([...new Set(stages)], ['checking', 'unpacking', 'testing', 'installing']);
  const m = host.list().find((x) => x.id === 'notes');
  assert.strictEqual(m.source, 'user');
  assert.strictEqual(m.removable, true);
  assert.strictEqual(m.install.sha256, sha(bytes));
  await until(() => statusOf(host, 'notes') === 'ready');
  assert.deepStrictEqual(await host.call('notes', 'ping', {}), { id: 'notes', version: '1.0.0' });
  assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'user')).filter((f) => f.startsWith('.')), [], 'no staging folders left behind');
});

test('a package that fails its checksum or won\'t start leaves the installed version alone', async () => {
  const pkg = path.join(tmp, 'notes-2.0.0.tar.gz');
  fs.writeFileSync(pkg, packModule('notes', { version: '2.0.0' }));
  fs.writeFileSync(pkg + '.sha256', 'a'.repeat(64) + '\n');
  await assert.rejects(host.install({ file: pkg }), /does not match its SHA-256/);

  const bad = path.join(tmp, 'notes-bad.tar.gz');
  fs.writeFileSync(bad, packModule('notes', { version: '3.0.0', server: 'syntax error here(' }));
  await assert.rejects(host.install({ file: bad }), /failed to start, so it was not installed/);

  assert.deepStrictEqual(await host.call('notes', 'ping', {}), { id: 'notes', version: '1.0.0' });

  fs.rmSync(pkg + '.sha256');
  const r = await host.install({ file: pkg });
  assert.strictEqual(r.previousVersion, '1.0.0');
  assert.strictEqual(r.verified, false, 'no checksum to check against');
  await until(() => statusOf(host, 'notes') === 'ready');
  assert.deepStrictEqual(await host.call('notes', 'ping', {}), { id: 'notes', version: '2.0.0' });
});

test('install, check and update from an https address', async () => {
  const site = {};
  const publish = (version) => {
    const bytes = packModule('lexicon', { version });
    site['https://example.org/lexicon.tar.gz'] = bytes;
    site['https://example.org/lexicon.tar.gz.sha256'] = Buffer.from(sha(bytes) + '  lexicon.tar.gz\n');
  };
  let downloads = 0;
  const fakeFetch = async (url) => {
    if (!site[url]) return new Response('not found', { status: 404 });
    if (url.endsWith('.tar.gz')) downloads++;
    return new Response(site[url], { headers: { 'content-length': String(site[url].length) } });
  };
  const h2 = await createModuleHost({ userDir: path.join(tmp, 'user2'), fetch: fakeFetch, log: quiet });
  try {
    await assert.rejects(h2.install({ url: 'http://example.org/lexicon.tar.gz' }), /https/);
    publish('1.0.0');
    const r = await h2.install({ url: 'https://example.org/lexicon.tar.gz' });
    assert.strictEqual(r.verified, true);
    assert.deepStrictEqual(await h2.checkUpdate('lexicon'), { status: 'current' });
    const again = await h2.update('lexicon');
    assert.strictEqual(again.unchanged, true);
    assert.strictEqual(downloads, 1, 'an unchanged package is not downloaded again');

    publish('1.1.0');
    assert.deepStrictEqual(await h2.checkUpdate('lexicon'), { status: 'available' });
    const up = await h2.update('lexicon');
    assert.strictEqual(up.version, '1.1.0');
    assert.strictEqual(up.previousVersion, '1.0.0');
    await until(() => statusOf(h2, 'lexicon') === 'ready');
    assert.deepStrictEqual(await h2.call('lexicon', 'ping', {}), { id: 'lexicon', version: '1.1.0' });

    // A changed checksum whose package doesn't match it (damaged or swapped on the server).
    site['https://example.org/lexicon.tar.gz'] = packModule('lexicon', { version: '9.9.9' });
    site['https://example.org/lexicon.tar.gz.sha256'] = Buffer.from('b'.repeat(64) + '\n');
    await assert.rejects(h2.update('lexicon'), /does not match/);
    assert.deepStrictEqual(await h2.call('lexicon', 'ping', {}), { id: 'lexicon', version: '1.1.0' });
  } finally {
    h2.close();
  }
});

test('remove deletes only the user\'s own modules', async () => {
  await host.remove('notes');
  assert.ok(!host.list().some((m) => m.id === 'notes'));
  assert.ok(!fs.existsSync(path.join(tmp, 'user', 'notes')));
  await assert.rejects(host.remove('good'), (e) => e.statusCode === 404, 'a bundled module cannot be removed');
  await assert.rejects(host.remove('../bundled'), (e) => e.statusCode === 400);
  assert.ok(fs.existsSync(path.join(tmp, 'bundled', 'good', 'manifest.json')));
});

// ---------------------------------------------------------------- hostile packages

test('the unpacker refuses links, escapes and absolute paths, and writes nothing outside', async () => {
  const cases = {
    symlink: [{ name: 'm/', type: '5' }, { name: 'm/manifest.json', data: '{}' }, { name: 'm/evil', type: '2', link: '/etc/passwd' }],
    hardlink: [{ name: 'm/x', type: '1', link: '/etc/passwd' }],
    dotdot: [{ name: 'm/../../escaped.txt', data: 'gotcha' }],
    absolute: [{ name: '/tmp/river-absolute-escape.txt', data: 'gotcha' }],
    device: [{ name: 'm/dev', type: '3' }],
  };
  for (const [label, entries] of Object.entries(cases)) {
    const file = path.join(tmp, label + '.tar.gz');
    fs.writeFileSync(file, tarGz(entries));
    const dest = path.join(tmp, 'x-' + label, 'out');
    await assert.rejects(extractTarGz(file, dest), (e) => e.statusCode === 400, label);
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'escaped.txt')));
  assert.ok(!fs.existsSync(path.join(tmp, 'x-dotdot', 'escaped.txt')));
  assert.ok(!fs.existsSync('/tmp/river-absolute-escape.txt'));

  const junk = path.join(tmp, 'junk.tar.gz');
  fs.writeFileSync(junk, 'not a gzip file');
  await assert.rejects(extractTarGz(junk, path.join(tmp, 'x-junk')), /not a valid .tar.gz/);
  const truncated = path.join(tmp, 'truncated.tar.gz');
  fs.writeFileSync(truncated, zlib.gzipSync(zlib.gunzipSync(tarGz([{ name: 'm/big', data: 'x'.repeat(5000) }])).subarray(0, 1024)));
  await assert.rejects(extractTarGz(truncated, path.join(tmp, 'x-trunc')), /incomplete/);
});
