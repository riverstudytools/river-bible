# River modules

A module adds material to River, such as the Church Fathers, a dictionary or a commentary, without changing River itself. Each module is a folder holding a `manifest.json`, and the folder name must match the module's `id`. River looks for modules in:

- **Desktop:** the user's own modules folder (`~/.config/River Bible/modules/` on Linux; Settings ▸ Modules ▸ Open Modules Folder shows it), then `resources/modules/` inside a packaged build. A dev checkout reads this folder instead.
- **Website:** this folder, or `RIVER_MODULES_DIR`.

When two folders hold the same module, the first one wins, so a module the user installed overrides a built-in copy.

Everything in this folder except this README is ignored by Git, and nothing in it is served to visitors directly.

## Installing, updating and removing

**Desktop.** Use **Settings ▸ Modules**:

- **Install from Address** takes an `https` link to a package.
- **Install from File…** takes a package already downloaded.

River checks the package against its SHA-256 (published beside it as `<package>.sha256`, or a `.sha256` file next to a downloaded one). It then unpacks it into a staging folder and starts it once to make sure it works. Only after that does it replace any older version. If any step fails, the installed version is left alone. No restart is needed.

Each installed module's card has these controls:

- **Check for Update** compares the published checksum with the installed one.
- **Update** downloads and installs the new version.
- **Remove** deletes it.
- A **switch** turns the module off. Its process stops, its tab goes away, and the choice is saved.

Built-in modules can be switched off but not removed.

**Website.** The site's administrator copies the module folder into `modules/` (fathers-lookup's `build_river_module.sh --install …` does this) and restarts the server. Visitors can switch a module's tab off for themselves in Settings ▸ Modules. That only hides it for them.

**Packages** are a `.tar.gz` of the module folder, plus a `.sha256` beside it. The archive may contain only ordinary files and folders: links, absolute paths and `..` are refused. A package published at a fixed address (for example a GitHub release's `…/releases/latest/download/<name>.tar.gz`, with a name that doesn't change between versions) lets Check for Update find new versions.

## Sandboxing

Modules can be written by anyone, so River gives them no more access than they need:

- **Each module runs in a process of its own**: Electron's `utilityProcess` on the desktop, a forked Node process on the website. A module's work never holds up River or another module.
  - A call that runs longer than 15 seconds is ended by killing the process, even if it's stuck inside an SQLite query, which nothing else can interrupt. The module restarts on its next call.
  - A module that crashes or hangs three times within a minute is marked as not working until it's switched off and on again.
  - Calls to one module run one at a time.
- **Server code** (`server`) runs inside that process in a separate JavaScript engine (QuickJS, in WebAssembly), not in Node.
  - It has no `fs`, `process`, network, timers or Node built-ins.
  - It can `require()` only the module's own `.js` and `.json` files.
  - It can query only the databases its manifest declares, opened read-only, and only with `SELECT` / `WITH` / `VALUES` statements.
  - It cannot see `bible.sqlite` or any other module's data.
  - Its memory is capped (256 MB by default; set `limits.memoryMB`, at most 1024), and its JavaScript is stopped after 10 seconds per call.
- **UI code** (`ui`, `style`) runs in an `<iframe sandbox="allow-scripts">` with a Content-Security-Policy that blocks every network request. It can't read or change River's page, storage or cookies, open windows, or navigate anywhere. It talks to River only through the `river` object described below.

## Layout

```
modules/fathers/
  manifest.json
  server.js          ← runs in the sandbox
  fathers-queries.js ← anything server.js requires
  links.json
  ui.js, ui.css      ← the sidebar pane
  fathers.sqlite     ← declared under "databases"
```

## manifest.json

```json
{
  "id": "fathers",
  "name": "Church Fathers (ANF)",
  "version": "0.1.0",
  "riverApi": 1,
  "description": "…",
  "license": "…",
  "homepage": "https://…",
  "server": "server.js",
  "ui": "ui.js",
  "style": "ui.css",
  "databases": { "main": "fathers.sqlite" },
  "limits": { "memoryMB": 256 },
  "contributes": {
    "sidebarPanes": [ { "id": "fathers", "label": "Fathers", "title": "Church Fathers" } ]
  }
}
```

- `id`: 2–40 lowercase letters, digits and dashes, starting with a letter.
- `riverApi`: must be `1`. A River that doesn't support the version skips the module.
- `server`, `ui`, `style`, `databases`: all optional, all paths inside the module folder. A module can be data plus UI, or server code with no UI.
- `contributes.sidebarPanes`: up to four sidebar tabs. `label` is the tab text and `title` is the sidebar heading.

## Server code

```js
const helper = require('./helper');   // own files only
const db = river.db('main');          // a database named in the manifest

exports.ops = {
  forPassage({ usfm, chapter, fromVerse, toVerse }) {
    return db.prepare('SELECT … WHERE book = ? AND chapter = ?').all(usfm, chapter);
  },
};
```

- `river.db(name).prepare(sql)` returns a statement with `.all(...params)` and `.get(...params)`. `.run()` and `.exec()` throw. Parameters may be numbers, strings, booleans, null or a `{ name: value }` object.
- Each op receives one JSON argument and returns anything JSON can carry.
- To report an error with an HTTP status, throw an `Error` with a `statusCode` property.
- `console.log/warn/error` go to River's log, prefixed with the module id.

## UI code

`ui.js` runs in the pane's frame after River's bridge, with a `<div id="root">` to fill. The frame already uses River's theme colours as CSS variables (`--fg`, `--dim-fg`, `--view-bg`, `--accent`, `--card-border`, …) and follows dark mode. It also provides `river-card`, `river-btn`, `river-input`, `river-empty` and `river-dim` classes.

The frame uses River's fonts too: the UI font on `body`; `river-serif` for the reading text's serif; and River's own `lang-hebrew`, `lang-aramaic`, `lang-syriac` and `lang-samaritan` classes. The fonts River bundles (Noto Serif Hebrew, Noto Sans Syriac, Noto Sans Samaritan) are inlined into the frame, so they work even though the frame can't load files. Use `dir="rtl"` on right-to-left text as usual. A module that needs a font of its own can embed it in `style` as a `data:` URL.

```js
river.onContext(function (ctx) { … });           // called whenever the passage in view changes
river.call('forPassage', { … }).then(…);         // one of this module's own ops
river.openReference('John 1:14');                // opens in a new tab; { newTab: false } for this one
river.openExternal('https://…');                 // http(s) only, in the system browser
river.setState({ … });                           // per-tab state (JSON, up to 200 kB)
river.setTitle('…');                             // the sidebar heading
```

`ctx` looks like this:

```js
{
  target: {                 // null when no passage is open
    book: 'Psalms', bookKey: 'psalms', usfm: 'PSA',
    chapter: 21, fromVerse: 2, toVerse: 2,        // as numbered in the open translation
    verseSelected: true,                          // the reader clicked a verse number
    wholeChapter: false,                          // the whole chapter is in view (nothing selected)
    label: 'Psalm 21:2',
    versification: 'LXX',
    standard: { chapter: 22, fromVerse: 1, toVerse: 1, approximate: false }   // English/MT numbering; null if none
  },
  translation: { id: 2, name: 'Brenton Septuagint', versification: 'LXX' },
  state: { … },             // what this tab last passed to setState, or null
  mobile: false
}
```

A module keyed on standard references should use `target.standard`. `river.openReference()` takes standard numbering too, and River converts it for the open translation. Pass `{ standard: false }` if the reference is already in that translation's numbering.

In the pane, `<a data-ref="John 3:16">` opens a Bible reference and `<a href="https://…">` opens the system browser.
