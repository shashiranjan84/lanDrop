package com.landrop.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;

public class TransferClient {
    public interface ProgressCallback {
        void onProgress(String fileName, long sent, long total, boolean done);
        void onStatus(String message);
    }

    public static JSONObject fetchInfo(String host, int port) throws Exception {
        SSLContext sc = TlsHelper.createPinningClientSslContext(null);
        HttpsURLConnection conn = openConn("https://" + host + ":" + port + "/api/info", "GET", sc, 3000);
        try {
            int code = conn.getResponseCode();
            String body = readStream(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            if (code != 200) throw new Exception("HTTP " + code);
            JSONObject obj = new JSONObject(body);
            Certificate[] certs = conn.getServerCertificates();
            if (certs != null && certs.length > 0 && certs[0] instanceof X509Certificate) {
                obj.put("fingerprint", TlsHelper.computeFingerprint(certs[0].getEncoded()));
            }
            return obj;
        } finally {
            conn.disconnect();
        }
    }

    public static ConfigStore.TrustedDevice pairWithPeer(
            ConfigStore config, String myFingerprint, DiscoveryManager.Peer peer, String pin) throws Exception {
        List<String> candidates = new ArrayList<>();
        if (peer.verifiedHost != null && !peer.verifiedHost.isEmpty()) candidates.add(peer.verifiedHost);
        if (peer.host != null && !candidates.contains(peer.host)) candidates.add(peer.host);
        for (String h : peer.hosts) {
            if (h != null && !h.isEmpty() && !candidates.contains(h)) candidates.add(h);
        }

        Exception lastErr = null;
        for (String candidate : candidates) {
            try {
                ConfigStore.TrustedDevice td = pairWithHost(config, myFingerprint, candidate, peer.port, pin);
                peer.host = candidate;
                peer.verifiedHost = candidate;
                return td;
            } catch (java.io.IOException ioe) {
                lastErr = ioe;
            }
        }
        throw lastErr != null ? lastErr : new Exception("Could not reach peer on any known IP");
    }

    public static ConfigStore.TrustedDevice pairWithHost(
            ConfigStore config, String myFingerprint, String host, int port, String pin) throws Exception {
        byte[] rnd = new byte[32];
        new SecureRandom().nextBytes(rnd);
        String reverseToken = bytesToHex(rnd);

        JSONObject reqBody = new JSONObject();
        reqBody.put("deviceId", config.getDeviceId());
        reqBody.put("name", config.getDeviceName());
        reqBody.put("platform", "Android");
        reqBody.put("fingerprint", myFingerprint);
        reqBody.put("pin", pin.trim());
        reqBody.put("reverseToken", reverseToken);

        SSLContext sc = TlsHelper.createPinningClientSslContext(null);
        HttpsURLConnection conn = openConn("https://" + host + ":" + port + "/api/pair", "POST", sc, 6000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try {
            byte[] payload = reqBody.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
            }
            int code = conn.getResponseCode();
            String respText = readStream(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject resp = respText.isEmpty() ? new JSONObject() : new JSONObject(respText);
            if (code < 200 || code >= 300) {
                throw new Exception(resp.optString("error", "Pairing failed (HTTP " + code + ")"));
            }

            String peerFp = resp.optString("fingerprint", "");
            Certificate[] certs = conn.getServerCertificates();
            if (certs != null && certs.length > 0 && certs[0] instanceof X509Certificate) {
                peerFp = TlsHelper.computeFingerprint(certs[0].getEncoded());
            }

            ConfigStore.TrustedDevice td = new ConfigStore.TrustedDevice();
            td.deviceId = resp.getString("deviceId");
            td.name = resp.optString("name", host);
            td.platform = resp.optString("platform", "Desktop");
            td.fingerprint = peerFp;
            td.outgoingToken = resp.getString("authToken");
            td.incomingToken = reverseToken;
            config.setTrustedDevice(td);
            return td;
        } finally {
            conn.disconnect();
        }
    }

    public static void sendUris(
            Context ctx,
            ConfigStore config,
            DiscoveryManager.Peer peer,
            List<Uri> uris,
            ProgressCallback cb) throws Exception {
        ConfigStore.TrustedDevice td = config.getTrustedDevice(peer.deviceId);
        if (td == null || td.outgoingToken == null || td.outgoingToken.isEmpty()) {
            throw new Exception("Peer is not paired. Enter their 6-digit PIN first.");
        }

        ContentResolver cr = ctx.getContentResolver();
        List<FileItem> items = new ArrayList<>();
        int idx = 0;
        for (Uri uri : uris) {
            FileItem item = inspectUri(cr, uri, "f" + (idx++));
            items.add(item);
        }
        if (items.isEmpty()) throw new Exception("No files selected");

        SSLContext sc = TlsHelper.createPinningClientSslContext(td.fingerprint);
        JSONArray filesArr = new JSONArray();
        for (FileItem fi : items) {
            JSONObject o = new JSONObject();
            o.put("id", fi.id);
            o.put("name", fi.name);
            o.put("size", fi.size);
            filesArr.put(o);
        }
        JSONObject prepReq = new JSONObject();
        prepReq.put("files", filesArr);

        if (cb != null) cb.onStatus("Requesting transfer to " + peer.name + "...");
        List<String> candidates = new ArrayList<>();
        if (peer.verifiedHost != null && !peer.verifiedHost.isEmpty()) candidates.add(peer.verifiedHost);
        if (peer.host != null && !candidates.contains(peer.host)) candidates.add(peer.host);
        for (String h : peer.hosts) {
            if (h != null && !h.isEmpty() && !candidates.contains(h)) candidates.add(h);
        }

        JSONObject prepResp = null;
        String activeHost = peer.host;
        Exception lastErr = null;
        for (String candidate : candidates) {
            try {
                prepResp = postJson(
                        "https://" + candidate + ":" + peer.port + "/api/transfer/prepare",
                        prepReq, sc, td.outgoingToken, config.getDeviceId());
                activeHost = candidate;
                peer.host = candidate;
                peer.verifiedHost = candidate;
                break;
            } catch (java.io.IOException ioe) {
                lastErr = ioe;
            }
        }
        if (prepResp == null) {
            throw lastErr != null ? lastErr : new Exception("Could not reach peer on any known IP");
        }

        String transferId = prepResp.getString("transferId");
        String status = prepResp.optString("status", "accepted");

        long deadline = System.currentTimeMillis() + 120_000L;
        while ("pending".equals(status)) {
            if (cb != null) cb.onStatus("Waiting for " + peer.name + " to accept...");
            if (System.currentTimeMillis() > deadline) {
                throw new Exception("Timed out waiting for receiver to accept");
            }
            Thread.sleep(800);
            JSONObject st = getJson(
                    "https://" + activeHost + ":" + peer.port + "/api/transfer/status/" + transferId,
                    sc, td.outgoingToken, config.getDeviceId());
            status = st.optString("status", "declined");
        }
        if (!"accepted".equals(status)) {
            throw new Exception("Receiver declined the transfer");
        }

        for (FileItem fi : items) {
            if (cb != null) cb.onStatus("Sending " + fi.name + "...");
            String sha256 = computeUriSha256(cr, fi.uri);
            uploadSingleUri(cr, activeHost, peer.port, transferId, fi, sha256, sc, td.outgoingToken, config.getDeviceId(), cb);
        }
        if (cb != null) cb.onStatus("Sent " + items.size() + " file(s) to " + peer.name);
    }

    public static void sendSecret(
            ConfigStore config,
            DiscoveryManager.Peer peer,
            String label,
            String username,
            String password,
            String note,
            int ttlSeconds,
            boolean burnAfterRead) throws Exception {
        ConfigStore.TrustedDevice td = config.getTrustedDevice(peer.deviceId);
        if (td == null || td.outgoingToken == null || td.outgoingToken.isEmpty()) {
            throw new Exception("Peer is not paired. Enter their 6-digit PIN first.");
        }
        if (password == null || password.isEmpty()) {
            throw new Exception("Password cannot be empty");
        }

        String secretId = java.util.UUID.randomUUID().toString();
        JSONObject envelope = SecretVault.encryptEnvelope(
                td.outgoingToken, secretId, ttlSeconds, label, username, password, note, burnAfterRead);

        SSLContext sc = TlsHelper.createPinningClientSslContext(td.fingerprint);
        List<String> candidates = new ArrayList<>();
        if (peer.verifiedHost != null && !peer.verifiedHost.isEmpty()) candidates.add(peer.verifiedHost);
        if (peer.host != null && !candidates.contains(peer.host)) candidates.add(peer.host);
        for (String h : peer.hosts) {
            if (h != null && !h.isEmpty() && !candidates.contains(h)) candidates.add(h);
        }

        Exception lastErr = null;
        for (String candidate : candidates) {
            try {
                postJson("https://" + candidate + ":" + peer.port + "/api/secret/send",
                        envelope, sc, td.outgoingToken, config.getDeviceId());
                peer.host = candidate;
                peer.verifiedHost = candidate;
                return;
            } catch (java.io.IOException ioe) {
                lastErr = ioe;
            }
        }
        throw lastErr != null ? lastErr : new Exception("Could not reach peer on any known IP");
    }

    private static void uploadSingleUri(
            ContentResolver cr,
            String host,
            int port,
            String transferId,
            FileItem fi,
            String sha256,
            SSLContext sc,
            String token,
            String deviceId,
            ProgressCallback cb) throws Exception {
        String url = "https://" + host + ":" + port + "/api/transfer/upload/" + transferId + "/" + fi.id;
        HttpsURLConnection conn = openConn(url, "POST", sc, 30000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("X-Device-Id", deviceId);
        conn.setRequestProperty("Content-Type", "application/octet-stream");
        conn.setRequestProperty("X-File-Sha256", sha256);
        if (fi.size >= 0) {
            conn.setFixedLengthStreamingMode(fi.size);
        } else {
            conn.setChunkedStreamingMode(65536);
        }

        try {
            long sent = 0;
            long lastEmit = 0;
            try (InputStream is = cr.openInputStream(fi.uri); OutputStream os = conn.getOutputStream()) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) > 0) {
                    os.write(buf, 0, n);
                    sent += n;
                    long now = System.currentTimeMillis();
                    if (cb != null && now - lastEmit > 150) {
                        lastEmit = now;
                        cb.onProgress(fi.name, sent, fi.size, false);
                    }
                }
                os.flush();
            }
            int code = conn.getResponseCode();
            String resp = readStream(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            if (code < 200 || code >= 300) {
                throw new Exception("Upload failed (HTTP " + code + "): " + resp);
            }
            if (cb != null) cb.onProgress(fi.name, sent, fi.size > 0 ? fi.size : sent, true);
        } finally {
            conn.disconnect();
        }
    }

    private static class FileItem {
        String id;
        Uri uri;
        String name;
        long size;
    }

    private static FileItem inspectUri(ContentResolver cr, Uri uri, String id) {
        FileItem fi = new FileItem();
        fi.id = id;
        fi.uri = uri;
        fi.name = "shared_file";
        fi.size = -1;
        try (Cursor c = cr.query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIdx = c.getColumnIndex(OpenableColumns.SIZE);
                if (nameIdx >= 0 && !c.isNull(nameIdx)) fi.name = c.getString(nameIdx);
                if (sizeIdx >= 0 && !c.isNull(sizeIdx)) fi.size = c.getLong(sizeIdx);
            }
        } catch (Exception ignored) {}
        return fi;
    }

