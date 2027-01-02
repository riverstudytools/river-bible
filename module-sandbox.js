// module-sandbox.js — runs one River add-on module's server code in a sandbox.
//
// Used inside each module's own process (module-process.js); module-host.js
// starts those processes and talks to them. Also holds the manifest checks
// and file readers the host needs without running any module code. A module
// is a folder holding a manifest.json; see modules/README.md for the format.
//
// THE SANDBOX
// A module's server code (manifest "server") never runs in Node. It runs in
// QuickJS compiled to WebAssembly — a separate JavaScript engine with its own
// heap, whose only way out is the handful of functions this file hands it:
//
//   require('./x')        the module's own .js/.json files, nothing else
//   river.db(name)        a read-only handle on a database the manifest
//                         declares; prepare(sql).all()/.get() only, and only
//                         SELECT/WITH/VALUES statements that SQLite itself
//                         reports as read-only
//   console.log/warn/error  River's log, prefixed with the module id
//
// There is no fs, no process, no network (fetch, XMLHttpRequest, sockets),
// no timers, no Node built-ins and no access to bible.sqlite or any other
// module's data. Each module gets its own QuickJS runtime with a memory cap,
// and every call has a time limit; a module that hits either is reloaded
// from scratch on its next call.
//
// The time limit here covers the module's JavaScript, not a single SQL query
// already running inside SQLite (better-sqlite3 can't interrupt one). That's
// why each module runs in a process of its own: module-host.js kills and
// restarts a process whose call runs past its deadline, whatever it's doing.
//
// A module's UI (manifest "ui") is handed to the browser as text and runs in
// a sandboxed iframe there (see index.html's module pane host), which
// likewise has no network, no storage and no access to the page around it.

'use strict';

const fs = require('fs');
const path = require('path');
const { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } = require('quickjs-emscripten-core');

const MODULE_API = 1;                     // manifest "riverApi" this River understands
const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const OP_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const DB_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;  // one .js/.json file a module require()s, or its UI
const MAX_ARGS_BYTES = 64 * 1024;          // JSON arguments to one call
const MAX_RESULT_BYTES = 16 * 1024 * 1024; // JSON result of one call or one query
const MAX_SQL_CHARS = 20000;
const MAX_STATEMENTS = 2000;               // prepared statements cached per module
const DEFAULT_MEMORY_MB = 256;
const MAX_MEMORY_MB = 1024;
const LOAD_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 10000;
const LOG_LINE_MAX = 2000;

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// ------------------------------------------------------------ paths

// Resolves `rel` inside `root`, refusing anything that would land outside it —
// absolute paths, `..`, and symlinks that point elsewhere.
function insideRoot(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) return null;
  const joined = path.resolve(root, rel);
  if (joined !== root && !joined.startsWith(root + path.sep)) return null;
  let real;
  try { real = fs.realpathSync(joined); } catch (e) { return null; }
  if (real !== root && !real.startsWith(root + path.sep)) return null;
  return real;
}

function readSmallFile(file, max) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(path.basename(file) + ' is not a file');
  if (st.size > max) throw new Error(path.basename(file) + ' is larger than ' + max + ' bytes');
  return fs.readFileSync(file, 'utf8');
}

// ------------------------------------------------------------ SQL guard

function stripLeadingComments(sql) {
  let s = sql;
  for (;;) {
    const t = s.replace(/^\s+/, '');
    if (t.startsWith('--')) { const nl = t.indexOf('\n'); s = nl < 0 ? '' : t.slice(nl + 1); continue; }
    if (t.startsWith('/*')) { const end = t.indexOf('*/'); s = end < 0 ? '' : t.slice(end + 2); continue; }
    return t;
  }
}

