#!/usr/bin/env bash
# Rebuilds android/libs/<abi>/libriverdb.so. Only needed after changing the C
# code or moving to a newer SQLite; the built libraries are committed, so an
# ordinary app build never runs this.
#
# Uses Zig as the cross-compiler plus Android's own C headers (bionic, from the
# official AOSP mirror), so the Android NDK isn't required.
# Needs: git, npm, python3, pip install ziglang
set -euo pipefail
cd "$(dirname "$0")"
WORK="${WORK:-$PWD/../.build/native}"
SQLITE_FROM="better-sqlite3@13.0.3"   # keep in step with package.json: same SQLite as the desktop app
ZSTD_TAG="v1.5.7"
BIONIC_REV="${BIONIC_REV:-HEAD}"
API=26
mkdir -p "$WORK"; WORK="$(cd "$WORK" && pwd)"
ZIG=(python3 -m ziglang)

if [ ! -f "$WORK/sqlite3.c" ]; then
  (cd "$WORK" && tar xzf "$(npm pack --silent "$SQLITE_FROM")" package/deps/sqlite3 &&
   cp package/deps/sqlite3/sqlite3.[ch] . && rm -rf package ./*.tgz)
fi
if [ ! -f "$WORK/zstd.h" ]; then
  [ -d "$WORK/zstd" ] || git clone -q --depth 1 -b "$ZSTD_TAG" https://github.com/facebook/zstd "$WORK/zstd"
  (cd "$WORK/zstd/build/single_file_libs" && python3 combine.py -r ../../lib -x legacy/zstd_legacy.h -o "$WORK/zstddec.c" zstddeclib-in.c)
  cp "$WORK/zstd/lib/zstd.h" "$WORK/zstd/lib/zstd_errors.h" "$WORK/"
fi
if [ ! -d "$WORK/bionic/libc/include" ]; then
  git clone -q --depth 1 --filter=blob:none --sparse https://github.com/aosp-mirror/platform_bionic "$WORK/bionic"
  git -C "$WORK/bionic" sparse-checkout set --no-cone /libc/include /libc/kernel /libc/libc.map.txt /libm/libm.map.txt
fi

# The same options better-sqlite3 compiles with, wherever they affect queries.
SQLITE_FLAGS=(
  -DSQLITE_THREADSAFE=2 -DSQLITE_DQS=0 -DSQLITE_DEFAULT_CACHE_SIZE=-16000 -DSQLITE_DEFAULT_MEMSTATUS=0
  -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_STAT4 -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_LIKE_DOESNT_MATCH_BLOBS
  -DSQLITE_OMIT_DEPRECATED -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_SHARED_CACHE -DSQLITE_SOUNDEX
  -DSQLITE_TEMP_STORE=3 -DSQLITE_MAX_MMAP_SIZE=0 -DHAVE_USLEEP=1
)
CFLAGS=(-O2 -fPIC -fvisibility=hidden -ffunction-sections -fdata-sections -fno-sanitize=all -DNDEBUG -I"$WORK")

if [ "${1:-}" = host ]; then          # for tests/: the same code as a normal Linux library
  mkdir -p "$WORK/host"
  cc "${CFLAGS[@]}" "${SQLITE_FLAGS[@]}" -fvisibility=default -shared -o "$WORK/host/libriverdb.so" \
    river_db.c "$WORK/sqlite3.c" "$WORK/zstddec.c" -lpthread -lm
  echo "$WORK/host/libriverdb.so"; exit 0
fi

JNI_H="$(dirname "$(find -L "${JAVA_HOME:-/usr/lib/jvm}" -name jni.h -print -quit)")"
B="$WORK/bionic/libc"
build() {
  local abi=$1 triple=$2 asm=$3; shift 3
  local o="$WORK/$abi"; mkdir -p "$o"
  local inc=(-nostdlibinc -isystem "$B/include" -isystem "$B/kernel/uapi/$asm" -isystem "$B/kernel/uapi" -isystem "$B/kernel/android/uapi")
  mkdir -p "$o/jni"; cp "$JNI_H/jni.h" "$JNI_H/linux/jni_md.h" "$o/jni/"
  local f
  for f in river_db.c river_jni.c "$WORK/sqlite3.c" "$WORK/zstddec.c"; do
    "${ZIG[@]}" cc -target "$triple" "$@" "${CFLAGS[@]}" "${SQLITE_FLAGS[@]}" "${inc[@]}" -I"$o/jni" -I. \
      -U__ANDROID_API__ -D__ANDROID_API__=$API -DANDROID -c "$f" -o "$o/$(basename "$f" .c).o"
  done
  # Link against stand-ins that only carry the names of Android's system libraries.
  python3 make_stubs.py "$o" "$B/libc.map.txt" "$WORK/bionic/libm/libm.map.txt" "$API" "${abi%%-*}"
  local l
  for l in c m; do
    "${ZIG[@]}" cc -target "$triple" -nostdlib -fPIC -fno-sanitize=all -c "$o/stub_$l.c" -o "$o/stub_$l.o" -w -fno-builtin
    "${ZIG[@]}" ld.lld -shared -soname "lib$l.so" -o "$o/lib$l.so" "$o/stub_$l.o"
  done
  mkdir -p "../libs/$abi"
  # 16 KB pages: required by newer phones, harmless on the rest.
  "${ZIG[@]}" ld.lld -shared -soname libriverdb.so -z max-page-size=16384 -z now -z relro -z noexecstack \
    --hash-style=both --gc-sections --no-undefined --strip-all -o "../libs/$abi/libriverdb.so" \
    "$o"/{river_db,river_jni,sqlite3,zstddec}.o -L"$o" -lc -lm
  ls -l "../libs/$abi/libriverdb.so"
}
build arm64-v8a aarch64-linux-android asm-arm64 -mno-outline-atomics
build x86_64    x86_64-linux-android  asm-x86
