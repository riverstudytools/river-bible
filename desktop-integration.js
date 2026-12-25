// desktop-integration.js — put River Bible in the app menu when run as an AppImage
//
// On every start of a packaged AppImage this makes sure two files exist and are current:
//   ~/.local/share/applications/river-bible.desktop   (Exec points at the AppImage that is running)
//   ~/.local/share/icons/hicolor/512x512/apps/river-bible.png
// Nothing happens in development (`npm start`) or for non-AppImage builds.
//
// Because Exec is rewritten whenever the AppImage's path changes, moving the file is
// fixed up the next time you run it. Set RIVER_NO_DESKTOP_INTEGRATION=1 to opt out.
//
// River links: while Preferences ▸ Links ▸ "Open River links in this app" is on, the .desktop file
// says it handles river-bible:// links, and ~/.config/mimeapps.list makes River their default
// app. The website hands a shared passage to that address (see index.html's OPEN IN THE APP);
// switching the setting off takes both away again.

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const APP_ID = 'river-bible';
const LINK_TYPE = 'x-scheme-handler/river-bible';

// Desktop Entry spec, two layers: inside a quoted Exec argument \ " ` $ are backslash-escaped and a
// literal % is %%; then the file's string-value layer doubles every backslash again (so $ becomes \\$).
function quoteExecArg(p) {
  const arg = p.replace(/([\\"`$])/g, '\\$1').replace(/%/g, '%%');
  return '"' + arg.replace(/\\/g, '\\\\') + '"';
}

function buildDesktopEntry(appImagePath, handleLinks) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=River Bible',
    'Comment=Open source Bible study app',
    `Exec=${quoteExecArg(appImagePath)} %U`,
    `TryExec=${appImagePath}`,
    `Icon=${APP_ID}`,
    'Terminal=false',
    'Categories=Education;Literature;',
    `StartupWMClass=${APP_ID}`,
    ...(handleLinks ? [`MimeType=${LINK_TYPE};`] : []),
    '',
  ].join('\n');
}

// Writes only when the content differs, via a temp file + rename so a crash never leaves half a file.
function writeIfChanged(dest, data) {
  try {
    const existing = fs.readFileSync(dest);
    if (Buffer.compare(existing, Buffer.from(data)) === 0) return false;
  } catch { /* missing — write it */ }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, dest);
  return true;
}

// Sets (or, with handler null, removes) `type=handler` in the [Default Applications] section of a
// mimeapps.list text, leaving every other line as it was. Returns the new text.
function setDefaultApp(text, type, handler) {
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  let section = '', inserted = false;
  const out = [];
  for (const line of lines) {
    const head = /^\s*\[(.*)\]\s*$/.exec(line);
    if (head) {
      if (section === 'Default Applications' && handler && !inserted) {
        let at = out.length;
        while (at > 0 && out[at - 1].trim() === '') at--;      // before the blank line that ends the section
        out.splice(at, 0, `${type}=${handler}`);
        inserted = true;
      }
      section = head[1];
      out.push(line);
      continue;
    }
    if (section === 'Default Applications' && line.split('=')[0].trim() === type) {
      if (handler && !inserted) { out.push(`${type}=${handler}`); inserted = true; }
      continue;
    }
    out.push(line);
  }
  if (handler && !inserted) {
    if (section !== 'Default Applications') {
      if (out.length && out[out.length - 1].trim() !== '') out.push('');
      out.push('[Default Applications]');
    }
    out.push(`${type}=${handler}`);
  }
  return out.length ? out.join('\n') + '\n' : '';
}

function canIntegrate() {
  return app.isPackaged && !!process.env.APPIMAGE && process.platform === 'linux' && !process.env.RIVER_NO_DESKTOP_INTEGRATION;
}

function dataHome() {
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

// Makes River the app for river-bible:// links, or stops it being that. Only ever touches that one
// line of mimeapps.list. Returns false where it can't (not running as an AppImage).
function setLinkHandling(on) {
  if (!canIntegrate()) return false;
  try {
    const appsDir = path.join(dataHome(), 'applications');
    writeIfChanged(path.join(appsDir, `${APP_ID}.desktop`), buildDesktopEntry(process.env.APPIMAGE, on));
    const listPath = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'mimeapps.list');
    let text = '';
    try { text = fs.readFileSync(listPath, 'utf8'); } catch { /* none yet */ }
    const owned = new RegExp(`^${LINK_TYPE.replace(/[+.]/g, '\\$&')}=${APP_ID}\\.desktop;?$`, 'm').test(text);
    // Off removes the line only while it still names River: another app the user chose keeps it.
    const next = on ? setDefaultApp(text, LINK_TYPE, `${APP_ID}.desktop`) : (owned ? setDefaultApp(text, LINK_TYPE, null) : text);
    if (next !== text) writeIfChanged(listPath, next);
    execFile('update-desktop-database', [appsDir], { timeout: 10000 }, () => {});
    return true;
  } catch (err) {
    console.warn('Could not change River link handling:', err && err.message ? err.message : err);
    return false;
  }
}

// handleLinks: the "Open River links in this app" setting (on unless switched off).
function installDesktopIntegration(handleLinks) {
  if (!canIntegrate()) return;

  try {
    const dataDir = dataHome();

    // The icon sits at the root of the AppImage, next to the executable (see build.sh).
    const iconSrc = path.join(path.dirname(process.execPath), `${APP_ID}.png`);
    const iconDest = path.join(dataDir, 'icons', 'hicolor', '512x512', 'apps', `${APP_ID}.png`);
    let iconChanged = false;
    if (fs.existsSync(iconSrc)) iconChanged = writeIfChanged(iconDest, fs.readFileSync(iconSrc));

    setLinkHandling(handleLinks !== false);   // writes river-bible.desktop too

    // Best effort: nudge the icon cache so the icon shows up without logging out. Failure is harmless.
    if (iconChanged) {
      execFile('gtk-update-icon-cache', ['-f', '-t', path.join(dataDir, 'icons', 'hicolor')],
        { timeout: 10000 }, () => {});
    }
  } catch (err) {
    console.warn('Desktop integration skipped:', err && err.message ? err.message : err);
  }
}

module.exports = { installDesktopIntegration, setLinkHandling, canIntegrate, buildDesktopEntry, quoteExecArg, setDefaultApp };
