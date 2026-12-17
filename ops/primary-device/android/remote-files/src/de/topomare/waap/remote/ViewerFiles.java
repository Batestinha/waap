package de.topomare.waap.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.IOException;
import java.util.Locale;

final class ViewerFiles {
    static final long FILE_LIMIT = 100L * 1024 * 1024;
    static final long TOTAL_LIMIT = 200L * 1024 * 1024;
    static final int FILE_COUNT = 10;
    private static final long LEASE_MS = 180_000;
    private static final Handler HANDLER = new Handler(Looper.getMainLooper());
    private static Runnable expiry;
    private final Context context;

    ViewerFiles(Context context) {
        this.context = context.getApplicationContext();
    }

    private SharedPreferences state() {
        return context.getSharedPreferences("viewer-files", Context.MODE_PRIVATE);
    }

    private File activeLocked() {
        SharedPreferences state = state();
        String id = state.getString("id", "");
        long left = state.getLong("expires", 0) - System.currentTimeMillis();
        if (!uuid(id) || left <= 0 || left > LEASE_MS) {
            clearLocked();
            return null;
        }
        return new File(root(), id);
    }

    private File root() {
        return new File(context.getFilesDir(), "viewer-files");
    }

    File require(String token) throws IOException {
        synchronized (ViewerFiles.class) {
            File directory = activeLocked();
            if (directory == null || !directory.getName().equals(token)) {
                throw new IOException("Viewer file session expired");
            }
            return directory;
        }
    }

    String activeApp() {
        return state().getString("whatsapp", "");
    }

    void open(String token, String app) throws IOException {
        if (!"com.whatsapp".equals(app) && !"com.whatsapp.w4b".equals(app)) throw new IOException("Invalid WhatsApp app");
        if (!uuid(token)) throw new IOException("Invalid viewer session");
        synchronized (ViewerFiles.class) {
            File directory = activeLocked();
            if (directory == null || !directory.getName().equals(token)) {
                clearLocked();
                directory = new File(root(), token);
                if (!new File(directory, "incoming").mkdirs() || !new File(directory, "outgoing").mkdirs()) {
                    clearLocked();
                    throw new IOException("Viewer file storage unavailable");
                }
            }
            if (!state().edit().putString("id", token).putString("whatsapp", app).putLong("expires", System.currentTimeMillis() + LEASE_MS).commit()) {
                clearLocked();
                throw new IOException("Viewer file session could not be saved");
            }
            if (expiry != null) HANDLER.removeCallbacks(expiry);
            expiry = () -> {
                synchronized (ViewerFiles.class) {
                    activeLocked();
                }
            };
            HANDLER.postDelayed(expiry, LEASE_MS + 100);
        }
    }

    void end(String token) {
        synchronized (ViewerFiles.class) {
            if (token.equals(state().getString("id", ""))) clearLocked();
        }
    }

    File currentDirectory() {
        synchronized (ViewerFiles.class) {
            return activeLocked();
        }
    }

    private void clearLocked() {
        if (expiry != null) HANDLER.removeCallbacks(expiry);
        expiry = null;
        if (state().contains("id")) state().edit().clear().commit();
        ViewerLinks.clear();
        delete(root());
    }

    static boolean uuid(String value) {
        return value != null && value.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}");
    }

    static boolean safeName(String name) {
        return name != null && !name.trim().isEmpty() && name.length() <= 150 && !name.equals(".") && !name.equals("..") &&
            !name.matches("(?s).*[\\\\/\\p{Cntrl}].*");
    }

    static File[] entries(File dir) {
        File[] children = dir.listFiles();
        return children == null ? new File[0] : children;
    }

    static void delete(File file) {
        if (file.isDirectory()) for (File child : entries(file)) delete(child);
        file.delete();
    }

    static String mime(String name) {
        int dot = name.lastIndexOf('.');
        String mime = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(
            name.substring(dot + 1).toLowerCase(Locale.ROOT));
        return mime == null ? "application/octet-stream" : mime;
    }
}
