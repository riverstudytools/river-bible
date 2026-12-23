package io.github.riverstudytools.riverbible;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.UUID;
import java.util.zip.GZIPInputStream;
import java.util.zip.ZipException;

/**
 * Add-on modules on disk, for the shared module-host.js and module-sandbox.js
 * (through www/node-shims.js). Scripts see two folders:
 *   /modules/...   the user's modules, in the app's private storage
 *   /app/...       River's own web files inside the APK, read-only
 * and can't name anything outside them. The slow steps of an install, which
 * module-install.js does on the desktop, are here: download, SHA-256, unpack.
 * No Android classes are used, so this also runs in tests on a computer.
 */
final class ModuleStore {
    interface Assets { InputStream open(String path) throws IOException; }
    interface Progress { void report(long bytes, long total); }

    // The same limits as module-install.js.
    private static final int MAX_ENTRIES = 20000;
    private static final long GB = 1024L * 1024 * 1024;
    private static final long MAX_FILE = 3 * GB, MAX_TOTAL = 4 * GB, MAX_DOWNLOAD = 2 * GB;
    private static final long KEEP_FREE = 100L * 1024 * 1024;
    private static final int MAX_READ = 8 * 1024 * 1024, ATTEMPTS = 6;

    private final File root;
    private final Assets assets;
    private volatile int session;      // goes up when the page restarts, which stops jobs the old page began

    ModuleStore(File dir, Assets assets) throws IOException {
        dir.mkdirs();
        this.root = dir.getCanonicalFile();
        this.assets = assets;
    }

    /** Called when the page (re)starts: clears up after an install that was cut short. */
    void reset() {
        session++;
        File[] all = root.listFiles();
        if (all == null) return;
        for (File f : all) {
            String n = f.getName();
            if (n.startsWith(".old-") && n.length() > 14) {      // .old-<id>-<8 hex digits>, set aside during an update
                File current = new File(root, n.substring(5, n.length() - 9));
                if (!current.exists() && f.renameTo(current)) continue;
            }
            if (n.startsWith(".")) delete(f);
        }
    }

    // ---------------- paths ----------------

    /** The real file for a /modules path. */
    File file(String path) throws IOException {
        if (!path.equals("/modules") && !path.startsWith("/modules/")) throw new IOException("no access to " + path);
        if (path.indexOf('\0') >= 0) throw new IOException("bad path");
        File f = new File(root, path.substring(8)).getCanonicalFile();      // resolves ".." and links
        if (!f.equals(root) && !f.getPath().startsWith(root.getPath() + File.separator)) throw new IOException("no access to " + path);
        return f;
    }

    private File inside(String path) throws IOException {
        File f = file(path);
        if (f.equals(root)) throw new IOException("can't change " + path);
        return f;
    }

    private static void delete(File f) {
        File[] inside = Files.isSymbolicLink(f.toPath()) ? null : f.listFiles();
        if (inside != null) for (File c : inside) delete(c);
        f.delete();
    }

    // ---------------- the small file operations of node-shims.js ----------------