    private static String computeUriSha256(ContentResolver cr, Uri uri) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream is = cr.openInputStream(uri)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) > 0) md.update(buf, 0, n);
        }
        return bytesToHex(md.digest());
    }

    private static JSONObject postJson(String url, JSONObject body, SSLContext sc, String token, String deviceId) throws Exception {
        HttpsURLConnection conn = openConn(url, "POST", sc, 15000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("X-Device-Id", deviceId);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try {
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            int code = conn.getResponseCode();
            String resp = readStream(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject j = resp.isEmpty() ? new JSONObject() : new JSONObject(resp);
            if (code < 200 || code >= 300) throw new Exception(j.optString("error", "HTTP " + code));
            return j;
        } finally {
            conn.disconnect();
        }
    }

    private static JSONObject getJson(String url, SSLContext sc, String token, String deviceId) throws Exception {
        HttpsURLConnection conn = openConn(url, "GET", sc, 10000);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("X-Device-Id", deviceId);
        try {
            int code = conn.getResponseCode();
            String resp = readStream(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject j = resp.isEmpty() ? new JSONObject() : new JSONObject(resp);
            if (code < 200 || code >= 300) throw new Exception(j.optString("error", "HTTP " + code));
            return j;
        } finally {
            conn.disconnect();
        }
    }

    private static HttpsURLConnection openConn(String urlStr, String method, SSLContext sc, int timeoutMs) throws Exception {
        HttpsURLConnection conn = (HttpsURLConnection) new URL(urlStr).openConnection();
        conn.setSSLSocketFactory(sc.getSocketFactory());
        conn.setHostnameVerifier((hostname, session) -> true); // Verified via certificate SHA-256 fingerprint
        conn.setRequestMethod(method);
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        return conn;
    }

    private static String readStream(InputStream is) throws Exception {
        if (is == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toString("UTF-8");
    }

    public static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.US, "%02x", b & 0xff));
        return sb.toString();
    }
}
