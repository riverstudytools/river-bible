#!/usr/bin/env bash
#
# build.sh — build the River Bible AppImage and publish it to GitHub Releases.
#
#   ./build.sh                  interactive: shows the current version, asks for the next one,
#                               builds, then commits + tags + pushes + creates the GitHub release
#   ./build.sh --no-publish     build only (still asks for / bumps a version, then restores it)
#   ./build.sh --version 1.2.0  skip the version prompt
#   ./build.sh --yes            skip the confirmation prompt
#   ./build.sh --verbose        also show electron-forge's own debug log (very chatty)
#   ./build.sh --no-android     don't also build the Android app and add it to the release
#
# Prerequisites: bible.sqlite (run ./build_database.sh first), node + npm, git, curl,
# and — for publishing — the GitHub CLI (`gh auth login`). No FUSE needed: the AppImage is
# built with appimagetool in extract-and-run mode and uses the uruntime runtime
# (https://github.com/VHSgunzo/uruntime), which bundles its own FUSE support.
#
# Output (in out/release/):
#   River-Bible-<version>-x86_64.AppImage
#   latest-linux.yml            <- what the in-app updater reads; must be uploaded with the AppImage
#   River-Bible-<version>.apk   <- when the Android signing key is on this machine (see android/README.md);
#                                  the Android app updates from the newest release's .apk

set -euo pipefail
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"

REPO="riverstudytools/river-bible"
APP_NAME="River Bible"
APP_ID="river-bible"
ARCH="x86_64"
CACHE=".build-cache"
RELEASE_DIR="out/release"
APPDIR="out/AppDir"
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-${ARCH}.AppImage"
URUNTIME_URL="https://github.com/VHSgunzo/uruntime/releases/latest/download/uruntime-appimage-squashfs-lite-${ARCH}"

PUBLISH=1
ASSUME_YES=0
VERBOSE=0
ANDROID=1
NEXT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --no-publish) PUBLISH=0 ;;
    --yes|-y)     ASSUME_YES=1 ;;
    --version)    NEXT="${2:-}"; shift ;;
    --verbose|-v) VERBOSE=1 ;;
    --no-android) ANDROID=0 ;;
    -h|--help)    sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)            echo "Unknown option: $1 (try --help)" >&2; exit 1 ;;
  esac
  shift
done

# npm 12 refuses git-hosted dependencies unless allowed. Electron's build tooling pulls in one
# (@electron/node-gyp, pinned to an exact commit in package-lock.json), so allow it for this script's npm calls.
export NPM_CONFIG_ALLOW_GIT=all

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()  { printf '\033[31mError: %s\033[0m\n' "$*" >&2; exit 1; }
step() { printf '\033[2m   [%s] %s\033[0m\n' "$(date +%H:%M:%S)" "$*"; }

# Runs a command that can't report its own progress, printing a status line every 15s: how long
# it has been running and, if a path is given, how much it has written there. A long-running step
# keeps growing; a stalled one stops growing, which is the sign to Ctrl+C and investigate.
#   with_heartbeat "label" [watch-path|""] command args...
with_heartbeat() {
  local label="$1" watch="$2"; shift 2
  local started=$SECONDS
  (
    while sleep 15; do
      local size=""
      [ -n "$watch" ] && [ -e "$watch" ] && size=", $(du -sh "$watch" 2>/dev/null | cut -f1) written to $watch"
      printf '\033[2m   ... %s: still running after %ss%s\033[0m\n' "$label" "$((SECONDS - started))" "$size"
    done
  ) &
  local hb=$! rc=0
  "$@" || rc=$?
  kill "$hb" 2>/dev/null; wait "$hb" 2>/dev/null || true
  step "$label finished in $((SECONDS - started))s"
  return "$rc"
}

confirm() { # prompt
  [ "$ASSUME_YES" = 1 ] && return 0
  local ans; read -r -p "$1 [y/N] " ans
  [[ "$ans" =~ ^[Yy]$ ]]
}

# ---------------------------------------------------------------- preflight
for tool in node npm git curl; do
  command -v "$tool" >/dev/null || die "'$tool' is not installed (on Silverblue, run this inside your toolbox/distrobox)."