// Belt and braces: the connection is opened read-only with query_only on, so
// SQLite would refuse a write anyway. This also turns away PRAGMA, ATTACH
// (which SQLite counts as "read-only" but could open other files) and
// anything else that isn't a plain query.
function checkSql(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw httpError('SQL must be a non-empty string', 400);
  if (sql.length > MAX_SQL_CHARS) throw httpError('SQL statement is too long', 400);
  if (!/^(SELECT|WITH|VALUES)\b/i.test(stripLeadingComments(sql))) {
    throw httpError('modules may only run SELECT queries', 403);
  }
}

function plainValue(v) {
  if (Buffer.isBuffer(v)) return { $blob: v.toString('base64') };
  if (typeof v === 'bigint') return Number(v);
  return v;
}
function plainRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const k of Object.keys(row)) out[k] = plainValue(row[k]);
  return out;
}
function bindParams(params) {
  if (!Array.isArray(params)) throw httpError('bad query parameters', 400);
  for (const p of params) {
    const t = typeof p;
    if (p === null || t === 'number' || t === 'string' || t === 'boolean') continue;
    if (t === 'object' && !Array.isArray(p)) {         // named parameters: { name: value }
      for (const v of Object.values(p)) {
        const vt = typeof v;
        if (!(v === null || vt === 'number' || vt === 'string' || vt === 'boolean')) throw httpError('bad query parameter', 400);
      }
      continue;
    }
    throw httpError('query parameters must be numbers, strings, booleans or null', 400);
  }
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

// ------------------------------------------------------------ guest prelude
//
// Runs inside QuickJS before the module's own code. Builds require(), the
// river object and console out of the __host_* functions, then deletes those
// from the global scope so module code only sees the wrapped versions.

const PRELUDE = String.raw`
(function () {
  var hostLoad = globalThis.__host_load, hostPrepare = globalThis.__host_prepare,
      hostQuery = globalThis.__host_query, hostLog = globalThis.__host_log;
  var info = JSON.parse(globalThis.__host_info);
  delete globalThis.__host_load; delete globalThis.__host_prepare;
  delete globalThis.__host_query; delete globalThis.__host_log; delete globalThis.__host_info;

  var cache = Object.create(null);
  function dirOf(p) { var i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
  function makeRequire(fromDir) {
    return function require(spec) {
      if (typeof spec !== 'string' || !(spec.indexOf('./') === 0 || spec.indexOf('../') === 0)) {
        throw new Error('require(' + JSON.stringify(spec) + '): a River module can only require its own files (./...)');
      }
      var got = JSON.parse(hostLoad(fromDir, spec));
      if (cache[got.path]) return cache[got.path].exports;
      var module = { exports: {} };
      cache[got.path] = module;
      if (got.kind === 'json') { module.exports = JSON.parse(got.source); return module.exports; }
      var fn = new Function('exports', 'require', 'module', '__filename', '__dirname', got.source + '\n//# sourceURL=' + got.path);
      fn.call(module.exports, module.exports, makeRequire(dirOf(got.path)), module, got.path, dirOf(got.path));
      return module.exports;
    };
  }

  function unwrap(json) {
    var r = JSON.parse(json);
    if (r && r.error) { var e = new Error(r.error); e.statusCode = r.statusCode; throw e; }
    return r.value;
  }
  function Statement(id, sql) { this._id = id; this.source = sql; }
  Statement.prototype.all = function () { return unwrap(hostQuery(this._id, 'all', JSON.stringify(Array.prototype.slice.call(arguments)))); };
  Statement.prototype.get = function () { return unwrap(hostQuery(this._id, 'get', JSON.stringify(Array.prototype.slice.call(arguments)))); };
  Statement.prototype.run = Statement.prototype.exec = function () { throw new Error('River module databases are read-only'); };
  function Db(name) { this.name = name; }
  Db.prototype.prepare = function (sql) { return new Statement(unwrap(hostPrepare(this.name, String(sql))), sql); };
  Db.prototype.exec = Db.prototype.pragma = function () { throw new Error('River module databases are read-only; use prepare(sql).all()'); };

  var dbs = Object.create(null);
  globalThis.river = Object.freeze({
    apiVersion: info.apiVersion,
    moduleId: info.moduleId,
    databases: Object.freeze(info.databases.slice()),
    db: function (name) {
      if (info.databases.indexOf(name) < 0) throw new Error('database "' + name + '" is not declared in manifest.json');
      return dbs[name] || (dbs[name] = new Db(name));
    }
  });

  function fmt(args) {
    return Array.prototype.map.call(args, function (a) {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }).join(' ');
  }
  globalThis.console = Object.freeze({
    log: function () { hostLog('log', fmt(arguments)); },
    info: function () { hostLog('log', fmt(arguments)); },
    warn: function () { hostLog('warn', fmt(arguments)); },
    error: function () { hostLog('error', fmt(arguments)); }
  });

  var main = makeRequire('')('./' + info.main);
  var ops = main && main.ops;
  if (!ops || typeof ops !== 'object') throw new Error(info.main + ' must export an "ops" object');
  var names = Object.keys(ops).filter(function (k) { return typeof ops[k] === 'function'; });

  globalThis.__river_ops = JSON.stringify(names);
  globalThis.__river_dispatch = function (op, argsJson) {
    if (!Object.prototype.hasOwnProperty.call(ops, op) || typeof ops[op] !== 'function') {
      return JSON.stringify({ error: 'unknown operation "' + op + '"', statusCode: 404 });
    }
    try {
      var value = ops[op](JSON.parse(argsJson));
      return JSON.stringify({ value: value === undefined ? null : value });
    } catch (e) {
      var msg = String(e && e.message || e);
      // Out of memory / stack overflow leave the sandbox unreliable; tell the host to rebuild it.
      if (e instanceof InternalError || e instanceof RangeError && /stack/i.test(msg)) {
        return JSON.stringify({ error: msg, statusCode: /memory/i.test(msg) ? 507 : 508, fatal: true });
      }
      return JSON.stringify({ error: msg, statusCode: (e && e.statusCode) || 500 });
    }
  };
})();
`;

// ------------------------------------------------------------ one module

class LoadedModule {
  constructor(host, root, manifest) {
    this.host = host;
    this.root = root;
    this.manifest = manifest;
    this.id = manifest.id;
    this.dbs = new Map();       // name -> better-sqlite3 Database
    this.stmts = new Map();     // id -> Statement
    this.stmtIds = new Map();   // dbName + '\0' + sql -> id
    this.nextStmt = 1;
    this.vm = null;
    this.rt = null;
    this.ops = [];
    this.memoryMB = Math.min(MAX_MEMORY_MB, Math.max(16, Number(manifest.limits && manifest.limits.memoryMB) || DEFAULT_MEMORY_MB));
  }

  openDatabases() {
    for (const [name, rel] of Object.entries(this.manifest.databases || {})) {
      if (!DB_NAME_RE.test(name)) throw new Error('bad database name "' + name + '"');
      const file = insideRoot(this.root, rel);
      if (!file) throw new Error('database "' + name + '": ' + rel + ' is missing or outside the module folder');
      const db = new this.host.Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      db.pragma('query_only = ON');
      try { db.pragma('trusted_schema = OFF'); } catch (e) { /* older SQLite */ }
      this.dbs.set(name, db);
    }
  }

  // Everything the guest can call. Each takes and returns strings only.
  installHostFunctions(vm) {
    const fn = (name, impl) => {
      const h = vm.newFunction(name, (...handles) => {
        const args = handles.map((x) => vm.getString(x));
        return vm.newString(impl(...args));
      });
      vm.setProp(vm.global, name, h);
      h.dispose();
    };
    const ok = (value) => {
      const s = JSON.stringify({ value });
      if (s.length > MAX_RESULT_BYTES) return JSON.stringify({ error: 'query result is too large', statusCode: 413 });
      return s;
    };
    const fail = (e) => JSON.stringify({ error: e.message, statusCode: e.statusCode || 400 });

    fn('__host_load', (fromDir, spec) => {
      const rel = path.posix.normalize(path.posix.join(fromDir || '.', spec));
      for (const candidate of [rel, rel + '.js', rel + '.json']) {
        const ext = path.extname(candidate);
        if (ext !== '.js' && ext !== '.json') continue;
        const file = insideRoot(this.root, candidate);
        if (!file) continue;
        const source = readSmallFile(file, MAX_SOURCE_BYTES);
        const relPath = path.relative(this.root, file).split(path.sep).join('/');
        return JSON.stringify({ path: relPath, kind: ext.slice(1), source });
      }
      throw new Error('require(' + JSON.stringify(spec) + '): no such .js or .json file in this module');
    });

    fn('__host_prepare', (dbName, sql) => {
      try {
        const db = this.dbs.get(dbName);
        if (!db) throw httpError('database "' + dbName + '" is not declared in manifest.json', 400);
        const key = dbName + '\0' + sql;
        if (this.stmtIds.has(key)) return ok(this.stmtIds.get(key));
        checkSql(sql);
        const stmt = db.prepare(sql);
        if (!stmt.reader || !stmt.readonly) throw httpError('modules may only run read-only queries that return rows', 403);
        if (this.stmts.size >= MAX_STATEMENTS) throw httpError('too many distinct SQL statements', 400);
        const id = this.nextStmt++;
        this.stmts.set(id, stmt);
        this.stmtIds.set(key, id);
        return ok(id);
      } catch (e) { return fail(e); }
    });

    fn('__host_query', (idStr, mode, paramsJson) => {
      try {
        const stmt = this.stmts.get(Number(idStr));
        if (!stmt) throw httpError('unknown statement', 400);
        const params = bindParams(JSON.parse(paramsJson));
        if (mode === 'get') return ok(plainRow(stmt.get(...params)) ?? null);
        if (mode === 'all') return ok(stmt.all(...params).map(plainRow));
        throw httpError('unknown query mode', 400);
      } catch (e) { return fail(e); }
    });

    fn('__host_log', (level, text) => {
      const line = '[module ' + this.id + '] ' + String(text).slice(0, LOG_LINE_MAX);
      (level === 'error' ? this.host.log.error : level === 'warn' ? this.host.log.warn : this.host.log.log)(line);
      return '';
    });

    const info = vm.newString(JSON.stringify({
      apiVersion: MODULE_API,
      moduleId: this.id,
      databases: [...this.dbs.keys()],
      main: this.manifest.server,
    }));
    vm.setProp(vm.global, '__host_info', info);
    info.dispose();
  }

  // (Re)creates the sandbox and runs the module's server code in it.
  start() {
    this.stop();
    const rt = this.host.quickjs.newRuntime();
    rt.setMemoryLimit(this.memoryMB * 1024 * 1024);
    rt.setMaxStackSize(256 * 1024);   // well under the WebAssembly stack, so QuickJS trips first
    const vm = rt.newContext();
    this.rt = rt;
    this.vm = vm;
    this.installHostFunctions(vm);
    rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + LOAD_TIMEOUT_MS));
    const r = vm.evalCode(PRELUDE, 'river-prelude.js');
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      this.stop();
      throw new Error('module "' + this.id + '" failed to load: ' + describeGuestError(err));
    }
    r.value.dispose();
    this.ops = JSON.parse(vm.getProp(vm.global, '__river_ops').consume((h) => vm.getString(h)));
  }

  stop() {
    if (this.vm) { try { this.vm.dispose(); } catch (e) { /* already gone */ } }
    if (this.rt) { try { this.rt.dispose(); } catch (e) { /* already gone */ } }
    this.vm = null;
    this.rt = null;
  }

  call(op, args) {
    if (!this.vm) this.start();
    const vm = this.vm;
    this.rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_TIMEOUT_MS));
    const dispatch = vm.getProp(vm.global, '__river_dispatch');
    const opH = vm.newString(op);
    const argH = vm.newString(args);
    let r;
    try {
      r = vm.callFunction(dispatch, vm.undefined, opH, argH);
    } catch (e) {
      // The engine itself failed (e.g. the WebAssembly stack overflowed).
      this.vm = null; this.rt = null;   // don't touch it again, not even to dispose
      throw httpError('module "' + this.id + '" crashed: ' + e.message, 500);
    } finally {
      try { dispatch.dispose(); opH.dispose(); argH.dispose(); } catch (e) { /* engine gone */ }
    }
    if (r.error) {
      // Interrupted (time limit), out of memory or a stack overflow: the
      // sandbox may be in a half-finished state, so throw it away; the next
      // call starts a fresh one.
      const err = vm.dump(r.error);
      r.error.dispose();
      this.stop();
      const msg = describeGuestError(err);
      if (/interrupted/i.test(msg)) throw httpError('module "' + this.id + '" took too long (over ' + CALL_TIMEOUT_MS / 1000 + 's)', 504);
      if (/out of memory/i.test(msg)) throw httpError('module "' + this.id + '" ran out of memory', 507);
      throw httpError('module "' + this.id + '" failed: ' + msg, 500);
    }
    const out = vm.getString(r.value);
    r.value.dispose();
    if (out.length > MAX_RESULT_BYTES) throw httpError('module result is too large', 413);
    const parsed = JSON.parse(out);
    if (parsed.fatal) this.stop();
    if (parsed.error) throw httpError(parsed.error, parsed.statusCode || 500);
    return parsed.value;
  }

  close() {
    this.stop();
    this.stmts.clear();
    this.stmtIds.clear();
    for (const db of this.dbs.values()) { try { db.close(); } catch (e) { /* ignore */ } }
    this.dbs.clear();
  }
}

