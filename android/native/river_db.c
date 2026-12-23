/* river_db.c: the Android counterpart of better-sqlite3.
 *
 * bible.sqlite is 1.3 GB. Shipping it the usual way (compressed in the APK,
 * copied out on first launch) would cost the phone the APK plus 1.3 GB and a
 * long first start. Instead pack_db.py compresses it in independent 64 KB
 * chunks, and the read-only VFS below decompresses only the chunks a query
 * touches, straight out of the installed APK. Nothing is ever extracted.
 *
 * File format (.rbz), little-endian:
 *   "RVBZ0001"  u32 chunkSize  u32 chunkCount  u64 rawSize
 *   u64 offsets[chunkCount + 1]     relative to the start of the .rbz
 *   zstd frames, one per chunk
 *
 * The databases add-on modules bring are ordinary SQLite files; the same VFS
 * reads those directly.
 */
#include "river_db.h"
#include "sqlite3.h"
#include "zstd.h"
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define CACHE_CHUNKS 384          /* 24 MB of decompressed 64 KB chunks */
#define STMT_CACHE   64
#define HEADER_SIZE  24

typedef struct { uint32_t chunk; uint32_t used; int next; unsigned char *data; } Slot;

typedef struct {
  int fd;
  int raw;                        /* an ordinary SQLite file, not .rbz */
  int64_t base, length, rawSize;
  uint32_t chunkSize, chunkCount;
  uint64_t *offsets;
  unsigned char *inBuf;
  size_t inCap;
  ZSTD_DCtx *dctx;
  uint32_t tick;
  int nslots;
  int buckets[1024];              /* chunk hash -> slot index, or -1 */
  Slot slots[CACHE_CHUNKS];
} Store;

typedef struct { char *sql; size_t len; sqlite3_stmt *st; uint32_t used; } CachedStmt;

struct RiverDb {
  Store store;
  sqlite3_vfs vfs;
  char vfsName[40];
  sqlite3 *db;
  sqlite3_stmt *paramStmt, *namedStmt;
  CachedStmt stmts[STMT_CACHE];
  uint32_t tick;
  pthread_mutex_t lock;
};

/* ---------------- compressed store ---------------- */

static int readFully(int fd, void *buf, size_t n, int64_t off) {
  unsigned char *p = buf;
  while (n) {
    ssize_t r = pread(fd, p, n, off);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    p += r; off += r; n -= (size_t)r;
  }
  return 0;
}

