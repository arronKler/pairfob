package com.pairfob.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebView;
import androidx.core.content.FileProvider;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Chunked P2P file-save bridge for the bundled app's main frame (`window.PairfobDownload`).
 * API 29+ writes straight to MediaStore.Downloads with IS_PENDING isolation;
 * older APIs (or environments where MediaStore insert fails) stage to app cache
 * and launch a FileProvider share chooser on close.
 */
final class DownloadBridge {
    private static final String LOG_TAG = "PairfobDownload";
    private static final int MAX_MESSAGE_BYTES = 256 * 1024;
    private static final long MAX_FILE_BYTES = 1_073_741_824L;
    private static final int MAX_ACTIVE = 4;
    private static final String MIME_RE = "^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}$";

    private final Activity activity;
    private final WebView view;
    private final boolean debug;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, ActiveDownload> active = new ConcurrentHashMap<>();

    DownloadBridge(Activity activity, WebView view) {
        this.activity = activity;
        this.view = view;
        this.debug = (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    void install() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        Set<String> origins = new HashSet<>();
        origins.add("https://localhost");
        if (debug) origins.add("http://localhost");
        WebViewCompat.addWebMessageListener(view, "PairfobDownload", origins,
            (webView, message, sourceOrigin, isMainFrame, reply) -> {
                if (!isMainFrame || !origins.contains(sourceOrigin.toString())) return;
                String id = "";
                try {
                    String data = message.getData();
                    if (data == null || data.length() > MAX_MESSAGE_BYTES) return;
                    JSONObject request = new JSONObject(data);
                    id = request.getString("id");
                    if (!id.matches("[0-9]{1,16}")) return;
                    final String reqId = id;
                    final String method = request.getString("method");
                    io.execute(() -> handleOnWorker(reply, reqId, method, request));
                } catch (Exception error) {
                    android.util.Log.w(LOG_TAG, "Download request rejected: " + error.getClass().getSimpleName());
                    respond(reply, id, false, "native download failed");
                }
            });
    }

    private void handleOnWorker(JavaScriptReplyProxy reply, String id, String method, JSONObject request) {
        try {
            switch (method) {
                case "open":
                    open(request, reply, id);
                    break;
                case "write":
                    write(request, reply, id);
                    break;
                case "close":
                    close(request, reply, id);
                    break;
                case "abort":
                    abort(request, reply, id);
                    break;
                default:
                    respond(reply, id, false, "unknown method");
                    break;
            }
        } catch (Exception error) {
            android.util.Log.w(LOG_TAG, "Download op failed: " + error.getClass().getSimpleName());
            respond(reply, id, false, "native download failed");
        }
    }

    private void open(JSONObject request, JavaScriptReplyProxy reply, String id) throws Exception {
        if (active.size() >= MAX_ACTIVE) {
            respond(reply, id, false, "too many active downloads");
            return;
        }
        String safeName = sanitizeName(request.optString("name", "download"));
        String rawMime = request.optString("mime", "application/octet-stream");
        String safeMime = rawMime.matches(MIME_RE) ? rawMime : "application/octet-stream";
        long size = request.getLong("size");
        if (size < 0 || size > MAX_FILE_BYTES) {
            respond(reply, id, false, "invalid download size");
            return;
        }

        String downloadId = UUID.randomUUID().toString();
        ActiveDownload entry = null;
        if (Build.VERSION.SDK_INT >= 29) {
            entry = openMediaStore(downloadId, safeName, safeMime, size);
        }
        if (entry == null) {
            entry = openCacheFile(downloadId, safeName, safeMime, size);
        }
        active.put(downloadId, entry);
        respond(reply, id, true, new JSONObject().put("downloadId", downloadId));
    }

    private ActiveDownload openMediaStore(String downloadId, String name, String mime, long size) {
        if (Build.VERSION.SDK_INT < 29) return null;
        ContentResolver resolver = activity.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, mime);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri uri = null;
        try {
            uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return null;
            OutputStream stream = resolver.openOutputStream(uri);
            if (stream == null) {
                resolver.delete(uri, null, null);
                return null;
            }
            return new ActiveDownload(downloadId, name, mime, size, stream, uri, null);
        } catch (Exception error) {
            if (uri != null) {
                try { resolver.delete(uri, null, null); } catch (Exception ignored) {}
            }
            return null;
        }
    }