// What the browser gets to know about a module (no module code runs).
function describeManifest(m) {
  return {
    id: m.id,
    name: m.name,
    version: m.version || '',
    description: m.description || '',
    license: m.license || '',
    homepage: /^https?:\/\//i.test(m.homepage || '') ? m.homepage : '',
    hasUi: !!m.ui,
    contributes: sanitizeContributes(m.contributes),
  };
}

// The module's UI script and stylesheet, as text (no module code runs).
function readModuleUi(root, m) {
  if (!m.ui) throw httpError('module "' + m.id + '" has no UI', 404);
  const read = (rel, exts) => {
    if (!exts.includes(path.extname(rel))) throw httpError('module "' + m.id + '": ' + rel + ' must be ' + exts.join(' or '), 500);
    const file = insideRoot(root, rel);
    if (!file) throw httpError('module "' + m.id + '": ' + rel + ' is missing or outside the module folder', 500);
    return readSmallFile(file, MAX_SOURCE_BYTES);
  };
  return {
    script: read(m.ui, ['.js']),
    style: m.style ? read(m.style, ['.css']) : '',
  };
}

function describeGuestError(err) {
  if (err && typeof err === 'object') return (err.name ? err.name + ': ' : '') + (err.message || JSON.stringify(err));
  return String(err);
}

