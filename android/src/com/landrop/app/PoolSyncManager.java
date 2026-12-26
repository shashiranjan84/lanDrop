package com.landrop.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;

public class PoolSyncManager {
    public interface Listener {
        void onPoolUpdated(List<PoolEntry> activeFiles, long totalBytes, String statusText);
    }

    public static class PoolEntry {
        public String relPath;
        public String sha256;
        public long size;
        public long mtimeMs;
        public long updatedAt;
        public String originDeviceId;
        public String originName;
        public boolean deleted;
        public boolean permanentDelete;
        public long deletedAt;
    }

    public static class StreamTarget {
        public final InputStream in;
        public final long size;
        public final String sha256;

        public StreamTarget(InputStream in, long size, String sha256) {
            this.in = in;
            this.size = size;
            this.sha256 = sha256;
        }
    }

    private static final Set<String> IGNORED = new HashSet<>(Arrays.asList(
            ".DS_Store", "Thumbs.db", "desktop.ini", ".pool-trash", ".git", ".svn"
    ));

    private final Context ctx;
    private final ConfigStore config;
    private final DiscoveryManager discovery;
    private final Listener listener;
    private final File stateFile;
    private final Map<String, PoolEntry> entries = new ConcurrentHashMap<>();
    private final AtomicBoolean syncing = new AtomicBoolean(false);
    private ScheduledExecutorService scheduler;
    private volatile String lastStatus = "Idle";

    public PoolSyncManager(Context ctx, ConfigStore config, DiscoveryManager discovery, Listener listener) {
        this.ctx = ctx.getApplicationContext();
        this.config = config;
        this.discovery = discovery;
        this.listener = listener;
        this.stateFile = new File(this.ctx.getFilesDir(), "pool-state.json");
        loadState();
    }

    public void start() {
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleAtFixedRate(() -> {
            if (config.isPoolSyncEnabled()) {
                syncNow();
            }
        }, 3, 10, TimeUnit.SECONDS);
    }

    public void stop() {
        if (scheduler != null) scheduler.shutdownNow();
    }

