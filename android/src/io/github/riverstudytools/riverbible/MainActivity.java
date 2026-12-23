package io.github.riverstudytools.riverbible;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.provider.Settings;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Scanner;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * River Bible for Android: the same index.html as the desktop app and website,
 * in a WebView, with everything it asks for answered from inside the app.
 *
 * Pages live on ORIGIN, a domain Google reserves for this use; it is never
 * contacted. shouldInterceptRequest answers /__db and /__fs from Backend, and
 * anything else from assets/www.
 *
 * NETWORK: the page can't go online: every address but ORIGIN gets a 404, and
 * the WebView's own network access is blocked. The app's internet permission
 * is used in one place, ModuleStore, to download an add-on module or check it
 * for updates, and only when the user asks.
 *
 * THE KEY: Android gives window.RiverNative to every frame, including the
 * sandboxed ones add-on modules draw in. So each call to it, /__db or /__fs
 * must carry a random key that only the main page is given.
 */
public class MainActivity extends Activity {
    private static final String TAG = "RiverBible";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + HOST;
    private static final int PICK_FILE = 1, SAVE_FILE = 2, PICK_MODULE = 3;
    private static final String KEY = UUID.randomUUID().toString();
    private static final ExecutorService JOBS = Executors.newCachedThreadPool();

    private static final Map<String, String> TYPES = new HashMap<>();
    static {
        TYPES.put("html", "text/html");
        TYPES.put("js", "text/javascript");
        TYPES.put("json", "application/json");
        TYPES.put("css", "text/css");
        TYPES.put("svg", "image/svg+xml");
        TYPES.put("png", "image/png");
        TYPES.put("ico", "image/x-icon");
        TYPES.put("woff2", "font/woff2");
    }

    private static Backend backend;       // one per process: outlives a recreated activity

    private WebView web;
    private ValueCallback<Uri[]> filePicked;
    private String textToSave;
    private int pickJob;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        startBackend();
        web = new WebView(this);
        setContentView(web, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(getResources().getColor(R.color.window, getTheme()));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);     // settings, open tabs
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setBlockNetworkLoads(true);
        s.setBuiltInZoomControls(true);   // pinch to zoom, without the old on-screen buttons
        s.setDisplayZoomControls(false);

