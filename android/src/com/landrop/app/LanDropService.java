package com.landrop.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;

public class LanDropService extends Service {
    public interface UiListener {
        void onPeersUpdated(List<DiscoveryManager.Peer> peers);
        void onPinUpdated(String pin);
        void onIncomingTransfer(String transferId, String fromName, int fileCount, long totalBytes);
        void onReceiveProgress(String fileName, String fromName, long received, long total, boolean done);
        void onPoolUpdated(List<PoolSyncManager.PoolEntry> activeFiles, long totalBytes, String statusText);
        void onSecretsUpdated(List<SecretVault.SecretMeta> secrets);
        void onSecretReceived(SecretVault.SecretMeta meta);
        void onLog(String msg);
    }

    public static class TransferRecord {
        public String transferId;
        public String fromDeviceId;
        public String fromName;
        public volatile String status; // pending | accepted | declined | completed
        public final Map<String, FileMeta> files = new ConcurrentHashMap<>();
    }

    public static class FileMeta {
        public String id;
        public String name;
        public long size;
    }

    public class LocalBinder extends Binder {
        public LanDropService getService() { return LanDropService.this; }
    }

    private static final String CHANNEL_ID = "landrop_channel";
    private final IBinder binder = new LocalBinder();
    private ConfigStore config;
    private TlsHelper tls;
    private DiscoveryManager discovery;
    private PoolSyncManager poolSync;
    private SecretVault secretVault;
    private SSLServerSocket serverSocket;
    private WifiManager.MulticastLock multicastLock;
    private ExecutorService pool;
    private volatile boolean running = false;
    private volatile boolean uiForeground = false;
    private volatile long lastPoolNotifyAt = 0;
    private volatile UiListener uiListener;
    private volatile String currentPin;
    private volatile long pinExpiresAt;
    private final Map<String, TransferRecord> transfers = new ConcurrentHashMap<>();