static uint32_t le32(const unsigned char *p) {
  return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
static uint64_t le64(const unsigned char *p) { return le32(p) | (uint64_t)le32(p + 4) << 32; }

static const char *storeOpen(Store *s) {
  unsigned char h[HEADER_SIZE];
  if (s->length < HEADER_SIZE || readFully(s->fd, h, sizeof h, s->base)) return "database file is unreadable";
  if (!memcmp(h, "SQLite format 3", 16)) { s->raw = 1; s->rawSize = s->length; return NULL; }
  if (memcmp(h, "RVBZ0001", 8)) return "not a packed River Bible database";
  s->chunkSize = le32(h + 8);
  s->chunkCount = le32(h + 12);
  s->rawSize = (int64_t)le64(h + 16);
  if (s->chunkSize < 4096 || s->chunkSize > (1u << 20) || s->rawSize <= 0 ||
      s->chunkCount != (uint64_t)(s->rawSize + s->chunkSize - 1) / s->chunkSize) return "damaged database header";
  size_t n = ((size_t)s->chunkCount + 1) * 8;
  if ((int64_t)n > s->length - HEADER_SIZE) return "damaged database header";
  s->offsets = malloc(n);
  s->dctx = ZSTD_createDCtx();
  if (!s->offsets || !s->dctx) return "out of memory";
  if (readFully(s->fd, s->offsets, n, s->base + HEADER_SIZE)) return "database file is unreadable";
  for (uint32_t i = 0; i <= s->chunkCount; i++) {
    s->offsets[i] = le64((unsigned char *)&s->offsets[i]);
    if (s->offsets[i] > (uint64_t)s->length || (i && s->offsets[i] < s->offsets[i - 1])) return "damaged chunk index";
    if (i && s->offsets[i] - s->offsets[i - 1] > s->inCap) s->inCap = s->offsets[i] - s->offsets[i - 1];
  }
  if (s->inCap > ZSTD_COMPRESSBOUND((size_t)s->chunkSize)) return "damaged chunk index";
  if (!(s->inBuf = malloc(s->inCap))) return "out of memory";
  memset(s->buckets, -1, sizeof s->buckets);
  return NULL;
}

static void storeClose(Store *s) {
  for (int i = 0; i < s->nslots; i++) free(s->slots[i].data);
  free(s->offsets);
  free(s->inBuf);
  if (s->dctx) ZSTD_freeDCtx(s->dctx);
  if (s->fd >= 0) close(s->fd);
}

static size_t chunkLen(const Store *s, uint32_t c) {
  int64_t left = s->rawSize - (int64_t)c * s->chunkSize;
  return left < s->chunkSize ? (size_t)left : s->chunkSize;
}

static const unsigned char *storeChunk(Store *s, uint32_t c) {
  int *bucket = &s->buckets[c & 1023];
  for (int i = *bucket; i >= 0; i = s->slots[i].next)
    if (s->slots[i].chunk == c) { s->slots[i].used = ++s->tick; return s->slots[i].data; }

  int v;
  if (s->nslots < CACHE_CHUNKS) {
    unsigned char *d = malloc(s->chunkSize);
    if (!d) return NULL;
    v = s->nslots++;
    s->slots[v].data = d;
  } else {
    v = 0;
    for (int i = 1; i < CACHE_CHUNKS; i++)   /* wrap-safe "least recently used" */
      if (s->tick - s->slots[i].used > s->tick - s->slots[v].used) v = i;
    int *p = &s->buckets[s->slots[v].chunk & 1023];
    while (*p >= 0 && *p != v) p = &s->slots[*p].next;
    if (*p == v) *p = s->slots[v].next;
  }
  Slot *slot = &s->slots[v];
  slot->chunk = UINT32_MAX;       /* not in any bucket until it holds good data */
  slot->used = s->tick;
  slot->next = -1;
  size_t in = (size_t)(s->offsets[c + 1] - s->offsets[c]), want = chunkLen(s, c);
  if (readFully(s->fd, s->inBuf, in, s->base + (int64_t)s->offsets[c])) return NULL;
  if (ZSTD_decompressDCtx(s->dctx, slot->data, s->chunkSize, s->inBuf, in) != want) return NULL;
  slot->chunk = c;
  slot->used = ++s->tick;
  slot->next = *bucket;
  *bucket = v;
  return slot->data;
}

/* ---------------- read-only VFS ---------------- */

typedef struct { sqlite3_file base; Store *store; } RFile;

static int fClose(sqlite3_file *f) { (void)f; return SQLITE_OK; }
static int fRead(sqlite3_file *f, void *out, int n, sqlite3_int64 off) {
  Store *s = ((RFile *)f)->store;
  unsigned char *p = out;
  if (s->raw) {
    int64_t have = off < s->rawSize ? s->rawSize - off : 0;
    int take = have < n ? (int)have : n;
    if (readFully(s->fd, p, (size_t)take, s->base + off)) return SQLITE_IOERR_READ;
    /* A file last written in WAL mode: read-only, it is an ordinary database. */
    for (int i = 18; i < 20; i++) if (off <= i && i < off + take && p[i - off] == 2) p[i - off] = 1;
    if (take == n) return SQLITE_OK;
    memset(p + take, 0, (size_t)(n - take));
    return SQLITE_IOERR_SHORT_READ;
  }
  while (n > 0) {
    if (off >= s->rawSize) { memset(p, 0, (size_t)n); return SQLITE_IOERR_SHORT_READ; }
    uint32_t c = (uint32_t)(off / s->chunkSize);
    size_t at = (size_t)(off % s->chunkSize), take = chunkLen(s, c) - at;
    if (take > (size_t)n) take = (size_t)n;
    const unsigned char *d = storeChunk(s, c);
    if (!d) return SQLITE_IOERR_READ;
    memcpy(p, d + at, take);
    p += take; off += (sqlite3_int64)take; n -= (int)take;
  }
  return SQLITE_OK;
}
static int fWrite(sqlite3_file *f, const void *p, int n, sqlite3_int64 o) { (void)f; (void)p; (void)n; (void)o; return SQLITE_READONLY; }
static int fTruncate(sqlite3_file *f, sqlite3_int64 n) { (void)f; (void)n; return SQLITE_READONLY; }
static int fSync(sqlite3_file *f, int x) { (void)f; (void)x; return SQLITE_OK; }
static int fSize(sqlite3_file *f, sqlite3_int64 *n) { *n = ((RFile *)f)->store->rawSize; return SQLITE_OK; }
static int fLock(sqlite3_file *f, int x) { (void)f; (void)x; return SQLITE_OK; }
static int fCheckLock(sqlite3_file *f, int *out) { (void)f; *out = 0; return SQLITE_OK; }
static int fControl(sqlite3_file *f, int op, void *a) { (void)f; (void)op; (void)a; return SQLITE_NOTFOUND; }
static int fSector(sqlite3_file *f) { (void)f; return 4096; }
static int fChars(sqlite3_file *f) { (void)f; return SQLITE_IOCAP_IMMUTABLE; }
static const sqlite3_io_methods IO = {
  1, fClose, fRead, fWrite, fTruncate, fSync, fSize, fLock, fLock, fCheckLock, fControl, fSector, fChars,
  0, 0, 0, 0, 0, 0
};

static int vOpen(sqlite3_vfs *v, const char *name, sqlite3_file *f, int flags, int *outFlags) {
  f->pMethods = 0;
  if (!name || !(flags & SQLITE_OPEN_MAIN_DB)) return SQLITE_CANTOPEN;  /* temp data stays in memory */
  ((RFile *)f)->store = v->pAppData;
  f->pMethods = &IO;
  if (outFlags) *outFlags = SQLITE_OPEN_READONLY | SQLITE_OPEN_MAIN_DB;
  return SQLITE_OK;
}
static int vDelete(sqlite3_vfs *v, const char *n, int s) { (void)v; (void)n; (void)s; return SQLITE_OK; }
static int vAccess(sqlite3_vfs *v, const char *n, int f, int *out) { (void)v; (void)n; (void)f; *out = 0; return SQLITE_OK; }
static int vFull(sqlite3_vfs *v, const char *n, int cap, char *out) { (void)v; sqlite3_snprintf(cap, out, "%s", n); return SQLITE_OK; }

/* ---------------- JSON output ---------------- */

typedef struct { char *p; size_t len, cap; int oom; } Buf;

static void need(Buf *b, size_t n) {
  if (b->oom || b->len + n <= b->cap) return;
  size_t cap = b->cap ? b->cap : 4096;
  while (cap < b->len + n) cap *= 2;
  char *p = realloc(b->p, cap);
  if (!p) { b->oom = 1; return; }
  b->p = p; b->cap = cap;
}
static void put(Buf *b, const char *s, size_t n) {
  need(b, n);
  if (!b->oom) { memcpy(b->p + b->len, s, n); b->len += n; }
}
#define LIT(b, s) put(b, s, sizeof(s) - 1)

static void putString(Buf *b, const unsigned char *s, size_t n) {
  LIT(b, "\"");
  size_t from = 0;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = s[i];
    if (c >= 0x20 && c != '"' && c != '\\') continue;
    put(b, (const char *)s + from, i - from);
    from = i + 1;
    if (c == '"') LIT(b, "\\\"");
    else if (c == '\\') LIT(b, "\\\\");
    else if (c == '\n') LIT(b, "\\n");
    else { char e[8]; put(b, e, (size_t)snprintf(e, sizeof e, "\\u%04x", c)); }
  }
  put(b, (const char *)s + from, n - from);
  LIT(b, "\"");
}

