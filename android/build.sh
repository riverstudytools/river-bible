#!/usr/bin/env bash
# Builds the offline Android app:
#   android/build.sh              out/release/River-Bible-<version>.apk
#   android/build.sh --publish    ...and adds it to the GitHub release v<version>, which must exist
#   android/build.sh --new-key    makes the signing key: once ever, for the whole project (see android/README.md)
#
# Needs bible.sqlite in the project folder, node_modules (npm install) and podman (included in Fedora
# Silverblue); the tools themselves run in a container. The version comes from
# package.json, so run it after build.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="riverstudytools/river-bible"
IMAGE="river-bible-android-build"
KEYS="${RIVER_ANDROID_KEYS:-$HOME/.config/river-bible-android}"
SHOWN_KEYS="${RIVER_KEYS_HOST:-$KEYS}"     # the folder's name on your machine, also when this runs in the container
CERT_FILE=android/signing-cert.sha256   # the key's public fingerprint, committed: every machine must sign with it
SDK=/usr/lib/android-sdk/platforms/android-23/android.jar
MIN_SDK=26 TARGET_SDK=34
say() { printf '\n==> %s\n' "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

PUBLISH=0 NEW_KEY=0
for arg in "$@"; do
  case "$arg" in --publish) PUBLISH=1;; --new-key) NEW_KEY=1;; *) die "unknown option $arg";; esac
done
VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
[[ "$VERSION" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]] || die "can't read the version from package.json"
CODE=$((BASH_REMATCH[1] * 10000 + BASH_REMATCH[2] * 100 + BASH_REMATCH[3]))   # must rise with every release
OUT="out/release/River-Bible-$VERSION.apk"
[ -f node_modules/quickjs-emscripten-core/dist/index.js ] || die "run 'npm install' first (add-on modules need its QuickJS files)"
[ -f bible.sqlite ] || die "bible.sqlite is missing; run ./build_database.sh first"

# Android installs an update only if it is signed with the same key as the installed app, so
# every release, from whichever machine, must use the one key. Check before spending time building.
if [ -z "${RIVER_IN_CONTAINER:-}" ]; then
  if [ -f "$KEYS/release.keystore" ]; then
    [ -f "$KEYS/password" ] || die "$KEYS/password is missing: copy it from the machine the key came from"
    [ "$NEW_KEY" = 0 ] || die "--new-key: there is already a signing key in $KEYS"
  elif [ -f "$CERT_FILE" ]; then
    die "no signing key in $KEYS.
    River's Android key already exists ($CERT_FILE). Copy the river-bible-android folder
    from the machine or backup that has it (see 'Signing' in android/README.md), or set
    RIVER_ANDROID_KEYS to where it is. A new key would make the app impossible to update."
  elif [ "$NEW_KEY" = 0 ]; then
    die "there is no signing key yet. If this is the first Android build ever, run
    android/build.sh --new-key   (and then back the key up; see android/README.md)"
  fi
fi

if [ -z "${RIVER_IN_CONTAINER:-}" ] && ! { command -v aapt2 && command -v dalvik-exchange && [ -f "$SDK" ]; } >/dev/null; then
  if command -v podman >/dev/null; then ENGINE=(podman) USER_OPT=()
  elif command -v flatpak-spawn >/dev/null; then ENGINE=(flatpak-spawn --host podman) USER_OPT=()   # inside a toolbox
  elif command -v docker >/dev/null; then ENGINE=(docker) USER_OPT=(--user "$(id -u):$(id -g)" -e HOME=/tmp)   # files stay yours
  else die "needs podman (or docker)"; fi
  say "Preparing the build container (downloads once)"
  "${ENGINE[@]}" build -q -t "$IMAGE" -f "$PWD/android/Containerfile" "$PWD/android" >/dev/null
  mkdir -p "$KEYS"; chmod 700 "$KEYS"
  "${ENGINE[@]}" run --rm --security-opt label=disable "${USER_OPT[@]}" -e RIVER_IN_CONTAINER=1 -e RIVER_ANDROID_KEYS=/keys -e RIVER_KEYS_HOST="$KEYS" \
    -v "$PWD:/src" -v "$KEYS:/keys" -w /src "$IMAGE" android/build.sh $([ "$NEW_KEY" = 1 ] && echo --new-key)
