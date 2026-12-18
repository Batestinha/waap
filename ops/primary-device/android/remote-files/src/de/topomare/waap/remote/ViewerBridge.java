package de.topomare.waap.remote;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

public final class ViewerBridge extends ContentProvider {
    private ViewerFiles files;

    @Override public boolean onCreate() {
        files = new ViewerFiles(getContext());
        files.currentDirectory();
        return true;
    }

    private void requireShell() {
        if (Binder.getCallingUid() != 2000) throw new SecurityException("The viewer bridge requires Android shell");
    }

    @Override public Bundle call(String method, String token, Bundle extras) {
        requireShell();
        Bundle result = new Bundle();
        if ("status".equals(method)) {
            result.putInt("version", 1);
            return result;
        }
        try {
            if ("open".equals(method)) files.open(token, extras == null ? "" : extras.getString("app"));
            else if ("end".equals(method)) files.end(token);
            else if ("discard".equals(method)) {
                String id = extras == null ? null : extras.getString("id");
                if (!ViewerFiles.uuid(id)) throw new IllegalArgumentException("Invalid Android transfer");
                ViewerFiles.delete(new File(new File(files.require(token), "incoming"), id));
            } else if ("publish".equals(method)) {
                String id = extras == null ? null : extras.getString("id");
                if (!ViewerFiles.uuid(id)) throw new IllegalArgumentException("Invalid Android transfer");
                File batch = new File(new File(files.require(token), "incoming"), id);
                if (!batch.isDirectory() || !new File(batch, ".ready").createNewFile()) {
                    throw new IOException("Android transfer unavailable");
                }
                getContext().getContentResolver().notifyChange(
                    DocumentsContract.buildChildDocumentsUri("de.topomare.waap.remote.documents", "viewer"), null);
            } else {
                throw new IllegalArgumentException("Unknown viewer operation");
            }
        } catch (IOException error) {
            throw new IllegalStateException("Android viewer file operation failed", error);
        }
        result.putBoolean("accepted", true);
        return result;
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        requireShell();
        List<String> path = uri.getPathSegments();
        try {
            if (path.size() < 2) throw new IOException("Invalid viewer file");
            File root = files.require(path.get(0));
            String action = path.get(1);
            if ("links".equals(action) && "r".equals(mode) && path.size() == 2) {
                return openPipeHelper(uri, "application/x-ndjson", null, root.getName(), ViewerLinks.stream(files));
            }
            if ("list".equals(action) && "r".equals(mode) && path.size() == 2) {
                JSONArray list = new JSONArray();
                File[] outgoing = ViewerFiles.entries(new File(root, "outgoing"));
                Arrays.sort(outgoing, Comparator.comparingLong(File::lastModified).reversed().thenComparing(File::getName));
                for (File item : outgoing) {
                    if (!ViewerFiles.uuid(item.getName())) continue;
                    for (File file : ViewerFiles.entries(item)) if (file.isFile()) {
                        list.put(new JSONObject().put("id", item.getName()).put("name", file.getName()));
                        break;
                    }
                }
                return openPipeHelper(uri, "application/json", null, list.toString(), (output, ignoredUri, mime, options, value) -> {
                    try (ParcelFileDescriptor.AutoCloseOutputStream stream = new ParcelFileDescriptor.AutoCloseOutputStream(output)) {
                        stream.write(value.getBytes(StandardCharsets.UTF_8));
                    } catch (IOException ignored) {
                        // The requester closed the pipe.
                    }
                });
            }
            if (path.size() < 3 || !ViewerFiles.uuid(path.get(2))) throw new IOException("Invalid viewer file");
            if ("from-android".equals(action) && "r".equals(mode) && path.size() == 3) {
                File[] matches = ViewerFiles.entries(new File(new File(root, "outgoing"), path.get(2)));
                if (matches.length == 1 && matches[0].isFile()) {
                    return ParcelFileDescriptor.open(matches[0], ParcelFileDescriptor.MODE_READ_ONLY);
                }
            }
            if ("to-android".equals(action) && "w".equals(mode) && path.size() == 5 &&
                ViewerFiles.uuid(path.get(3)) && ViewerFiles.safeName(path.get(4)) && !path.get(4).equals(".ready")) {
                File batch = new File(new File(root, "incoming"), path.get(2));
                File directory = new File(batch, path.get(3));
                if (new File(batch, ".ready").exists() || !directory.mkdirs()) throw new IOException("Viewer file already exists");
                return ParcelFileDescriptor.open(new File(directory, path.get(4)),
                    ParcelFileDescriptor.MODE_WRITE_ONLY | ParcelFileDescriptor.MODE_CREATE);
            }
        } catch (Exception error) {
            throw new FileNotFoundException("Viewer file unavailable");
        }
        throw new FileNotFoundException("Viewer file unavailable");
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) { return null; }
    @Override public String getType(Uri uri) { return "application/octet-stream"; }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
}