function sanitizeContributes(c) {
  const out = { sidebarPanes: [] };
  const panes = c && Array.isArray(c.sidebarPanes) ? c.sidebarPanes : [];
  for (const p of panes.slice(0, 4)) {
    if (!p || !ID_RE.test(String(p.id))) continue;
    out.sidebarPanes.push({
      id: String(p.id),
      label: String(p.label || p.id).slice(0, 24),
      title: String(p.title || p.label || p.id).slice(0, 60),
    });
  }
  // Documents River reads in its own reader tabs: `op` returns one, given
  // a reference; with `references`, River also offers it what's typed into
  // the address bar that isn't a Bible reference.
  const d = c && c.documents;
  if (d && typeof d === 'object' && OP_RE.test(String(d.op))) {
    out.documents = {
      op: String(d.op),
      label: String(d.label || d.op).slice(0, 40),
      references: !!d.references,
    };
  }
  // Full-text search River runs alongside its own, with a filter button of its own.
  const s = c && c.search;
  if (s && typeof s === 'object' && OP_RE.test(String(s.op))) {
    out.search = {
      op: String(s.op),
      label: String(s.label || s.op).slice(0, 16),
    };
  }
  // Switches River keeps for the module (Preferences ▸ Modules) and tells it about.
  const settings = [];
  for (const o of (c && Array.isArray(c.settings) ? c.settings : []).slice(0, 8)) {
    if (!o || o.type !== 'boolean' || typeof o.id !== 'string' || !OP_RE.test(o.id) || settings.some((x) => x.id === o.id)) continue;
    settings.push({
      id: o.id,
      type: 'boolean',
      default: o.default === true,
      label: String(o.label || o.id).slice(0, 60),
      hint: String(o.hint || '').slice(0, 300),
    });
  }
  if (settings.length) out.settings = settings;
  return out;
}

