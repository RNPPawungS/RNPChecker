package com.rnpexpress.checker;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Lets the camera app write the box photo into this app's own storage (files/dim/), without a storage permission and
 * without AndroidX FileProvider: content://com.rnpexpress.checker.photos/<name>.jpg. Only the URI the app hands to the
 * camera (with a one-time write grant) can be opened; the provider is not exported.
 */
public class PhotoProvider extends ContentProvider {
    static final String AUTHORITY = "com.rnpexpress.checker.photos";

    static Uri uri(String name) { return Uri.parse("content://" + AUTHORITY + "/" + name); }

    private File file(Uri u) throws FileNotFoundException {
        String n = u.getLastPathSegment();
        if (n == null || !n.matches("[A-Za-z0-9._-]+\\.jpg")) throw new FileNotFoundException(String.valueOf(u));
        File dir = new File(getContext().getFilesDir(), "dim");
        dir.mkdirs();
        return new File(dir, n);
    }

    @Override public boolean onCreate() { return true; }

    @Override public ParcelFileDescriptor openFile(Uri u, String mode) throws FileNotFoundException {
        return ParcelFileDescriptor.open(file(u), ParcelFileDescriptor.parseMode(mode));
    }

    @Override public String getType(Uri u) { return "image/jpeg"; }

    // some camera apps ask for the name / size first
    @Override public Cursor query(Uri u, String[] projection, String sel, String[] args, String sort) {
        MatrixCursor c = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        try { File f = file(u); c.addRow(new Object[]{f.getName(), f.length()}); } catch (Exception ignored) {}
        return c;
    }

    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
