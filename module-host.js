// module-host.js — finds River's add-on modules, runs each in a process of
// its own, and installs, updates and removes them.
//
// Shared by server.js (website) and main.js (Electron), the same way
// db-queries.js is. See modules/README.md for the module format and
// module-sandbox.js for the sandbox a module's code runs in.
//
// ONE PROCESS PER MODULE
// Each enabled module runs in its own process (module-process.js), started
// by the `spawn` function the caller passes: Electron's utilityProcess on the
// desktop, child_process.fork on the website. So:
//   - a module's work never blocks River's own server or window;
//   - one module can't slow down or crash another;
//   - a call that runs past CALL_DEADLINE_MS — even one stuck inside a SQLite
//     query, which nothing else can interrupt — is ended by killing that
//     module's process; the module starts again on its next call.
// Calls to one module run one at a time, in order. A module that keeps
// crashing or hanging is marked failed until it's reloaded or re-enabled.
//
// INSTALLING
// install() takes a .tar.gz package from a file or an https URL, checks it
// against its SHA-256 (given, or published beside it as <package>.sha256),
// unpacks it into a staging folder (module-install.js), test-loads it in a
// process of its own, and only then swaps it in place of any older version.
// A package that fails any step leaves the installed module untouched.
// Installs, updates and removals only ever touch the user's own modules
// folder; modules that ship with River can be disabled but not removed.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MODULE_API, ID_RE, readManifest, describeManifest, readModuleUi, httpError } = require('./module-sandbox');
const inst = require('./module-install');

const PROCESS_SCRIPT = path.join(__dirname, 'module-process.js');
const CALL_DEADLINE_MS = 15000;      // a little over the sandbox's own 10 s JavaScript limit
const LOAD_DEADLINE_MS = 30000;
const MAX_QUEUE = 64;
const CRASH_WINDOW_MS = 60000;
const MAX_CRASHES = 3;
const INSTALL_RECORD = '.river-install.json';

// child_process.fork, for the website (and tests).
function forkSpawn(script) {
  const cp = require('child_process').fork(script, [], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    execArgv: [],
    serialization: 'json',
  });
  return {
    postMessage: (m) => { if (cp.connected) cp.send(m); },
    onMessage: (fn) => cp.on('message', fn),
    onExit: (fn) => cp.once('exit', (code) => fn(code)),
    kill: () => { try { cp.kill('SIGKILL'); } catch (e) { /* already gone */ } },
  };
}

// ------------------------------------------------------------ one module's process

class Runner {
  constructor(host, rec) {
    this.host = host;
    this.rec = rec;                 // { root, manifest, source, removable }
    this.id = rec.manifest.id;
    this.status = 'stopped';        // stopped | starting | ready | failed | disabled
    this.error = null;
    this.proc = null;               // { child, ready }
    this.queue = [];
    this.active = null;
    this.seq = 0;
    this.crashes = [];
  }

  start() {
    if (this.proc) return this.proc.ready;
    if (!this.rec.manifest.server) {               // a UI-only module has no process
      this.status = 'ready';
      return Promise.resolve();
    }
    this.status = 'starting';
    this.error = null;
    const child = this.host.spawn(PROCESS_SCRIPT, this.id);
    const proc = { child, loaded: null };
    proc.ready = new Promise((resolve, reject) => { proc.loaded = { resolve, reject }; });
    proc.ready.catch(() => {});                    // handled by whoever awaits it
    proc.timer = setTimeout(() => this.loadFailed(proc, 'took too long to start'), this.host.loadDeadlineMs);
    this.proc = proc;
    child.onMessage((msg) => this.onMessage(proc, msg));
    child.onExit((code) => this.onExit(proc, code));
    child.postMessage({ type: 'load', root: this.rec.root, manifest: this.rec.manifest });
    return proc.ready;
  }

  loadFailed(proc, message) {
    if (this.proc !== proc || !proc.loaded) return;
    clearTimeout(proc.timer);
    const loaded = proc.loaded;
    proc.loaded = null;
    this.proc = null;
    proc.child.kill();
    this.status = 'failed';
    this.error = message;
    this.host.log.warn('[modules] ' + this.id + ': ' + message);
    loaded.reject(httpError('module "' + this.id + '" is not available: ' + message, 503));
    this.rejectQueued(httpError('module "' + this.id + '" is not available: ' + message, 503));
  }