        web.addJavascriptInterface(new Bridge(), "RiverNative");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        // Opened from a River link: the page opens it as a new tab beside the restored ones.
        String link = saved == null ? linkOf(getIntent()) : null;
        web.loadUrl(ORIGIN + "/index.html" + (link == null ? "" : "?link=" + Uri.encode(link)));
    }

    // ---------------- River links (see OPEN IN THE APP in index.html) ----------------

    private static String linkOf(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return null;
        String scheme = String.valueOf(intent.getData().getScheme()).toLowerCase(java.util.Locale.ROOT);
        return scheme.equals("https") || scheme.equals("http") || scheme.equals("river-bible") ? intent.getData().toString() : null;
    }

    /** A link while River is open (launchMode singleTask). */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String link = linkOf(intent);
        if (link != null && web != null) web.evaluateJavascript("window.riverOpenLink&&riverOpenLink(" + Backend.quote(link) + ")", null);
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /** Back closes whatever is open, then retraces the tab's passages, then leaves the app. */
    @Override
    public void onBackPressed() {
        if (web == null) { finish(); return; }
        web.evaluateJavascript("!!(window.riverBack && window.riverBack())", new ValueCallback<String>() {
            @Override public void onReceiveValue(String handled) {
                if (!"true".equals(handled)) moveTaskToBack(true);
            }
        });
    }

    // ---------------- answering the page's requests ----------------

    private void startBackend() {
        if (backend != null) return;
        final AssetManager assets = getApplicationContext().getAssets();
        try {
            // "No backup": Android would otherwise try to upload hundreds of megabytes that can be downloaded again.
            ModuleStore store = new ModuleStore(new File(getNoBackupFilesDir(), "modules"), new ModuleStore.Assets() {
                @Override public InputStream open(String path) throws IOException { return assets.open("www/" + path); }
            });
            backend = new Backend(store) {
                @Override RiverDb openBible() throws IOException {
                    try (AssetFileDescriptor a = assets.openFd("bible.rbz")) {
                        return new RiverDb(a.getParcelFileDescriptor().getFd(), a.getStartOffset(), a.getLength());
                    }
                }
                @Override RiverDb openFile(File f) throws IOException {
                    try (ParcelFileDescriptor p = ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)) {
                        return new RiverDb(p.getFd(), 0, p.getStatSize());
                    }
                }
            };
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static WebResourceResponse respond(int status, String type, InputStream body) {
        boolean text = type.startsWith("text/") || type.equals("application/json");
        return new WebResourceResponse(type, text ? "utf-8" : null, status, status == 200 ? "OK" : "Not Found",
                Collections.singletonMap("Cache-Control", "no-store"), body);
    }

    private static WebResourceResponse notFound() {
        return respond(404, "text/plain", new ByteArrayInputStream(new byte[0]));
    }

    private WebResourceResponse answer(final Uri url, boolean mainFrame) {
        String path = url.getPath();
        if (!HOST.equals(url.getHost()) || path == null) return notFound();
        if (path.equals("/__db") || path.equals("/__fs")) {
            if (!KEY.equals(url.getQueryParameter("k"))) return notFound();
            final boolean db = path.equals("/__db");
            return respond(200, db ? "application/json" : "text/plain", new Backend.Lazy() {
                @Override byte[] make() {
                    return db
                        ? backend.query(Integer.parseInt(arg(url, "h")), Integer.parseInt(arg(url, "m")), arg(url, "s"), arg(url, "p"))
                        : backend.fs(arg(url, "op"), arg(url, "path"), arg(url, "arg"), arg(url, "w")).getBytes(StandardCharsets.UTF_8);
                }
            });
        }
        if (path.equals("/")) path = "/index.html";
        String type = TYPES.get(path.substring(path.lastIndexOf('.') + 1));
        if (type == null || path.contains("..")) return notFound();
        try {
            InputStream body = getAssets().open("www" + path);
            if (mainFrame && path.equals("/index.html")) {
                backend.reset();
                Scanner all = new Scanner(body, "UTF-8").useDelimiter("\\A");
                String html = all.next().replaceFirst("%RIVER_KEY%", KEY);
                all.close();
                body = new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8));
            }
            return respond(200, type, body);
        } catch (IOException e) {
            return notFound();
        }
    }

    private static String arg(Uri url, String name) {
        String v = url.getQueryParameter(name);
        return v == null ? "" : v;
    }

    private final class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            String scheme = request.getUrl().getScheme();
            if (!"https".equals(scheme) && !"http".equals(scheme)) return null;   // blob:, data:
            return answer(request.getUrl(), request.isForMainFrame());
        }

        // Added in API 24, after the SDK this compiles against, so there is no @Override.
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            // A module's frame may show only what the page puts in it (about:srcdoc).
            if (!request.isForMainFrame()) return !"about".equals(url.getScheme());
            if (HOST.equals(url.getHost())) return false;
            openExternal(url.toString());
            return true;
        }

        // The page's process was killed (usually to free memory): start it again. Tabs are restored from storage.
        // Added in API 26, after the SDK this compiles against, so there is no @Override.
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == web) {
                ((ViewGroup) web.getParent()).removeView(web);
                web.destroy();
                web = null;
                recreate();
            }
            return true;
        }
    }

    // ---------------- things a page can't do by itself ----------------

    private void openExternal(String url) {
        String scheme = String.valueOf(Uri.parse(url).getScheme()).toLowerCase(java.util.Locale.ROOT);
        if (!scheme.equals("https") && !scheme.equals("http") && !scheme.equals("mailto")) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException e) {
            toast("No app can open this link");
        }
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }

    private static void check(String key) {
        if (!KEY.equals(key)) throw new SecurityException("not allowed");
    }

    /**
     * window.RiverNative; see www/android-client.js, and THE KEY above: every
     * method must start with check(key). Called on a background thread.
     */
    private final class Bridge {
        @JavascriptInterface
        public String query(String key, int handle, int mode, String sql, String params) {
            check(key);
            return new String(backend.query(handle, mode, sql, params), StandardCharsets.UTF_8);
        }

        @JavascriptInterface
        public String fs(String key, String op, String path, String arg) {
            check(key);
            return backend.fs(op, path, arg, "page");
        }

        /** A module's worker was stopped. */
        @JavascriptInterface
        public void closeOwner(String key, final String owner) {
            check(key);
            JOBS.execute(new Runnable() {
                @Override public void run() { backend.closeOwner(owner); }
            });
        }

        /** Starts a slow step of a module install; the answer goes to window.riverJob(id, state, value). */
        @JavascriptInterface
        public void job(String key, final int id, final String op, final String a, final String b) {
            check(key);
            if (op.equals("pick")) {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (pickJob != 0) jobDone(pickJob, "done", "");
                        pickJob = id;
                        start(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), PICK_MODULE);
                    }
                });
                return;
            }
            JOBS.execute(new Runnable() {
                @Override public void run() {
                    keepScreenOn(1);
                    try {
                        jobDone(id, "done", runJob(id, op, a, b));
                    } catch (IOException | RuntimeException e) {
                        Log.w(TAG, op + " failed", e);
                        jobDone(id, "error", String.valueOf(e.getMessage()));
                    } finally {
                        keepScreenOn(-1);
                    }
                }
            });
        }

        @JavascriptInterface
        public void openExternal(String key, final String url) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() { MainActivity.this.openExternal(url); }
            });
        }

        @JavascriptInterface
        public void copy(String key, final String text) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    ((ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE))
                            .setPrimaryClip(ClipData.newPlainText("River Bible", text));
                }
            });
        }

        @JavascriptInterface
        public void saveText(String key, final String name, final String type, final String text) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    textToSave = text;
                    start(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                            .setType(type).putExtra(Intent.EXTRA_TITLE, name), SAVE_FILE);
                }
            });
        }

        @JavascriptInterface
        public void print(String key, final String title) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() { MainActivity.this.print(title); }
            });
        }

        /** versionName from the build (package.json's version), for Settings > Updates. */
        @JavascriptInterface
        public String appVersion(String key) {
            check(key);
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (PackageManager.NameNotFoundException e) {
                return "0";
            }
        }

        /** Settings > Links: whether Android offers River for links to the website at all. */
        @JavascriptInterface
        public void setOpenLinks(String key, boolean on) {
            check(key);
            ComponentName links = new ComponentName(MainActivity.this, getPackageName() + ".LinkHandler");
            int want = on ? PackageManager.COMPONENT_ENABLED_STATE_DEFAULT : PackageManager.COMPONENT_ENABLED_STATE_DISABLED;
            if (getPackageManager().getComponentEnabledSetting(links) != want)
                getPackageManager().setComponentEnabledSetting(links, want, PackageManager.DONT_KILL_APP);
        }

        /** Android's own page for which links River opens ("Open by default", Android 12 and later). */
        @JavascriptInterface
        public void openLinkSettings(String key) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Uri me = Uri.parse("package:" + getPackageName());
                    try {
                        startActivity(new Intent("android.settings.APP_OPEN_BY_DEFAULT_SETTINGS", me));
                    } catch (ActivityNotFoundException e) {
                        try {
                            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, me));
                        } catch (ActivityNotFoundException e2) {
                            toast("Open Android Settings > Apps > River Bible");
                        }
                    }
                }
            });
        }

        /** Colors the system bars to match the page. */
        @JavascriptInterface
        public void setBars(String key, final String top, final String bottom, final boolean dark) {
            check(key);
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Window w = getWindow();
                    try {
                        w.setStatusBarColor(Color.parseColor(top));
                        w.setNavigationBarColor(Color.parseColor(bottom));
                        if (web != null) web.setBackgroundColor(Color.parseColor(bottom));
                    } catch (IllegalArgumentException e) {
                        return;
                    }
                    int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | 0x10;   // LIGHT_NAVIGATION_BAR, API 26
                    View v = w.getDecorView();
                    int flags = v.getSystemUiVisibility();
                    v.setSystemUiVisibility(dark ? flags & ~light : flags | light);
                }
            });
        }
    }

    private String runJob(final int id, String op, String a, String b) throws IOException {
        ModuleStore store = backend.store;
        switch (op) {
            case "fetch": return store.fetchText(a);
            case "sha256": return store.sha256(a);
            case "extract": store.extract(a, b); return "";
            case "download": return store.download(a, b, new ModuleStore.Progress() {
                @Override public void report(long bytes, long total) { jobDone(id, "progress", bytes + " " + total); }
            });
            default: throw new IOException("unknown job");
        }
    }

    private void jobDone(final int id, final String state, final String value) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (web != null) web.evaluateJavascript("window.riverJob&&riverJob(" + id + "," + Backend.quote(state) + "," + Backend.quote(value) + ")", null);
            }
        });
    }

    private int working;

    /** Android pauses an app whose screen goes off, which would stall a long download. */
    private void keepScreenOn(final int change) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                working += change;
                if (working > 0) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }

    /** A module package chosen in Android's file picker: copied in, then named to the page. */
    private void modulePicked(final Uri uri) {
        final int id = pickJob;
        pickJob = 0;
        if (id == 0) return;                 // Android restarted River while the picker was open
        if (uri == null) { jobDone(id, "done", ""); return; }
        JOBS.execute(new Runnable() {
            @Override public void run() {
                String name = "module.tar.gz";
                try (Cursor c = getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                    if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0);
                } catch (RuntimeException e) { /* the name is only shown to the user */ }
                name = name.replaceAll("[^\\p{L}\\p{N}._ -]", "_").replaceAll("^\\.+", "");
                String to = "/modules/.picked-" + id + "/" + (name.isEmpty() ? "module.tar.gz" : name);
                try (InputStream in = getContentResolver().openInputStream(uri)) {
                    backend.store.copyIn(in, to);
                    jobDone(id, "done", to);
                } catch (IOException | RuntimeException e) {
                    Log.w(TAG, "could not read the package", e);
                    jobDone(id, "error", "could not read that file: " + e.getMessage());
                }
            }
        });
    }

    private void print(String title) {
        if (web == null) return;
        final PrintDocumentAdapter page = web.createPrintDocumentAdapter(title);
        ((PrintManager) getSystemService(Context.PRINT_SERVICE)).print(title, new PrintDocumentAdapter() {
            @Override public void onStart() { page.onStart(); }
            @Override public void onLayout(PrintAttributes before, PrintAttributes now, CancellationSignal cancel, LayoutResultCallback cb, Bundle extras) {
                page.onLayout(before, now, cancel, cb, extras);
            }
            @Override public void onWrite(PageRange[] pages, ParcelFileDescriptor out, CancellationSignal cancel, WriteResultCallback cb) {
                page.onWrite(pages, out, cancel, cb);
            }
            // The page keeps its print-only layout until this event.
            @Override public void onFinish() {
                page.onFinish();
                if (web != null) web.evaluateJavascript("window.dispatchEvent(new Event('afterprint'))", null);
            }
        }, null);
    }

    // ---------------- file dialogs (Settings: Import / Export) ----------------

    private final class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (filePicked != null) filePicked.onReceiveValue(null);
            filePicked = callback;
            // Not limited to application/json: many file managers don't recognize that type.
            start(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), PICK_FILE);
            return true;
        }
    }

    private void start(Intent intent, int code) {
        try {
            startActivityForResult(intent, code);
        } catch (ActivityNotFoundException e) {
            toast("No file manager is available");
            onActivityResult(code, RESULT_CANCELED, null);
        }
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        Uri uri = result == RESULT_OK && data != null ? data.getData() : null;
        if (code == PICK_FILE && filePicked != null) {
            filePicked.onReceiveValue(uri == null ? null : new Uri[] { uri });
            filePicked = null;
        } else if (code == PICK_MODULE) {
            modulePicked(uri);
        } else if (code == SAVE_FILE) {
            String text = textToSave;
            textToSave = null;
            if (uri == null || text == null) return;
            try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
                toast("Saved");
            } catch (IOException | RuntimeException e) {
                Log.e(TAG, "save failed", e);
                toast("Could not save the file");
            }
        }
    }
}
