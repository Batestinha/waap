package de.topomare.waap.remote;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.UUID;

public final class SaveToViewer extends Activity {
    private static final java.util.concurrent.atomic.AtomicBoolean BUSY = new java.util.concurrent.atomic.AtomicBoolean();
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Intent intent = getIntent();
        Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
        File session = new ViewerFiles(this).currentDirectory();
        if (session == null || !Intent.ACTION_SEND.equals(intent.getAction()) || !fromWhatsApp(uri)) {
            result("Open WhatsApp Remote and take control to transfer a WhatsApp file.");
            return;
        }
        if (!BUSY.compareAndSet(false, true)) {
            result("Wait for the current transfer to finish.");
            return;
        }
        new Thread(() -> {
            try {
                save(session, uri, intent.getType());
                runOnUiThread(() -> result("File ready in WhatsApp Remote"));
            } catch (IOException | RuntimeException error) {
                runOnUiThread(() -> result("Could not transfer the file to WhatsApp Remote"));
            } finally { BUSY.set(false); }
        }, "waap-file-export").start();
    }

    private boolean fromWhatsApp(Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null) return false;
        ProviderInfo owner = getPackageManager().resolveContentProvider(uri.getAuthority(), 0);
        return owner != null && owner.packageName.equals(new ViewerFiles(this).activeApp());
    }

    private void save(File session, Uri uri, String mime) throws IOException {
        String name = "WhatsApp file";
        try (Cursor metadata = getContentResolver().query(uri, new String[]{ OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (metadata != null && metadata.moveToFirst() && ViewerFiles.safeName(metadata.getString(0))) name = metadata.getString(0);
        }
        if (mime != null && mime.matches("image/(png|jpeg|webp|gif)") && !name.matches("(?i).*\\.(png|jpe?g|webp|gif)$")) {
            String extension = "." + mime.substring("image/".length());
            name = name.substring(0, Math.min(name.length(), 150 - extension.length())) + extension;
        }
        File pending = File.createTempFile("outgoing-", ".partial", session);
        try {
            try (InputStream input = getContentResolver().openInputStream(uri); FileOutputStream output = new FileOutputStream(pending)) {
                if (input == null) throw new IOException("File unavailable");
                byte[] buffer = new byte[65536];
                long total = 0;
                for (int count; (count = input.read(buffer)) != -1;) {
                    total += count;
                    if (total > ViewerFiles.FILE_LIMIT) throw new IOException("File limit exceeded");
                    output.write(buffer, 0, count);
                }
            }
            synchronized (ViewerFiles.class) {
                new ViewerFiles(this).require(session.getName());
                File outgoing = new File(session, "outgoing");
                File[] items = ViewerFiles.entries(outgoing);
                long total = pending.length();
                for (File item : items) for (File file : ViewerFiles.entries(item)) total += file.length();
                if (items.length >= ViewerFiles.FILE_COUNT || total > ViewerFiles.TOTAL_LIMIT) throw new IOException("Transfer storage full");
                File directory = new File(outgoing, UUID.randomUUID().toString());
                if (!directory.mkdir() || !pending.renameTo(new File(directory, name))) {
                    ViewerFiles.delete(directory);
                    throw new IOException("File could not be published");
                }
            }
        } finally {
            pending.delete();
        }
    }

    private void result(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
        finish();
    }
}
