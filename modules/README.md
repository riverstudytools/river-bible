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

**Android.** The same as the desktop, except that there is no modules folder to open, and the Church Fathers are offered with a Download and Install button. Each module runs in a Web Worker instead of a process; the sandbox is the same.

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
    "sidebarPanes": [ { "id": "fathers", "label": "Fathers", "title": "Church Fathers" } ],
    "documents": { "op": "document", "label": "Church Fathers", "references": true },
    "search": { "op": "searchDocuments", "label": "Fathers" },
    "settings": [ { "id": "hideSpurious", "type": "boolean", "default": true, "label": "Hide spurious works", "hint": "…" } ]
  }
}
```

- `id`: 2–40 lowercase letters, digits and dashes, starting with a letter.
- `riverApi`: must be `1`. A River that doesn't support the version skips the module.
- `server`, `ui`, `style`, `databases`: all optional, all paths inside the module folder. A module can be data plus UI, or server code with no UI.
- `contributes.sidebarPanes`: up to four sidebar tabs. `label` is the tab text and `title` is the sidebar heading.
- `contributes.documents`: texts River shows in its own reader tabs (see [Documents](#documents)). `op` is the server op that returns one; `label` names the module's texts in messages. With `"references": true`, River offers the module what's typed into the address bar that isn't a Bible reference.
- `contributes.search`: a server op River runs alongside its own search (see [Search](#search)). `label` is the filter button's text, at most 16 characters.
- `contributes.settings`: up to eight on/off switches River keeps for the module (see [Settings](#settings)).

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
river.setSetting('hideSpurious', false);         // one of the settings the manifest declares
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
  settings: { hideSpurious: true },   // every setting the manifest declares
  mobile: false
}
```

A module keyed on standard references should use `target.standard`. `river.openReference()` takes standard numbering too, and River converts it for the open translation. Pass `{ standard: false }` if the reference is already in that translation's numbering.

In the pane, `<a data-ref="John 3:16">` opens a Bible reference and `<a href="https://…">` opens the system browser.

## Settings

A setting in `contributes.settings` applies to all of River, where `river.setState()` belongs to one tab. Each has an `id` (letters, digits and underscores), `"type": "boolean"` (the only type so far), a `default`, a `label` and a `hint`. River saves them with its own preferences, shows each as a switch on the module's card in Preferences ▸ Modules, and passes their values as `ctx.settings` and as `settings` in the arguments of the search op.

`river.setSetting(id, value)` changes one from the pane. Whichever side changes it, every open pane of the module gets a new context, and searches are run again. A River from before settings has no `river.setSetting` and sends no `settings`, so check for them.

## Documents

A module with `contributes.documents` can show its texts in River's reader, in ordinary tabs, instead of only in its pane. River draws them itself, from plain text, so they look like River and no module markup reaches the page.

River calls the op with `{ ref }` and expects a document back:

- **From the address bar** (with `"references": true`), `ref` is what was typed and `typed` is `true`. River asks only when the text isn't a Bible reference. Return `null` if it isn't one of your references either; River then carries on (a search, usually). Throw if it is yours but can't be found (`AH 3.99.1`): the message is shown, and nothing else happens.
- **From a link** in one of your documents, a search result, a saved tab, Back/Forward or a Share link, `ref` is a reference your op returned earlier.

```js
{
  ref: 'anf01/ix.iv.iv#ix.iv.iv-p2',   // reopens this document as it is now: River saves it with the tab
  title: 'Irenæus, Against Heresies 3.3.2',       // the address bar and tab label
  heading: 'Chapter III.—A refutation of …',      // the large heading (default: title)
  subtitle: 'Irenæus · Against Heresies · ANF 1:415–416',
  notices: ['…'],                                 // boxed notes above the text
  focus: ['ix.iv.iv-p2'],                         // ids of paragraphs to mark; River scrolls to the first
  blocks: [
    { type: 'heading', text: 'Notes' },
    { type: 'paragraph', id: 'ix.iv.iv-p2', label: '3.3.2', style: '' | 'editorial' | 'quote',
      text: '2. Since, however, …', marks: [ … ] },
    { type: 'link', text: 'Chapter IV.—…', detail: 'p. 416', ref: 'anf01/ix.iv.v' },   // opens another document
  ],
  prev: { ref, title }, next: { ref, title },     // River's Previous/Next buttons
  up: { ref, title },                             // a link above the heading
  links: [{ label: 'Read at CCEL', url: 'https://…' }],   // http(s), opened in the browser
}
```

A paragraph's `marks` point into its `text` by character offset (JavaScript string indices):

- `{ type: 'bible', start, end, ref: 'Isaiah 65:17' }` makes `text.slice(start, end)` a link that opens the passage in a new tab. As with `river.openReference()`, `ref` is in standard (English/MT) numbering and River converts it for the translation in use.
- `{ type: 'note', at, text, marks }` puts a footnote marker at `at`; the note opens in River's footnote popover. Its own `marks` may hold `bible` marks.
- `{ type: 'page', at, page: '416' }` shows a printed page number at `at`.

River saves `ref` and `title` with the tab and fetches the document again when it's needed, so the op should answer quickly (a call has 15 seconds). A Share link to a document is `?m=<module id>&d=<ref>`.

## Search

With `contributes.search`, every search in River also calls the op with `{ q, limit, settings }` (`settings` as in [Settings](#settings)). `q` is the search's words without River's own syntax (quotes, `AND`/`OR`/`NOT`, `book:`); a search with a `book:` filter doesn't reach modules. Return:

```js
{ results: [ { ref: 'anf01/ix.iv.iv#ix.iv.iv-p2', title: 'Irenæus, Against Heresies 3.3.2', detail: 'ANF 1:415', snippet: '…plain text…' } ] }
```

Each `ref` must be one your `documents` op opens. River shows the number of results at the top of **All**, and lists them under a filter button of the module's own (next to All, OT, NT and Apoc), highlighting the searched words in each snippet.