/* Blobs become {"$blob":"base64"}, the form module-sandbox.js gives modules. */
static void putBlob(Buf *b, const unsigned char *s, size_t n) {
  static const char A[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  LIT(b, "{\"$blob\":\"");
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)s[i] << 16 | (i + 1 < n ? (uint32_t)s[i + 1] << 8 : 0) | (i + 2 < n ? s[i + 2] : 0);
    char q[4] = { A[v >> 18], A[v >> 12 & 63], i + 1 < n ? A[v >> 6 & 63] : '=', i + 2 < n ? A[v & 63] : '=' };
    put(b, q, 4);
  }
  LIT(b, "\"}");
}

static void putColumn(Buf *b, sqlite3_stmt *st, int i) {
  char num[40];
  switch (sqlite3_column_type(st, i)) {
    case SQLITE_INTEGER:
      put(b, num, (size_t)snprintf(num, sizeof num, "%lld", (long long)sqlite3_column_int64(st, i)));
      break;
    case SQLITE_FLOAT: {
      double d = sqlite3_column_double(st, i);
      if (d - d != 0) LIT(b, "null");                 /* infinity has no JSON form */
      else put(b, num, (size_t)snprintf(num, sizeof num, "%.17g", d));
      break;
    }
    case SQLITE_TEXT: {
      const unsigned char *s = sqlite3_column_text(st, i);
      if (!s) { b->oom = 1; break; }
      putString(b, s, (size_t)sqlite3_column_bytes(st, i));
      break;
    }
    case SQLITE_BLOB: {
      const void *d = sqlite3_column_blob(st, i);
      putBlob(b, d, d ? (size_t)sqlite3_column_bytes(st, i) : 0);
      break;
    }
    default: LIT(b, "null");
  }
}

