package com.landrop.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

public class StorageHelper {
    public static class SaveTarget {
        public final OutputStream out;
        public final String displayName;
        public final Uri uri;
        public final File file;

        public SaveTarget(OutputStream out, String displayName, Uri uri, File file) {
            this.out = out;
            this.displayName = displayName;
            this.uri = uri;
            this.file = file;
        }
    }

    public static String sanitizeFilename(String raw) {
        if (raw == null || raw.isEmpty()) return "untitled_file";
        String norm = raw.replace('\\', '/');
        int slash = norm.lastIndexOf('/');
        String base = slash >= 0 ? norm.substring(slash + 1) : norm;
        base = base.replaceAll("[\\x00-\\x1f<>:\"/\\\\|?*]", "_").replaceAll("^\\.+", "_").trim();
        return base.isEmpty() ? "untitled_file" : base;
    }

    public static String guessMimeType(String filename) {
        if (filename != null) {
            int dot = filename.lastIndexOf('.');
            if (dot > 0 && dot < filename.length() - 1) {
                String ext = filename.substring(dot + 1).toLowerCase(Locale.US);
                if ("apk".equals(ext)) return "application/vnd.android.package-archive";
                if ("md".equals(ext)) return "text/markdown";
                if ("json".equals(ext)) return "application/json";
                if ("webp".equals(ext)) return "image/webp";
                if ("heic".equals(ext) || "heif".equals(ext)) return "image/heic";
                if ("mkv".equals(ext)) return "video/x-matroska";
                String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mime != null && !mime.isEmpty()) return mime;
            }
        }
        return "application/octet-stream";
    }

    private static String pickUniqueName(Set<String> existingLower, String safeName) {
        if (!existingLower.contains(safeName.toLowerCase(Locale.US))) return safeName;
        int dot = safeName.lastIndexOf('.');
        String stem = dot > 0 ? safeName.substring(0, dot) : safeName;
        String ext = dot > 0 ? safeName.substring(dot) : "";
        int i = 1;
        while (true) {
            String candidate = stem + " (" + i + ")" + ext;
            if (!existingLower.contains(candidate.toLowerCase(Locale.US))) return candidate;
            i++;
        }
    }

    private static Set<String> listSafChildNames(ContentResolver cr, Uri treeUri, String parentDocId) {
        Set<String> names = new HashSet<>();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        try (Cursor c = cr.query(childrenUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null) {
                while (c.moveToNext()) {
                    String n = c.getString(0);
                    if (n != null) names.add(n.toLowerCase(Locale.US));
                }
            }
        } catch (Exception ignored) {}
        return names;
    }

    public static SaveTarget openDropTarget(Context ctx, ConfigStore config, String rawName) throws Exception {
        String safeName = sanitizeFilename(rawName);
        String mimeType = guessMimeType(safeName);
        String treeUriStr = config.getDropTreeUri();

        // 1. User-selected SAF Drop Folder (ACTION_OPEN_DOCUMENT_TREE)
        if (treeUriStr != null && !treeUriStr.isEmpty()) {
            try {
                Uri treeUri = Uri.parse(treeUriStr);
                String docId = DocumentsContract.getTreeDocumentId(treeUri);
                Uri parentDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                ContentResolver cr = ctx.getContentResolver();
                Set<String> existing = listSafChildNames(cr, treeUri, docId);
                String uniqueName = pickUniqueName(existing, safeName);
                Uri created = DocumentsContract.createDocument(cr, parentDocUri, mimeType, uniqueName);
                if (created != null) {
                    OutputStream os = cr.openOutputStream(created, "w");
                    if (os != null) {
                        return new SaveTarget(os, uniqueName, created, null);
                    }
                }
            } catch (Exception ignored) {
                // Fall back to Downloads/LanDrop if SAF permission was revoked
            }
        }

        // 2. Default: Downloads/LanDrop via MediaStore (Android 10+)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver cr = ctx.getContentResolver();
            Set<String> existing = new HashSet<>();
            try (Cursor c = cr.query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[]{MediaStore.Downloads.DISPLAY_NAME},
                    MediaStore.Downloads.RELATIVE_PATH + " LIKE ?",
                    new String[]{Environment.DIRECTORY_DOWNLOADS + "/LanDrop%"},
                    null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        String n = c.getString(0);
                        if (n != null) existing.add(n.toLowerCase(Locale.US));
                    }
                }
            } catch (Exception ignored) {}
            String uniqueName = pickUniqueName(existing, safeName);

            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, uniqueName);
            values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LanDrop");
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri != null) {
                OutputStream os = cr.openOutputStream(uri, "w");
                if (os != null) {
                    return new SaveTarget(os, uniqueName, uri, null);
                }
            }
        }

        // 3. Fallback for Android 8-9 or app-external Downloads
        File dir = new File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "LanDrop");
        if (!dir.exists()) dir.mkdirs();
        File dest = getUniqueFile(dir, safeName);
        return new SaveTarget(new FileOutputStream(dest), dest.getName(), null, dest);
    }

    private static File getUniqueFile(File dir, String safeName) {
        int dot = safeName.lastIndexOf('.');
        String stem = dot > 0 ? safeName.substring(0, dot) : safeName;
        String ext = dot > 0 ? safeName.substring(dot) : "";
        File candidate = new File(dir, safeName);
        int i = 1;
        while (candidate.exists()) {
            candidate = new File(dir, stem + " (" + i + ")" + ext);
            i++;
        }
        return candidate;
    }
}
