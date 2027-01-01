package com.landrop.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;

public class PoolSyncManager {
    public interface Listener {
        void onPoolUpdated(List<PoolEntry> activeFiles, long totalBytes, String statusText);
    }

    public static class PoolEntry {
        public String relPath;
        public String sha256;
        public String baseSha256;
        public long size;
        public long mtimeMs;
        public long updatedAt;
        public long rev;
        public String originDeviceId;
        public String originName;
        public List<FastCdc.Chunk> chunks;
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

    public static class DiscoveredPool {
        public String id;
        public String name;
        public String fromDeviceId;
        public String fromName;
        public String syncMode;
        public List<String> tags = new ArrayList<>();
        public int fileCount;
        public long totalBytes;
    }

    private static class PeerCursor {
        String sessionId = "";
        long rev = 0;
        long lastNotifiedLocalRev = 0;
    }

    private static class RetryState {
        int attempts = 0;
        long nextRetryAt = 0;
    }

    private static class IgnoreRule {
        boolean dirOnly;
        boolean hasSlash;
        Pattern regex;
        String prefix;
    }

    private static final Set<String> IGNORED = new HashSet<>(Arrays.asList(
            ".DS_Store", "Thumbs.db", "desktop.ini", ".pool-trash", ".git", ".svn", ".landropignore"
    ));

    private final Context ctx;
    private final ConfigStore config;
    private final DiscoveryManager discovery;
    private final Listener listener;
    private final String poolId;
    private final boolean isRoot;
    private final File stateFile;
    private final Map<String, PoolSyncManager> subPools = new ConcurrentHashMap<>();
    private final Map<String, DiscoveredPool> discoveredPools = new ConcurrentHashMap<>();
    private volatile String activePoolId = "default";
    private final Map<String, PoolEntry> entries = new ConcurrentHashMap<>();
    private final Map<String, PeerCursor> peerCursors = new ConcurrentHashMap<>();
    private final Map<String, RetryState> failedDownloads = new ConcurrentHashMap<>();
    private final AtomicBoolean syncing = new AtomicBoolean(false);
    private final AtomicBoolean pendingSync = new AtomicBoolean(false);
    private volatile boolean foregroundMode = false;
    private volatile long lastSyncTickAt = 0;
    private volatile long lastDiscoverAt = 0;
    private volatile long lastScanAt = 0;
    private String sessionId = UUID.randomUUID().toString();
    private long currentRev = 0;
    private ScheduledExecutorService scheduler;
    private volatile String lastStatus = "Idle";

    public PoolSyncManager(Context ctx, ConfigStore config, DiscoveryManager discovery, Listener listener) {
        this(ctx, config, discovery, listener, "default", true);
    }

    private PoolSyncManager(Context ctx, ConfigStore config, DiscoveryManager discovery, Listener listener, String poolId, boolean isRoot) {
        this.ctx = ctx.getApplicationContext();
        this.config = config;
        this.discovery = discovery;
        this.listener = listener;
        this.poolId = ConfigStore.normalizePoolId(poolId);
        this.isRoot = isRoot;
        String fname = "default".equals(this.poolId) ? "pool-state.json" : ("pool-state-" + this.poolId + ".json");
        this.stateFile = new File(this.ctx.getFilesDir(), fname);
        loadState();
        if (isRoot) {
            subPools.put("default", this);
            syncSubPoolsWithConfig();
        }
    }

    public void syncSubPoolsWithConfig() {
        if (!isRoot) return;
        List<ConfigStore.PoolConfig> configured = config.getPools();
        Set<String> active = new HashSet<>();
        for (ConfigStore.PoolConfig pc : configured) {
            active.add(pc.id);
            discoveredPools.remove(pc.id);
            if (!"default".equals(pc.id) && !subPools.containsKey(pc.id)) {
                subPools.put(pc.id, new PoolSyncManager(ctx, config, discovery, null, pc.id, false));
            }
        }
        for (String id : new ArrayList<>(subPools.keySet())) {
            if (!"default".equals(id) && !active.contains(id)) {
                subPools.remove(id);
            }
        }
    }

    public String getActivePoolId() {
        if (config.getPool(activePoolId) == null) activePoolId = "default";
        return activePoolId;
    }

    public void setActivePoolId(String id) {
        String clean = ConfigStore.normalizePoolId(id);
        if (config.getPool(clean) != null) {
            activePoolId = clean;
            emitStatus();
        }
    }

    public PoolSyncManager getPoolManager(String id) {
        if (!isRoot) return this;
        syncSubPoolsWithConfig();
        String clean = ConfigStore.normalizePoolId(id);
        return subPools.get(clean);
    }

    public List<DiscoveredPool> getDiscoveredPools() {
        return new ArrayList<>(discoveredPools.values());
    }

    private ConfigStore.PoolConfig getPoolConfig() {
        ConfigStore.PoolConfig pc = config.getPool(poolId);
        if (pc != null) return pc;
        ConfigStore.PoolConfig fallback = new ConfigStore.PoolConfig();
        fallback.id = poolId;
        fallback.name = "default".equals(poolId) ? "Default Pool" : poolId;
        fallback.enabled = "default".equals(poolId) && config.isPoolSyncEnabled();
        fallback.treeUri = "default".equals(poolId) ? config.getPoolTreeUri() : "";
        return fallback;
    }

    private String poolQueryParam(String prefix) {
        if ("default".equals(poolId)) return "";
        try {
            return prefix + "poolId=" + URLEncoder.encode(poolId, "UTF-8");
        } catch (Exception e) {
            return prefix + "poolId=" + poolId;
        }
    }

    private boolean isPeerEligible(DiscoveryManager.Peer peer) {
        if (peer == null || !peer.trusted) return false;
        ConfigStore.PoolConfig pc = getPoolConfig();
        if (!pc.enabled) return false;
        if ("tags".equals(pc.syncMode) && pc.tags != null && !pc.tags.isEmpty()) {
            for (String t : peer.tags) {
                if (pc.tags.contains(t)) return true;
            }
            return false;
        }
        return true;
    }

    public boolean isPeerAllowedInbound(String deviceId) {
        ConfigStore.PoolConfig pc = getPoolConfig();
        if (!pc.enabled) return false;
        if ("tags".equals(pc.syncMode) && pc.tags != null && !pc.tags.isEmpty()) {
            Set<String> allTags = new HashSet<>(config.getPeerLocalTags(deviceId));
            if (discovery != null) {
                for (DiscoveryManager.Peer p : discovery.listPeers()) {
                    if (deviceId != null && deviceId.equals(p.deviceId)) {
                        allTags.addAll(p.tags);
                        break;
                    }
                }
            }
            for (String t : pc.tags) {
                if (allTags.contains(t)) return true;
            }
            return false;
        }
        return true;
    }

    public void setForegroundMode(boolean fg) {
        boolean was = this.foregroundMode;
        this.foregroundMode = fg;
        if (fg && !was && scheduler != null && !scheduler.isShutdown()) {
            scheduler.execute(() -> {
                if (hasAnyEnabledPool()) syncNow(false);
                discoverPeerPools();
                emitStatus();
            });
        }
    }

    public boolean hasAnyEnabledPool() {
        for (ConfigStore.PoolConfig pc : config.getPools()) {
            if (pc.enabled) return true;
        }
        return false;
    }

    public void start() {
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleAtFixedRate(this::scheduledTick, 5, 15, TimeUnit.SECONDS);
    }