done
if [ "$PUBLISH" = 1 ]; then
  command -v gh >/dev/null || die "GitHub CLI 'gh' is not installed. Install it, or use --no-publish."
  gh auth status >/dev/null 2>&1 || die "Not logged in to GitHub. Run: gh auth login"
fi
[ -f bible.sqlite ] || die "bible.sqlite not found. Run ./build_database.sh first."

if [ "$PUBLISH" = 1 ]; then
  if ! git diff --quiet || ! git diff --cached --quiet; then
    die "You have uncommitted changes. Commit or stash them first — the release tag must match what gets built (or use --no-publish)."
  fi
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "$branch" != "main" ]; then
    confirm "You are on '$branch', not 'main'. Release from here anyway?" || exit 1
  fi
  git fetch --quiet origin
  if [ -n "$(git rev-list 'HEAD..@{u}' 2>/dev/null || true)" ]; then
    die "Your branch is behind origin. Pull first."
  fi
  # The Android app looks for its update in the newest release, so each release should carry the APK.
  ANDROID_KEYS="${RIVER_ANDROID_KEYS:-$HOME/.config/river-bible-android}"
  if [ "$ANDROID" = 1 ] && [ ! -f "$ANDROID_KEYS/release.keystore" ]; then
    echo "The Android signing key isn't on this machine ($ANDROID_KEYS), so this release would have no APK"
    echo "and phones wouldn't be offered it. See 'Signing' in android/README.md."
    confirm "Release without the Android app?" || exit 1
    ANDROID=0
  fi
fi

# ---------------------------------------------------------------- version
say "Installing dependencies"
npm ci

# yauzl 2.x (used through extract-zip by @electron/packager to unpack Electron) silently stalls
# under Node 26 part-way through the zip, which hangs `electron-forge package` forever at
# "Copying files". package.json overrides it to 3.x; make sure that took.
YAUZL_VERSION="$(node -p "require('yauzl/package.json').version" 2>/dev/null || echo missing)"
case "$YAUZL_VERSION" in
  [3-9].*) step "node $(node -v), yauzl $YAUZL_VERSION" ;;
  *) die "yauzl is $YAUZL_VERSION, which hangs while unpacking Electron on newer Node. Add \"overrides\": {\"yauzl\": \"^3.4.0\"} to package.json and run npm install." ;;
esac

CURRENT="$(node -p "require('./package.json').version")"
LATEST_RELEASE="none yet"
if [ "$PUBLISH" = 1 ]; then
  LATEST_RELEASE="$(gh release view --repo "$REPO" --json tagName -q .tagName 2>/dev/null || echo 'none yet')"
fi

bump() { node -e "const s=require('semver');console.log(s.inc(process.argv[1],process.argv[2])||'')" "$CURRENT" "$1"; }
PATCH="$(bump patch)"; MINOR="$(bump minor)"; MAJOR="$(bump major)"

say "Version"
echo "  package.json version : $CURRENT"
echo "  latest GitHub release: $LATEST_RELEASE"

if [ -z "$NEXT" ]; then
  echo
  echo "  What should the next version be?"
  echo "    1) patch  -> $PATCH"
  echo "    2) minor  -> $MINOR"
  echo "    3) major  -> $MAJOR"
  echo "    or type a version, e.g. 1.2.0 or 1.2.0-beta.1 (pre-releases are not offered as updates)"
  read -r -p "  Next version: " choice
  case "$choice" in
    1) NEXT="$PATCH" ;;
    2) NEXT="$MINOR" ;;
    3) NEXT="$MAJOR" ;;
    *) NEXT="${choice#v}" ;;
  esac
fi

node -e "
  const s=require('semver'); const [cur,next]=process.argv.slice(1);
  if(!s.valid(next)){console.error('\"'+next+'\" is not a valid version (expected MAJOR.MINOR.PATCH).');process.exit(1)}
  if(!s.gt(next,cur)){console.error('Version '+next+' is not higher than the current '+cur+'.');process.exit(1)}
" "$CURRENT" "$NEXT" || exit 1

