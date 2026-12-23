// android-client.js: what the page needs only in the Android app. build.sh adds
// it to index.html ahead of every other script.
//
// window.riverAndroid is to db-client.js what window.electronAPI is on the
// desktop: any function db-queries.js returns can be called on it by name and
// gives a promise. Functions added to db-queries.js later need nothing here.
(function () {
  'use strict';
  if (!window.RiverNative) return;

  // Every call to RiverNative needs the key build.sh's script tag carries; see
  // THE KEY in MainActivity.java. Taken off the page before anything else runs.
  var key = document.currentScript.getAttribute('data-key');
  document.currentScript.removeAttribute('data-key');
  var native = {};
  ['query', 'fs', 'closeOwner', 'job', 'openExternal', 'copy', 'saveText', 'print', 'setBars', 'appVersion', 'setOpenLinks', 'openLinkSettings'].forEach(function (name) {
    native[name] = function () {
      return window.RiverNative[name].apply(window.RiverNative, [key].concat(Array.prototype.slice.call(arguments)));
    };
  });
  function newWorker(file, owner) {
    return new Worker(file, { name: JSON.stringify({ key: key, owner: owner }) });
  }

  // ---------------- database ----------------
  var backend = startWorker().catch(function (err) {
    // Should a phone's WebView refuse the worker, run the queries in the page:
    // the same answers, only the screen waits for the slow ones.
    console.warn('Database worker unavailable, using the page itself:', err);
    return startInPage();
  });

  function startWorker() {
    return new Promise(function (resolve, reject) {
      var worker = newWorker('db-worker.js', 'bible'), waiting = new Map(), nextId = 1;
      worker.onerror = function (e) {
        var err = new Error(e.message || 'worker failed');
        reject(err);
        waiting.forEach(function (w) { w.reject(err); });
        waiting.clear();
      };
      worker.onmessage = function (e) {
        var m = e.data;
        if ('ready' in m) {
          if (!m.ready) { worker.terminate(); reject(new Error(m.error)); return; }
          resolve(function (name, args) {
            return new Promise(function (res, rej) {
              waiting.set(nextId, { resolve: res, reject: rej });
              worker.postMessage({ id: nextId++, name: name, args: args });
            });
          });
          return;
        }
        var w = waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id);
        if ('error' in m) w.reject(new Error(m.error)); else w.resolve(m.value);
      };
    });
  }

  function startInPage() {
    return Promise.all(['db-queries.js', 'db-shim.js'].map(function (f) {
      return fetch(f).then(function (r) { return r.text(); });
    })).then(function (src) {
      var mod = { exports: {} };
      new Function('module', src[0])(mod);
      var shim = new Function(src[1] + '\nreturn riverDbShim;')();
      var queries = mod.exports.createQueries(shim(native.query));
      return function (name, args) { return Promise.resolve().then(function () { return queries[name].apply(null, args); }); };
    });
  }

  // ---------------- add-on modules ----------------
  // The desktop's module-host.js, unchanged (over node-shims.js), with a worker
  // for each module instead of a process, and the slow parts of installing one
  // (ModuleStore.java) done outside the page.
  var jobs = new Map(), lastJob = 0;
  window.riverJob = function (id, state, value) {        // called by MainActivity.java
    var j = jobs.get(id);
    if (!j) return;
    if (state === 'progress') {
      var p = value.split(' ');
      if (j.onProgress) j.onProgress({ bytes: Number(p[0]), total: Number(p[1]) });
      return;
    }
    jobs.delete(id);
    if (state === 'done') j.resolve(value); else j.reject(Object.assign(new Error(value), { statusCode: 400 }));
  };
  function job(op, a, b, onProgress) {
    return new Promise(function (resolve, reject) {
      jobs.set(++lastJob, { resolve: resolve, reject: reject, onProgress: onProgress });
      native.job(lastJob, op, a || '', b || '');
    });
  }

  function loadScript(file) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = file;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('could not load ' + file)); };
      document.head.appendChild(s);
    });
  }

  var progressListeners = new Set(), workerCount = 0, riverRequire;
  function spawnModule(script, id) {
    var owner = 'module-' + (++workerCount) + '-' + id;
    var worker = newWorker('module-worker.js', owner), dead = false;
    return {
      postMessage: function (m) { worker.postMessage(m); },
      onMessage: function (fn) { worker.onmessage = function (e) { fn(e.data); }; },
      onExit: function (fn) {
        worker.onerror = function (e) {
          if (dead) return;
          dead = true;
          console.warn('[modules] ' + id + ': ' + e.message);
          worker.terminate();
          native.closeOwner(owner);
          fn(1);
        };
      },
      kill: function () {
        if (dead) return;
        dead = true;
        worker.terminate();
        native.closeOwner(owner);
      }
    };
  }
  function savedSettings() {
    try { return JSON.parse(localStorage.getItem('river-bible-settings')) || {}; } catch (err) { return {}; }
  }
  function savedDisabledModules() {
    var list = savedSettings().disabledModules;
    return Array.isArray(list) ? list : [];
  }
  var moduleHost = loadScript('node-shims.js').then(function () { return loadScript('module-page.js'); }).then(function () {
    riverRequire = riverNode(native, riverModuleFiles);
    Object.assign(riverRequire('./module-install.js'), {
      downloadToFile: function (url, dest, opts) {
        return job('download', url, dest, opts && opts.onProgress).then(function (sha) { return { sha256: sha }; });
      },
      sha256File: function (file) { return job('sha256', file); },
      extractTarGz: function (file, dest) { return job('extract', file, dest); }
    });
    return riverRequire('./module-host.js').createModuleHost({
      userDir: '/modules',
      disabled: savedDisabledModules(),
      spawn: spawnModule,
      fetch: function (url) {                            // only for a package's .sha256
        return job('fetch', url).then(function (r) {
          var status = parseInt(r, 10);
          return { ok: status === 200, status: status, text: function () { return Promise.resolve(r.slice(r.indexOf(' ') + 1)); } };
        });
      }
    });
  });
  moduleHost.catch(function (err) { console.warn('Modules disabled:', err); });
  function withHost(fn) {
    return function () {
      var args = Array.prototype.slice.call(arguments);
      return moduleHost.then(function (host) { return fn.apply(null, [host].concat(args)); });
    };
  }
  function progress(p) { progressListeners.forEach(function (fn) { fn(p); }); }

  // The same functions as the module section of preload.js.
  var own = {
    listModules: withHost(function (host) { return host.list(); }),
    getModuleUi: withHost(function (host, id) {
      return Object.assign({}, host.getUi(id), { fonts: riverRequire('./app-fonts.js').fontFaceCss('/app') });
    }),
    callModule: withHost(function (host, id, op, args) { return host.call(id, op, args); }),
    setModuleEnabled: withHost(function (host, id, enabled) { return host.setEnabled(String(id), !!enabled); }),
    reloadModules: withHost(function (host) { return host.reload(); }),
    installModuleFromUrl: withHost(function (host, url, sha256) { return host.install({ url: url, sha256: sha256 }, progress); }),
    installModuleFromFile: withHost(function (host) {
      return job('pick').then(function (file) {
        if (!file) return { canceled: true };
        var done = function () { native.fs('rm', file.slice(0, file.lastIndexOf('/')), ''); };
        return host.install({ file: file }, progress).finally(done);
      });
    }),
    checkModuleUpdate: withHost(function (host, id) { return host.checkUpdate(String(id)); }),
    updateModule: withHost(function (host, id) { return host.update(String(id), progress); }),
    removeModule: withHost(function (host, id) { return host.remove(String(id)); }),
    onModuleProgress: function (fn) { progressListeners.add(fn); return function () { progressListeners.delete(fn); }; },
    openModulesFolder: null,                             // the app's storage can't be browsed
    // Offered in Settings ▸ Modules until installed, since nobody wants to type this address on a phone.
    suggestedModules: [{
      id: 'fathers',
      name: 'Church Fathers',
      description: 'The Ante-Nicene and Nicene and Post-Nicene Fathers: where they cite the passage you are reading, lookup by reference, and full-text search. Downloads about 130 MB and uses about 420 MB; works offline afterwards.',
      url: 'https://github.com/riverstudytools/fathers-lookup/releases/latest/download/fathers-river-module.tar.gz'
    }]
  };
  // ---------------- updating River itself ----------------
  // Android doesn't let an app replace itself. River looks for a newer release with an .apk (about once
  // a day, and on Check Now); Install opens the APK's address, the phone downloads it, and a tap on the
  // download installs it over this copy. That works only because every release is signed with the same
  // key (android/README.md). The same Settings ▸ Updates choices as the desktop: GitHub Releases, a
  // custom address (a GitHub repository, or a JSON file {"version": "…", "url": "…apk"}), or never.
  var REPO = 'riverstudytools/river-bible', CHECK_EVERY = 20 * 3600 * 1000, LAST_CHECK = 'river-update-check';
  var update = { state: 'idle' }, offer = null, updateListeners = new Set();
  function setUpdate(st, notify) {
    update = st;
    updateListeners.forEach(function (fn) { fn(Object.assign({ notify: !!notify }, st)); });
    return st;
  }
  function versionParts(v) {
    var m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v || ''));
    return m ? [+m[1], +m[2], +(m[3] || 0)] : null;
  }
  function newer(a, b) {
    var x = versionParts(a), y = versionParts(b);
    if (!x || !y) return false;
    for (var i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return false;
  }
  function updateSource(config) {
    var url = config.mode === 'custom' ? String(config.url || '').trim() : '';
    if (!url) return 'https://api.github.com/repos/' + REPO + '/releases/latest';
    var gh = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i.exec(url);
    return gh ? 'https://api.github.com/repos/' + gh[1] + '/' + gh[2] + '/releases/latest' : url;
  }
  function offerFrom(json, base) {
    if (json && typeof json.version === 'string' && typeof json.url === 'string') {
      return { version: json.version.replace(/^v/i, ''), url: new URL(json.url, base).href };
    }
    if (!json || json.draft || json.prerelease) return null;
    var apk = (json.assets || []).filter(function (a) { return /\.apk$/i.test(a.name || '') && a.browser_download_url; })[0];
    var version = versionParts(json.tag_name || json.name) && String(json.tag_name || json.name).replace(/^v/i, '');
    return apk && version ? { version: version, url: apk.browser_download_url } : null;
  }
  function checkForUpdates(config, notify) {
    config = config || {};
    var current = native.appVersion();
    setUpdate({ state: 'checking' });
    var source = updateSource(config);
    return job('fetch', source).then(function (r) {
      var status = parseInt(r, 10);
      if (status === 404) throw new Error('no release found there');
      if (status !== 200) throw new Error('the server answered ' + status);
      localStorage.setItem(LAST_CHECK, String(Date.now()));
      offer = offerFrom(JSON.parse(r.slice(r.indexOf(' ') + 1)), source);
      if (offer && newer(offer.version, current)) return setUpdate({ state: 'available', version: offer.version }, notify);
      offer = null;
      return setUpdate({ state: 'current' });
    }).catch(function (err) {
      return setUpdate({ state: 'error', message: 'Could not look for updates: ' + err.message });
    });
  }
  setTimeout(function () {
    var s = savedSettings(), mode = ['github', 'custom', 'off'].indexOf(s.updateMode) >= 0 ? s.updateMode : 'github';
    if (mode === 'off' || Date.now() - Number(localStorage.getItem(LAST_CHECK) || 0) < CHECK_EVERY) return;
    checkForUpdates({ mode: mode, url: s.updateUrl }, true);
  }, 20000);
  Object.assign(own, {
    checkForUpdates: function (config) { return checkForUpdates(config, false); },
    getUpdateStatus: function () { return Promise.resolve(update); },
    onUpdateStatus: function (fn) { updateListeners.add(fn); return function () { updateListeners.delete(fn); }; },
    installUpdate: function () { if (offer) native.openExternal(offer.url); },
    // Settings ▸ Links: whether links to the website open in this app (see MainActivity.setOpenLinks).
    setOpenLinks: function (on) { native.setOpenLinks(!!on); },
    openLinkSettings: function () { native.openLinkSettings(); }
  });

  window.riverAndroid = new Proxy(own, {
    get: function (target, name) {
      if (name in target || typeof name !== 'string') return target[name];
      return function () {
        var args = Array.prototype.slice.call(arguments);
        return backend.then(function (call) { return call(name, args); });
      };
    }
  });

  // ---------------- browser features a WebView lacks ----------------
  window.open = function (url) {
    if (url) native.openExternal(new URL(url, location.href).href);
    return null;
  };
  window.print = function () { native.print(document.title || 'River Bible'); };
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: function (t) { native.copy(String(t)); return Promise.resolve(); }
    } });
  } catch (err) { /* keep the built-in one */ }

  // Settings > Export downloads a blob: link, which goes to Android's own Save dialog instead.
  var click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    var name = this.getAttribute('download');
    if (!name || this.href.indexOf('blob:') !== 0) return click.call(this);
    fetch(this.href).then(function (r) { return r.blob(); }).then(function (b) {
      return b.text().then(function (t) { native.saveText(name, b.type || 'text/plain', t); });
    });
  };

  // Back: close whatever is open, as Escape does on a keyboard; otherwise go
  // back one passage in the current tab. Returns false when there was nothing
  // to do, and MainActivity then leaves the app.
  var POPUPS = '.context-menu, .popover, .browse-overlay, .license-overlay, .about-overlay, .compare-modal-overlay';
  function showing(root, selector) {
    return Array.prototype.filter.call(root.querySelectorAll(selector), function (el) { return el.getClientRects().length > 0; });
  }
  window.riverBack = function () {
    var open = showing(document, POPUPS).length;
    if (open) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      if (showing(document, POPUPS).length < open) return true;
    }
    var pane = document.querySelector('.pane-col.focused') || document.getElementById('paneCol0');
    if (showing(pane, '.search-sidebar').length) {
      var close = pane.querySelector('.sidebar-close-btn');
      if (close && !close.hidden) { close.click(); return true; }   // hidden when set to stay open
    }
    var back = document.getElementById('historyBackBtn' + pane.getAttribute('data-pane'));
    if (back && !back.disabled) { back.click(); return true; }
    return false;
  };

  // ---------------- look ----------------
  var root = document.documentElement;
  root.classList.add('android-app');
  var style = document.createElement('style');
  style.textContent = '#tabCtxOpenWindow{display:none !important}';   // one window only
  document.head.appendChild(style);

  var last = '', narrow = matchMedia('(max-width:720px)');   // index.html's mobile breakpoint
  function syncBars() {
    var cs = getComputedStyle(root), dark = root.classList.contains('dark');
    var bottom = cs.getPropertyValue('--window-bg').trim();
    var top = narrow.matches ? bottom : cs.getPropertyValue('--headerbar-bg').trim();   // narrow layout: no header bar
    var key = top + bottom + dark;
    if (key === last || !/^#[0-9a-f]{6}$/i.test(top) || !/^#[0-9a-f]{6}$/i.test(bottom)) return;
    last = key;
    native.setBars(top, bottom, dark);
  }
  new MutationObserver(syncBars).observe(root, { attributes: true, attributeFilter: ['class'] });
  narrow.addEventListener('change', syncBars);
  document.addEventListener('DOMContentLoaded', syncBars);
})();