    private ActiveDownload openCacheFile(String downloadId, String name, String mime, long size) throws Exception {
        File dir = new File(new File(activity.getCacheDir(), "downloads"), downloadId);
        if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("mkdirs failed");
        File file = new File(dir, name);
        return new ActiveDownload(downloadId, name, mime, size, new FileOutputStream(file), null, file);
    }

    private void write(JSONObject request, JavaScriptReplyProxy reply, String id) throws Exception {
        String downloadId = request.getString("downloadId");
        ActiveDownload entry = active.get(downloadId);
        if (entry == null) {
            respond(reply, id, false, "unknown download");
            return;
        }
        String b64 = request.optString("data_b64", "");
        byte[] bytes = b64.isEmpty() ? new byte[0] : Base64.decode(b64, Base64.DEFAULT);
        if (entry.written + bytes.length > entry.expectedSize) {
            cleanupEntry(entry);
            active.remove(downloadId);
            respond(reply, id, false, "download size mismatch");
            return;
        }
        if (bytes.length > 0) {
            entry.stream.write(bytes);
            entry.written += bytes.length;
        }
        respond(reply, id, true, new JSONObject().put("written", entry.written));
    }

    private void close(JSONObject request, JavaScriptReplyProxy reply, String id) throws Exception {
        String downloadId = request.getString("downloadId");
        ActiveDownload entry = active.remove(downloadId);
        if (entry == null) {
            respond(reply, id, false, "unknown download");
            return;
        }
        if (entry.written != entry.expectedSize) {
            cleanupEntry(entry);
            respond(reply, id, false, "download size mismatch");
            return;
        }
        entry.stream.flush();
        entry.stream.close();
        if (entry.mediaUri != null && Build.VERSION.SDK_INT >= 29) {
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            activity.getContentResolver().update(entry.mediaUri, done, null, null);
        } else if (entry.cacheFile != null) {
            Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", entry.cacheFile);
            Intent send = new Intent(Intent.ACTION_SEND)
                .setType(entry.mime)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, entry.name);
            activity.runOnUiThread(() -> activity.startActivity(chooser));
        }
        respond(reply, id, true, new JSONObject().put("saved", true));
    }

    private void abort(JSONObject request, JavaScriptReplyProxy reply, String id) throws Exception {
        String downloadId = request.getString("downloadId");
        ActiveDownload entry = active.remove(downloadId);
        if (entry != null) cleanupEntry(entry);
        respond(reply, id, true, new JSONObject().put("aborted", true));
    }

    private void cleanupEntry(ActiveDownload entry) {
        try { entry.stream.close(); } catch (Exception ignored) {}
        if (entry.mediaUri != null) {
            try { activity.getContentResolver().delete(entry.mediaUri, null, null); } catch (Exception ignored) {}
        }
        if (entry.cacheFile != null) {
            File parent = entry.cacheFile.getParentFile();
            entry.cacheFile.delete();
            if (parent != null) parent.delete();
        }
    }

    private static String sanitizeName(String raw) {
        String base = raw.replace('\\', '/');
        int slash = base.lastIndexOf('/');
        if (slash >= 0) base = base.substring(slash + 1);
        base = base.replaceAll("[\\u0000-\\u001f\\u007f\"\\\\;]", "_").trim();
        if (base.isEmpty() || ".".equals(base) || "..".equals(base)) return "download";
        return base.length() > 180 ? base.substring(0, 180) : base;
    }

    private void respond(JavaScriptReplyProxy reply, String id, boolean ok, Object value) {
        view.post(() -> {
            try {
                JSONObject message = new JSONObject().put("id", id).put("ok", ok);
                if (ok) message.put("value", value);
                else message.put("error", value);
                reply.postMessage(message.toString());
            } catch (Exception ignored) {}
        });
    }

    private static final class ActiveDownload {
        final String id;
        final String name;
        final String mime;
        final long expectedSize;
        final OutputStream stream;
        final Uri mediaUri;
        final File cacheFile;
        long written = 0;

        ActiveDownload(String id, String name, String mime, long expectedSize, OutputStream stream, Uri mediaUri, File cacheFile) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.expectedSize = expectedSize;
            this.stream = stream;
            this.mediaUri = mediaUri;
            this.cacheFile = cacheFile;
        }
    }
}