    private void scheduledTick() {
        long now = System.currentTimeMillis();
        boolean anyEnabled = hasAnyEnabledPool();
        // Background battery saver:
        // - If no pool is enabled and app is in background: ZERO network/CPU work!
        // - If a pool is enabled in background: rely on /api/pool/notify push + 5-min reconciliation.
        // - In foreground: sync enabled pools every 20s and discover peer pools every 60s.
        if (!foregroundMode) {
            if (anyEnabled && (now - lastSyncTickAt >= 300_000L)) {
                lastSyncTickAt = now;
                syncNow(false);
            }
            return;
        }
        if (anyEnabled && (now - lastSyncTickAt >= 20_000L)) {
            lastSyncTickAt = now;
            syncNow(false);
        }
        if (now - lastDiscoverAt >= 60_000L) {
            lastDiscoverAt = now;
            discoverPeerPools();
            emitStatus();
        }
    }

    public void stop() {
        if (scheduler != null) scheduler.shutdownNow();
    }

    private File getDefaultPoolDir() {
        File dir = "default".equals(poolId)
                ? new File(ctx.getExternalFilesDir(null), "lanDrop-Pool")
                : new File(new File(ctx.getExternalFilesDir(null), "lanDrop-Pools"), poolId);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private File getPartDir() {
        File dir = new File(ctx.getExternalFilesDir(null), ".landrop-parts");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private String getActiveTreeUri() {
        ConfigStore.PoolConfig pc = getPoolConfig();
        return pc.treeUri == null ? "" : pc.treeUri;
    }

    private boolean useSaf() {
        String uri = getActiveTreeUri();
        return uri != null && !uri.isEmpty();
    }

    public static boolean isIgnoredSegment(String name) {
        if (name == null || name.isEmpty()) return true;
        if (IGNORED.contains(name)) return true;
        if (name.startsWith(".landrop-tmp-") || name.startsWith(".landrop-part-")) return true;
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

    private List<IgnoreRule> loadIgnoreRules() {
        List<IgnoreRule> rules = new ArrayList<>();
        try {
            String raw = null;
            if (useSaf()) {
                Uri treeUri = Uri.parse(getActiveTreeUri());
                Uri docUri = findSafChild(treeUri, DocumentsContract.getTreeDocumentId(treeUri), ".landropignore");
                if (docUri != null) {
                    try (InputStream is = ctx.getContentResolver().openInputStream(docUri)) {
                        if (is != null) raw = readAllUtf8(is, 65536);
                    }
                }
            } else {
                File f = new File(getDefaultPoolDir(), ".landropignore");
                if (f.isFile()) {
                    try (FileInputStream fis = new FileInputStream(f)) {
                        raw = readAllUtf8(fis, 65536);
                    }
                }
            }
            if (raw == null || raw.isEmpty()) return rules;
            for (String line : raw.split("\\r?\\n")) {
                String trimmed = line.trim();
                if (trimmed.isEmpty() || trimmed.startsWith("#")) continue;
                boolean dirOnly = trimmed.endsWith("/");
                String clean = trimmed.replaceAll("^/+", "").replaceAll("/+$", "");
                if (clean.isEmpty()) continue;
                IgnoreRule r = new IgnoreRule();
                r.dirOnly = dirOnly;
                r.hasSlash = clean.contains("/");
                r.regex = globToPattern(clean);
                r.prefix = clean + "/";
                rules.add(r);
            }
        } catch (Exception ignored) {}
        return rules;
    }

    private static Pattern globToPattern(String glob) {
        StringBuilder sb = new StringBuilder("^");
        for (int i = 0; i < glob.length(); i++) {
            char c = glob.charAt(i);
            if (c == '*') sb.append("[^/]*");
            else if (c == '?') sb.append("[^/]");
            else if (".+^${}()|[]\\".indexOf(c) >= 0) sb.append('\\').append(c);
            else sb.append(c);
        }
        sb.append('$');
        return Pattern.compile(sb.toString());
    }

    private static boolean isUserIgnored(List<IgnoreRule> rules, String relPath, boolean isDir) {
        if (rules == null || rules.isEmpty()) return false;
        String norm = relPath.replace('\\', '/').replaceAll("^/+", "");
        String[] segs = norm.split("/");
        for (IgnoreRule r : rules) {
            if (r.hasSlash) {
                if (r.regex.matcher(norm).matches() || norm.startsWith(r.prefix)) return true;
            } else {
                for (int i = 0; i < segs.length; i++) {
                    if (segs[i].isEmpty()) continue;
                    boolean segIsDir = (i < segs.length - 1) || isDir;
                    if (r.dirOnly && !segIsDir) continue;
                    if (r.regex.matcher(segs[i]).matches()) return true;
                }
            }
        }
        return false;
    }

    public synchronized void scanLocal() {
        scanLocal(false);
    }

    public synchronized void scanLocal(boolean allowCached) {
        long nowStart = System.currentTimeMillis();
        if (allowCached && (nowStart - lastScanAt) < 15_000L) {
            return;
        }
        lastScanAt = nowStart;
        List<IgnoreRule> ignoreRules = loadIgnoreRules();
        Set<String> seen = new HashSet<>();
        boolean changed = false;
        try {
            if (useSaf()) {
                Uri treeUri = Uri.parse(getActiveTreeUri());
                String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
                changed |= scanSafDir(treeUri, rootDocId, "", seen, ignoreRules);
            } else {
                changed |= scanLocalFileDir(getDefaultPoolDir(), "", seen, ignoreRules);
            }
        } catch (Exception ignored) {}

        long now = System.currentTimeMillis();
        for (PoolEntry e : entries.values()) {
            if (!e.deleted && !seen.contains(e.relPath)) {
                if (isUserIgnored(ignoreRules, e.relPath, false)) continue;
                currentRev += 1;
                e.deleted = true;
                e.deletedAt = now;
                e.updatedAt = now;
                e.rev = currentRev;
                e.chunks = null;
                e.originDeviceId = config.getDeviceId();
                e.originName = config.getDeviceName();
                changed = true;
            }
        }
        if (changed) saveState();
        emitStatus();
    }

    private boolean scanLocalFileDir(File dir, String prefix, Set<String> seen, List<IgnoreRule> ignoreRules) throws Exception {
        boolean changed = false;
        File[] list = dir.listFiles();
        if (list == null) return false;
        for (File f : list) {
            if (isIgnoredSegment(f.getName())) continue;
            String rel = prefix.isEmpty() ? f.getName() : (prefix + "/" + f.getName());
            if (f.isDirectory()) {
                if (isUserIgnored(ignoreRules, rel, true)) continue;
                changed |= scanLocalFileDir(f, rel, seen, ignoreRules);
            } else if (f.isFile()) {
                if (isUserIgnored(ignoreRules, rel, false)) continue;
                seen.add(rel);
                long size = f.length();
                long mtime = f.lastModified();
                PoolEntry existing = entries.get(rel);
                boolean isRacyRecent = Math.abs(System.currentTimeMillis() - mtime) < 2000;
                if (existing != null && !existing.deleted && !isRacyRecent && existing.size == size
                        && Math.abs(existing.mtimeMs - mtime) < 1000
                        && (size < FastCdc.CHUNK_THRESHOLD || existing.chunks != null)) {
                    continue;
                }
                FastCdc.Result res = FastCdc.hashAndChunk(new FileInputStream(f), size, false);
                if (existing != null && !existing.deleted && res.sha256.equals(existing.sha256)) {
                    if (existing.size != size || Math.abs(existing.mtimeMs - mtime) >= 1000) {
                        existing.size = size;
                        existing.mtimeMs = mtime;
                        changed = true;
                    }
                    if (res.chunks != null && existing.chunks == null) {
                        existing.chunks = res.chunks;
                        changed = true;
                    }
                    continue;
                }
                String prevSha = (existing != null && !existing.deleted && existing.sha256 != null) ? existing.sha256 : "";
                currentRev += 1;
                PoolEntry ne = new PoolEntry();
                ne.relPath = rel;
                ne.sha256 = res.sha256;
                ne.baseSha256 = prevSha;
                ne.size = size;
                ne.mtimeMs = mtime;
                ne.updatedAt = System.currentTimeMillis();
                ne.rev = currentRev;
                ne.originDeviceId = config.getDeviceId();
                ne.originName = config.getDeviceName();
                ne.chunks = res.chunks;
                ne.deleted = false;
                ne.deletedAt = 0;
                entries.put(rel, ne);
                changed = true;
            }
        }
        return changed;
    }

    private boolean scanSafDir(Uri treeUri, String parentDocId, String prefix, Set<String> seen, List<IgnoreRule> ignoreRules) throws Exception {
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
                    if (isUserIgnored(ignoreRules, rel, true)) continue;
                    changed |= scanSafDir(treeUri, docId, rel, seen, ignoreRules);
                } else {
                    if (isUserIgnored(ignoreRules, rel, false)) continue;
                    seen.add(rel);
                    PoolEntry existing = entries.get(rel);
                    boolean isRacyRecent = Math.abs(System.currentTimeMillis() - mtime) < 2000;
                    if (existing != null && !existing.deleted && !isRacyRecent && existing.size == size
                            && Math.abs(existing.mtimeMs - mtime) < 1000
                            && (size < FastCdc.CHUNK_THRESHOLD || existing.chunks != null)) {
                        continue;
                    }
                    Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    InputStream is = cr.openInputStream(docUri);
                    if (is == null) continue;
                    FastCdc.Result res = FastCdc.hashAndChunk(is, size, false);
                    if (existing != null && !existing.deleted && res.sha256.equals(existing.sha256)) {
                        if (existing.size != res.size || Math.abs(existing.mtimeMs - mtime) >= 1000) {
                            existing.size = res.size;
                            existing.mtimeMs = mtime;
                            changed = true;
                        }
                        if (res.chunks != null && existing.chunks == null) {
                            existing.chunks = res.chunks;
                            changed = true;
                        }
                        continue;
                    }
                    String prevSha = (existing != null && !existing.deleted && existing.sha256 != null) ? existing.sha256 : "";
                    currentRev += 1;
                    PoolEntry ne = new PoolEntry();
                    ne.relPath = rel;
                    ne.sha256 = res.sha256;
                    ne.baseSha256 = prevSha;
                    ne.size = res.size;
                    ne.mtimeMs = mtime;
                    ne.updatedAt = System.currentTimeMillis();
                    ne.rev = currentRev;
                    ne.originDeviceId = config.getDeviceId();
                    ne.originName = config.getDeviceName();
                    ne.chunks = res.chunks;
                    ne.deleted = false;
                    ne.deletedAt = 0;
                    entries.put(rel, ne);
                    changed = true;
                }
            }
        }
        return changed;
    }

