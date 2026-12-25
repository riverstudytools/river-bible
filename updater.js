// updater.js — AppImage auto-update for the Electron main process
//
// Three modes, chosen in Preferences ▸ Updates (stored in settings.json as
// `updateMode` / `updateUrl`; main.js hands them to us via getConfig):
//
//   'github' (default)  Check this project's GitHub Releases.
//   'custom'            Check a release page the user supplies:
//                         • https://github.com/<owner>/<repo>[/releases…]  → that repo's Releases
//                         • any other https:// URL → a folder that contains latest-linux.yml
//                           (build.sh writes that file next to the AppImage it uploads)
//   'off'               Never check.
//
// Updating only applies to the AppImage build (electron-updater swaps the
// running .AppImage file in place). Dev runs and other package formats just
// report "unsupported" and never touch the network.
//
// Never a dialog: an update downloads in the background and installs when the
// app closes, so the next start is the new version. What happened is shown in
// Settings, and as a toast when the check came from the Help menu.

const { app, BrowserWindow } = require('electron');

const DEFAULT_OWNER = 'riverstudytools';
const DEFAULT_REPO = 'river-bible';
const RECHECK_MS = 6 * 60 * 60 * 1000; // re-check every 6 hours while the app stays open
const STARTUP_DELAY_MS = 8000;         // let the window finish loading first

let autoUpdater = null;
let checking = false;
let notifyResult = false; // the running check was asked for from the menu
let status = { state: 'idle' };

function isSupported() {
  return app.isPackaged && !!process.env.APPIMAGE;
}

const FINAL_STATES = new Set(['current', 'downloaded', 'error', 'unsupported']);

function setStatus(next) {
  status = { ...next };
  const message = { ...next };
  if (notifyResult && (FINAL_STATES.has(next.state) || (next.state === 'downloading' && next.percent === 0))) {
    message.notify = true;
    if (FINAL_STATES.has(next.state)) notifyResult = false;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('updater:status', message);
  }
}

// Turns Settings' "custom release page" text into an electron-updater feed
// config, or null if it isn't something we can use.
function parseCustomUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text); }
  catch { return null; }
  const localhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost)) return null;

  if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
    const [owner, repo] = url.pathname.split('/').filter(Boolean);
    if (!owner || !repo) return null;
    return { provider: 'github', owner, repo: repo.replace(/\.git$/, '') };
  }
  // Generic server: accept either the folder or a direct link to latest-linux.yml.
  const base = url.origin + url.pathname.replace(/\/[^/]*\.ya?ml$/i, '').replace(/\/+$/, '');
  return { provider: 'generic', url: base };
}

function resolveFeed(config) {
  const mode = config && config.mode;
  if (mode === 'off') return null;
  if (mode === 'custom') return parseCustomUrl(config.url); // null → invalid, handled by caller
  return { provider: 'github', owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
}

function getUpdater() {
  if (autoUpdater) return autoUpdater;
  // Required lazily so a dev run (or a build without the module) never pays for it.
  ({ autoUpdater } = require('electron-updater'));
  // Downloading an update reads resources/app-update.yml for the name of its cache folder. build.sh
  // writes that file; AppImages built before it did (1.3.0 and earlier) don't have it, and the
  // download then fails with ENOENT. Without the file, give electron-updater the same settings here.
  const fs = require('fs');
  const path = require('path');
  if (!fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) {
    autoUpdater.configOnDisk = {
      value: Promise.resolve({ provider: 'github', owner: DEFAULT_OWNER, repo: DEFAULT_REPO, updaterCacheDirName: 'river-bible-updater' }),
    };
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = console;

  autoUpdater.on('checking-for-update', () => setStatus({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => setStatus({ state: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => setStatus({ state: 'downloading', version: status.version, percent: Math.round(p.percent) }));
  autoUpdater.on('update-not-available', () => {
    checking = false;
    setStatus({ state: 'current', version: app.getVersion() });
  });
  autoUpdater.on('update-downloaded', (info) => {
    checking = false;
    setStatus({ state: 'downloaded', version: info.version });
  });
  autoUpdater.on('error', (err) => {
    checking = false;
    const message = (err && err.message ? err.message : String(err)).split('\n')[0];
    setStatus({ state: 'error', message });
  });
  return autoUpdater;
}

// config = { mode: 'github' | 'custom' | 'off', url: string }
// manual = true when the person asked (menu item / Settings button): the check
// runs even in "off" mode. notify = true also marks the outcome for a toast.
async function checkForUpdates(config, { manual = false, notify = false } = {}) {
  if (notify) notifyResult = true;
  if (!isSupported()) {
    setStatus({ state: 'unsupported' });
    return status;
  }
  // One is already waiting for the app to close; no need to fetch it again.
  if (status.state === 'downloaded') { setStatus(status); return status; }
  if (checking) return status;

  const effective = manual && config && config.mode === 'off' ? { mode: 'github' } : config;
  if (!manual && config && config.mode === 'off') { setStatus({ state: 'disabled' }); return status; }

  const feed = resolveFeed(effective);
  if (!feed) {
    setStatus({ state: 'error', message: 'The custom release page is not a valid URL.' });
    return status;
  }

  checking = true;
  try {
    const updater = getUpdater();
    updater.setFeedURL(feed);
    await updater.checkForUpdates(); // outcomes arrive through the events above
  } catch (err) {
    // 'error' event normally covers this; this catches setFeedURL/require failures.
    checking = false;
    const message = (err && err.message ? err.message : String(err)).split('\n')[0];
    setStatus({ state: 'error', message });
  }
  return status;
}

// Called once from main.js after the first window exists. getConfig is read
// fresh each time so a change made in Settings applies to the next check.
function startBackgroundChecks(getConfig) {
  if (!isSupported()) { setStatus({ state: 'unsupported' }); return; }
  const run = () => checkForUpdates(getConfig(), { manual: false }).catch(() => {});
  setTimeout(run, STARTUP_DELAY_MS);
  setInterval(run, RECHECK_MS).unref();
}

function getStatus() {
  return isSupported() ? status : { state: 'unsupported' };
}

module.exports = { checkForUpdates, startBackgroundChecks, getStatus, parseCustomUrl };