static char *finish(Buf *b, size_t *outlen) {
  if (b->oom) { free(b->p); *outlen = 0; return NULL; }
  *outlen = b->len;
  return b->p;
}

/* ---------------- queries ---------------- */

static int getStmt(RiverDb *r, const char *sql, size_t len, sqlite3_stmt **out) {
  CachedStmt *victim = &r->stmts[0];
  for (int i = 0; i < STMT_CACHE; i++) {
    CachedStmt *c = &r->stmts[i];
    if (c->st && c->len == len && !memcmp(c->sql, sql, len)) { c->used = ++r->tick; *out = c->st; return SQLITE_OK; }
    if (victim->st && (!c->st || c->used < victim->used)) victim = c;
  }
  sqlite3_stmt *st = NULL;
  int rc = sqlite3_prepare_v3(r->db, sql, (int)len, SQLITE_PREPARE_PERSISTENT, &st, NULL);
  if (rc != SQLITE_OK) return rc;
  char *copy = malloc(len + 1);
  if (!st || !copy) { sqlite3_finalize(st); free(copy); return st ? SQLITE_NOMEM : SQLITE_MISUSE; }
  memcpy(copy, sql, len); copy[len] = 0;
  sqlite3_finalize(victim->st);
  free(victim->sql);
  *victim = (CachedStmt){ copy, len, st, ++r->tick };
  *out = st;
  return SQLITE_OK;
}

/* { name: value } binds :name, @name and $name, as in better-sqlite3. */
static int bindNamed(RiverDb *r, sqlite3_stmt *st, sqlite3_value *object, int *bound) {
  sqlite3_stmt *ps = r->namedStmt;
  int step, rc = sqlite3_bind_value(ps, 1, object);
  if (rc != SQLITE_OK) return rc;
  while ((step = sqlite3_step(ps)) == SQLITE_ROW && rc == SQLITE_OK) {
    for (const char *c = ":@$"; *c && rc == SQLITE_OK; c++) {
      char *name = sqlite3_mprintf("%c%s", *c, sqlite3_column_text(ps, 0));
      int i = name ? sqlite3_bind_parameter_index(st, name) : 0;
      if (!name) rc = SQLITE_NOMEM;
      sqlite3_free(name);
      if (i) { rc = sqlite3_bind_value(st, i, sqlite3_column_value(ps, 1)); ++*bound; }
    }
  }
  if (rc == SQLITE_OK && step != SQLITE_DONE) rc = step;
  sqlite3_reset(ps);
  sqlite3_clear_bindings(ps);
  return rc;
}

/* SQLite's own json_each() turns the JSON parameter array into typed values. */
static int bindParams(RiverDb *r, sqlite3_stmt *st, const char *params, size_t len) {
  sqlite3_stmt *ps = r->paramStmt;
  int next = 0, bound = 0, rc = sqlite3_bind_text(ps, 1, params, (int)len, SQLITE_STATIC);
  if (rc == SQLITE_OK) {
    int step;
    while ((step = sqlite3_step(ps)) == SQLITE_ROW && rc == SQLITE_OK) {
      if (!strcmp((const char *)sqlite3_column_text(ps, 1), "object")) {
        rc = bindNamed(r, st, sqlite3_column_value(ps, 0), &bound);
        continue;
      }
      do next++; while (sqlite3_bind_parameter_name(st, next) && *sqlite3_bind_parameter_name(st, next) != '?');
      rc = sqlite3_bind_value(st, next, sqlite3_column_value(ps, 0));
      bound++;
    }
    if (rc == SQLITE_OK && step != SQLITE_DONE) rc = step;
  }
  sqlite3_reset(ps);
  sqlite3_clear_bindings(ps);
  if (rc == SQLITE_OK && bound != sqlite3_bind_parameter_count(st)) rc = SQLITE_RANGE;
  return rc;
}