    public JSONObject buildPoolListJson(String callerDeviceId) throws Exception {
        syncSubPoolsWithConfig();
        JSONObject root = new JSONObject();
        root.put("deviceId", config.getDeviceId());
        root.put("deviceName", config.getDeviceName());
        JSONArray arr = new JSONArray();
        for (ConfigStore.PoolConfig pc : config.getPools()) {
            PoolSyncManager mgr = getPoolManager(pc.id);
            if (mgr == null || !mgr.isPeerAllowedInbound(callerDeviceId)) continue;
            mgr.scanLocal(true);
            long bytes = 0;
            int count = 0;
            for (PoolEntry e : mgr.entries.values()) {
                if (!e.deleted) { count++; bytes += e.size; }
            }
            JSONObject po = new JSONObject();
            po.put("id", pc.id);
            po.put("name", pc.name);
            po.put("enabled", pc.enabled);
            po.put("syncMode", pc.syncMode);
            JSONArray ta = new JSONArray();
            if (pc.tags != null) for (String t : pc.tags) ta.put(t);
            po.put("tags", ta);
            po.put("fileCount", count);
            po.put("totalBytes", bytes);
            arr.put(po);
        }
        root.put("pools", arr);
        return root;
    }

    public JSONObject buildManifestJson(String targetPoolId, String callerDeviceId, long sinceRev, String clientSessionId) throws Exception {
        PoolSyncManager mgr = getPoolManager(targetPoolId);
        if (mgr == null || !mgr.isPeerAllowedInbound(callerDeviceId)) {
            JSONObject dis = new JSONObject();
            dis.put("enabled", false);
            dis.put("poolId", targetPoolId);
            dis.put("files", new JSONArray());
            return dis;
        }
        return mgr.buildSelfManifestJson(sinceRev, clientSessionId);
    }

    public JSONObject buildChunksJson(String targetPoolId, String callerDeviceId, String rawRelPath) throws Exception {
        PoolSyncManager mgr = getPoolManager(targetPoolId);
        if (mgr == null || !mgr.isPeerAllowedInbound(callerDeviceId)) return null;
        return mgr.buildSelfChunksJson(rawRelPath);
    }

    public StreamTarget openPoolFileForRead(String targetPoolId, String callerDeviceId, String rawRelPath) throws Exception {
        PoolSyncManager mgr = getPoolManager(targetPoolId);
        if (mgr == null || !mgr.isPeerAllowedInbound(callerDeviceId)) return null;
        return mgr.openPoolFileForRead(rawRelPath);
    }

    public JSONObject buildManifestJson() throws Exception {
        return buildSelfManifestJson(0, "");
    }

    public JSONObject buildSelfManifestJson(long sinceRev, String clientSessionId) throws Exception {
        JSONObject root = new JSONObject();
        ConfigStore.PoolConfig pc = getPoolConfig();
        boolean enabled = pc.enabled;
        root.put("enabled", enabled);
        root.put("poolId", poolId);
        root.put("poolName", pc.name);
        root.put("protocolVersion", 2);
        root.put("sessionId", sessionId);
        root.put("deviceId", config.getDeviceId());
        root.put("deviceName", config.getDeviceName());
        JSONArray arr = new JSONArray();
        boolean useIncremental = false;
        if (enabled) {
            scanLocal(true);
            useIncremental = clientSessionId != null && clientSessionId.equals(sessionId)
                    && sinceRev > 0 && sinceRev <= currentRev;
            for (PoolEntry e : entries.values()) {
                if (useIncremental && e.rev <= sinceRev) continue;
                JSONObject o = new JSONObject();
                o.put("relPath", e.relPath);
                o.put("sha256", e.sha256 == null ? "" : e.sha256);
                o.put("baseSha256", e.baseSha256 == null ? "" : e.baseSha256);
                o.put("size", e.size);
                o.put("mtimeMs", e.mtimeMs);
                o.put("updatedAt", e.updatedAt);
                o.put("rev", e.rev);
                o.put("originDeviceId", e.originDeviceId == null ? "" : e.originDeviceId);
                o.put("originName", e.originName == null ? "" : e.originName);
                o.put("deleted", e.deleted);
                o.put("permanentDelete", e.permanentDelete);
                o.put("deletedAt", e.deletedAt);
                o.put("hasChunks", !e.deleted && e.chunks != null && !e.chunks.isEmpty());
                arr.put(o);
            }
        }
        root.put("rev", currentRev);
        root.put("incremental", useIncremental);
        root.put("files", arr);
        return root;
    }