  onMessage(proc, msg) {
    if (this.proc !== proc || !msg || typeof msg !== 'object') return;
    if (msg.type === 'loaded' && proc.loaded) {
      clearTimeout(proc.timer);
      proc.loaded.resolve();
      proc.loaded = null;
      this.status = 'ready';
      this.ops = Array.isArray(msg.ops) ? msg.ops : [];
      this.pump();
    } else if (msg.type === 'loadError') {
      this.loadFailed(proc, String(msg.error || 'failed to load'));
    } else if (msg.type === 'result' && this.active && msg.id === this.active.id) {
      const a = this.active;
      this.active = null;
      clearTimeout(a.timer);
      if (msg.error !== undefined) a.job.reject(httpError(String(msg.error), msg.statusCode || 500));
      else a.job.resolve(msg.value);
      this.pump();
    }
  }

  onExit(proc, code) {
    if (this.proc !== proc) return;               // a process we already let go of
    this.proc = null;
    clearTimeout(proc.timer);
    if (proc.loaded) {
      const loaded = proc.loaded;
      proc.loaded = null;
      this.status = 'failed';
      this.error = 'stopped while starting (exit code ' + code + ')';
      loaded.reject(httpError('module "' + this.id + '" is not available: ' + this.error, 503));
      this.rejectQueued(httpError('module "' + this.id + '" is not available: ' + this.error, 503));
      return;
    }
    this.crashed('stopped unexpectedly (exit code ' + code + ')');
  }

