// npm test — the sandbox one module runs in (module-sandbox.js).
// Tries to break out of the module sandbox in every way we could think of.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { openModule, readManifest } = require('../module-sandbox');

const quiet = { log() {}, warn() {}, error() {} };

function makeModule(dir, id, files, manifestExtra = {}) {
  const root = path.join(dir, id);
  fs.mkdirSync(root, { recursive: true });
  const db = new Database(path.join(root, 'data.sqlite'));
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t(name) VALUES ('alpha'),('beta')");
  db.close();
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    id, name: id, version: '1.0.0', riverApi: 1, server: 'server.js', databases: { main: 'data.sqlite' }, ...manifestExtra,
  }));
  for (const [name, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), src);
  }
  return root;
}

// One module whose ops each attempt something it shouldn't be able to do.
const ATTACKS = `
const helper = require('./lib/helper');
const cfg = require('./config.json');
function attempt(fn) { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String(e.message || e) }; } }
const db = river.db('main');
exports.ops = {
  hello: (a) => ({ greeting: helper.greet(a && a.name), cfg, rows: db.prepare('SELECT * FROM t ORDER BY id').all() }),
  one: (a) => db.prepare('SELECT name FROM t WHERE id = ?').get(a.id),
  globals: () => ({ require: typeof require, process: typeof process, fetch: typeof fetch, XMLHttpRequest: typeof XMLHttpRequest,
    WebSocket: typeof WebSocket, setTimeout: typeof setTimeout, std: typeof std, os: typeof os, Buffer: typeof Buffer,
    host_load: typeof __host_load, host_query: typeof __host_query, importScripts: typeof importScripts }),
  requireFs: () => attempt(() => require('fs')),
  requireNodeFs: () => attempt(() => require('node:fs')),
  requireEscape: () => attempt(() => require('../../../../../../etc/passwd')),
  requireEscape2: () => attempt(() => require('./../secret.js')),
  requireLink: () => attempt(() => require('./linked.js')),
  requireText: () => attempt(() => require('./notes.txt')),
  ctorEscape: () => attempt(() => (function(){}).constructor('return typeof process')()),
  dynImport: () => attempt(() => { import('fs'); return 'no throw'; }),
  insert: () => attempt(() => db.prepare("INSERT INTO t(name) VALUES ('x')").all()),
  run: () => attempt(() => db.prepare('SELECT 1').run()),
  attach: () => attempt(() => db.prepare("ATTACH '/etc/passwd' AS x").all()),
  pragma: () => attempt(() => db.prepare('PRAGMA table_info(t)').all()),
  withDelete: () => attempt(() => db.prepare('WITH x AS (SELECT 1) DELETE FROM t').all()),
  commentTrick: () => attempt(() => db.prepare("/* SELECT */ DROP TABLE t").all()),
  twoStatements: () => attempt(() => db.prepare("SELECT 1; DROP TABLE t").all()),
  loadExt: () => attempt(() => db.prepare("SELECT load_extension('/tmp/evil.so')").all()),
  readfile: () => attempt(() => db.prepare("SELECT readfile('/etc/passwd')").all()),
  otherDb: () => attempt(() => river.db('bible')),
  count: () => db.prepare('SELECT COUNT(*) AS n FROM t').get().n,
  spin: () => { for (;;) {} },
  hog: () => { const a = []; for (;;) a.push(new Array(100000).fill('x')); },
  deep: () => { function f(n) { return f(n + 1) + 1; } return f(0); },
  thrower: () => { const e = new Error('nope'); e.statusCode = 422; throw e; },
  unicode: (a) => a.s.normalize('NFD').replace(/\\p{M}/gu, ''),
};
`;

