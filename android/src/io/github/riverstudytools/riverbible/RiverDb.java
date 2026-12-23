package io.github.riverstudytools.riverbible;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

/** One read-only SQLite database (native/river_db.c). Safe to use from any thread; one query runs at a time. */
final class RiverDb {
    static { System.loadLibrary("riverdb"); }

    /** How much of a query to run; the values match river_db.h. */
    static final int CHECK = 0, ONE = 1, ALL = 2;

    private final long handle;
    private final Object running = new Object();
    private volatile boolean closed;

    /** Reads the database at [offset, offset + length) of an open file; the caller may close fd afterwards. */
    RiverDb(int fd, long offset, long length) throws IOException {
        handle = nativeOpen(fd, offset, length);
    }

    /** paramsJson is a JSON array; the result is {"rows":[...]} or {"error":"..."} in UTF-8. */
    byte[] query(int mode, String sql, String paramsJson) throws IOException {
        synchronized (running) {
            if (closed) throw new IOException("the database is closed");
            return nativeQuery(handle, mode, sql.getBytes(StandardCharsets.UTF_8), paramsJson.getBytes(StandardCharsets.UTF_8));
        }
    }

    /** Stops any query still running, then closes. */
    void close() {
        synchronized (this) {
            if (closed) return;
            closed = true;               // queries still waiting their turn give up
            nativeInterrupt(handle);
        }
        synchronized (running) { nativeClose(handle); }
    }

    private static native long nativeOpen(int fd, long offset, long length) throws IOException;
    private static native byte[] nativeQuery(long handle, int mode, byte[] sql, byte[] params) throws IOException;
    private static native void nativeInterrupt(long handle);
    private static native void nativeClose(long handle);
}