  // The process died or hung mid-call: fail that call, note it, and let the
  // next call start a fresh process — unless this keeps happening.
  crashed(why) {
    if (this.active) {
      const a = this.active;
      this.active = null;
      clearTimeout(a.timer);
      a.job.reject(httpError('module "' + this.id + '" ' + why + ' and was restarted', why.startsWith('took') ? 504 : 500));
    }
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS).concat(now);
    this.host.log.warn('[modules] ' + this.id + ' ' + why);
    if (this.crashes.length >= MAX_CRASHES) {
      this.status = 'failed';
      this.error = 'stopped responding ' + MAX_CRASHES + ' times in a minute: ' + why;
      this.rejectQueued(httpError('module "' + this.id + '" is not available: ' + this.error, 503));
      return;
    }
    this.status = 'stopped';
    this.pump();
  }

  call(op, argsJson) {
    if (this.status === 'disabled') return Promise.reject(httpError('module "' + this.id + '" is disabled', 404));
    if (this.status === 'failed') return Promise.reject(httpError('module "' + this.id + '" is not available: ' + this.error, 503));
    if (!this.rec.manifest.server) return Promise.reject(httpError('module "' + this.id + '" has no server code', 404));
    if (this.queue.length >= MAX_QUEUE) return Promise.reject(httpError('module "' + this.id + '" is busy', 503));
    return new Promise((resolve, reject) => {
      this.queue.push({ op, argsJson, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.active || !this.queue.length) return;
    if (this.status === 'failed' || this.status === 'disabled') return;
    if (!this.proc) { this.start().then(() => this.pump(), () => {}); return; }
    if (this.status !== 'ready') return;          // still starting; 'loaded' pumps again
    const job = this.queue.shift();
    const id = ++this.seq;
    const proc = this.proc;
    this.active = {
      id, job,
      timer: setTimeout(() => {
        if (this.proc !== proc || !this.active || this.active.id !== id) return;
        this.proc = null;
        proc.child.kill();
        this.crashed('took too long (over ' + this.host.callDeadlineMs / 1000 + 's)');
      }, this.host.callDeadlineMs),
    };
    proc.child.postMessage({ type: 'call', id, op: job.op, args: job.argsJson });
  }

  rejectQueued(err) {
    const q = this.queue;
    this.queue = [];
    for (const job of q) job.reject(err);
  }

  // Stops the process (disable, remove, reload); pending calls fail.
  stop(status) {
    const err = httpError('module "' + this.id + '" was stopped', 503);
    if (this.active) { clearTimeout(this.active.timer); this.active.job.reject(err); this.active = null; }
    this.rejectQueued(err);
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      clearTimeout(proc.timer);
      if (proc.loaded) { proc.loaded.reject(err); proc.loaded = null; }
      proc.child.kill();
    }
    this.status = status || 'stopped';
    this.error = null;
    this.crashes = [];
  }
}

// ------------------------------------------------------------ the host

/**
 * @param opts.dirs       folders to scan, first wins for a given module id; each
 *                        either a path or { dir, source, removable }
 * @param opts.userDir    the user's own modules folder: where install() puts
 *                        modules and the only place remove() deletes from
 *                        (scanned first; it needn't be repeated in dirs)
 * @param opts.disabled   module ids not to run
 * @param opts.spawn      (script, moduleId) => { postMessage, onMessage, onExit, kill };
 *                        defaults to child_process.fork
 * @param opts.fetch      for downloads (Electron passes net.fetch); defaults to global fetch
 * @param opts.log        { log, warn, error }
 * @param opts.callDeadlineMs / opts.loadDeadlineMs   (tests shorten these)
 */
async function createModuleHost(opts) {
  const log = opts.log || console;
  const host = {
    spawn: opts.spawn || forkSpawn,
    log,
    callDeadlineMs: opts.callDeadlineMs || CALL_DEADLINE_MS,
    loadDeadlineMs: opts.loadDeadlineMs || LOAD_DEADLINE_MS,
  };
  const fetchImpl = opts.fetch || globalThis.fetch;
  const disabled = new Set(opts.disabled || []);
  const userDir = opts.userDir ? path.resolve(opts.userDir) : null;
  const dirs = [];
  if (userDir) dirs.push({ dir: userDir, source: 'user', removable: true });
  for (const d of opts.dirs || []) {
    const e = typeof d === 'string' ? { dir: d, source: 'bundled', removable: false } : d;
    if (!dirs.some((x) => path.resolve(x.dir) === path.resolve(e.dir))) dirs.push({ ...e, dir: path.resolve(e.dir) });
  }
  let runners = new Map();
  let problems = [];
  let busy = Promise.resolve();          // installs/removals/reloads happen one at a time

  function serial(fn) {
    const next = busy.then(fn, fn);
    busy = next.catch(() => {});
    return next;
  }

  function readRecord(root) {
    try { return JSON.parse(fs.readFileSync(path.join(root, INSTALL_RECORD), 'utf8')); } catch (e) { return null; }
  }

  function scan() {
    const found = new Map();
    const bad = [];
    for (const { dir, source, removable } of dirs) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const folder = path.join(dir, ent.name);
        let root;
        try { root = fs.realpathSync(folder); } catch (e) { continue; }
        if (!fs.existsSync(path.join(root, 'manifest.json'))) continue;
        try {
          const manifest = readManifest(root);
          if (found.has(manifest.id)) continue;   // an earlier folder has this module
          found.set(manifest.id, { root, manifest, source, removable });
        } catch (e) {
          bad.push({ id: ID_RE.test(ent.name) ? ent.name : null, folder, source, removable, error: e.message });
          log.warn('[modules] ' + folder + ': ' + e.message);
        }
      }
    }
    return { found, bad };
  }

  // Rescans the folders: modules that are new or changed get a fresh process;
  // unchanged ones keep theirs.
  function refresh() {
    const { found, bad } = scan();
    const next = new Map();
    for (const [id, rec] of found) {
      const old = runners.get(id);
      if (old && old.rec.root === rec.root && JSON.stringify(old.rec.manifest) === JSON.stringify(rec.manifest)) {
        old.rec = rec;
        next.set(id, old);
        continue;
      }
      if (old) old.stop();
      const r = new Runner(host, rec);
      if (disabled.has(id)) r.status = 'disabled';
      else r.start().catch(() => {});
      log.log('[modules] found ' + id + ' ' + (rec.manifest.version || '') + ' (' + rec.source + ')');
      next.set(id, r);
    }
    for (const [id, old] of runners) if (!next.has(id)) old.stop();
    runners = next;
    problems = bad;
  }

  function get(id) {
    const r = typeof id === 'string' ? runners.get(id) : null;
    if (!r) throw httpError('no module "' + id + '"', 404);
    return r;
  }

  refresh();

  // ---------------------------------------------------------- installing

  async function testLoad(root, manifest) {
    if (!manifest.server) return;
    const probe = new Runner(host, { root, manifest, source: 'staging', removable: false });
    try { await probe.start(); } finally { probe.stop(); }
  }

  async function doInstall(req, onProgress) {
    if (!userDir) throw httpError('installing modules is not available here', 403);
    fs.mkdirSync(userDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(userDir, '.staging-'));
    const progress = (stage, extra) => { if (onProgress) { try { onProgress({ stage, ...extra }); } catch (e) { /* ignore */ } } };
    try {
      let pkg, got, expected = null, source;
      if (req.url) {
        source = { source: 'url', url: inst.checkUrl(req.url) };
        progress('checking');
        expected = req.sha256 ? inst.parseChecksum(req.sha256) : await inst.fetchChecksum(req.url, fetchImpl);
        if (req.sha256 && !expected) throw httpError('that is not a SHA-256 checksum', 400);
        // Already installed from this address with this checksum: nothing to download.
        if (expected && req.ifChangedFrom && expected === req.ifChangedFrom) return { unchanged: true };
        pkg = path.join(staging, 'package.tar.gz');
        progress('downloading', { bytes: 0, total: 0 });
        got = (await inst.downloadToFile(req.url, pkg, { fetch: fetchImpl, onProgress: (p) => progress('downloading', p) })).sha256;
        if (req.ifChangedFrom && got === req.ifChangedFrom) return { unchanged: true };
      } else if (req.file) {
        pkg = path.resolve(req.file);
        source = { source: 'file', file: path.basename(pkg) };
        progress('checking');
        if (req.sha256) {
          expected = inst.parseChecksum(req.sha256);
          if (!expected) throw httpError('that is not a SHA-256 checksum', 400);
        } else if (fs.existsSync(pkg + '.sha256')) {
          expected = inst.parseChecksum(fs.readFileSync(pkg + '.sha256', 'utf8').slice(0, 4096));
        }
        got = await inst.sha256File(pkg);
      } else {
        throw httpError('give a package file or address', 400);
      }
      if (expected && expected !== got) {
        throw httpError('the package does not match its SHA-256 checksum — it may be damaged or not the file that was published. Nothing was installed.', 400);
      }

      progress('unpacking');
      const unpacked = path.join(staging, 'unpacked');
      await inst.extractTarGz(pkg, unpacked);
      const root = inst.findUnpackedModule(unpacked);
      const manifest = readManifest(root, { anyFolderName: true });

      progress('testing');
      try {
        await testLoad(root, manifest);
      } catch (e) {
        throw httpError('the module failed to start, so it was not installed: ' + e.message.replace(/^module "[^"]*" is not available: /, ''), 400);
      }

      progress('installing');
      const id = manifest.id;
      const target = path.join(userDir, id);
      const existing = runners.get(id);
      const previousVersion = existing ? existing.rec.manifest.version || '' : null;
      const replacedBuiltIn = !!existing && existing.rec.source !== 'user';
      if (existing && existing.rec.source === 'user') existing.stop();
      fs.writeFileSync(path.join(root, INSTALL_RECORD), JSON.stringify({
        ...source, sha256: got, verified: !!expected, version: manifest.version || '', installedAt: new Date().toISOString(),
      }, null, 2));
      let old = null;
      if (fs.existsSync(target)) {
        old = path.join(userDir, '.old-' + id + '-' + crypto.randomBytes(4).toString('hex'));
        fs.renameSync(target, old);
      }
      try {
        fs.renameSync(root, target);
      } catch (e) {
        if (old) fs.renameSync(old, target);       // put the previous version back
        throw e;
      }
      if (old) fs.rmSync(old, { recursive: true, force: true });
      disabled.delete(id);
      refresh();
      log.log('[modules] installed ' + id + ' ' + (manifest.version || '') + (previousVersion !== null ? ' (was ' + previousVersion + ')' : ''));
      const result = { id, name: manifest.name, version: manifest.version || '', previousVersion, verified: !!expected };
      if (replacedBuiltIn) result.replacedBuiltIn = true;   // the user's copy now takes the built-in one's place
      return result;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  function userRoot(id) {
    if (!userDir) throw httpError('removing modules is not available here', 403);
    if (typeof id !== 'string' || !ID_RE.test(id)) throw httpError('bad module id', 400);
    const folder = path.join(userDir, id);
    if (!fs.existsSync(folder)) throw httpError('"' + id + '" is not one of your installed modules', 404);
    return folder;
  }

  // ---------------------------------------------------------- the API

  return {
    apiVersion: MODULE_API,
    canInstall: !!userDir,

    // Every module found, working or not, for Preferences ▸ Modules; the panes
    // only use those that are enabled.
    list() {
      const out = [...runners.values()].map((r) => ({
        ...describeManifest(r.rec.manifest),
        status: r.status,
        error: r.error || '',
        enabled: r.status !== 'disabled',
        source: r.rec.source,
        removable: !!r.rec.removable,
        install: r.rec.source === 'user' ? readRecord(r.rec.root) : null,
      }));
      for (const p of problems) {
        out.push({
          id: p.id, name: path.basename(p.folder), version: '', description: '', license: '', homepage: '',
          hasUi: false, contributes: { sidebarPanes: [] },
          status: 'failed', error: p.error, enabled: false, source: p.source, removable: !!(p.removable && p.id), install: null,
          broken: true,      // the folder itself couldn't be read as a module (bad or missing manifest)
        });
      }
      return out;
    },

    getUi(id) {
      const r = get(id);
      if (r.status === 'disabled') throw httpError('module "' + id + '" is disabled', 404);
      return readModuleUi(r.rec.root, r.rec.manifest);
    },

    call(id, op, args) {
      let r;
      try { r = get(id); } catch (e) { return Promise.reject(e); }
      const json = JSON.stringify(args === undefined ? null : args);
      if (json === undefined) return Promise.reject(httpError('arguments must be JSON', 400));
      return r.call(op, json);
    },

    // Turns a module off (its process stops) or back on (a fresh start, which
    // also clears a "failed" state). The caller saves the choice.
    setEnabled(id, enabled) {
      if (enabled) disabled.delete(id); else disabled.add(id);
      const r = runners.get(id);
      if (!r) return;
      if (enabled) { if (r.status === 'disabled' || r.status === 'failed') { r.stop('stopped'); r.start().catch(() => {}); } }
      else r.stop('disabled');
    },

    // Rescans the module folders (after files were changed by hand).
    reload: () => serial(() => { for (const r of runners.values()) if (r.status === 'failed') r.stop(); refresh(); }),

    // { url } or { file }, optional { sha256 }; onProgress({ stage, bytes, total }).
    install: (req, onProgress) => serial(() => doInstall(req || {}, onProgress)),

    // For a module installed from an address: is there a different package there now?
    // { status: 'current' | 'available' | 'unknown', ... }
    checkUpdate: (id) => serial(async () => {
      const r = get(id);
      const rec = r.rec.source === 'user' ? readRecord(r.rec.root) : null;
      if (!rec || rec.source !== 'url') return { status: 'unknown', reason: 'not installed from a web address' };
      const remote = await inst.fetchChecksum(rec.url, fetchImpl);
      if (!remote) return { status: 'unknown', reason: 'no checksum is published beside the package' };
      return { status: remote === rec.sha256 ? 'current' : 'available' };
    }),

    // Reinstalls from the address it was installed from, if what's there has changed.
    update: (id, onProgress) => serial(async () => {
      const r = get(id);
      const rec = r.rec.source === 'user' ? readRecord(r.rec.root) : null;
      if (!rec || rec.source !== 'url') throw httpError('"' + id + '" was not installed from a web address; install the new version from its file', 400);
      const result = await doInstall({ url: rec.url, ifChangedFrom: rec.sha256 }, onProgress);
      return result.unchanged ? { id, unchanged: true, version: r.rec.manifest.version || '' } : result;
    }),

    remove: (id) => serial(() => {
      const folder = userRoot(id);
      const r = runners.get(id);
      if (r) r.stop();
      fs.rmSync(folder, { recursive: true, force: true });
      disabled.delete(id);
      refresh();
      log.log('[modules] removed ' + id);
      return { id };
    }),

    close() { for (const r of runners.values()) r.stop(); runners.clear(); },
  };
}

module.exports = { createModuleHost, forkSpawn, CALL_DEADLINE_MS };
