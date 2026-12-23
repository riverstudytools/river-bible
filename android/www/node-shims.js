// node-shims.js (Android): the few parts of Node that River's shared module
// files use (module-host.js, module-sandbox.js, module-process.js,
// app-fonts.js), so those files run in the app exactly as they are on the
// desktop. build.sh wraps them into module-page.js and module-worker-lib.js.
//
// riverNode(native, files) returns a require() for them. native.fs(op, path,
// arg) and native.query(handle, mode, sql, params) are answered by
// Backend.java, which only lets them reach the modules folder (/modules) and
// River's own web files (/app).
function riverNode(native, files, extra) {
  'use strict';
  function fsCall(op, path, arg) {
    const r = native.fs(op, path, arg === undefined ? '' : arg);
    if (r.charAt(0) !== '=') throw new Error(r.slice(1) || 'file access failed');
    return r.slice(1);
  }

  // ---------------- path (POSIX) ----------------
  function normalizeParts(p, absolute) {
    const out = [];
    for (const s of p.split('/')) {
      if (!s || s === '.') continue;
      if (s !== '..') out.push(s);
      else if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push(s);
    }
    return out;
  }
  const path = {
    sep: '/',
    isAbsolute: (p) => p.charAt(0) === '/',
    normalize(p) { const abs = path.isAbsolute(p); return (abs ? '/' : '') + normalizeParts(p, abs).join('/') || '.'; },
    join: (...a) => path.normalize(a.filter(Boolean).join('/')),
    resolve(...a) {
      let p = '';
      for (const s of a) p = path.isAbsolute(s) ? s : p + '/' + s;
      return '/' + normalizeParts(p, true).join('/');
    },
    dirname(p) { const i = p.replace(/\/+$/, '').lastIndexOf('/'); return i < 0 ? '.' : p.slice(0, i) || '/'; },
    basename: (p) => p.replace(/\/+$/, '').split('/').pop(),
    extname(p) { const b = path.basename(p), i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; },
    relative(from, to) {
      const a = normalizeParts(from, true), b = normalizeParts(to, true);
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return a.slice(i).map(() => '..').concat(b.slice(i)).join('/');
    },
  };
  path.posix = path;

  // ---------------- fs ----------------
  function stat(p) { const r = fsCall('stat', p); return r ? { dir: r === 'd', size: Number(r.slice(1)) || 0 } : null; }
  function mustStat(p) {
    const s = stat(p);
    if (!s) throw Object.assign(new Error('no such file: ' + p), { code: 'ENOENT' });
    return s;
  }
  const fs = {
    existsSync: (p) => !!stat(p),
    statSync(p) { const s = mustStat(p); return { size: s.size, isFile: () => !s.dir, isDirectory: () => s.dir }; },
    realpathSync(p) { mustStat(p); return path.resolve(p); },    // the unpacker never creates links
    readdirSync(p) {
      const r = fsCall('list', p);
      return r ? r.split('/').map((e) => ({ name: e.slice(1), isDirectory: () => e.charAt(0) === 'd' })) : [];
    },
    readFileSync(p, encoding) {
      if (encoding) return fsCall('read', p);
      const b64 = fsCall('read64', p);
      return { length: Math.floor(b64.length * 3 / 4), toString: (enc) => { if (enc !== 'base64') throw new Error('only base64'); return b64; } };
    },
    writeFileSync(p, text) { fsCall('write', p, String(text)); },
    mkdirSync(p) { fsCall('mkdir', p); },
    mkdtempSync: (prefix) => fsCall('mkdtemp', prefix),
    renameSync(a, b) { fsCall('rename', a, b); },
    rmSync(p) { fsCall('rm', p); },
  };

  // ---------------- better-sqlite3 ----------------
  function run(handle, mode, sql, params) {
    const r = JSON.parse(native.query(handle, mode, sql, JSON.stringify(params)));
    if (r.error) throw new Error(r.error);
    return r;
  }
  class Database {
    constructor(file) { this._h = Number(fsCall('opendb', file)); }
    pragma() { return []; }          // the native side already opens every database read-only and defensive
    prepare(sql) {
      const h = this._h, info = run(h, 0, sql, []);
      return {
        reader: info.columns > 0,
        readonly: !!info.readonly,
        all: (...params) => run(h, 2, sql, params).rows,
        get: (...params) => run(h, 1, sql, params).rows[0],
      };
    }
    close() { fsCall('closedb', '', String(this._h)); }
  }

  // ---------------- require ----------------
  const builtin = Object.assign({
    fs, path,
    'better-sqlite3': Database,
    crypto: {
      randomBytes: (n) => ({
        toString: () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join(''),
      }),
    },
    // Named by files that never call them here.
    zlib: {}, stream: {}, child_process: {}, 'quickjs-emscripten-core': {},
  }, extra);
  const loaded = Object.create(null);
  return function require(name) {
    const file = name.startsWith('./') ? name.replace(/(\.js)?$/, '.js') : name;
    if (loaded[file]) return loaded[file].exports;
    if (files[file]) {
      const module = loaded[file] = { exports: {} };
      files[file](module, module.exports, require, '/app', '/app/' + file.replace('./', ''));
      return module.exports;
    }
    if (Object.prototype.hasOwnProperty.call(builtin, name)) return builtin[name];
    throw new Error('not available in the Android app: ' + name);
  };
}
