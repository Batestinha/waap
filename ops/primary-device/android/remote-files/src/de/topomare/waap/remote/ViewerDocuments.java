package de.topomare.waap.remote;

import android.database.Cursor;
import android.database.MatrixCursor;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract.Document;
import android.provider.DocumentsContract.Root;
import android.provider.DocumentsProvider;
import java.io.File;
import java.io.FileNotFoundException;

public final class ViewerDocuments extends DocumentsProvider {
    private static final String[] ROOT_COLUMNS = { Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_FLAGS };
    private static final String[] FILE_COLUMNS = { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_FLAGS };
    private ViewerFiles files;

    @Override public boolean onCreate() {
        files = new ViewerFiles(getContext());
        return true;
    }

    @Override public Cursor queryRoots(String[] projection) {
        MatrixCursor results = new MatrixCursor(projection == null ? ROOT_COLUMNS : projection);
        if (files.currentDirectory() != null) {
            results.newRow().add(Root.COLUMN_ROOT_ID, "viewer").add(Root.COLUMN_DOCUMENT_ID, "viewer")
                .add(Root.COLUMN_TITLE, "WhatsApp Remote").add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY);
        }
        return results;
    }

    @Override public Cursor queryDocument(String id, String[] projection) throws FileNotFoundException {
        MatrixCursor result = new MatrixCursor(projection == null ? FILE_COLUMNS : projection);
        if ("viewer".equals(id)) {
            result.newRow().add(Document.COLUMN_DOCUMENT_ID, id).add(Document.COLUMN_DISPLAY_NAME, "WhatsApp Remote")
                .add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR).add(Document.COLUMN_FLAGS, 0);
        } else {
            addFile(result, id, resolve(id));
        }
        return result;
    }

    @Override public Cursor queryChildDocuments(String id, String[] projection, String sortOrder) throws FileNotFoundException {
        if (!"viewer".equals(id)) throw new FileNotFoundException();
        MatrixCursor results = new MatrixCursor(projection == null ? FILE_COLUMNS : projection);
        File root = files.currentDirectory();
        if (root == null) return results;
        for (File batch : ViewerFiles.entries(new File(root, "incoming"))) {
            if (!ViewerFiles.uuid(batch.getName()) || !new File(batch, ".ready").isFile()) continue;
            for (File folder : ViewerFiles.entries(batch)) {
                if (!ViewerFiles.uuid(folder.getName())) continue;
                for (File file : ViewerFiles.entries(folder)) if (file.isFile()) {
                    addFile(results, root.getName() + "/" + batch.getName() + "/" + folder.getName() + "/" + file.getName(), file);
                }
            }
        }
        return results;
    }

    private void addFile(MatrixCursor cursor, String id, File file) {
        cursor.newRow().add(Document.COLUMN_DOCUMENT_ID, id).add(Document.COLUMN_DISPLAY_NAME, file.getName())
            .add(Document.COLUMN_MIME_TYPE, ViewerFiles.mime(file.getName())).add(Document.COLUMN_SIZE, file.length())
            .add(Document.COLUMN_FLAGS, 0);
    }

    private File resolve(String id) throws FileNotFoundException {
        String[] parts = id.split("/", -1);
        File root = files.currentDirectory();
        if (root == null || parts.length != 4 || !root.getName().equals(parts[0]) || !ViewerFiles.uuid(parts[1])
            || !ViewerFiles.uuid(parts[2]) || !ViewerFiles.safeName(parts[3])) throw new FileNotFoundException();
        File batch = new File(new File(root, "incoming"), parts[1]);
        File file = new File(new File(batch, parts[2]), parts[3]);
        if (!new File(batch, ".ready").isFile() || !file.isFile()) throw new FileNotFoundException();
        return file;
    }

    @Override public ParcelFileDescriptor openDocument(String id, String mode, CancellationSignal cancellation) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(resolve(id), ParcelFileDescriptor.MODE_READ_ONLY);
    }
}
