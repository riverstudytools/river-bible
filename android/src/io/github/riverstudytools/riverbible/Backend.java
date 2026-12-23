package io.github.riverstudytools.riverbible;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Answers the data requests River's scripts make: queries on the Bible (/__db
 * with h=0) and on add-on modules' databases, and the small file operations
 * modules need (/__fs). The page's workers call these as synchronous requests.
 */
abstract class Backend {
    final ModuleStore store;
    private RiverDb bible;
    private final Map<Integer, Open> open = new HashMap<>();
    private int lastHandle;

    private static final class Open {
        final RiverDb db; final String owner;
        Open(RiverDb db, String owner) { this.db = db; this.owner = owner; }
    }

    Backend(ModuleStore store) { this.store = store; }

    abstract RiverDb openBible() throws IOException;
    abstract RiverDb openFile(File f) throws IOException;

    /** The page has (re)started, so nothing from before is in use. */
    void reset() {
        closeOwner(null);
        store.reset();
    }

    byte[] query(int handle, int mode, String sql, String params) {
        try {
            RiverDb db;
            synchronized (this) {
                if (handle == 0) {
                    if (bible == null) bible = openBible();
                    db = bible;
                } else {
                    Open o = open.get(handle);
                    if (o == null) throw new IOException("the database is closed");
                    db = o.db;
                }
            }
            return db.query(mode, sql, params);
        } catch (IOException | RuntimeException | LinkageError e) {
            return ("{\"error\":" + quote(String.valueOf(e.getMessage())) + "}").getBytes(StandardCharsets.UTF_8);
        }
    }

    /** "=" and the result, or "!" and what went wrong. owner: the module worker asking. */
    String fs(String op, String path, String arg, String owner) {
        try {
            if (op.equals("opendb")) return "=" + openModuleDb(path, owner);
            if (op.equals("closedb")) { closeDb(Integer.parseInt(arg)); return "="; }
            return "=" + store.fs(op, path, arg);
        } catch (IOException | RuntimeException | LinkageError e) {
            return "!" + e.getMessage();
        }
    }

    private int openModuleDb(String path, String owner) throws IOException {
        File f = store.file(path);
        if (!f.isFile()) throw new IOException("unable to open database file");
        RiverDb db = openFile(f);
        synchronized (this) {
            open.put(++lastHandle, new Open(db, owner));
            return lastHandle;
        }
    }

    private void closeDb(int handle) {
        Open o;
        synchronized (this) { o = open.remove(handle); }
        if (o != null) o.db.close();
    }

    /** Closes a stopped worker's databases, ending any query it left running. null: every module's. */
    void closeOwner(String owner) {
        List<RiverDb> done = new ArrayList<>();
        synchronized (this) {
            for (Iterator<Open> i = open.values().iterator(); i.hasNext(); ) {
                Open o = i.next();
                if (owner == null || owner.equals(o.owner)) { done.add(o.db); i.remove(); }
            }
        }
        for (RiverDb db : done) db.close();
    }

    static String quote(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20 || c == 0x2028 || c == 0x2029 || c == '<') b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }

    /**
     * An answer worked out when it's first read, not when it's asked for.
     * WebView takes requests one at a time but reads answers in parallel, so
     * one slow query doesn't hold up the others.
     */
    abstract static class Lazy extends InputStream {
        private ByteArrayInputStream in;
        abstract byte[] make();
        private synchronized ByteArrayInputStream in() {
            if (in == null) in = new ByteArrayInputStream(make());
            return in;
        }
        @Override public int available() { return in().available(); }
        @Override public int read() { return in().read(); }
        @Override public int read(byte[] b, int off, int len) { return in().read(b, off, len); }
        @Override public long skip(long n) { return in().skip(n); }
    }
}