    public JSONObject buildSelfChunksJson(String rawRelPath) throws Exception {
        if (!getPoolConfig().enabled) return null;
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        PoolEntry meta = entries.get(rel);
        List<FastCdc.Chunk> chunks = (meta != null && !meta.deleted) ? meta.chunks : null;
        String sha = meta != null ? meta.sha256 : "";
        long size = meta != null ? meta.size : 0;

        if (chunks == null || chunks.isEmpty()) {
            StreamTarget st = openPoolFileForRead(rel);
            if (st == null) return null;
            FastCdc.Result res = FastCdc.hashAndChunk(st.in, st.size, true);
            chunks = res.chunks;
            sha = res.sha256;
            size = res.size;
            if (meta != null && !meta.deleted && sha.equals(meta.sha256)) {
                meta.chunks = chunks;
                saveState();
            }
        }

        JSONObject root = new JSONObject();
        root.put("relPath", rel);
        root.put("sha256", sha == null ? "" : sha);
        root.put("size", size);
        JSONArray arr = new JSONArray();
        if (chunks != null) {
            for (FastCdc.Chunk c : chunks) {
                JSONObject co = new JSONObject();
                co.put("o", c.offset);
                co.put("l", c.length);
                co.put("h", c.sha256);
                arr.put(co);
            }
        }
        root.put("chunks", arr);
        return root;
    }

    public StreamTarget openPoolFileForRead(String rawRelPath) throws Exception {
        if (!getPoolConfig().enabled) return null;
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        PoolEntry meta = entries.get(rel);
        if (useSaf()) {
            Uri treeUri = Uri.parse(getActiveTreeUri());
            Uri docUri = findSafDocByRelPath(treeUri, rel);
            if (docUri == null) return null;
            InputStream is = ctx.getContentResolver().openInputStream(docUri);
            if (is == null) return null;
            long sz = meta != null ? meta.size : -1;
            if (sz < 0) {
                try (ParcelFileDescriptor pfd = ctx.getContentResolver().openFileDescriptor(docUri, "r")) {
                    if (pfd != null) sz = pfd.getStatSize();
                } catch (Exception ignored) {}
            }
            return new StreamTarget(is, sz, meta != null ? meta.sha256 : "");
        } else {
            File root = getDefaultPoolDir().getCanonicalFile();
            File f = new File(root, rel).getCanonicalFile();
            if (!f.getPath().startsWith(root.getPath()) || !f.isFile()) return null;
            return new StreamTarget(new FileInputStream(f), f.length(), meta != null ? meta.sha256 : "");
        }
    }

    public void syncNow() {
        syncNow(false);
    }

    public void syncNow(boolean userInitiated) {
        if (isRoot) {
            syncSubPoolsWithConfig();
            if (userInitiated) {
                for (PoolSyncManager mgr : subPools.values()) {
                    mgr.failedDownloads.clear();
                }
            }
            for (PoolSyncManager mgr : subPools.values()) {
                mgr.syncSelf();
            }
            if (userInitiated || foregroundMode) {
                lastDiscoverAt = System.currentTimeMillis();
                discoverPeerPools();
            }
            emitStatus();
        } else {
            if (userInitiated) failedDownloads.clear();
            syncSelf();
        }
    }

    private void syncSelf() {
        if (!getPoolConfig().enabled) {
            lastStatus = "Sync OFF";
            if (isRoot) emitStatus();
            return;
        }
        if (!syncing.compareAndSet(false, true)) {
            pendingSync.set(true);
            return;
        }
        try {
            do {
                pendingSync.set(false);
                if (!getPoolConfig().enabled) break;
                lastStatus = "Syncing...";
                if (isRoot) emitStatus();
                scanLocal();
                if (discovery != null) {
                    for (DiscoveryManager.Peer p : discovery.listPeers()) {
                        if (isPeerEligible(p)) {
                            syncWithPeer(p);
                        }
                    }
                }
            } while (pendingSync.get());
            lastStatus = "Synced ✓";
        } catch (Exception e) {
            lastStatus = "Sync error: " + e.getMessage();
        } finally {
            syncing.set(false);
            if (isRoot) emitStatus();
        }
    }

