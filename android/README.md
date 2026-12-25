# River Bible for Android

The same `index.html`, `db-client.js` and `db-queries.js` as the desktop app and
website, in a WebView, with the whole database inside the APK, so it works offline. It
goes online only to download an add-on module or check it for updates, when the
user asks for that in Preferences ▸ Modules.

Requires Android 8 or later on a 64-bit phone or tablet.

## Building

    npm install             # add-on modules need its QuickJS files
    ./build_database.sh     # if bible.sqlite isn't built yet
    android/build.sh        # out/release/River-Bible-<version>.apk
    android/build.sh --publish    # also adds it to the GitHub release v<version>

It needs only podman (or docker); the tools run in a small Ubuntu container. The
first build spends a few minutes compressing the database, and later ones reuse that
until `bible.sqlite` changes. Allow 2 GB of free disk space.

## Signing

Android installs an update only if it is signed with the same key as the copy
already installed. So every release, from any machine, must be signed with one key,
and the version (from `package.json`) must be higher than the last one.

The key is the folder `~/.config/river-bible-android` (`release.keystore` and its
`password`). It is never committed. Its public fingerprint is committed, in
`android/signing-cert.sha256`, and `build.sh` refuses to finish an APK signed with
any other key, so a wrong or missing key stops the build, not people's updates.

**The first time ever**, make the key, then commit the fingerprint file and back up
the folder:

    android/build.sh --new-key
    git add android/signing-cert.sha256 && git commit -m "Android signing key fingerprint"

**On another machine**, copy the folder over before building, for example:

    tar czf river-bible-android-key.tgz -C ~/.config river-bible-android   # on the machine that has it
    tar xzf river-bible-android-key.tgz -C ~/.config                       # on the new one
    chmod 700 ~/.config/river-bible-android

Then `android/build.sh` works as usual. To keep the key somewhere else (a USB stick,
an encrypted folder), set `RIVER_ANDROID_KEYS` to that folder.

**Back it up** somewhere other than this computer, such as a password manager or
encrypted drive, and treat it like a password: whoever has it can publish updates
that phones will accept. If it is lost, everyone has to uninstall before they can
install a newer version. Don't put it in this project folder or anything that syncs
it publicly.

## How it works

| | |
|---|---|
| `pack_db.py` | compresses `bible.sqlite` (1.3 GB) in 64 KB chunks to about 375 MB |
| `native/river_db.c` | lets SQLite read that file in place, unpacking only the chunks a query needs, so nothing is copied out at first launch |
| `src/.../MainActivity.java` | the WebView; answers the page's requests from the APK; Back, print, file dialogs, system bar colors |
| `www/db-worker.js` | runs `db-queries.js` in a background thread |
| `www/android-client.js` | added to `index.html` at build time; provides `window.riverAndroid`, the counterpart of the desktop's `window.electronAPI` |

A new function in `db-queries.js` needs no Android code: call it through
`localApi` in `db-client.js`. `www/db-shim.js` supports positional parameters
with `.all()` and `.get()`, which is all `db-queries.js` uses.

`libs/` holds the compiled native code. Run `native/build-native.sh` only after
changing the C files or updating SQLite.

## Add-on modules

Modules work as on the desktop, from the same packages: `module-host.js`,
`module-sandbox.js` and `module-process.js` run here unchanged. What differs is
underneath them:

| | |
|---|---|
| `www/node-shims.js` | stands in for the few Node functions those files use |
| `www/module-worker.js` | gives each module a Web Worker instead of a process |
| `src/.../ModuleStore.java` | downloads (resuming if the connection drops), checksums and unpacks packages; keeps modules in the app's private storage |
| `src/.../Backend.java` | opens modules' databases read-only, and ends a stopped module's queries |

`suggestedModules` in `www/android-client.js` lists the modules offered with a
Download and Install button.

Android shows `window.RiverNative` to every frame, including the sandboxed ones
modules draw in, so each call to it must carry a key only the main page has. A
new method there must start with `check(key)`; see THE KEY in `MainActivity.java`.

If one of the shared module files starts using another Node function, add it to
`node-shims.js`.

## Updates

About once a day (and on Preferences ▸ Updates ▸ Check Now) the app looks at the newest
GitHub release for an `.apk` newer than itself. Install opens that download, and a tap
on the downloaded file installs it over the old one; settings and modules stay. So:

- each release needs its APK: `./build.sh` adds it when the signing key is on the
  machine (or run `android/build.sh --publish` afterwards);
- the version in `package.json` must go up, since the version code comes from it;
- every APK must be signed with the same key (see Signing).

Preferences ▸ Updates can point at another GitHub repository, or at a JSON file
`{"version": "1.7.0", "url": "https://…/River-Bible-1.7.0.apk"}`, or be turned off.

## Links

Passage links to `earlychristianbible.org` (and `river-bible://` links) open in the
app, as a new tab. Preferences ▸ Links turns this off. Android 12 and later open them
without asking only once the website serves `/.well-known/assetlinks.json`, which
`server.js` builds from `signing-cert.sha256` (deploy that file with the site);
until then, Preferences ▸ Links ▸ Android Link Settings ▸ Open supported links. The
domain is fixed in `AndroidManifest.xml`, since Android reads it at install time.

## Not included yet

32-bit phones.
