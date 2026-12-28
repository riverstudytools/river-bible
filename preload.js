// preload.js
//
// Runs in an isolated context with access to Node/Electron internals, but
// the renderer (index.html) never gets that access directly — only the
// specific, named functions below, via contextBridge. This mirrors
// server.js's HTTP surface exactly: no raw SQL, no direct database or
// IPC access, just the same fixed operation set db-client.js already
// expects on window.electronAPI.

const { contextBridge, ipcRenderer } = require('electron');

async function moduleInvoke(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (r && r.ok) return r.value;
  const err = new Error((r && r.error) || 'module request failed');
  err.statusCode = r && r.statusCode;
  throw err;
}

contextBridge.exposeInMainWorld('electronAPI', {
  listTranslations: () => ipcRenderer.invoke('db:listTranslations'),
  getBookWords: (translationId, bookKey) => ipcRenderer.invoke('db:getBookWords', translationId, bookKey),
  getChapterWords: (translationId, bookKey, fromChapter, toChapter) => ipcRenderer.invoke('db:getChapterWords', translationId, bookKey, fromChapter, toChapter),
  getAvailableBooks: (translationId) => ipcRenderer.invoke('db:getAvailableBooks', translationId),
  getBookStructure: (translationId, bookKey) => ipcRenderer.invoke('db:getBookStructure', translationId, bookKey),
  search: (matchQuery, translationId, bookFilters, exactWords) => ipcRenderer.invoke('db:search', matchQuery, translationId, bookFilters, exactWords),
  getLexiconEntry: (strong) => ipcRenderer.invoke('db:getLexiconEntry', strong),
  getWordOccurrences: (strong, translationId) => ipcRenderer.invoke('db:getWordOccurrences', strong, translationId),
  getVersificationLinks: (bookKey) => ipcRenderer.invoke('db:getVersificationLinks', bookKey),
  getCrossReferences: (translationId, passages) => ipcRenderer.invoke('db:getCrossReferences', translationId, passages),
  searchLexicon: (query) => ipcRenderer.invoke('db:searchLexicon', query),
  getWordOccurrencesByQuery: (query, translationId) => ipcRenderer.invoke('db:getWordOccurrencesByQuery', query, translationId),

  // ---- add-on modules (see module-host.js) ----
  // One generic channel for every module, so a new module never needs a
  // new line here. Main answers { ok, value } / { ok: false, error }; these
  // turn that back into a value or a plain Error with the module's message.
  listModules: () => moduleInvoke('module:list'),
  getModuleUi: (id) => moduleInvoke('module:getUi', id),
  callModule: (id, op, args) => moduleInvoke('module:call', id, op, args),
  // Preferences ▸ Modules (desktop only)
  setModuleEnabled: (id, enabled) => moduleInvoke('module:setEnabled', id, enabled),
  reloadModules: () => moduleInvoke('module:reload'),
  installModuleFromFile: () => moduleInvoke('module:installFile'),
  installModuleFromUrl: (url, sha256) => moduleInvoke('module:installUrl', url, sha256),
  checkModuleUpdate: (id) => moduleInvoke('module:checkUpdate', id),
  updateModule: (id) => moduleInvoke('module:update', id),
  removeModule: (id) => moduleInvoke('module:remove', id),
  openModulesFolder: () => moduleInvoke('module:openFolder'),
  onModuleProgress: (callback) => {
    const listener = (event, p) => callback(p);
    ipcRenderer.on('module:progress', listener);
    return () => ipcRenderer.removeListener('module:progress', listener);
  },

  // ---- settings/session persistence ----
  // Both sides treat this as an opaque JSON blob — shape lives entirely
  // in index.html.
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (data) => ipcRenderer.invoke('settings:save', data),
  loadDefaultSettings: () => ipcRenderer.invoke('settings:loadDefaults'),

  // Opens a brand-new window pre-loaded with a tab's reference/
  // translation/compare state — see main.js's 'window:openTab' handler
  // and index.html's tab context menu / openTab URL-param handling.
  openTabWindow: (payload) => ipcRenderer.invoke('window:openTab', payload),

  // Relays native application menu clicks (see main.js's Menu template)
  // to the renderer — index.html listens for these instead of exposing
  // its own settings through the in-page header bar, which is hidden
  // under Electron. Returns an unsubscribe function, though index.html
  // only ever calls this once for the lifetime of the window.
  onMenuAction: (callback) => {
    const listener = (event, action, value) => callback(action, value);
    ipcRenderer.on('menu:action', listener);
    return () => ipcRenderer.removeListener('menu:action', listener);
  },

  // ---- app updates (AppImage only; see updater.js) ----
  getUpdateStatus: () => ipcRenderer.invoke('updater:getStatus'),
  checkForUpdates: (config) => ipcRenderer.invoke('updater:check', config),
  onUpdateStatus: (callback) => {
    const listener = (event, status) => callback(status);
    ipcRenderer.on('updater:status', listener);
    return () => ipcRenderer.removeListener('updater:status', listener);
  },

  // Hands a URL off to the OS's default browser instead of letting it
  // load inside this window — see index.html's document-level external
  // link click handler, and main.js's 'open-external' listener plus its
  // setWindowOpenHandler backstop.
  openExternal: (url) => ipcRenderer.send('open-external', url),

  // River links (see main.js's linkFromArgs): one given to River while this window is open, and
  // Preferences ▸ Links' switch for whether river-bible:// links open here.
  onOpenLink: (callback) => {
    const listener = (event, link) => callback(link);
    ipcRenderer.on('app:openLink', listener);
    return () => ipcRenderer.removeListener('app:openLink', listener);
  },
  setLinkHandling: (on) => ipcRenderer.invoke('links:set', !!on),
  linkHandlingSupported: () => ipcRenderer.invoke('links:supported'),

  // In-page find (Ctrl/Cmd+F) — index.html's find bar drives Chromium's
  // native webContents.findInPage/stopFindInPage through these, and
  // listens for results via onFoundInPage. See main.js's 'find-in-page'/
  // 'stop-find-in-page' listeners and the 'found-in-page' forwarder set
  // up in createWindow.
  findInPage: (text, options) => ipcRenderer.send('find-in-page', text, options),
  stopFindInPage: (action) => ipcRenderer.send('stop-find-in-page', action),
  onFoundInPage: (callback) => {
    const listener = (event, result) => callback(result);
    ipcRenderer.on('found-in-page', listener);
    return () => ipcRenderer.removeListener('found-in-page', listener);
  }
});