    public void discoverPeerPools() {
        if (!isRoot || discovery == null) return;
        Set<String> localIds = new HashSet<>();
        for (ConfigStore.PoolConfig pc : config.getPools()) localIds.add(pc.id);
        Map<String, DiscoveredPool> found = new HashMap<>();

        for (DiscoveryManager.Peer peer : discovery.listPeers()) {
            if (!peer.trusted) continue;
            ConfigStore.TrustedDevice td = config.getTrustedDevice(peer.deviceId);
            if (td == null || td.outgoingToken == null || td.outgoingToken.isEmpty()) continue;
            try {
                SSLContext sc = TlsHelper.createPinningClientSslContext(td.fingerprint);
                List<String> candidates = new ArrayList<>();
                if (peer.verifiedHost != null && !peer.verifiedHost.isEmpty()) candidates.add(peer.verifiedHost);
                if (peer.host != null && !candidates.contains(peer.host)) candidates.add(peer.host);
                for (String host : candidates) {
                    try {
                        JSONObject res = getJson("https://" + host + ":" + peer.port + "/api/pool/list", sc, td.outgoingToken, config.getDeviceId());
                        JSONArray arr = res.optJSONArray("pools");
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject po = arr.getJSONObject(i);
                                String pid = ConfigStore.normalizePoolId(po.optString("id", ""));
                                if (pid.isEmpty() || !po.optBoolean("enabled", false) || localIds.contains(pid) || found.containsKey(pid)) continue;
                                DiscoveredPool dp = new DiscoveredPool();
                                dp.id = pid;
                                dp.name = po.optString("name", pid);
                                dp.fromDeviceId = peer.deviceId;
                                dp.fromName = peer.name;
                                dp.syncMode = po.optString("syncMode", "all");
                                JSONArray ta = po.optJSONArray("tags");
                                if (ta != null) for (int j = 0; j < ta.length(); j++) dp.tags.add(ta.optString(j, ""));
                                dp.fileCount = po.optInt("fileCount", 0);
                                dp.totalBytes = po.optLong("totalBytes", 0);
                                found.put(pid, dp);
                            }
                        }
                        break;
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {}
        }
        discoveredPools.clear();
        discoveredPools.putAll(found);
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
            PeerCursor cursor = peerCursors.get(peer.deviceId);
            StringBuilder qsb = new StringBuilder();
            if (!"default".equals(poolId)) {
                qsb.append("?poolId=").append(URLEncoder.encode(poolId, "UTF-8"));
            }
            if (cursor != null && cursor.sessionId != null && !cursor.sessionId.isEmpty() && cursor.rev > 0) {
                qsb.append(qsb.length() == 0 ? "?" : "&")
                   .append("sinceRev=").append(cursor.rev)
                   .append("&sessionId=").append(URLEncoder.encode(cursor.sessionId, "UTF-8"));
            }
            String query = qsb.toString();

            JSONObject manifest = null;
            String activeHost = peer.host;
            for (String host : candidates) {
                try {
                    manifest = getJson("https://" + host + ":" + peer.port + "/api/pool/manifest" + query,
                            sc, td.outgoingToken, config.getDeviceId());
                    activeHost = host;
                    break;
                } catch (Exception ignored) {}
            }
            if (manifest == null || !manifest.optBoolean("enabled", false)) return;

            JSONArray remoteFiles = manifest.optJSONArray("files");
            if (remoteFiles == null) return;

            List<IgnoreRule> ignoreRules = loadIgnoreRules();
            List<JSONObject> orderedRemote = new ArrayList<>();
            Map<String, JSONObject> remoteMap = new HashMap<>();
            for (int i = 0; i < remoteFiles.length(); i++) {
                JSONObject r = remoteFiles.getJSONObject(i);
                String rel = normalizeRelPath(r.optString("relPath", ""));
                if (rel == null || isUserIgnored(ignoreRules, rel, false)) continue;
                r.put("_cleanRel", rel);
                remoteMap.put(rel, r);
                orderedRemote.add(r);
            }

            // Small-files-first queue: deletes first, then smallest -> largest
            Collections.sort(orderedRemote, (a, b) -> {
                boolean da = a.optBoolean("deleted", false);
                boolean db = b.optBoolean("deleted", false);
                if (da != db) return da ? -1 : 1;
                return Long.compare(a.optLong("size", 0), b.optLong("size", 0));
            });

            boolean changed = false;
            boolean allApplied = true;

            for (JSONObject r : orderedRemote) {
                String rel = r.getString("_cleanRel");
                boolean rDel = r.optBoolean("deleted", false);
                boolean rPerm = r.optBoolean("permanentDelete", false);
                long rDelAt = r.optLong("deletedAt", r.optLong("updatedAt", 0));
                long rUpd = r.optLong("updatedAt", 0);
                long rSize = r.optLong("size", 0);
                String rSha = r.optString("sha256", "");
                String rBaseSha = r.optString("baseSha256", "");
                String rOriginId = r.optString("originDeviceId", peer.deviceId);
                String rOriginName = r.optString("originName", peer.name);
                boolean rHasChunks = r.optBoolean("hasChunks", false);

                PoolEntry local = entries.get(rel);

                if (rDel) {
                    if (local != null && !local.deleted && rDelAt > local.updatedAt) {
                        if (rPerm) permanentDeleteLocalOnly(rel);
                        else safeTrashLocal(rel);
                        currentRev += 1;
                        local.deleted = true;
                        local.permanentDelete = rPerm;
                        local.deletedAt = rDelAt;
                        local.updatedAt = rUpd;
                        local.rev = currentRev;
                        local.chunks = null;
                        changed = true;
                    }
                    continue;
                }

                if (local != null && local.deleted && local.deletedAt > rUpd) continue;
                if (local != null && !local.deleted && rSha.equalsIgnoreCase(local.sha256)) continue;

                // Causal baseSha256 check: if WE edited remote's current version, skip pull
                if (local != null && !local.deleted && local.baseSha256 != null && !local.baseSha256.isEmpty()
                        && local.baseSha256.equalsIgnoreCase(rSha)) {
                    continue;
                }

                boolean isDirectDescendant = local != null && !local.deleted && !rBaseSha.isEmpty()
                        && rBaseSha.equalsIgnoreCase(local.sha256);
                boolean isSameOriginUpdate = local != null && !local.deleted && local.originDeviceId != null
                        && local.originDeviceId.equals(rOriginId);
                boolean isConflict = local != null && !local.deleted && !rSha.equalsIgnoreCase(local.sha256)
                        && !isDirectDescendant && !isSameOriginUpdate;

                String destRel = isConflict ? makeConflictRelPath(rel, rOriginName) : rel;
                if (isConflict) {
                    PoolEntry existingConflict = entries.get(destRel);
                    if (existingConflict != null && rSha.equalsIgnoreCase(existingConflict.sha256)) continue;
                } else if (local != null && !local.deleted && !isDirectDescendant && rUpd < local.updatedAt) {
                    continue;
                }

                String retryKey = destRel + "@" + rSha;
                RetryState rs = failedDownloads.get(retryKey);
                if (rs != null && System.currentTimeMillis() < rs.nextRetryAt) {
                    allApplied = false;
                    continue;
                }

                lastStatus = "Syncing " + destRel + "...";
                emitStatus();

                PoolEntry saved = (rHasChunks && rSize >= FastCdc.CHUNK_THRESHOLD)
                        ? downloadPoolFileDelta(activeHost, peer.port, rel, destRel, rSha, rBaseSha, rSize,
                                local != null && !local.deleted ? local : null,
                                sc, td.outgoingToken, config.getDeviceId(), rUpd, rOriginId, rOriginName)
                        : downloadPoolFileDirect(activeHost, peer.port, rel, destRel, rSha, rBaseSha,
                                sc, td.outgoingToken, config.getDeviceId(), rUpd, rOriginId, rOriginName);

                if (saved != null) {
                    failedDownloads.remove(retryKey);
                    currentRev += 1;
                    saved.rev = currentRev;
                    entries.put(destRel, saved);
                    changed = true;
                } else {
                    RetryState nextRs = rs != null ? rs : new RetryState();
                    nextRs.attempts += 1;
                    long backoffMs = nextRs.attempts == 1 ? 60_000L
                            : nextRs.attempts == 2 ? 300_000L
                            : nextRs.attempts == 3 ? 900_000L : 3_600_000L;
                    nextRs.nextRetryAt = System.currentTimeMillis() + backoffMs;
                    failedDownloads.put(retryKey, nextRs);
                    allApplied = false;
                }
            }

            if (changed) saveState();

            long prevNotified = cursor != null ? cursor.lastNotifiedLocalRev : 0;
            String remoteSession = manifest.optString("sessionId", "");
            long remoteRev = manifest.optLong("rev", 0);
            if (allApplied && !remoteSession.isEmpty() && remoteRev >= 0) {
                PeerCursor next = cursor != null ? cursor : new PeerCursor();
                next.sessionId = remoteSession;
                next.rev = remoteRev;
                peerCursors.put(peer.deviceId, next);
            }

            boolean peerNeedsPull = currentRev > prevNotified;
            if (!peerNeedsPull && !manifest.optBoolean("incremental", false)) {
                for (PoolEntry local : entries.values()) {
                    JSONObject rf = remoteMap.get(local.relPath);
                    if (rf == null && !local.deleted) { peerNeedsPull = true; break; }
                    if (rf != null && !rf.optBoolean("deleted", false) && local.deleted && local.deletedAt > rf.optLong("updatedAt", 0)) {
                        peerNeedsPull = true; break;
                    }
                    if (rf != null && !local.deleted && !rf.optBoolean("deleted", false)
                            && local.sha256 != null && !local.sha256.equalsIgnoreCase(rf.optString("sha256", ""))
                            && ((local.baseSha256 != null && local.baseSha256.equalsIgnoreCase(rf.optString("sha256", "")))
                                || local.updatedAt > rf.optLong("updatedAt", 0))) {
                        peerNeedsPull = true; break;
                    }
                }
            }

            if (peerNeedsPull) {
                PeerCursor next = peerCursors.get(peer.deviceId);
                if (next == null) { next = new PeerCursor(); peerCursors.put(peer.deviceId, next); }
                next.lastNotifiedLocalRev = currentRev;
                postEmpty("https://" + activeHost + ":" + peer.port + "/api/pool/notify" + poolQueryParam("?"), sc, td.outgoingToken, config.getDeviceId());
            }
        } catch (Exception ignored) {}
    }