// ------------------------------------------------------------ manifests

// opts.anyFolderName: skip the folder-name check (an install that is still
// being unpacked into a staging folder).
function readManifest(root, opts) {
  const file = path.join(root, 'manifest.json');
  const m = JSON.parse(readSmallFile(file, MAX_MANIFEST_BYTES));
  if (!m || typeof m !== 'object') throw new Error('manifest.json is not an object');
  if (!ID_RE.test(String(m.id))) throw new Error('manifest "id" must be lowercase letters, digits and dashes');
  if (!(opts && opts.anyFolderName) && path.basename(root) !== m.id) throw new Error('folder name must match the manifest id "' + m.id + '"');
  if (m.riverApi !== MODULE_API) throw new Error('needs module API ' + m.riverApi + '; this River supports ' + MODULE_API);
  if (typeof m.name !== 'string' || !m.name.trim()) throw new Error('manifest needs a "name"');
  if (m.server !== undefined && (typeof m.server !== 'string' || path.extname(m.server) !== '.js')) throw new Error('"server" must be a .js file');
  if (m.ui !== undefined && typeof m.ui !== 'string') throw new Error('"ui" must be a .js file');
  if (m.databases !== undefined && (typeof m.databases !== 'object' || Array.isArray(m.databases))) throw new Error('"databases" must map names to files');
  return m;
}