    String fs(String op, String path, String arg) throws IOException {
        if (path.startsWith("/app/")) {
            if (path.contains("..")) throw new IOException("bad path");
            switch (op) {
                case "read": return new String(readAll(assets.open(path.substring(5))), StandardCharsets.UTF_8);
                case "read64": return Base64.getEncoder().encodeToString(readAll(assets.open(path.substring(5))));
                default: throw new IOException("/app is read-only");
            }
        }
        switch (op) {
            case "stat": {                                  // "" (missing), "d", or "f" + size
                File f = file(path);
                return f.isDirectory() ? "d" : f.isFile() ? "f" + f.length() : "";
            }
            case "list": {                                  // d or f, then the name, separated by /
                StringBuilder out = new StringBuilder();
                File[] all = file(path).listFiles();
                if (all == null) throw new IOException("no such folder");
                for (File f : all) out.append(out.length() == 0 ? "" : "/").append(f.isDirectory() ? 'd' : 'f').append(f.getName());
                return out.toString();
            }
            case "read": return new String(readAll(new FileInputStream(file(path))), StandardCharsets.UTF_8);
            case "read64": return Base64.getEncoder().encodeToString(readAll(new FileInputStream(file(path))));
            case "write":
                try (OutputStream out = new FileOutputStream(inside(path))) { out.write(arg.getBytes(StandardCharsets.UTF_8)); }
                return "";
            case "mkdir": {
                File f = file(path);
                if (!f.isDirectory() && !f.mkdirs()) throw new IOException("could not create a folder");
                return "";
            }
            case "mkdtemp": {
                String made = path + UUID.randomUUID().toString().substring(0, 8);
                if (!inside(made).mkdir()) throw new IOException("could not create a folder");
                return made;
            }
            case "rename":
                if (!inside(path).renameTo(inside(arg))) throw new IOException("could not move the module into place");
                return "";
            case "rm": delete(inside(path)); return "";
            default: throw new IOException("unknown operation");
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        try (InputStream i = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            for (int n; (n = i.read(buf)) > 0; ) {
                out.write(buf, 0, n);
                if (out.size() > MAX_READ) throw new IOException("the file is too large");
            }
            return out.toByteArray();
        }
    }

    // ---------------- downloading ----------------

    private void checkSession(int started) throws IOException {
        if (started != session) throw new IOException("the install was interrupted");
    }

    private static HttpURLConnection connect(String url, long from) throws IOException {
        if (!url.regionMatches(true, 0, "https://", 0, 8)) throw new IOException("module packages must be downloaded over https");
        URLConnection c = new URL(url).openConnection();
        c.setConnectTimeout(20000);
        c.setReadTimeout(30000);
        c.setRequestProperty("Accept-Encoding", "identity");
        c.setRequestProperty("User-Agent", "River-Bible-Android");
        if (from > 0) c.setRequestProperty("Range", "bytes=" + from + "-");
        HttpURLConnection h = (HttpURLConnection) c;       // follows redirects, but never from https to http
        h.getResponseCode();
        return h;
    }

    /** A small text file: its status code, a space, then its text. */
    String fetchText(String url) throws IOException {
        HttpURLConnection c = connect(url, 0);
        try {
            int status = c.getResponseCode();
            if (status != 200) return status + " ";
            byte[] buf = new byte[65536];
            int n = 0, got;
            InputStream in = c.getInputStream();
            while (n < buf.length && (got = in.read(buf, n, buf.length - n)) > 0) n += got;
            return "200 " + new String(buf, 0, n, StandardCharsets.UTF_8);
        } finally {
            c.disconnect();
        }
    }

    /** Downloads to a file and returns its SHA-256. A dropped connection picks up where it left off. */
    String download(String url, String to, Progress progress) throws IOException {
        int started = session;
        File dest = inside(to);
        MessageDigest sha = sha256();
        long got = 0, total = 0, lastReport = 0;
        IOException last = null;
        try (OutputStream out = new FileOutputStream(dest)) {
            for (int attempt = 0, stalls = 0; stalls < ATTEMPTS; attempt++) {
                checkSession(started);
                if (attempt > 0) pause(1000L << Math.min(stalls, 4));
                HttpURLConnection c = null;
                long before = got;
                try {
                    c = connect(url, got);
                    int status = c.getResponseCode();
                    if (got > 0 && status == 200) throw new Refused("the connection was lost and the site can't resume downloads; try again");
                    if (status != (got > 0 ? 206 : 200)) {
                        if (status >= 500) throw new IOException("download failed: " + status);
                        throw new Refused("download failed: " + status);
                    }
                    if (got == 0) {
                        total = Math.max(0, c.getContentLengthLong());
                        if (total > MAX_DOWNLOAD) throw new Refused("the package is too large");
                        needSpace(total);
                    }
                    InputStream in = c.getInputStream();
                    byte[] buf = new byte[65536];
                    for (int n; (n = in.read(buf)) > 0; ) {
                        checkSession(started);
                        got += n;
                        if (got > MAX_DOWNLOAD) throw new Refused("the package is too large");
                        sha.update(buf, 0, n);
                        try { out.write(buf, 0, n); } catch (IOException e) { throw new Refused("could not save the download: " + e.getMessage()); }
                        if (System.currentTimeMillis() - lastReport > 250) {
                            lastReport = System.currentTimeMillis();
                            progress.report(got, total);
                        }
                    }
                    if (total == 0 || got == total) {
                        progress.report(got, got);
                        return hex(sha.digest());
                    }
                    last = new EOFException("the connection was lost");
                } catch (Refused e) {
                    throw e;
                } catch (IOException e) {
                    last = e;
                } finally {
                    if (c != null) c.disconnect();
                }
                stalls = got > before ? 1 : stalls + 1;
            }
        }
        throw new IOException("download failed: check your internet connection and try again (" + last.getMessage() + ")");
    }

    /** A failure that trying again won't fix. */
    private static final class Refused extends IOException {
        Refused(String m) { super(m); }
    }

    private void pause(long ms) throws IOException {
        try { Thread.sleep(ms); } catch (InterruptedException e) { throw new Refused("interrupted"); }
    }

    private void needSpace(long bytes) throws IOException {
        long free = root.getUsableSpace();
        if (bytes + KEEP_FREE > free) {
            throw new Refused("not enough free space: this needs " + (bytes + KEEP_FREE) / 1000000 + " MB and " + free / 1000000 + " MB is free");
        }
    }

    /** Copies a file the user picked into the modules folder. */
    void copyIn(InputStream in, String to) throws IOException {
        int started = session;
        File dest = inside(to);
        dest.getParentFile().mkdirs();
        long total = 0;
        try (OutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[65536];
            for (int n; (n = in.read(buf)) > 0; ) {
                checkSession(started);
                total += n;
                if (total > MAX_DOWNLOAD) throw new Refused("the package is too large");
                if ((total & 0xFFFFFF) < n) needSpace(0);
                out.write(buf, 0, n);
            }
        }
    }

    private static MessageDigest sha256() throws IOException {
        try { return MessageDigest.getInstance("SHA-256"); } catch (GeneralSecurityException e) { throw new IOException(e); }
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x & 0xff));
        return s.toString();
    }

    String sha256(String path) throws IOException {
        MessageDigest d = sha256();
        try (InputStream in = new FileInputStream(file(path))) {
            byte[] buf = new byte[65536];
            for (int n; (n = in.read(buf)) > 0; ) d.update(buf, 0, n);
        }
        return hex(d.digest());
    }

    // ---------------- unpacking ----------------
    // module-install.js's extractTarGz, rule for rule: only ordinary files and
    // folders, only inside dest, and only up to the size limits.

    void extract(String from, String to) throws IOException {
        int started = session;
        File pkg = file(from), dest = inside(to);
        dest.mkdirs();
        try (RandomAccessFile f = new RandomAccessFile(pkg, "r")) {      // gzip ends with the unpacked size
            if (f.length() < 18) throw new IOException("the package is not a valid .tar.gz file");
            f.seek(f.length() - 4);
            needSpace(Integer.reverseBytes(f.readInt()) & 0xFFFFFFFFL);
        }
        byte[] h = new byte[512], buf = new byte[65536];
        String nextName = null;
        int entries = 0;
        long total = 0;
        try (InputStream in = new BufferedInputStream(new GZIPInputStream(new FileInputStream(pkg), 65536), 65536)) {
            while (true) {
                int first = in.read(h, 0, 512);
                if (first < 0) throw new EOFException();
                fill(in, h, first, 512 - first);
                if (allZero(h)) break;
                if (!checksumOk(h)) throw new IOException("the package is damaged (bad tar header)");
                char type = h[156] == 0 ? '0' : (char) (h[156] & 0xff);
                long size = octal(h, 124, 12);
                if (size < 0) throw new IOException("the package is damaged (bad tar header)");
                long pad = (512 - size % 512) % 512;
                if (type == 'x' || type == 'L') {
                    if (size > 1024 * 1024) throw new IOException("the package has an oversized header");
                    byte[] data = new byte[(int) size];
                    fill(in, data, 0, data.length);
                    skip(in, pad, buf);
                    String name = type == 'L' ? cString(data, 0, data.length) : paxPath(data);
                    if (name != null) nextName = name;
                    continue;
                }
                if (type == 'g') { skip(in, size + pad, buf); continue; }
                String name = cString(h, 0, 100);
                if (cString(h, 257, 6).startsWith("ustar")) {
                    String prefix = cString(h, 345, 155);
                    if (!prefix.isEmpty()) name = prefix + "/" + name;
                }
                if (nextName != null) { name = nextName; nextName = null; }
                if (++entries > MAX_ENTRIES) throw new IOException("the package has too many files");
                String rel = safePath(name);
                if (type == '5') {
                    if (!rel.isEmpty()) new File(dest, rel).mkdirs();
                    skip(in, size + pad, buf);
                    continue;
                }
                if (type != '0' && type != '7') {
                    throw new IOException("the package contains a " + (type == '2' ? "symbolic link" : type == '1' ? "hard link" : "special file")
                            + " (" + name + "); modules may only contain ordinary files");
                }
                if (rel.isEmpty()) throw new IOException("the package has a file with no name");
                if (size > MAX_FILE) throw new IOException(rel + " is too large");
                total += size;
                if (total > MAX_TOTAL) throw new IOException("the package is too large unpacked");
                File target = new File(dest, rel);
                target.getParentFile().mkdirs();
                try (OutputStream out = new FileOutputStream(target)) {
                    for (long left = size; left > 0; ) {
                        checkSession(started);
                        int n = in.read(buf, 0, (int) Math.min(left, buf.length));
                        if (n < 0) throw new EOFException();
                        out.write(buf, 0, n);
                        left -= n;
                    }
                }
                skip(in, pad, buf);
            }
        } catch (EOFException e) {
            throw new IOException("the package is incomplete (it ends partway through a file)");
        } catch (ZipException e) {
            throw new IOException("the package is not a valid .tar.gz file");
        }
        if (entries == 0) throw new IOException("the package is empty");
    }

    private static void fill(InputStream in, byte[] b, int at, int n) throws IOException {
        while (n > 0) {
            int got = in.read(b, at, n);
            if (got < 0) throw new EOFException();
            at += got; n -= got;
        }
    }

    private static void skip(InputStream in, long n, byte[] buf) throws IOException {
        while (n > 0) {
            int got = in.read(buf, 0, (int) Math.min(n, buf.length));
            if (got < 0) throw new EOFException();
            n -= got;
        }
    }

    private static boolean allZero(byte[] b) {
        for (byte x : b) if (x != 0) return false;
        return true;
    }

    private static String cString(byte[] b, int at, int len) {
        int n = 0;
        while (n < len && b[at + n] != 0) n++;
        return new String(b, at, n, StandardCharsets.UTF_8);
    }

    private static long octal(byte[] b, int at, int len) {
        long n = 0;
        if ((b[at] & 0x80) != 0) {                          // GNU base-256, for big sizes
            for (int i = 1; i < len; i++) {
                if (n >> 54 != 0) return -1;
                n = n << 8 | (b[at + i] & 0xff);
            }
            return n;
        }
        for (char c : cString(b, at, len).trim().toCharArray()) {
            if (c < '0' || c > '7') return -1;
            n = n * 8 + (c - '0');
        }
        return n;
    }

    private static boolean checksumOk(byte[] h) {
        int sum = 0;
        for (int i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i] & 0xff;
        return sum == octal(h, 148, 8);
    }

    /** The path record of a pax header: "<length> path=<name>\n" (the length counts bytes). */
    private static String paxPath(byte[] d) throws IOException {
        String path = null;
        for (int i = 0; i < d.length; ) {
            int sp = i, len = 0;
            while (sp < d.length && d[sp] >= '0' && d[sp] <= '9' && len < 1 << 24) len = len * 10 + d[sp++] - '0';
            if (len <= sp - i || sp >= d.length || d[sp] != ' ' || i + len > d.length) break;
            String rec = new String(d, sp + 1, i + len - 1 - (sp + 1), StandardCharsets.UTF_8);
            if (rec.startsWith("path=")) path = rec.substring(5);
            i += len;
        }
        return path;
    }

    private static String safePath(String name) throws IOException {
        if (name.isEmpty() || name.indexOf('\0') >= 0) throw new IOException("the package has an entry with no usable name");
        String clean = name.replace('\\', '/');
        if (clean.startsWith("/") || clean.matches("^[a-zA-Z]:.*")) throw new IOException("the package has an absolute path: " + name);
        StringBuilder out = new StringBuilder();
        for (String p : clean.split("/")) {
            if (p.isEmpty() || p.equals(".")) continue;
            if (p.equals("..")) throw new IOException("the package has a path that leaves its folder: " + name);
            out.append(out.length() == 0 ? "" : "/").append(p);
        }
        return out.toString();
    }
}