TAG="v$NEXT"
if [ "$PUBLISH" = 1 ]; then
  git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && die "Tag $TAG already exists locally."
  git ls-remote --exit-code --tags origin "$TAG" >/dev/null 2>&1 && die "Tag $TAG already exists on GitHub."
  confirm "Build and publish $APP_NAME $NEXT to GitHub?" || exit 1
else
  confirm "Build $APP_NAME $NEXT (no publish)?" || exit 1
fi

# Bump package.json + package-lock.json with npm itself (no git tag yet — we tag after a good build).
# If anything fails before the release is committed, put the version files back.
RELEASED=0
restore_version() {
  if [ "$RELEASED" = 0 ]; then
    git checkout -- package.json package-lock.json 2>/dev/null || true
  fi
}
trap restore_version EXIT
npm version "$NEXT" --no-git-tag-version >/dev/null
echo "  package.json is now at $(node -p "require('./package.json').version")"

# ---------------------------------------------------------------- tools
mkdir -p "$CACHE"
fetch_tool() { # url dest
  if [ ! -x "$2" ]; then
    say "Downloading $(basename "$2")"
    curl -fL --retry 3 -o "$2.part" "$1"
    chmod +x "$2.part"
    mv "$2.part" "$2"
  fi
}
fetch_tool "$APPIMAGETOOL_URL" "$CACHE/appimagetool"
fetch_tool "$URUNTIME_URL"     "$CACHE/uruntime"

# ---------------------------------------------------------------- build
say "Packaging the Electron app"
rm -rf out
# Packager's debug log names each step (download, extract, copy, prune, asar...) as it happens;
# --verbose adds forge's own, much chattier, log on top.
export DEBUG="electron-packager"
[ "$VERBOSE" = 1 ] && export DEBUG="electron-packager,electron-forge:*,@electron/*"
# bible.sqlite is copied below with a progress bar instead of by the packager (forge.config.js).
export RIVER_BIBLE_COPY_DB_SEPARATELY=1
PACKAGER_TMP="${TMPDIR:-/tmp}/electron-packager"
with_heartbeat "electron-forge package" "$PACKAGER_TMP" \
  npx electron-forge package --platform linux --arch x64
unset DEBUG RIVER_BIBLE_COPY_DB_SEPARATELY
PKG_DIR="$(ls -d out/*-linux-x64 | head -n1)"
[ -d "$PKG_DIR" ] || die "electron-forge did not produce out/*-linux-x64"
step "packaged app: $(du -sh "$PKG_DIR" | cut -f1) in $PKG_DIR"

say "Assembling AppDir"
mkdir -p "$(dirname "$APPDIR")" "$RELEASE_DIR"
rm -rf "$APPDIR"
mv "$PKG_DIR" "$APPDIR"   # same filesystem: instant, no copy
step "moved $PKG_DIR -> $APPDIR"
step "copying bible.sqlite ($(du -h bible.sqlite | cut -f1)) into the app's resources/"
node build-progress.js copy bible.sqlite "$APPDIR/resources/bible.sqlite"
# electron-updater reads resources/app-update.yml when it downloads an update (for its cache folder's
# name), even though updater.js sets the feed itself. electron-builder would write it; we don't use that.
cat > "$APPDIR/resources/app-update.yml" <<EOF
provider: github
owner: ${REPO%%/*}
repo: ${REPO#*/}
updaterCacheDirName: $APP_ID-updater
EOF
# AppImage mounts are nosuid, so Chromium's setuid helper can never work there; if it is present,
# Chromium aborts with "The SUID sandbox helper binary was found, but is not configured correctly".
# forge.config.js removes it; this is a safety net so a packager change can't ship it again.
rm -f "$APPDIR/chrome-sandbox"
[ ! -e "$APPDIR/chrome-sandbox" ] || die "chrome-sandbox is still in the AppDir."
# appimagetool wants a PNG icon (it derives .DirIcon from it); an SVG .DirIcon is rejected.
[ -f assets/icon.png ] || die "assets/icon.png is missing (it is rendered from assets/icon.svg and committed)."
cp assets/icon.png "$APPDIR/$APP_ID.png"