    /**
     * FastCDC chunked delta + resumable download for >= 1 MB files.
     * Reuses unchanged chunks directly from the local basis file (0 network bytes) and persists
     * chunk completion in a small sidecar JSON so dropped Wi-Fi/Tailscale connections resume cleanly.
     */
    private PoolEntry downloadPoolFileDelta(String host, int port, String remoteRel, String destRel,
                                            String expectedSha, String baseSha, long expectedSize,
                                            PoolEntry localBasis, SSLContext sc, String token, String deviceId,
                                            long updatedAt, String originId, String originName) {
        try {
            String chunksUrl = "https://" + host + ":" + port + "/api/pool/chunks?path=" + URLEncoder.encode(remoteRel, "UTF-8") + poolQueryParam("&");
            JSONObject chunkMeta = getJson(chunksUrl, sc, token, deviceId);
            JSONArray chunksArr = chunkMeta.optJSONArray("chunks");
            String targetSha = chunkMeta.optString("sha256", expectedSha);
            long targetSize = chunkMeta.optLong("size", expectedSize);
            if (chunksArr == null || chunksArr.length() == 0 || targetSha.isEmpty()) {
                return downloadPoolFileDirect(host, port, remoteRel, destRel, expectedSha, baseSha, sc, token, deviceId, updatedAt, originId, originName);
            }

            List<FastCdc.Chunk> remoteChunks = new ArrayList<>();
            for (int i = 0; i < chunksArr.length(); i++) {
                JSONObject co = chunksArr.getJSONObject(i);
                remoteChunks.add(new FastCdc.Chunk(co.getLong("o"), co.getInt("l"), co.getString("h")));
            }

            // Build reusable local chunk lookup from existing basis file
            Map<String, FastCdc.Chunk> basisIndex = new HashMap<>();
            File basisLocalFile = null;
            Uri basisSafUri = null;
            if (localBasis != null) {
                String bRel = localBasis.relPath != null ? localBasis.relPath : destRel;
                if (useSaf()) {
                    basisSafUri = findSafDocByRelPath(Uri.parse(getActiveTreeUri()), bRel);
                } else {
                    File bf = new File(getDefaultPoolDir(), bRel);
                    if (bf.isFile()) basisLocalFile = bf;
                }
                List<FastCdc.Chunk> bChunks = localBasis.chunks;
                if ((bChunks == null || bChunks.isEmpty()) && (basisLocalFile != null || basisSafUri != null)) {
                    StreamTarget st = openPoolFileForRead(bRel);
                    if (st != null) bChunks = FastCdc.hashAndChunk(st.in, st.size, true).chunks;
                }
                if (bChunks != null) {
                    for (FastCdc.Chunk bc : bChunks) {
                        if (!basisIndex.containsKey(bc.sha256)) basisIndex.put(bc.sha256, bc);
                    }
                }
            }

            String tag = targetSha.substring(0, Math.min(16, targetSha.length()));
            File partFile = new File(getPartDir(), ".landrop-part-" + tag);
            File sidecar = new File(getPartDir(), ".landrop-part-" + tag + ".json");
            Set<Integer> doneSet = new HashSet<>();
            if (partFile.exists() && sidecar.exists()) {
                try {
                    JSONObject prev = new JSONObject(readAllUtf8(new FileInputStream(sidecar), 262144));
                    if (targetSha.equalsIgnoreCase(prev.optString("targetSha", "")) && prev.optLong("totalSize", -1) == targetSize) {
                        JSONArray arr = prev.optJSONArray("done");
                        if (arr != null) for (int i = 0; i < arr.length(); i++) doneSet.add(arr.getInt(i));
                    }
                } catch (Exception ignored) {}
            }

            // For SAF basis reuse, read needed local basis chunks in a single sequential pass if any overlap
            Map<String, byte[]> safReusedChunks = new HashMap<>();
            if (basisSafUri != null && !basisIndex.isEmpty()) {
                Set<String> needed = new HashSet<>();
                for (int i = 0; i < remoteChunks.size(); i++) {
                    if (!doneSet.contains(i) && basisIndex.containsKey(remoteChunks.get(i).sha256)) {
                        needed.add(remoteChunks.get(i).sha256);
                    }
                }
                if (!needed.isEmpty()) {
                    List<FastCdc.Chunk> toRead = new ArrayList<>();
                    for (String h : needed) toRead.add(basisIndex.get(h));
                    Collections.sort(toRead, (a, b) -> Long.compare(a.offset, b.offset));
                    try (InputStream bis = ctx.getContentResolver().openInputStream(basisSafUri)) {
                        if (bis != null) {
                            long curPos = 0;
                            for (FastCdc.Chunk bc : toRead) {
                                if (bc.offset > curPos) skipFully(bis, bc.offset - curPos);
                                curPos = bc.offset;
                                byte[] data = readExactBytes(bis, bc.length);
                                curPos += data.length;
                                if (data.length == bc.length && bc.sha256.equalsIgnoreCase(sha256Bytes(data))) {
                                    safReusedChunks.put(bc.sha256, data);
                                }
                            }
                        }
                    } catch (Exception ignored) {}
                }
            }

            try (RandomAccessFile partRaf = new RandomAccessFile(partFile, "rw");
                 RandomAccessFile basisRaf = (basisLocalFile != null) ? new RandomAccessFile(basisLocalFile, "r") : null) {
                for (int i = 0; i < remoteChunks.size(); i++) {
                    FastCdc.Chunk rc = remoteChunks.get(i);
                    if (doneSet.contains(i)) {
                        if (partRaf.length() >= rc.offset + rc.length) {
                            byte[] check = new byte[rc.length];
                            partRaf.seek(rc.offset);
                            partRaf.readFully(check);
                            if (rc.sha256.equalsIgnoreCase(sha256Bytes(check))) continue;
                        }
                        doneSet.remove(i);
                    }

                    byte[] chunkData = null;
                    if (safReusedChunks.containsKey(rc.sha256)) {
                        chunkData = safReusedChunks.remove(rc.sha256);
                    } else if (basisRaf != null && basisIndex.containsKey(rc.sha256)) {
                        FastCdc.Chunk hit = basisIndex.get(rc.sha256);
                        if (hit.length == rc.length && basisRaf.length() >= hit.offset + hit.length) {
                            byte[] cand = new byte[hit.length];
                            basisRaf.seek(hit.offset);
                            basisRaf.readFully(cand);
                            if (rc.sha256.equalsIgnoreCase(sha256Bytes(cand))) {
                                chunkData = cand;
                            }
                        }
                    }

                    if (chunkData == null) {
                        for (int attempt = 0; attempt < 3; attempt++) {
                            byte[] fetched = fetchFileRange(host, port, remoteRel, rc.offset, rc.offset + rc.length - 1, sc, token, deviceId);
                            if (fetched != null && fetched.length == rc.length && rc.sha256.equalsIgnoreCase(sha256Bytes(fetched))) {
                                chunkData = fetched;
                                break;
                            }
                        }
                        if (chunkData == null) {
                            saveResumeSidecar(sidecar, targetSha, targetSize, doneSet);
                            return null;
                        }
                    }

                    partRaf.seek(rc.offset);
                    partRaf.write(chunkData);
                    doneSet.add(i);
                    saveResumeSidecar(sidecar, targetSha, targetSize, doneSet);
                }
                partRaf.setLength(targetSize);
            }

            String finalSha = sha256Stream(new FileInputStream(partFile));
            if (!targetSha.equalsIgnoreCase(finalSha)) {
                partFile.delete();
                sidecar.delete();
                return null;
            }

            long mtime = commitFileToPool(partFile, destRel);
            sidecar.delete();
            if (partFile.exists()) partFile.delete();
            if (mtime < 0) return null;

            PoolEntry pe = new PoolEntry();
            pe.relPath = destRel;
            pe.sha256 = finalSha;
            pe.baseSha256 = baseSha != null ? baseSha : "";
            pe.size = targetSize;
            pe.mtimeMs = mtime;
            pe.updatedAt = updatedAt > 0 ? updatedAt : System.currentTimeMillis();
            pe.originDeviceId = originId;
            pe.originName = originName;
            pe.chunks = remoteChunks;
            pe.deleted = false;
            pe.deletedAt = 0;
            return pe;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Direct streaming download for small (<1MB) files or legacy peers without chunk maps.
     * Streams straight to SAF/Pool destination without cacheDir double-copy!
     */
    private PoolEntry downloadPoolFileDirect(String host, int port, String remoteRel, String destRel,
                                             String expectedSha, String baseSha, SSLContext sc, String token, String deviceId,
                                             long updatedAt, String originId, String originName) {
        try {
            String url = "https://" + host + ":" + port + "/api/pool/file?path=" + URLEncoder.encode(remoteRel, "UTF-8") + poolQueryParam("&");
            HttpsURLConnection conn = openConn(url, "GET", sc, 30000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("X-Device-Id", deviceId);
            try {
                if (conn.getResponseCode() != 200) return null;
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long total = 0;
                long mtime;
                String actualSha;

                if (useSaf()) {
                    Uri target = openOrCreateSafTarget(destRel);
                    if (target == null) return null;
                    try (InputStream is = conn.getInputStream();
                         OutputStream os = ctx.getContentResolver().openOutputStream(target, "wt")) {
                        if (os == null) return null;
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = is.read(buf)) > 0) {
                            os.write(buf, 0, n);
                            md.update(buf, 0, n);
                            total += n;
                        }
                    }
                    actualSha = TransferClient.bytesToHex(md.digest());
                    if (expectedSha != null && !expectedSha.isEmpty() && !expectedSha.equalsIgnoreCase(actualSha)) {
                        try { DocumentsContract.deleteDocument(ctx.getContentResolver(), target); } catch (Exception ignored) {}
                        return null;
                    }
                    mtime = querySafLastModified(target);
                } else {
                    File dest = new File(getDefaultPoolDir(), destRel);
                    File parent = dest.getParentFile();
                    if (parent != null && !parent.exists()) parent.mkdirs();
                    File tmp = new File(parent, ".landrop-tmp-pool-" + System.currentTimeMillis());
                    try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(tmp)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = is.read(buf)) > 0) {
                            fos.write(buf, 0, n);
                            md.update(buf, 0, n);
                            total += n;
                        }
                    }
                    actualSha = TransferClient.bytesToHex(md.digest());
                    if (expectedSha != null && !expectedSha.isEmpty() && !expectedSha.equalsIgnoreCase(actualSha)) {
                        tmp.delete();
                        return null;
                    }
                    if (dest.exists()) dest.delete();
                    if (!tmp.renameTo(dest)) {
                        try (FileInputStream fis = new FileInputStream(tmp); FileOutputStream fos = new FileOutputStream(dest)) {
                            byte[] buf = new byte[65536];
                            int n;
                            while ((n = fis.read(buf)) > 0) fos.write(buf, 0, n);
                        }
                        tmp.delete();
                    }
                    mtime = dest.lastModified();
                }

                PoolEntry pe = new PoolEntry();
                pe.relPath = destRel;
                pe.sha256 = (expectedSha != null && !expectedSha.isEmpty()) ? expectedSha : actualSha;
                pe.baseSha256 = baseSha != null ? baseSha : "";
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

    private byte[] fetchFileRange(String host, int port, String remoteRel, long start, long end,
                                  SSLContext sc, String token, String deviceId) {
        try {
            String url = "https://" + host + ":" + port + "/api/pool/file?path=" + URLEncoder.encode(remoteRel, "UTF-8") + poolQueryParam("&");
            HttpsURLConnection conn = openConn(url, "GET", sc, 30000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("X-Device-Id", deviceId);
            conn.setRequestProperty("Range", "bytes=" + start + "-" + end);
            try {
                int code = conn.getResponseCode();
                if (code != 206 && code != 200) return null;
                int expectedLen = (int) (end - start + 1);
                try (InputStream is = conn.getInputStream()) {
                    if (code == 200) {
                        skipFully(is, start);
                        return readExactBytes(is, expectedLen);
                    }
                    return readExactBytes(is, expectedLen);
                }
            } finally {
                conn.disconnect();
            }
        } catch (Exception e) {
            return null;
        }
    }

    private Uri openOrCreateSafTarget(String destRel) throws Exception {
        Uri treeUri = Uri.parse(getActiveTreeUri());
        String[] segs = destRel.split("/");
        String parentDocId = DocumentsContract.getTreeDocumentId(treeUri);
        for (int i = 0; i < segs.length - 1; i++) {
            parentDocId = ensureSafSubdir(treeUri, parentDocId, segs[i]);
            if (parentDocId == null) return null;
        }
        String fileName = segs[segs.length - 1];
        Uri existing = findSafChild(treeUri, parentDocId, fileName);
        if (existing != null) return existing;
        return DocumentsContract.createDocument(
                ctx.getContentResolver(),
                DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId),
                StorageHelper.guessMimeType(fileName),
                fileName);
    }

    private long commitFileToPool(File src, String destRel) throws Exception {
        if (useSaf()) {
            Uri target = openOrCreateSafTarget(destRel);
            if (target == null) return -1;
            try (InputStream is = new FileInputStream(src);
                 OutputStream os = ctx.getContentResolver().openOutputStream(target, "wt")) {
                if (os == null) return -1;
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
            }
            return querySafLastModified(target);
        } else {
            File dest = new File(getDefaultPoolDir(), destRel);
            File parent = dest.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            if (dest.exists()) dest.delete();
            if (!src.renameTo(dest)) {
                try (InputStream is = new FileInputStream(src); FileOutputStream os = new FileOutputStream(dest)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
            return dest.lastModified();
        }
    }

    private static void saveResumeSidecar(File sidecar, String targetSha, long totalSize, Set<Integer> done) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("targetSha", targetSha);
            obj.put("totalSize", totalSize);
            JSONArray arr = new JSONArray();
            for (Integer idx : done) arr.put(idx);
            obj.put("done", arr);
            try (FileOutputStream fos = new FileOutputStream(sidecar)) {
                fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    public void permanentDeleteFile(String rawRelPath) {
        if (isRoot && !"default".equals(getActivePoolId())) {
            PoolSyncManager mgr = getPoolManager(getActivePoolId());
            if (mgr != null) { mgr.permanentDeleteFile(rawRelPath); emitStatus(); return; }
        }
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return;
        permanentDeleteLocalOnly(rel);
        long now = System.currentTimeMillis();
        currentRev += 1;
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
        e.rev = currentRev;
        e.chunks = null;
        e.originDeviceId = config.getDeviceId();
        e.originName = config.getDeviceName();
        entries.put(rel, e);
        saveState();
        emitStatus();
        if (getPoolConfig().enabled) {
            syncSelf();
        }
    }

    public Uri getViewUriForFile(String rawRelPath) {
        if (isRoot && !"default".equals(getActivePoolId())) {
            PoolSyncManager mgr = getPoolManager(getActivePoolId());
            if (mgr != null) return mgr.getViewUriForFile(rawRelPath);
        }
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        if (useSaf()) {
            return findSafDocByRelPath(Uri.parse(getActiveTreeUri()), rel);
        }
        File f = new File(getDefaultPoolDir(), rel);
        return f.exists() ? Uri.fromFile(f) : null;
    }

    public File getLocalFile(String rawRelPath) {
        if (isRoot && !"default".equals(getActivePoolId())) {
            PoolSyncManager mgr = getPoolManager(getActivePoolId());
            if (mgr != null) return mgr.getLocalFile(rawRelPath);
        }
        if (useSaf()) return null;
        String rel = normalizeRelPath(rawRelPath);
        if (rel == null) return null;
        File f = new File(getDefaultPoolDir(), rel);
        return f.exists() ? f : null;
    }

    private void permanentDeleteLocalOnly(String relPath) {
        try {
            if (useSaf()) {
                Uri treeUri = Uri.parse(getActiveTreeUri());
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
                Uri treeUri = Uri.parse(getActiveTreeUri());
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

    private long querySafLastModified(Uri docUri) {
        try (Cursor c = ctx.getContentResolver().query(
                docUri, new String[]{DocumentsContract.Document.COLUMN_LAST_MODIFIED}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) {
                long lm = c.getLong(0);
                if (lm > 0) return lm;
            }
        } catch (Exception ignored) {}
        return System.currentTimeMillis();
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

    private static String sha256Bytes(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return TransferClient.bytesToHex(md.digest(data));
    }

    private static void skipFully(InputStream is, long bytes) throws Exception {
        long rem = bytes;
        byte[] buf = new byte[65536];
        while (rem > 0) {
            long s = is.skip(rem);
            if (s > 0) rem -= s;
            else {
                int r = is.read(buf, 0, (int) Math.min(buf.length, rem));
                if (r <= 0) break;
                rem -= r;
            }
        }
    }

    private static byte[] readExactBytes(InputStream is, int length) throws Exception {
        byte[] out = new byte[length];
        int pos = 0;
        while (pos < length) {
            int n = is.read(out, pos, length - pos);
            if (n <= 0) break;
            pos += n;
        }
        return pos == length ? out : Arrays.copyOf(out, pos);
    }

    private static String readAllUtf8(InputStream is, int maxBytes) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int total = 0;
        try (InputStream in = is) {
            int n;
            while ((n = in.read(buf)) > 0 && total < maxBytes) {
                int take = Math.min(n, maxBytes - total);
                bos.write(buf, 0, take);
                total += take;
            }
        }
        return bos.toString("UTF-8");
    }

    private static JSONObject getJson(String url, SSLContext sc, String token, String deviceId) throws Exception {
        HttpsURLConnection conn = openConn(url, "GET", sc, 15000);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("X-Device-Id", deviceId);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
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
        try {
            JSONObject root = new JSONObject(readAllUtf8(new FileInputStream(stateFile), 16 * 1024 * 1024));
            JSONObject entriesObj;
            if (root.optInt("version", 1) == 2 && root.has("entries")) {
                sessionId = root.optString("sessionId", UUID.randomUUID().toString());
                currentRev = root.optLong("currentRev", 0);
                entriesObj = root.getJSONObject("entries");
            } else {
                entriesObj = root;
            }
            Iterator<String> it = entriesObj.keys();
            while (it.hasNext()) {
                String k = it.next();
                JSONObject o = entriesObj.getJSONObject(k);
                PoolEntry e = new PoolEntry();
                e.relPath = o.optString("relPath", k);
                e.sha256 = o.optString("sha256", "");
                e.baseSha256 = o.optString("baseSha256", "");
                e.size = o.optLong("size", 0);
                e.mtimeMs = o.optLong("mtimeMs", 0);
                e.updatedAt = o.optLong("updatedAt", 0);
                e.rev = o.optLong("rev", 0);
                if (e.rev <= 0) { currentRev += 1; e.rev = currentRev; }
                else if (e.rev > currentRev) currentRev = e.rev;
                e.originDeviceId = o.optString("originDeviceId", "");
                e.originName = o.optString("originName", "");
                e.deleted = o.optBoolean("deleted", false);
                e.permanentDelete = o.optBoolean("permanentDelete", false);
                e.deletedAt = o.optLong("deletedAt", 0);
                JSONArray cArr = o.optJSONArray("chunks");
                if (cArr != null && cArr.length() > 0) {
                    List<FastCdc.Chunk> list = new ArrayList<>();
                    for (int i = 0; i < cArr.length(); i++) {
                        JSONObject co = cArr.getJSONObject(i);
                        list.add(new FastCdc.Chunk(co.getLong("o"), co.getInt("l"), co.getString("h")));
                    }
                    e.chunks = list;
                }
                entries.put(e.relPath, e);
            }
        } catch (Exception ignored) {}
    }

    private synchronized void saveState() {
        try {
            JSONObject entriesObj = new JSONObject();
            for (PoolEntry e : entries.values()) {
                JSONObject o = new JSONObject();
                o.put("relPath", e.relPath);
                o.put("sha256", e.sha256 == null ? "" : e.sha256);
                o.put("baseSha256", e.baseSha256 == null ? "" : e.baseSha256);
                o.put("size", e.size);
                o.put("mtimeMs", e.mtimeMs);
                o.put("updatedAt", e.updatedAt);
                o.put("rev", e.rev);
                o.put("originDeviceId", e.originDeviceId == null ? "" : e.originDeviceId);
                o.put("originName", e.originName == null ? "" : e.originName);
                o.put("deleted", e.deleted);
                o.put("permanentDelete", e.permanentDelete);
                o.put("deletedAt", e.deletedAt);
                if (e.chunks != null && !e.chunks.isEmpty()) {
                    JSONArray cArr = new JSONArray();
                    for (FastCdc.Chunk c : e.chunks) {
                        JSONObject co = new JSONObject();
                        co.put("o", c.offset);
                        co.put("l", c.length);
                        co.put("h", c.sha256);
                        cArr.put(co);
                    }
                    o.put("chunks", cArr);
                }
                entriesObj.put(e.relPath, o);
            }
            JSONObject root = new JSONObject();
            root.put("version", 2);
            root.put("sessionId", sessionId);
            root.put("currentRev", currentRev);
            root.put("entries", entriesObj);
            try (FileOutputStream fos = new FileOutputStream(stateFile)) {
                fos.write(root.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    public void emitStatus() {
        if (!isRoot) return;
        PoolSyncManager activeMgr = getPoolManager(getActivePoolId());
        if (activeMgr == null) activeMgr = this;
        List<PoolEntry> active = new ArrayList<>();
        long bytes = 0;
        for (PoolEntry e : activeMgr.entries.values()) {
            if (!e.deleted) {
                active.add(e);
                bytes += e.size;
            }
        }
        active.sort((a, b) -> Long.compare(b.updatedAt, a.updatedAt));
        if (listener != null) listener.onPoolUpdated(active, bytes, activeMgr.lastStatus);
    }
}
