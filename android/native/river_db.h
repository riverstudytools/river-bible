/* river_db.h: read-only SQLite over a chunk-compressed database file. */
#ifndef RIVER_DB_H
#define RIVER_DB_H
#include <stddef.h>
#include <stdint.h>

typedef struct RiverDb RiverDb;

/* Opens a .rbz database (see pack_db.py) or an ordinary SQLite file (an add-on
   module's) stored at [offset, offset+length) of an open file, e.g. an
   uncompressed asset inside an APK. Takes ownership of fd. On failure returns NULL and writes a message into err. */
RiverDb *river_open(int fd, int64_t offset, int64_t length, char *err, size_t errlen);
void river_close(RiverDb *db);

/* Makes a query running in another thread stop with an error. */
void river_interrupt(RiverDb *db);

/* Runs one read-only statement. params is a JSON array of bind values. Returns
   a malloc'd JSON document, {"rows":[...]} or {"error":"..."}, and its length.
   NULL only when out of memory. Safe to call from several threads.
   mode: RIVER_ALL every row; RIVER_ONE only the first; RIVER_CHECK doesn't run
   it, and answers {"columns":n,"readonly":0|1}. */
enum { RIVER_CHECK = 0, RIVER_ONE = 1, RIVER_ALL = 2 };
char *river_query(RiverDb *db, int mode, const char *sql, size_t sqllen,
                  const char *params, size_t paramslen, size_t *outlen);
#endif