cat > "$APPDIR/$APP_ID.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=$APP_NAME
Comment=Open source Bible study app
Exec=$APP_ID %U
Icon=$APP_ID
Terminal=false
Categories=Education;Literature;
StartupWMClass=$APP_ID
EOF

# --no-sandbox has to be on the command line: Electron sets up Chromium's sandbox before any JS runs,
# so app.commandLine.appendSwitch in main.js is too late. AppImage mounts are nosuid, which rules out the
# setuid helper, and the namespace sandbox isn't reliably available inside the AppImage's own namespaces.
cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
# After installing an update as the app closes, electron-updater runs the new AppImage once with this
# set and waits for it to exit. Without this line the new version would open and the old one would hang.
[ "$APPIMAGE_EXIT_AFTER_INSTALL" = "true" ] && exit 0
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/river-bible" --no-sandbox "$@"
EOF
chmod +x "$APPDIR/AppRun"
# Other users must be able to read/run the AppImage; your umask may have made these 0700.
chmod -R a+rX "$APPDIR"
chmod a+rx "$APPDIR" "$APPDIR/AppRun"

say "Building the AppImage (uruntime)"
OUT_NAME="River-Bible-${NEXT}-${ARCH}.AppImage"
OUT="$RELEASE_DIR/$OUT_NAME"
rm -f "$OUT"
step "compressing $(du -sh "$APPDIR" | cut -f1) into $OUT (appimagetool / mksquashfs)"
with_heartbeat "appimagetool" "$OUT" \
  env APPIMAGE_EXTRACT_AND_RUN=1 ARCH="$ARCH" "$CACHE/appimagetool" \
  --no-appstream \
  --runtime-file "$CACHE/uruntime" \
  "$APPDIR" "$OUT"
chmod +x "$OUT"
[ -s "$OUT" ] || die "appimagetool produced no output."

# The in-app updater (electron-updater) reads this file to learn the newest version and verify the download.
say "Writing latest-linux.yml"
SHA512="$(node build-progress.js sha512 "$OUT")"
node -e "
  const fs=require('fs'), path=require('path');
  const [file, name, version, sha512]=process.argv.slice(1);
  const size=fs.statSync(file).size;
  fs.writeFileSync(path.join(path.dirname(file),'latest-linux.yml'),
    'version: '+version+'\n'+
    'files:\n'+
    '  - url: '+name+'\n'+
    '    sha512: '+sha512+'\n'+
    '    size: '+size+'\n'+
    'path: '+name+'\n'+
    'sha512: '+sha512+'\n'+
    'releaseDate: \''+new Date().toISOString()+'\'\n');
" "$OUT" "$OUT_NAME" "$NEXT" "$SHA512"

say "Built $OUT ($(du -h "$OUT" | cut -f1))"

if [ "$PUBLISH" = 0 ]; then
  echo "Skipping publish (--no-publish). package.json restored to $CURRENT."
  exit 0
fi

# ---------------------------------------------------------------- publish
say "Publishing $TAG"
git add package.json package-lock.json
git commit -m "Release $TAG"
git tag -a "$TAG" -m "$APP_NAME $NEXT"
RELEASED=1   # from here on, don't roll package.json back — the commit exists

PRE_FLAG=()
[[ "$NEXT" == *-* ]] && PRE_FLAG=(--prerelease)

git push origin HEAD "$TAG"
step "uploading $(du -h "$OUT" | cut -f1) to GitHub (gh shows no progress of its own)"
with_heartbeat "gh release create" "" \
gh release create "$TAG" \
  "$OUT" "$RELEASE_DIR/latest-linux.yml" \
  --repo "$REPO" --verify-tag \
  --title "$APP_NAME $NEXT" --generate-notes \
  ${PRE_FLAG[@]+"${PRE_FLAG[@]}"}

if [ "$ANDROID" = 1 ]; then
  say "Building the Android app for $TAG"
  android/build.sh --publish || echo "The Android build failed; the release has no APK yet. Fix it, then run: android/build.sh --publish"
fi

say "Done: https://github.com/$REPO/releases/tag/$TAG"