// ------------------------------------------------------------ loading

let quickjsPromise = null;
function getQuickJS() {
  if (!quickjsPromise) quickjsPromise = newQuickJSWASMModuleFromVariant(require('@jitl/quickjs-singlefile-cjs-release-sync'));
  return quickjsPromise;
}

/**
 * Opens a module's databases and runs its server code in a fresh sandbox.
 * @param root      the module folder (already resolved with realpath)
 * @param manifest  readManifest(root)
 * @param opts.Database  the better-sqlite3 constructor
 * @param opts.log       { log, warn, error }
 * @returns { ops, call(op, argsJson), close() }
 */
async function openModule(root, manifest, opts) {
  const host = { quickjs: await getQuickJS(), Database: opts.Database, log: opts.log || console };
  const mod = new LoadedModule(host, root, manifest);
  try {
    mod.openDatabases();
    if (manifest.server) mod.start();
  } catch (e) {
    mod.close();
    throw e;
  }
  return {
    ops: mod.ops,
    call: (op, argsJson) => {
      if (!manifest.server) throw httpError('module "' + manifest.id + '" has no server code', 404);
      if (typeof op !== 'string' || !OP_RE.test(op)) throw httpError('bad operation name', 400);
      if (typeof argsJson !== 'string' || argsJson.length > MAX_ARGS_BYTES) throw httpError('arguments are too large or not JSON', 400);
      return mod.call(op, argsJson);
    },
    close: () => mod.close(),
  };
}

module.exports = {
  MODULE_API, ID_RE, MAX_ARGS_BYTES,
  openModule, readManifest, describeManifest, readModuleUi, checkSql, httpError,
};