    @Override
    public void onCreate() {
        super.onCreate();
        config = new ConfigStore(this);
        regeneratePin();
        createNotificationChannel();
        startForeground(1, buildNotification("Listening over TLS on port " + config.getPort()));

        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                multicastLock = wm.createMulticastLock("lanDrop-discovery");
                multicastLock.setReferenceCounted(false);
            }
        } catch (Exception ignored) {}

        pool = Executors.newCachedThreadPool();
        pool.execute(() -> {
            try {
                tls = TlsHelper.loadOrCreate(this, config.getDeviceId());
                discovery = new DiscoveryManager(config, tls.fingerprint, peers -> {
                    UiListener l = uiListener;
                    if (l != null) l.onPeersUpdated(peers);
                });
                discovery.setForegroundMode(uiForeground);
                discovery.start();

                poolSync = new PoolSyncManager(this, config, discovery, (files, bytes, st) -> {
                    UiListener l = uiListener;
                    if (l != null) l.onPoolUpdated(files, bytes, st);
                });
                poolSync.setForegroundMode(uiForeground);
                poolSync.start();

                secretVault = new SecretVault(secrets -> {
                    UiListener l = uiListener;
                    if (l != null) l.onSecretsUpdated(secrets);
                });

                startAcceptLoop();
            } catch (Exception e) {
                if (running) emitLog("Server error: " + e.getMessage());
            }
        });
    }

    private void startAcceptLoop() {
        running = true;
        String requestedBind = config.getBindAddress();
        String actualBind = requestedBind;
        try {
            serverSocket = (SSLServerSocket) tls.serverSslContext.getServerSocketFactory().createServerSocket();
            serverSocket.setReuseAddress(true);
            try {
                serverSocket.bind(new java.net.InetSocketAddress(requestedBind, config.getPort()));
            } catch (Exception bindErr) {
                actualBind = "0.0.0.0";
                serverSocket.bind(new java.net.InetSocketAddress("0.0.0.0", config.getPort()));
            }
            emitLog("TLS 1.3 receiver active on " + actualBind + ":" + config.getPort());

            while (running) {
                SSLSocket client = (SSLSocket) serverSocket.accept();
                pool.execute(() -> handleClient(client));
            }
        } catch (Exception e) {
            if (running) emitLog("Server error: " + e.getMessage());
        }
    }

    public void rebindServer(String newBindAddress) {
        config.setBindAddress(newBindAddress);
        running = false;
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
            serverSocket = null;
        }
        pool.execute(() -> {
            if (tls == null) return;
            startAcceptLoop();
        });
        if (discovery != null) {
            pool.execute(() -> {
                discovery.broadcastPresence();
                discovery.pollSavedPeers();
            });
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (secretVault != null) secretVault.burnAll();
        if (poolSync != null) poolSync.stop();
        if (discovery != null) discovery.stop();
        if (multicastLock != null && multicastLock.isHeld()) {
            try { multicastLock.release(); } catch (Exception ignored) {}
        }
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
        }
        if (pool != null) pool.shutdownNow();
        super.onDestroy();
    }

    public void setUiForeground(boolean foreground) {
        this.uiForeground = foreground;
        try {
            if (multicastLock != null) {
                if (foreground && !multicastLock.isHeld()) {
                    multicastLock.acquire();
                } else if (!foreground && multicastLock.isHeld()) {
                    multicastLock.release();
                }
            }
        } catch (Exception ignored) {}
        if (discovery != null) discovery.setForegroundMode(foreground);
        if (poolSync != null) poolSync.setForegroundMode(foreground);
    }

    public void setUiListener(UiListener l) {
        this.uiListener = l;
        if (l != null && discovery != null) {
            l.onPeersUpdated(discovery.listPeers());
        }
        if (l != null && poolSync != null) {
            poolSync.emitStatus();
        }
        if (l != null && secretVault != null) {
            secretVault.emitUpdate();
        }
    }

    public ConfigStore getConfig() { return config; }
    public DiscoveryManager getDiscovery() { return discovery; }
    public PoolSyncManager getPoolSync() { return poolSync; }
    public SecretVault getSecretVault() { return secretVault; }
    public String getFingerprint() { return tls != null ? tls.fingerprint : "Generating..."; }

    public synchronized String getPin() {
        if (System.currentTimeMillis() > pinExpiresAt) regeneratePin();
        return currentPin;
    }

    public synchronized String regeneratePin() {
        int num = new SecureRandom().nextInt(1_000_000);
        currentPin = String.format(Locale.US, "%06d", num);
        pinExpiresAt = System.currentTimeMillis() + 5 * 60 * 1000L;
        UiListener l = uiListener;
        if (l != null) l.onPinUpdated(currentPin);
        return currentPin;
    }

    public void respondToTransfer(String transferId, boolean accept) {
        TransferRecord rec = transfers.get(transferId);
        if (rec != null && "pending".equals(rec.status)) {
            rec.status = accept ? "accepted" : "declined";
        }
    }

    private void handleClient(SSLSocket socket) {
        try (SSLSocket s = socket) {
            s.setSoTimeout(60_000);
            BufferedInputStream in = new BufferedInputStream(s.getInputStream(), 65536);
            OutputStream out = s.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            String rawTarget = parts[1];
            String path = rawTarget;
            String query = "";
            int q = rawTarget.indexOf('?');
            if (q >= 0) {
                path = rawTarget.substring(0, q);
                query = rawTarget.substring(q + 1);
            }

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
                }
            }

            long contentLength = 0;
            if (headers.containsKey("content-length")) {
                contentLength = Long.parseLong(headers.get("content-length"));
            }

            if ("GET".equals(method) && "/api/info".equals(path)) {
                JSONObject info = new JSONObject();
                info.put("app", "LanDrop");
                info.put("protocolVersion", 1);
                info.put("deviceId", config.getDeviceId());
                info.put("name", config.getDeviceName());
                info.put("platform", "Android");
                info.put("fingerprint", tls.fingerprint);
                JSONArray tagArr = new JSONArray();
                for (String t : config.getDeviceTags()) tagArr.put(t);
                info.put("tags", tagArr);
                String bindAddr = config.getBindAddress();
                info.put("autoAccept", config.isAutoAccept());
                info.put("bindAddress", bindAddr);
                info.put("bindLocked", !"0.0.0.0".equals(bindAddr));
                writeJson(out, 200, info);
                return;
            }

            if ("POST".equals(method) && "/api/pair".equals(path)) {
                handlePair(in, out, contentLength);
                return;
            }

            if ("POST".equals(method) && "/api/announce".equals(path)) {
                handleAnnounce(in, out, contentLength, socket.getInetAddress() != null ? socket.getInetAddress().getHostAddress() : "");
                return;
            }

            if ("POST".equals(method) && "/api/transfer/prepare".equals(path)) {
                handlePrepare(in, out, headers, contentLength);
                return;
            }

            if ("GET".equals(method) && path.startsWith("/api/transfer/status/")) {
                String tid = path.substring("/api/transfer/status/".length());
                handleStatus(out, headers, tid);
                return;
            }

            if ("POST".equals(method) && path.startsWith("/api/transfer/upload/")) {
                String rest = path.substring("/api/transfer/upload/".length());
                String[] segs = rest.split("/");
                if (segs.length == 2) {
                    handleUpload(in, out, headers, contentLength, segs[0], segs[1]);
                    return;
                }
            }

            if ("GET".equals(method) && "/api/pool/list".equals(path)) {
                handlePoolList(out, headers);
                return;
            }

            if ("GET".equals(method) && "/api/pool/manifest".equals(path)) {
                handlePoolManifest(out, headers, query);
                return;
            }

            if ("GET".equals(method) && "/api/pool/chunks".equals(path)) {
                handlePoolChunks(out, headers, query);
                return;
            }

            if ("GET".equals(method) && "/api/pool/file".equals(path)) {
                handlePoolFile(out, headers, query);
                return;
            }

            if ("POST".equals(method) && "/api/pool/notify".equals(path)) {
                handlePoolNotify(out, headers, query);
                return;
            }

            if ("POST".equals(method) && "/api/secret/send".equals(path)) {
                handleSecretSend(in, out, headers, contentLength);
                return;
            }

            writeJson(out, 404, new JSONObject().put("error", "Not found"));
        } catch (Exception ignored) {}
    }

    private void handleSecretSend(InputStream in, OutputStream out, Map<String, String> headers, long len) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        if (secretVault == null) {
            writeJson(out, 503, new JSONObject().put("error", "Secret vault unavailable"));
            return;
        }
        JSONObject body = new JSONObject(new String(readExact(in, (int) Math.min(len, 65536)), StandardCharsets.UTF_8));
        String secretId = body.optString("secretId", "");
        int ttlSeconds = body.optInt("ttlSeconds", 300);
        boolean burnAfterRead = body.optBoolean("burnAfterRead", false);
        String salt = body.optString("salt", "");
        String iv = body.optString("iv", "");
        String ciphertext = body.optString("ciphertext", "");
        String tag = body.optString("tag", "");
        if (secretId.isEmpty() || salt.isEmpty() || iv.isEmpty() || ciphertext.isEmpty() || tag.isEmpty()) {
            writeJson(out, 400, new JSONObject().put("error", "Invalid encrypted secret envelope"));
            return;
        }

        JSONObject payload;
        try {
            payload = SecretVault.decryptEnvelope(sender.incomingToken, secretId, ttlSeconds, salt, iv, ciphertext, tag);
        } catch (Exception e) {
            writeJson(out, 422, new JSONObject().put("error", "AES-256-GCM verification failed"));
            return;
        }

        SecretVault.SecretMeta meta = secretVault.storeIncoming(
                secretId, sender.deviceId, sender.name, ttlSeconds, burnAfterRead, payload);
        UiListener l = uiListener;
        if (l != null) l.onSecretReceived(meta);
        emitLog("Received encrypted secret \"" + meta.label + "\" from " + sender.name);

        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("secretId", meta.secretId);
        resp.put("expiresAt", meta.expiresAt);
        writeJson(out, 200, resp);
    }

    private static String queryParam(String query, String key) {
        if (query == null || query.isEmpty()) return "";
        String prefix = key + "=";
        for (String kv : query.split("&")) {
            if (kv.startsWith(prefix)) {
                try { return java.net.URLDecoder.decode(kv.substring(prefix.length()), "UTF-8"); } catch (Exception ignored) {}
            }
        }
        return "";
    }

    private void handlePoolList(OutputStream out, Map<String, String> headers) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        if (poolSync == null) {
            writeJson(out, 200, new JSONObject().put("deviceId", config.getDeviceId()).put("deviceName", config.getDeviceName()).put("pools", new JSONArray()));
            return;
        }
        writeJson(out, 200, poolSync.buildPoolListJson(sender.deviceId));
    }

    private void handlePoolManifest(OutputStream out, Map<String, String> headers, String query) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        if (poolSync == null) {
            writeJson(out, 200, new JSONObject().put("enabled", false).put("files", new JSONArray()));
            return;
        }
        String poolId = queryParam(query, "poolId");
        if (poolId.isEmpty()) poolId = "default";
        long sinceRev = 0;
        String sr = queryParam(query, "sinceRev");
        if (!sr.isEmpty()) { try { sinceRev = Long.parseLong(sr); } catch (Exception ignored) {} }
        String sessionId = queryParam(query, "sessionId");
        writeJson(out, 200, poolSync.buildManifestJson(poolId, sender.deviceId, sinceRev, sessionId));
    }

    private void handlePoolChunks(OutputStream out, Map<String, String> headers, String query) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        String relPath = queryParam(query, "path");
        String poolId = queryParam(query, "poolId");
        if (poolId.isEmpty()) poolId = "default";
        if (poolSync == null || relPath.isEmpty()) {
            writeJson(out, 404, new JSONObject().put("error", "Not found"));
            return;
        }
        JSONObject payload = poolSync.buildChunksJson(poolId, sender.deviceId, relPath);
        if (payload == null) {
            writeJson(out, 404, new JSONObject().put("error", "Pool file not found"));
            return;
        }
        writeJson(out, 200, payload);
    }

    private void handlePoolFile(OutputStream out, Map<String, String> headers, String query) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        String relPath = queryParam(query, "path");
        String poolId = queryParam(query, "poolId");
        if (poolId.isEmpty()) poolId = "default";
        if (poolSync == null || relPath.isEmpty()) {
            writeJson(out, 404, new JSONObject().put("error", "Not found"));
            return;
        }
        PoolSyncManager.StreamTarget target = poolSync.openPoolFileForRead(poolId, sender.deviceId, relPath);
        if (target == null) {
            writeJson(out, 404, new JSONObject().put("error", "Pool file not found"));
            return;
        }

        // Parse optional HTTP Range: bytes=start-end for FastCDC delta & resumable transfers
        long start = 0;
        long end = target.size > 0 ? target.size - 1 : -1;
        boolean isRange = false;
        String rangeHdr = headers.get("range");
        if (rangeHdr != null && rangeHdr.toLowerCase(Locale.US).startsWith("bytes=") && target.size > 0) {
            String spec = rangeHdr.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash > 0) {
                try {
                    long rs = Long.parseLong(spec.substring(0, dash).trim());
                    String endPart = spec.substring(dash + 1).trim();
                    long re = endPart.isEmpty() ? (target.size - 1) : Math.min(Long.parseLong(endPart), target.size - 1);
                    if (rs >= 0 && rs <= re && rs < target.size) {
                        start = rs;
                        end = re;
                        isRange = true;
                    }
                } catch (Exception ignored) {}
            }
        }

        try (InputStream is = target.in) {
            StringBuilder hdr = new StringBuilder();
            if (isRange) {
                long len = end - start + 1;
                hdr.append("HTTP/1.1 206 Partial Content\r\n");
                hdr.append("Content-Type: application/octet-stream\r\n");
                hdr.append("Accept-Ranges: bytes\r\n");
                hdr.append("Content-Range: bytes ").append(start).append("-").append(end).append("/").append(target.size).append("\r\n");
                hdr.append("Content-Length: ").append(len).append("\r\n");
                if (target.sha256 != null && !target.sha256.isEmpty()) hdr.append("X-File-Sha256: ").append(target.sha256).append("\r\n");
                hdr.append("Connection: close\r\n\r\n");
                out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));

                // Skip to start offset reliably
                long toSkip = start;
                byte[] skipBuf = new byte[65536];
                while (toSkip > 0) {
                    long skipped = is.skip(toSkip);
                    if (skipped > 0) {
                        toSkip -= skipped;
                    } else {
                        int r = is.read(skipBuf, 0, (int) Math.min(skipBuf.length, toSkip));
                        if (r <= 0) break;
                        toSkip -= r;
                    }
                }
                long remaining = len;
                byte[] buf = new byte[65536];
                while (remaining > 0) {
                    int n = is.read(buf, 0, (int) Math.min(buf.length, remaining));
                    if (n <= 0) break;
                    out.write(buf, 0, n);
                    remaining -= n;
                }
                out.flush();
            } else {
                hdr.append("HTTP/1.1 200 OK\r\n");
                hdr.append("Content-Type: application/octet-stream\r\n");
                hdr.append("Accept-Ranges: bytes\r\n");
                if (target.size >= 0) hdr.append("Content-Length: ").append(target.size).append("\r\n");
                if (target.sha256 != null && !target.sha256.isEmpty()) hdr.append("X-File-Sha256: ").append(target.sha256).append("\r\n");
                hdr.append("Connection: close\r\n\r\n");
                out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
                out.flush();
            }
        }
    }

    private void handlePoolNotify(OutputStream out, Map<String, String> headers, String query) throws Exception {
        if (authenticate(headers) == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        writeJson(out, 200, new JSONObject().put("ok", true));
        long now = System.currentTimeMillis();
        if (poolSync != null && poolSync.hasAnyEnabledPool() && (now - lastPoolNotifyAt >= 3_000L)) {
            lastPoolNotifyAt = now;
            pool.execute(() -> poolSync.syncNow(false));
        }
    }

    private void handleAnnounce(InputStream in, OutputStream out, long len, String remoteIp) throws Exception {
        JSONObject body = new JSONObject(new String(readExact(in, (int) Math.min(len, 65536)), StandardCharsets.UTF_8));
        final List<ConfigStore.SavedPeer> toProbe = new java.util.ArrayList<>();
        String host = body.optString("host", remoteIp);
        int port = body.optInt("port", ConfigStore.DEFAULT_PORT);
        String name = body.optString("name", host);
        if (host != null && !host.isEmpty() && DiscoveryManager.isTailscaleIp(host)) {
            config.addSavedPeer(host, port, name);
            ConfigStore.SavedPeer sp = new ConfigStore.SavedPeer();
            sp.host = host;
            sp.port = port;
            sp.label = name;
            toProbe.add(sp);
        }
        JSONArray known = body.optJSONArray("knownPeers");
        if (known != null) {
            for (int i = 0; i < Math.min(known.length(), 20); i++) {
                JSONObject kp = known.optJSONObject(i);
                if (kp == null) continue;
                String kh = kp.optString("host", "");
                if (DiscoveryManager.isTailscaleIp(kh)) {
                    int kport = kp.optInt("port", ConfigStore.DEFAULT_PORT);
                    String kname = kp.optString("name", kh);
                    config.addSavedPeer(kh, kport, kname);
                    ConfigStore.SavedPeer sp = new ConfigStore.SavedPeer();
                    sp.host = kh;
                    sp.port = kport;
                    sp.label = kname;
                    toProbe.add(sp);
                }
            }
        }
        writeJson(out, 200, new JSONObject().put("ok", true));
        // Only actively TLS-probe announced peers when UI is in foreground AND peer wasn't probed in last 60s.
        // Prevents background TLS handshake amplification storms when desktops poll every 15s.
        if (uiForeground && !toProbe.isEmpty() && discovery != null) {
            pool.execute(() -> {
                for (ConfigStore.SavedPeer sp : toProbe) {
                    if (discovery.wasHostProbedRecently(sp.host, 60_000L)) continue;
                    try {
                        discovery.probeAndAdd(sp.host, sp.port, true);
                    } catch (Exception ignored) {}
                }
            });
        }
    }

    private void handlePair(InputStream in, OutputStream out, long len) throws Exception {
        JSONObject body = new JSONObject(new String(readExact(in, (int) Math.min(len, 65536)), StandardCharsets.UTF_8));
        String devId = body.optString("deviceId", "");
        String pin = body.optString("pin", "").trim();
        if (devId.isEmpty() || pin.isEmpty()) {
            writeJson(out, 400, new JSONObject().put("error", "Missing deviceId or pin"));
            return;
        }
        if (!MessageDigest.isEqual(pin.getBytes(StandardCharsets.UTF_8), getPin().getBytes(StandardCharsets.UTF_8))) {
            writeJson(out, 403, new JSONObject().put("error", "Invalid pairing PIN"));
            return;
        }

        byte[] rnd = new byte[32];
        new SecureRandom().nextBytes(rnd);
        String incomingToken = TransferClient.bytesToHex(rnd);

        ConfigStore.TrustedDevice td = new ConfigStore.TrustedDevice();
        td.deviceId = devId;
        td.name = body.optString("name", "Peer");
        td.platform = body.optString("platform", "Desktop");
        td.fingerprint = body.optString("fingerprint", "");
        td.incomingToken = incomingToken;
        td.outgoingToken = body.optString("reverseToken", "");
        config.setTrustedDevice(td);
        regeneratePin();
        if (discovery != null) discovery.refreshTrustFlags();
        emitLog("Paired with " + td.name);

        JSONObject resp = new JSONObject();
        resp.put("paired", true);
        resp.put("authToken", incomingToken);
        resp.put("deviceId", config.getDeviceId());
        resp.put("name", config.getDeviceName());
        resp.put("platform", "Android");
        resp.put("fingerprint", tls.fingerprint);
        writeJson(out, 200, resp);
    }

    private ConfigStore.TrustedDevice authenticate(Map<String, String> headers) {
        String auth = headers.get("authorization");
        String devId = headers.get("x-device-id");
        if (auth == null || !auth.startsWith("Bearer ") || devId == null) return null;
        String token = auth.substring(7).trim();
        ConfigStore.TrustedDevice td = config.getTrustedDevice(devId);
        if (td == null || td.incomingToken == null || td.incomingToken.isEmpty()) return null;
        if (!MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8), td.incomingToken.getBytes(StandardCharsets.UTF_8))) {
            return null;
        }
        return td;
    }

    private void handlePrepare(InputStream in, OutputStream out, Map<String, String> headers, long len) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        JSONObject body = new JSONObject(new String(readExact(in, (int) Math.min(len, 131072)), StandardCharsets.UTF_8));
        JSONArray files = body.optJSONArray("files");
        if (files == null || files.length() == 0) {
            writeJson(out, 400, new JSONObject().put("error", "No files"));
            return;
        }

        TransferRecord rec = new TransferRecord();
        rec.transferId = UUID.randomUUID().toString();
        rec.fromDeviceId = sender.deviceId;
        rec.fromName = sender.name;
        rec.status = config.isAutoAccept() ? "accepted" : "pending";
        long totalBytes = 0;
        for (int i = 0; i < files.length(); i++) {
            JSONObject fo = files.getJSONObject(i);
            FileMeta fm = new FileMeta();
            fm.id = fo.optString("id", "f" + i);
            fm.name = StorageHelper.sanitizeFilename(fo.optString("name", "file"));
            fm.size = fo.optLong("size", 0);
            totalBytes += fm.size;
            rec.files.put(fm.id, fm);
        }
        transfers.put(rec.transferId, rec);

        if ("pending".equals(rec.status)) {
            UiListener l = uiListener;
            if (l != null) l.onIncomingTransfer(rec.transferId, rec.fromName, files.length(), totalBytes);
        }

        JSONObject resp = new JSONObject();
        resp.put("transferId", rec.transferId);
        resp.put("status", rec.status);
        writeJson(out, 200, resp);
    }

    private void handleStatus(OutputStream out, Map<String, String> headers, String tid) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        TransferRecord rec = transfers.get(tid);
        if (rec == null || !sender.deviceId.equals(rec.fromDeviceId)) {
            writeJson(out, 404, new JSONObject().put("error", "Not found"));
            return;
        }
        writeJson(out, 200, new JSONObject().put("transferId", tid).put("status", rec.status));
    }

    private void handleUpload(InputStream in, OutputStream out, Map<String, String> headers, long contentLength, String tid, String fid) throws Exception {
        ConfigStore.TrustedDevice sender = authenticate(headers);
        if (sender == null) {
            writeJson(out, 401, new JSONObject().put("error", "Unauthorized"));
            return;
        }
        TransferRecord rec = transfers.get(tid);
        if (rec == null || !sender.deviceId.equals(rec.fromDeviceId) || !"accepted".equals(rec.status)) {
            writeJson(out, 403, new JSONObject().put("error", "Transfer not accepted"));
            return;
        }
        FileMeta fm = rec.files.get(fid);
        if (fm == null) {
            writeJson(out, 404, new JSONObject().put("error", "File not found"));
            return;
        }

        String expectedSha = headers.get("x-file-sha256");
        StorageHelper.SaveTarget target = StorageHelper.openDropTarget(this, config, fm.name);
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        long remaining = contentLength;
        long received = 0;
        long lastEmit = 0;
        byte[] buf = new byte[65536];

        try (OutputStream fileOut = target.out) {
            while (remaining > 0) {
                int toRead = (int) Math.min(buf.length, remaining);
                int n = in.read(buf, 0, toRead);
                if (n <= 0) break;
                fileOut.write(buf, 0, n);
                md.update(buf, 0, n);
                remaining -= n;
                received += n;

                long now = System.currentTimeMillis();
                if (now - lastEmit > 150) {
                    lastEmit = now;
                    UiListener l = uiListener;
                    if (l != null) l.onReceiveProgress(target.displayName, rec.fromName, received, contentLength, false);
                }
            }
            fileOut.flush();
        }

        String actualSha = TransferClient.bytesToHex(md.digest());
        if (expectedSha != null && !expectedSha.isEmpty() && !expectedSha.equalsIgnoreCase(actualSha)) {
            writeJson(out, 422, new JSONObject().put("error", "SHA-256 mismatch"));
            return;
        }

        UiListener l = uiListener;
        if (l != null) l.onReceiveProgress(target.displayName, rec.fromName, received, contentLength, true);
        emitLog("Saved " + target.displayName + " from " + rec.fromName + " to " + config.getDropFolderLabel());

        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("savedName", target.displayName);
        resp.put("size", received);
        resp.put("sha256", actualSha);
        writeJson(out, 200, resp);
    }

    private static String readLine(InputStream in) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\r') continue;
            if (b == '\n') break;
            bos.write(b);
        }
        if (b == -1 && bos.size() == 0) return null;
        return bos.toString("UTF-8");
    }

    private static byte[] readExact(InputStream in, int len) throws Exception {
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n <= 0) break;
            off += n;
        }
        return buf;
    }

    private static void writeJson(OutputStream out, int status, JSONObject body) throws Exception {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : status == 401 ? "Unauthorized" : status == 403 ? "Forbidden" : "Error";
        String header = "HTTP/1.1 " + status + " " + reason + "\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: " + bytes.length + "\r\n" +
                "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    private void emitLog(String msg) {
        UiListener l = uiListener;
        if (l != null) l.onLog(msg);
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "lanDrop Transfers", NotificationManager.IMPORTANCE_LOW);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent i = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return b.setContentTitle("lanDrop Active (TLS)")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }
}