else
  B=android/.build
  rm -rf "$B/classes" "$B/stubs" "$B/res" "$B/gen" "$B/assets" "$B/apk"
  mkdir -p "$B"/{classes,stubs,res,gen,assets/www,apk/lib} out/release

  say "Packing the database"
  if [ ! -f "$B/bible.rbz" ] || [ bible.sqlite -nt "$B/bible.rbz" ] || [ android/pack_db.py -nt "$B/bible.rbz" ]; then
    python3 android/pack_db.py bible.sqlite "$B/bible.rbz"
  else
    echo "    unchanged since the last build"
  fi
  ln "$B/bible.rbz" "$B/assets/bible.rbz" 2>/dev/null || cp "$B/bible.rbz" "$B/assets/"

  say "Collecting the web app"
  cp -r fonts bible-refs.js db-client.js db-queries.js default-settings.json about.html favicon.ico android/www/*.js "$B/assets/www/"
  python3 - "$B/assets/www/index.html" <<'PY'
import sys
html, tag = open('index.html', encoding='utf-8').read(), '<head>\n'
if html.count(tag) != 1: sys.exit('index.html: expected exactly one <head> line')
open(sys.argv[1], 'w', encoding='utf-8').write(html.replace(tag, tag + '<script src="android-client.js" data-key="%RIVER_KEY%"></script>\n'))
PY
  # The desktop's own module files, each wrapped as a function for www/node-shims.js.
  python3 - "$B/assets/www" <<'PY'
import sys
CORE, ENGINE, TYPES = 'quickjs-emscripten-core', '@jitl/quickjs-singlefile-cjs-release-sync', '@jitl/quickjs-ffi-types'
def bundle(name, files):
    with open(f'{sys.argv[1]}/{name}', 'w', encoding='utf-8') as out:
        out.write('// Generated by android/build.sh\nself.riverModuleFiles = {\n')
        for key, path in files:
            src = '\n'.join(l for l in open(path, encoding='utf-8').read().split('\n') if not l.startswith('//# sourceMappingURL'))
            out.write(f'{key!r}: function (module, exports, require, __dirname, __filename) {{\n{src}\n}},\n')
        out.write('};\n')
own = lambda *names: [(f'./{n}', n) for n in names]
npm = lambda *names: [(n, f'node_modules/{n}/dist/index.js') for n in names]
bundle('module-page.js', own('module-host.js', 'module-install.js', 'module-sandbox.js', 'app-fonts.js'))
bundle('module-worker-lib.js', own('module-process.js', 'module-sandbox.js') + npm(CORE, ENGINE, TYPES))
PY

  say "Compiling"
  aapt2 compile --dir android/res -o "$B/res/res.zip"
  aapt2 link -I "$SDK" --manifest android/AndroidManifest.xml -A "$B/assets" -0 rbz \
    --min-sdk-version $MIN_SDK --target-sdk-version $TARGET_SDK --version-code $CODE --version-name "$VERSION" --java "$B/gen" \
    -o "$B/app.apk" "$B/res/res.zip"
  javac -nowarn -Xlint:-options --release 8 -d "$B/stubs" -cp "$SDK" $(find android/compile-only -name '*.java')
  javac -Xlint:-options --release 8 -d "$B/classes" -cp "$SDK:$B/stubs" $(find android/src "$B/gen" -name '*.java')
  dalvik-exchange --dex --min-sdk-version=$MIN_SDK --output="$B/apk/classes.dex" "$B/classes"
  cp -r android/libs/* "$B/apk/lib/"
  (cd "$B/apk" && zip -q -r ../app.apk classes.dex lib)
  zipalign -f 4 "$B/app.apk" "$B/aligned.apk"

  say "Signing"
  # Android only installs an update signed with the same key as the installed app.
  mkdir -p "$KEYS"
  if [ ! -f "$KEYS/release.keystore" ]; then
    [ "$NEW_KEY" = 1 ] && [ ! -f "$CERT_FILE" ] || die "no signing key in $SHOWN_KEYS (see android/README.md)"
    (umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=' > "$KEYS/password")
    keytool -genkeypair -keystore "$KEYS/release.keystore" -storetype PKCS12 -storepass:file "$KEYS/password" \
      -alias river -keyalg RSA -keysize 3072 -validity 36500 -dname "CN=River Bible"
    chmod 600 "$KEYS/release.keystore"
  fi
  rm -f "$OUT"
  apksigner sign --ks "$KEYS/release.keystore" --ks-pass "file:$KEYS/password" --ks-key-alias river \
    --v4-signing-enabled false --out "$OUT" "$B/aligned.apk"
  CERT="$(apksigner verify --print-certs "$OUT" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')"
  [ -n "$CERT" ] || { rm -f "$OUT"; die "apksigner could not verify $OUT"; }
  if [ ! -f "$CERT_FILE" ]; then
    echo "$CERT" > "$CERT_FILE"
  elif [ "$CERT" != "$(tr -d '[:space:]' < "$CERT_FILE")" ]; then
    rm -f "$OUT"
    die "the key in $SHOWN_KEYS is not River's Android key (its fingerprint isn't the one in $CERT_FILE).
    Phones would refuse this APK as an update. Use the right river-bible-android folder."
  fi
  rm -f "$B/app.apk" "$B/aligned.apk"
  say "Built $OUT ($(du -h "$OUT" | cut -f1), version code $CODE)"
  echo "    signed with the key whose SHA-256 fingerprint is in $CERT_FILE"
  [ "$NEW_KEY" = 0 ] || echo "
    Created the signing key, and wrote its fingerprint to $CERT_FILE: commit that file.
    Now BACK UP $SHOWN_KEYS (on your machine; see 'Signing' in android/README.md).
    Without it, nobody who installs this app can ever update it."
fi

if [ "$PUBLISH" = 1 ]; then
  say "Uploading to the v$VERSION release"
  gh release upload "v$VERSION" "$OUT" --repo "$REPO" --clobber
fi