char *river_query(RiverDb *r, int mode, const char *sql, size_t sqllen, const char *params, size_t paramslen, size_t *outlen) {
  Buf b = {0};
  sqlite3_stmt *st = NULL;
  pthread_mutex_lock(&r->lock);
  int rc = getStmt(r, sql, sqllen, &st);
  if (rc == SQLITE_OK && mode == RIVER_CHECK) {
    char info[64];
    put(&b, info, (size_t)snprintf(info, sizeof info, "{\"columns\":%d,\"readonly\":%d}",
                                   sqlite3_column_count(st), sqlite3_stmt_readonly(st) != 0));
  } else if (rc == SQLITE_OK && (rc = bindParams(r, st, params, paramslen)) == SQLITE_OK) {
    int cols = sqlite3_column_count(st), first = 1;
    LIT(&b, "{\"rows\":[");
    while ((rc = sqlite3_step(st)) == SQLITE_ROW && !b.oom) {
      if (first) LIT(&b, "{"); else LIT(&b, ",{");
      first = 0;
      for (int i = 0; i < cols; i++) {
        const char *name = sqlite3_column_name(st, i);
        if (i) LIT(&b, ",");
        putString(&b, (const unsigned char *)(name ? name : ""), name ? strlen(name) : 0);
        LIT(&b, ":");
        putColumn(&b, st, i);
      }
      LIT(&b, "}");
      if (mode == RIVER_ONE) break;
    }
    LIT(&b, "]}");
    if (rc == SQLITE_DONE || rc == SQLITE_ROW) rc = SQLITE_OK;
  }
  if (rc != SQLITE_OK && !b.oom) {
    const char *m = rc == SQLITE_RANGE ? "wrong number of query parameters" : sqlite3_errmsg(r->db);
    b.len = 0;
    LIT(&b, "{\"error\":");
    putString(&b, (const unsigned char *)m, strlen(m));
    LIT(&b, "}");
  }
  if (st) { sqlite3_reset(st); sqlite3_clear_bindings(st); }
  pthread_mutex_unlock(&r->lock);
  return finish(&b, outlen);
}

RiverDb *river_open(int fd, int64_t offset, int64_t length, char *err, size_t errlen) {
  RiverDb *r = calloc(1, sizeof *r);
  const char *msg = "out of memory";
  if (!r) { close(fd); snprintf(err, errlen, "%s", msg); return NULL; }
  pthread_mutex_init(&r->lock, NULL);
  r->store.fd = fd; r->store.base = offset; r->store.length = length;
  if ((msg = storeOpen(&r->store))) goto fail;

  sqlite3_vfs *os = sqlite3_vfs_find(NULL);
  if (!os) { msg = "SQLite failed to start"; goto fail; }
  snprintf(r->vfsName, sizeof r->vfsName, "river-%p", (void *)r);
  r->vfs = *os;                   /* clock, sleep and randomness come from the real one */
  r->vfs.pNext = NULL;
  r->vfs.szOsFile = sizeof(RFile);
  r->vfs.zName = r->vfsName;
  r->vfs.pAppData = &r->store;
  r->vfs.xOpen = vOpen;
  r->vfs.xDelete = vDelete;
  r->vfs.xAccess = vAccess;
  r->vfs.xFullPathname = vFull;
  sqlite3_vfs_register(&r->vfs, 0);

  if (sqlite3_open_v2("bible.sqlite", &r->db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, r->vfsName) != SQLITE_OK ||
      sqlite3_db_config(r->db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL) != SQLITE_OK ||
      sqlite3_db_config(r->db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL) != SQLITE_OK ||
      sqlite3_exec(r->db, "PRAGMA query_only=1; SELECT count(*) FROM sqlite_master", 0, 0, 0) != SQLITE_OK ||
      sqlite3_prepare_v3(r->db, "SELECT value, type FROM json_each(?)", -1, SQLITE_PREPARE_PERSISTENT, &r->paramStmt, 0) != SQLITE_OK ||
      sqlite3_prepare_v3(r->db, "SELECT key, value FROM json_each(?)", -1, SQLITE_PREPARE_PERSISTENT, &r->namedStmt, 0) != SQLITE_OK) {
    msg = r->db ? sqlite3_errmsg(r->db) : "out of memory";
    goto fail;
  }
  return r;
fail:
  snprintf(err, errlen, "%s", msg);
  river_close(r);
  return NULL;
}

void river_close(RiverDb *r) {
  if (!r) return;
  for (int i = 0; i < STMT_CACHE; i++) { sqlite3_finalize(r->stmts[i].st); free(r->stmts[i].sql); }
  sqlite3_finalize(r->paramStmt);
  sqlite3_finalize(r->namedStmt);
  sqlite3_close(r->db);
  if (r->vfs.zName) sqlite3_vfs_unregister(&r->vfs);
  storeClose(&r->store);
  pthread_mutex_destroy(&r->lock);
  free(r);
}

void river_interrupt(RiverDb *r) { if (r) sqlite3_interrupt(r->db); }