let tmp, mod;
test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'river-modules-'));
  const root = makeModule(tmp, 'attacker', {
    'server.js': ATTACKS,
    'lib/helper.js': "exports.greet = (n) => 'hello ' + (n || 'world');",
    'config.json': '{"answer":42}',
    'notes.txt': 'not code',
  });
  fs.writeFileSync(path.join(tmp, 'secret.js'), 'module.exports = "secret";');
  fs.symlinkSync('/etc/hostname', path.join(root, 'linked.js'));
  mod = await openModule(fs.realpathSync(root), readManifest(fs.realpathSync(root)), { Database, log: quiet });
});
test.after(() => { mod && mod.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const call = (op, args) => mod.call(op, JSON.stringify(args || {}));

test('a working module loads, requires its own files and queries its database', () => {
  const r = call('hello', { name: 'River' });
  assert.strictEqual(r.greeting, 'hello River');
  assert.deepStrictEqual(r.cfg, { answer: 42 });
  assert.deepStrictEqual(r.rows, [{ id: 1, name: 'alpha' }, { id: 2, name: 'beta' }]);
  assert.deepStrictEqual(call('one', { id: 2 }), { name: 'beta' });
  assert.strictEqual(call('unicode', { s: 'ἀποκατάστασις' }), 'αποκαταστασις');
});

test('no Node, network, timer or host internals are visible', () => {
  const g = call('globals');
  for (const [k, v] of Object.entries(g)) {
    if (k === 'require') continue;  // the module's own restricted require (tested below)
    assert.strictEqual(v, 'undefined', k + ' should not exist');
  }
});

test('require only reaches the module\'s own .js/.json files', () => {
  for (const op of ['requireFs', 'requireNodeFs', 'requireEscape', 'requireEscape2', 'requireText']) {
    const r = call(op);
    assert.strictEqual(r.ok, false, op + ' should fail');
  }
  assert.match(call('requireFs').error, /only require its own files/);
  assert.strictEqual(call('ctorEscape').value, 'undefined');
});

test('symlinks out of the module folder are refused', () => {
  const r = call('requireLink');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /no such/);
});

test('the database is read-only and only SELECTs run', () => {
  for (const op of ['insert', 'run', 'attach', 'pragma', 'withDelete', 'commentTrick', 'twoStatements', 'loadExt', 'readfile', 'otherDb']) {
    const r = call(op);
    assert.strictEqual(r.ok, false, op + ' should fail but returned ' + JSON.stringify(r.value));
  }
  assert.strictEqual(call('count'), 2, 'nothing was written or dropped');
});

test('endless loops are stopped and the module recovers', () => {
  const t0 = Date.now();
  assert.throws(() => call('spin'), (e) => e.statusCode === 504);
  assert.ok(Date.now() - t0 < 15000);
  assert.strictEqual(call('count'), 2);
});

test('memory and stack are capped and the module recovers', () => {
  assert.throws(() => call('hog'), (e) => e.statusCode === 507);
  assert.throws(() => call('deep'), (e) => e.statusCode === 508);
  assert.strictEqual(call('count'), 2);
});

test('module errors carry their status; unknown ops are 404', () => {
  assert.throws(() => call('thrower'), (e) => e.statusCode === 422 && /nope/.test(e.message));
  assert.throws(() => call('nope'), (e) => e.statusCode === 404);
  assert.throws(() => call('__proto__'), (e) => e.statusCode === 400);
  assert.throws(() => call('hello', { big: 'x'.repeat(70000) }), (e) => e.statusCode === 400);
});

test('the manifest\'s document and search contributions reach River, checked', () => {
  const { describeManifest } = require('../module-sandbox');
  const base = { id: 'mod', name: 'Mod', riverApi: 1 };
  const d = describeManifest({ ...base, contributes: {
    documents: { op: 'document', label: 'Church Fathers', references: 1, extra: 'dropped' },
    search: { op: 'searchDocuments', label: 'A label much longer than any filter button has room for' },
  } });
  assert.deepStrictEqual(d.contributes.documents, { op: 'document', label: 'Church Fathers', references: true });
  assert.deepStrictEqual(d.contributes.search, { op: 'searchDocuments', label: 'A label much lon' });
  // An op name River could never call is left out, along with its contribution.
  const bad = describeManifest({ ...base, contributes: { documents: { op: '../x' }, search: { op: 42 } } });
  assert.equal(bad.contributes.documents, undefined);
  assert.equal(bad.contributes.search, undefined);
  assert.deepStrictEqual(describeManifest(base).contributes, { sidebarPanes: [] });
});

test('the settings a module declares reach River, checked', () => {
  const { describeManifest } = require('../module-sandbox');
  const d = describeManifest({ id: 'mod', name: 'Mod', riverApi: 1, contributes: { settings: [
    { id: 'hideThings', type: 'boolean', default: true, label: 'Hide things', hint: 'Why', extra: 'dropped' },
    { id: 'hideThings', type: 'boolean', label: 'the same id again' },
    { id: 'plain', type: 'boolean', default: 'yes' },
    { id: '__proto__', type: 'boolean' },
    { id: 'colour', type: 'choice' },
    null,
  ] } });
  assert.deepStrictEqual(d.contributes.settings, [
    { id: 'hideThings', type: 'boolean', default: true, label: 'Hide things', hint: 'Why' },
    { id: 'plain', type: 'boolean', default: false, label: 'plain', hint: '' },
  ]);
});