    private File getDefaultPoolDir() {
        File dir = new File(ctx.getExternalFilesDir(null), "lanDrop-Pool");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private boolean useSaf() {
        String uri = config.getPoolTreeUri();
        return uri != null && !uri.isEmpty();
    }

    public static boolean isIgnoredSegment(String name) {
        if (name == null || name.isEmpty()) return true;
        if (IGNORED.contains(name)) return true;
        if (name.startsWith(".landrop-tmp-")) return true;
        return name.endsWith(".tmp") || name.endsWith(".part") || name.endsWith(".crdownload");
    }

    public static String normalizeRelPath(String raw) {
        if (raw == null) return null;
        String norm = raw.replace('\\', '/');
        while (norm.startsWith("/")) norm = norm.substring(1);
        String[] parts = norm.split("/");
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p.isEmpty()) continue;
            if (".".equals(p) || "..".equals(p) || isIgnoredSegment(p)) return null;
            if (sb.length() > 0) sb.append('/');
            sb.append(p);
        }
        return sb.length() == 0 ? null : sb.toString();
    }

    public synchronized void scanLocal() {
        Set<String> seen = new HashSet<>();
        boolean changed = false;
        try {
            if (useSaf()) {
                Uri treeUri = Uri.parse(config.getPoolTreeUri());
                String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
                changed |= scanSafDir(treeUri, rootDocId, "", seen);
            } else {
                changed |= scanLocalFileDir(getDefaultPoolDir(), "", seen);
            }
        } catch (Exception ignored) {}

        long now = System.currentTimeMillis();
        for (PoolEntry e : entries.values()) {
            if (!e.deleted && !seen.contains(e.relPath)) {
                e.deleted = true;
                e.deletedAt = now;
                e.updatedAt = now;
                e.originDeviceId = config.getDeviceId();
                e.originName = config.getDeviceName();
                changed = true;
            }
        }
        if (changed) saveState();
        emitStatus();
    }

    private boolean scanLocalFileDir(File dir, String prefix, Set<String> seen) throws Exception {
        boolean changed = false;
        File[] list = dir.listFiles();
        if (list == null) return false;
        for (File f : list) {
            if (isIgnoredSegment(f.getName())) continue;
            String rel = prefix.isEmpty() ? f.getName() : (prefix + "/" + f.getName());
            if (f.isDirectory()) {
                changed |= scanLocalFileDir(f, rel, seen);
            } else if (f.isFile()) {
                seen.add(rel);
                long size = f.length();
                long mtime = f.lastModified();
                PoolEntry existing = entries.get(rel);
                if (existing != null && !existing.deleted && existing.size == size && Math.abs(existing.mtimeMs - mtime) < 1000) {
                    continue;
                }
                String hash = sha256Stream(new FileInputStream(f));
                if (existing != null && !existing.deleted && hash.equals(existing.sha256)) {
                    existing.size = size;
                    existing.mtimeMs = mtime;
                    continue;
                }
                PoolEntry ne = new PoolEntry();
                ne.relPath = rel;
                ne.sha256 = hash;
                ne.size = size;
                ne.mtimeMs = mtime;
                ne.updatedAt = System.currentTimeMillis();
                ne.originDeviceId = config.getDeviceId();
                ne.originName = config.getDeviceName();
                ne.deleted = false;
                ne.deletedAt = 0;
                entries.put(rel, ne);
                changed = true;
            }
        }
        return changed;
    }

    private boolean scanSafDir(Uri treeUri, String parentDocId, String prefix, Set<String> seen) throws Exception {
        boolean changed = false;
        ContentResolver cr = ctx.getContentResolver();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        try (Cursor c = cr.query(childrenUri, cols, null, null, null)) {
            if (c == null) return false;
            while (c.moveToNext()) {
                String docId = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                long size = c.getLong(3);
                long mtime = c.getLong(4);
                if (isIgnoredSegment(name)) continue;
                String rel = prefix.isEmpty() ? name : (prefix + "/" + name);
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    changed |= scanSafDir(treeUri, docId, rel, seen);
                } else {
                    seen.add(rel);
                    PoolEntry existing = entries.get(rel);
                    if (existing != null && !existing.deleted && existing.size == size && Math.abs(existing.mtimeMs - mtime) < 1000) {
                        continue;
                    }
                    Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    try (InputStream is = cr.openInputStream(docUri)) {
                        if (is == null) continue;
                        String hash = sha256Stream(is);
                        if (existing != null && !existing.deleted && hash.equals(existing.sha256)) {
                            existing.size = size;
                            existing.mtimeMs = mtime;
                            continue;
                        }
                        PoolEntry ne = new PoolEntry();
                        ne.relPath = rel;
                        ne.sha256 = hash;
                        ne.size = size;
                        ne.mtimeMs = mtime;
                        ne.updatedAt = System.currentTimeMillis();
                        ne.originDeviceId = config.getDeviceId();
                        ne.originName = config.getDeviceName();
                        ne.deleted = false;
                        ne.deletedAt = 0;
                        entries.put(rel, ne);
                        changed = true;
                    }
                }
            }
        }
        return changed;
    }

    public JSONObject buildManifestJson() throws Exception {
        JSONObject root = new JSONObject();
        root.put("enabled", config.isPoolSyncEnabled());
        root.put("deviceId", config.getDeviceId());
        root.put("deviceName", config.getDeviceName());
        JSONArray arr = new JSONArray();
        if (config.isPoolSyncEnabled()) {
            scanLocal();
            for (PoolEntry e : entries.values()) {
                JSONObject o = new JSONObject();
                o.put("relPath", e.relPath);
                o.put("sha256", e.sha256 == null ? "" : e.sha256);
                o.put("size", e.size);
                o.put("mtimeMs", e.mtimeMs);
                o.put("updatedAt", e.updatedAt);
                o.put("originDeviceId", e.originDeviceId == null ? "" : e.originDeviceId);
                o.put("originName", e.originName == null ? "" : e.originName);
                o.put("deleted", e.deleted);
                o.put("permanentDelete", e.permanentDelete);
                o.put("deletedAt", e.deletedAt);
                arr.put(o);
            }
        }
        root.put("files", arr);
        return root;
    }

    public StreamTarget openPoolFileForRead(String rawRelPath) throws Exception {
        if (!config.isPoolSyncEnabled()) return null;
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        PoolEntry meta = entries.get(rel);
        if (useSaf()) {
            Uri treeUri = Uri.parse(config.getPoolTreeUri());
            Uri docUri = findSafDocByRelPath(treeUri, rel);
            if (docUri == null) return null;
            InputStream is = ctx.getContentResolver().openInputStream(docUri);
            if (is == null) return null;
            return new StreamTarget(is, meta != null ? meta.size : -1, meta != null ? meta.sha256 : "");
        } else {
            File root = getDefaultPoolDir().getCanonicalFile();
            File f = new File(root, rel).getCanonicalFile();
            if (!f.getPath().startsWith(root.getPath()) || !f.isFile()) return null;
            return new StreamTarget(new FileInputStream(f), f.length(), meta != null ? meta.sha256 : "");
        }
    }

    public void syncNow() {
        if (!config.isPoolSyncEnabled()) {
            lastStatus = "Sync OFF";
            emitStatus();
            return;
        }
        if (!syncing.compareAndSet(false, true)) return;
        try {
            lastStatus = "Syncing...";
            emitStatus();
            scanLocal();
            if (discovery != null) {
                for (DiscoveryManager.Peer p : discovery.listPeers()) {
                    if (p.trusted) {
                        syncWithPeer(p);
                    }
                }
            }
            lastStatus = "Synced ✓";
        } catch (Exception e) {
            lastStatus = "Sync error: " + e.getMessage();
        } finally {
            syncing.set(false);
            emitStatus();
        }
    }

    private void syncWithPeer(DiscoveryManager.Peer peer) {
        ConfigStore.TrustedDevice td = config.getTrustedDevice(peer.deviceId);
        if (td == null || td.outgoingToken == null || td.outgoingToken.isEmpty()) return;

        List<String> candidates = new ArrayList<>();
        if (peer.verifiedHost != null && !peer.verifiedHost.isEmpty()) candidates.add(peer.verifiedHost);
        if (peer.host != null && !candidates.contains(peer.host)) candidates.add(peer.host);
        for (String h : peer.hosts) {
            if (h != null && !h.isEmpty() && !candidates.contains(h)) candidates.add(h);
        }

        try {
            SSLContext sc = TlsHelper.createPinningClientSslContext(td.fingerprint);
            JSONObject manifest = null;
            String activeHost = peer.host;
            for (String host : candidates) {
                try {
                    manifest = getJson("https://" + host + ":" + peer.port + "/api/pool/manifest", sc, td.outgoingToken, config.getDeviceId());
                    activeHost = host;
                    break;
                } catch (Exception ignored) {}
            }
            if (manifest == null || !manifest.optBoolean("enabled", false)) return;

            JSONArray remoteFiles = manifest.optJSONArray("files");
            if (remoteFiles == null) return;
            Map<String, JSONObject> remoteMap = new HashMap<>();
            boolean changed = false;

            for (int i = 0; i < remoteFiles.length(); i++) {
                JSONObject r = remoteFiles.getJSONObject(i);
                String rel = normalizeRelPath(r.optString("relPath", ""));
                if (rel == null) continue;
                remoteMap.put(rel, r);

                boolean rDel = r.optBoolean("deleted", false);
                boolean rPerm = r.optBoolean("permanentDelete", false);
                long rDelAt = r.optLong("deletedAt", r.optLong("updatedAt", 0));
                long rUpd = r.optLong("updatedAt", 0);
                String rSha = r.optString("sha256", "");
                String rOriginId = r.optString("originDeviceId", peer.deviceId);
                String rOriginName = r.optString("originName", peer.name);

                PoolEntry local = entries.get(rel);

                if (rDel) {
                    if (local != null && !local.deleted && rDelAt > local.updatedAt) {
                        if (rPerm) {
                            permanentDeleteLocalOnly(rel);
                        } else {
                            safeTrashLocal(rel);
                        }
                        local.deleted = true;
                        local.permanentDelete = rPerm;
                        local.deletedAt = rDelAt;
                        local.updatedAt = rUpd;
                        changed = true;
                    }
                    continue;
                }

                if (local != null && local.deleted && local.deletedAt > rUpd) continue;
                if (local != null && !local.deleted && rSha.equalsIgnoreCase(local.sha256)) continue;

                boolean isConflict = local != null && !local.deleted && !rSha.equalsIgnoreCase(local.sha256)
                        && local.originDeviceId != null && !local.originDeviceId.equals(rOriginId);

                String destRel = isConflict ? makeConflictRelPath(rel, rOriginName) : rel;
                if (isConflict) {
                    PoolEntry existingConflict = entries.get(destRel);
                    if (existingConflict != null && rSha.equalsIgnoreCase(existingConflict.sha256)) continue;
                } else if (local != null && !local.deleted && rUpd < local.updatedAt) {
                    continue;
                }

                PoolEntry saved = downloadPoolFile(activeHost, peer.port, rel, destRel, rSha, sc, td.outgoingToken, config.getDeviceId(), rUpd, rOriginId, rOriginName);
                if (saved != null) {
                    entries.put(destRel, saved);
                    changed = true;
                }
            }

            if (changed) saveState();

            // Notify peer if we have files/tombstones they need
            boolean peerNeedsPull = false;
            for (PoolEntry local : entries.values()) {
                JSONObject rf = remoteMap.get(local.relPath);
                if (rf == null && !local.deleted) { peerNeedsPull = true; break; }
                if (rf != null && !rf.optBoolean("deleted", false) && local.deleted && local.deletedAt > rf.optLong("updatedAt", 0)) {
                    peerNeedsPull = true; break;
                }
            }
            if (peerNeedsPull) {
                postEmpty("https://" + activeHost + ":" + peer.port + "/api/pool/notify", sc, td.outgoingToken, config.getDeviceId());
            }
        } catch (Exception ignored) {}
    }

    private PoolEntry downloadPoolFile(String host, int port, String remoteRel, String destRel, String expectedSha,
                                       SSLContext sc, String token, String deviceId,
                                       long updatedAt, String originId, String originName) {
        try {
            String url = "https://" + host + ":" + port + "/api/pool/file?path=" + URLEncoder.encode(remoteRel, "UTF-8");
            HttpsURLConnection conn = openConn(url, "GET", sc, 30000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("X-Device-Id", deviceId);
            try {
                if (conn.getResponseCode() != 200) return null;
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long total = 0;
                File tmp = new File(ctx.getCacheDir(), "pool-" + System.currentTimeMillis() + ".tmp");
                try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = is.read(buf)) > 0) {
                        fos.write(buf, 0, n);
                        md.update(buf, 0, n);
                        total += n;
                    }
                }
                String actualSha = TransferClient.bytesToHex(md.digest());
                if (expectedSha != null && !expectedSha.isEmpty() && !expectedSha.equalsIgnoreCase(actualSha)) {
                    tmp.delete();
                    return null;
                }

                long mtime = writeTempToPool(tmp, destRel);
                tmp.delete();
                if (mtime < 0) return null;

                PoolEntry pe = new PoolEntry();
                pe.relPath = destRel;
                pe.sha256 = actualSha;
                pe.size = total;
                pe.mtimeMs = mtime;
                pe.updatedAt = updatedAt > 0 ? updatedAt : System.currentTimeMillis();
                pe.originDeviceId = originId;
                pe.originName = originName;
                pe.deleted = false;
                pe.deletedAt = 0;
                return pe;
            } finally {
                conn.disconnect();
            }
        } catch (Exception e) {
            return null;
        }
    }

    private long writeTempToPool(File tmp, String destRel) throws Exception {
        if (useSaf()) {
            Uri treeUri = Uri.parse(config.getPoolTreeUri());
            String[] segs = destRel.split("/");
            String parentDocId = DocumentsContract.getTreeDocumentId(treeUri);
            for (int i = 0; i < segs.length - 1; i++) {
                parentDocId = ensureSafSubdir(treeUri, parentDocId, segs[i]);
                if (parentDocId == null) return -1;
            }
            String fileName = segs[segs.length - 1];
            Uri existing = findSafChild(treeUri, parentDocId, fileName);
            ContentResolver cr = ctx.getContentResolver();
            Uri target = existing != null
                    ? existing
                    : DocumentsContract.createDocument(cr, DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId), StorageHelper.guessMimeType(fileName), fileName);
            if (target == null) return -1;
            try (InputStream is = new FileInputStream(tmp); OutputStream os = cr.openOutputStream(target, "wt")) {
                if (os == null) return -1;
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
            }
            return System.currentTimeMillis();
        } else {
            File dest = new File(getDefaultPoolDir(), destRel);
            File parent = dest.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            try (InputStream is = new FileInputStream(tmp); OutputStream os = new FileOutputStream(dest)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
            }
            return dest.lastModified();
        }
    }

    public void permanentDeleteFile(String rawRelPath) {
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return;
        permanentDeleteLocalOnly(rel);
        long now = System.currentTimeMillis();
        PoolEntry e = entries.get(rel);
        if (e == null) {
            e = new PoolEntry();
            e.relPath = rel;
            e.sha256 = "";
        }
        e.deleted = true;
        e.permanentDelete = true;
        e.deletedAt = now;
        e.updatedAt = now;
        e.originDeviceId = config.getDeviceId();
        e.originName = config.getDeviceName();
        entries.put(rel, e);
        saveState();
        emitStatus();
        if (config.isPoolSyncEnabled()) {
            syncNow();
        }
    }

    public Uri getViewUriForFile(String rawRelPath) {
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        if (useSaf()) {
            return findSafDocByRelPath(Uri.parse(config.getPoolTreeUri()), rel);
        }
        File f = new File(getDefaultPoolDir(), rel);
        return f.exists() ? Uri.fromFile(f) : null;
    }

    public File getLocalFile(String rawRelPath) {
        if (useSaf()) return null;
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        File f = new File(getDefaultPoolDir(), rel);
        return f.exists() ? f : null;
    }

    private void permanentDeleteLocalOnly(String relPath) {
        try {
            if (useSaf()) {
                Uri treeUri = Uri.parse(config.getPoolTreeUri());
                Uri docUri = findSafDocByRelPath(treeUri, relPath);
                if (docUri != null) {
                    DocumentsContract.deleteDocument(ctx.getContentResolver(), docUri);
                }
            } else {
                File f = new File(getDefaultPoolDir(), relPath);
                if (f.exists()) f.delete();
            }
        } catch (Exception ignored) {}
    }

    private void safeTrashLocal(String relPath) {
        try {
            if (useSaf()) {
                Uri treeUri = Uri.parse(config.getPoolTreeUri());
                Uri docUri = findSafDocByRelPath(treeUri, relPath);
                if (docUri == null) return;
                String trashDocId = ensureSafSubdir(treeUri, DocumentsContract.getTreeDocumentId(treeUri), ".pool-trash");
                ContentResolver cr = ctx.getContentResolver();
                if (trashDocId != null) {
                    String base = relPath.contains("/") ? relPath.substring(relPath.lastIndexOf('/') + 1) : relPath;
                    Uri trashCopy = DocumentsContract.createDocument(
                            cr, DocumentsContract.buildDocumentUriUsingTree(treeUri, trashDocId),
                            "application/octet-stream", System.currentTimeMillis() + "_" + base);
                    if (trashCopy != null) {
                        try (InputStream is = cr.openInputStream(docUri); OutputStream os = cr.openOutputStream(trashCopy, "w")) {
                            if (is != null && os != null) {
                                byte[] buf = new byte[65536];
                                int n;
                                while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
                            }
                        }
                    }
                }
                DocumentsContract.deleteDocument(cr, docUri);
            } else {
                File f = new File(getDefaultPoolDir(), relPath);
                if (!f.exists()) return;
                File trash = new File(getDefaultPoolDir(), ".pool-trash");
                if (!trash.exists()) trash.mkdirs();
                File dest = new File(trash, System.currentTimeMillis() + "_" + f.getName());
                if (!f.renameTo(dest)) {
                    f.delete();
                }
            }
        } catch (Exception ignored) {}
    }

    private String ensureSafSubdir(Uri treeUri, String parentDocId, String name) throws Exception {
        Uri existing = findSafChild(treeUri, parentDocId, name);
        if (existing != null) return DocumentsContract.getDocumentId(existing);
        Uri created = DocumentsContract.createDocument(
                ctx.getContentResolver(),
                DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId),
                DocumentsContract.Document.MIME_TYPE_DIR,
                name);
        return created != null ? DocumentsContract.getDocumentId(created) : null;
    }

    private Uri findSafDocByRelPath(Uri treeUri, String relPath) {
        String[] segs = relPath.split("/");
        String curDocId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri curUri = null;
        for (String seg : segs) {
            curUri = findSafChild(treeUri, curDocId, seg);
            if (curUri == null) return null;
            curDocId = DocumentsContract.getDocumentId(curUri);
        }
        return curUri;
    }

    private Uri findSafChild(Uri treeUri, String parentDocId, String name) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME};
        try (Cursor c = ctx.getContentResolver().query(childrenUri, cols, null, null, null)) {
            if (c == null) return null;
            while (c.moveToNext()) {
                if (name.equals(c.getString(1))) {
                    return DocumentsContract.buildDocumentUriUsingTree(treeUri, c.getString(0));
                }
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static String makeConflictRelPath(String relPath, String peerName) {
        String safePeer = (peerName == null ? "peer" : peerName).replaceAll("[^a-zA-Z0-9_-]", "_");
        if (safePeer.isEmpty()) safePeer = "peer";
        int slash = relPath.lastIndexOf('/');
        String dir = slash >= 0 ? relPath.substring(0, slash + 1) : "";
        String base = slash >= 0 ? relPath.substring(slash + 1) : relPath;
        int dot = base.lastIndexOf('.');
        String stem = dot > 0 ? base.substring(0, dot) : base;
        String ext = dot > 0 ? base.substring(dot) : "";
        return dir + stem + " (conflict - " + safePeer + ")" + ext;
    }

    private static String sha256Stream(InputStream is) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = is) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        return TransferClient.bytesToHex(md.digest());
    }

    private static JSONObject getJson(String url, SSLContext sc, String token, String deviceId) throws Exception {
        HttpsURLConnection conn = openConn(url, "GET", sc, 5000);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("X-Device-Id", deviceId);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            try (InputStream is = conn.getInputStream()) {
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            }
            return new JSONObject(bos.toString("UTF-8"));
        } finally {
            conn.disconnect();
        }
    }

    private static void postEmpty(String url, SSLContext sc, String token, String deviceId) {
        try {
            HttpsURLConnection conn = openConn(url, "POST", sc, 3000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("X-Device-Id", deviceId);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream os = conn.getOutputStream()) { os.write("{}".getBytes(StandardCharsets.UTF_8)); }
            conn.getResponseCode();
            conn.disconnect();
        } catch (Exception ignored) {}
    }

    private static HttpsURLConnection openConn(String urlStr, String method, SSLContext sc, int timeoutMs) throws Exception {
        HttpsURLConnection conn = (HttpsURLConnection) new URL(urlStr).openConnection();
        conn.setSSLSocketFactory(sc.getSocketFactory());
        conn.setHostnameVerifier((h, s) -> true);
        conn.setRequestMethod(method);
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        return conn;
    }

    private void loadState() {
        if (!stateFile.exists()) return;
        try (FileInputStream fis = new FileInputStream(stateFile)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            JSONObject obj = new JSONObject(bos.toString("UTF-8"));
            Iterator<String> it = obj.keys();
            while (it.hasNext()) {
                String k = it.next();
                JSONObject o = obj.getJSONObject(k);
                PoolEntry e = new PoolEntry();
                e.relPath = o.optString("relPath", k);
                e.sha256 = o.optString("sha256", "");
                e.size = o.optLong("size", 0);
                e.mtimeMs = o.optLong("mtimeMs", 0);
                e.updatedAt = o.optLong("updatedAt", 0);
                e.originDeviceId = o.optString("originDeviceId", "");
                e.originName = o.optString("originName", "");
                e.deleted = o.optBoolean("deleted", false);
                e.permanentDelete = o.optBoolean("permanentDelete", false);
                e.deletedAt = o.optLong("deletedAt", 0);
                entries.put(e.relPath, e);
            }
        } catch (Exception ignored) {}
    }

    private synchronized void saveState() {
        try {
            JSONObject obj = new JSONObject();
            for (PoolEntry e : entries.values()) {
                JSONObject o = new JSONObject();
                o.put("relPath", e.relPath);
                o.put("sha256", e.sha256 == null ? "" : e.sha256);
                o.put("size", e.size);
                o.put("mtimeMs", e.mtimeMs);
                o.put("updatedAt", e.updatedAt);
                o.put("originDeviceId", e.originDeviceId == null ? "" : e.originDeviceId);
                o.put("originName", e.originName == null ? "" : e.originName);
                o.put("deleted", e.deleted);
                o.put("permanentDelete", e.permanentDelete);
                o.put("deletedAt", e.deletedAt);
                obj.put(e.relPath, o);
            }
            try (FileOutputStream fos = new FileOutputStream(stateFile)) {
                fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    public void emitStatus() {
        List<PoolEntry> active = new ArrayList<>();
        long bytes = 0;
        for (PoolEntry e : entries.values()) {
            if (!e.deleted) {
                active.add(e);
                bytes += e.size;
            }
        }
        active.sort((a, b) -> Long.compare(b.updatedAt, a.updatedAt));
        if (listener != null) listener.onPoolUpdated(active, bytes, lastStatus);
    }
}
