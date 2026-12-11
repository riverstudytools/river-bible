// app-fonts.js — River's bundled fonts, packaged for add-on module panes.
//
// Module panes are sandboxed iframes that can't load anything over the
// network or from disk (see index.html's ADD-ON MODULE PANES), so they can't
// reach fonts/ the way index.html does. This reads the @font-face rules from
// index.html — the one place they're declared — and returns them with each
// font file inlined as a data: URL, which the frames' Content-Security-Policy
// allows. Adding a font to index.html's @font-face block brings it to module
// panes too.
//
// Shared by server.js and main.js. Read once and cached: about 250 kB of CSS
// for the three Noto fonts River ships today.

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_FONT_BYTES = 2 * 1024 * 1024;
let cached = null;

function fontFaceCss(appDir) {
  if (cached !== null) return cached;
  let html;
  try {
    html = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8');
  } catch (err) {
    console.warn('Module fonts: could not read index.html:', err.message);
    return (cached = '');
  }
  const fontsDir = path.join(appDir, 'fonts');
  const dataUrls = new Map();   // file -> data: URL (a font listed twice is read once)

  function dataUrlFor(rel) {
    const file = path.resolve(appDir, rel);
    if (!file.startsWith(fontsDir + path.sep) || path.extname(file).toLowerCase() !== '.woff2') return null;
    if (!dataUrls.has(file)) {
      let url = null;
      try {
        const buf = fs.readFileSync(file);
        if (buf.length <= MAX_FONT_BYTES) url = 'data:font/woff2;base64,' + buf.toString('base64');
      } catch (err) { /* missing file: the font just falls through to the next in its stack */ }
      dataUrls.set(file, url);
    }
    return dataUrls.get(file);
  }

  const out = [];
  for (const block of html.match(/@font-face\s*\{[^}]*\}/g) || []) {
    const src = /src\s*:([^;]*);/.exec(block);
    if (!src) continue;
    // Keep one source per rule: Chromium takes plain "woff2" for variable fonts too.
    const first = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(src[1]);
    const url = first && dataUrlFor(first[1]);
    if (!url) continue;
    out.push(block.replace(src[0], 'src:url("' + url + '") format("woff2");'));
  }
  return (cached = out.join('\n'));
}

module.exports = { fontFaceCss };
