package com.landrop.app;

import android.util.Base64;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

public class SecretVault {
    public interface Listener {
        void onSecretsUpdated(List<SecretMeta> active);
    }

    public static class SecretMeta {
        public String secretId;
        public String fromDeviceId;
        public String fromName;
        public String label;
        public boolean hasUsername;
        public boolean hasNote;
        public boolean burnAfterRead;
        public long createdAt;
        public long expiresAt;
        public int ttlSeconds;
    }

    public static class UnlockedSecret {
        public SecretMeta meta;
        public String username;
        public String password;
        public String note;
        public boolean burned;
    }

    private static class StoredEntry {
        SecretMeta meta;
        byte[] iv;
        byte[] ctAndTag;
        ScheduledFuture<?> expiryTask;
    }

    private final byte[] ramKey = new byte[32];
    private final Map<String, StoredEntry> items = new ConcurrentHashMap<>();
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final Listener listener;

    public SecretVault(Listener listener) {
        this.listener = listener;
        new SecureRandom().nextBytes(ramKey);
    }

    public static byte[] deriveEnvelopeKey(String sharedToken, byte[] salt) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(sharedToken.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        mac.update(salt);
        mac.update("landrop-secret-v1".getBytes(StandardCharsets.UTF_8));
        return mac.doFinal();
    }

    public static JSONObject encryptEnvelope(String sharedToken, String secretId, int ttlSeconds,
                                             String label, String username, String password, String note,
                                             boolean burnAfterRead) throws Exception {
        SecureRandom rng = new SecureRandom();
        byte[] salt = new byte[16];
        byte[] iv = new byte[12];
        rng.nextBytes(salt);
        rng.nextBytes(iv);

        byte[] key = deriveEnvelopeKey(sharedToken, salt);
        JSONObject payload = new JSONObject();
        payload.put("label", label == null || label.isEmpty() ? "Shared Secret" : label);
        payload.put("username", username == null ? "" : username);
        payload.put("password", password == null ? "" : password);
        payload.put("note", note == null ? "" : note);

        byte[] plain = payload.toString().getBytes(StandardCharsets.UTF_8);
        byte[] aad = (secretId + ":" + ttlSeconds).getBytes(StandardCharsets.UTF_8);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        cipher.updateAAD(aad);
        byte[] full = cipher.doFinal(plain);
        Arrays.fill(plain, (byte) 0);
        Arrays.fill(key, (byte) 0);

        byte[] ct = Arrays.copyOfRange(full, 0, full.length - 16);
        byte[] tag = Arrays.copyOfRange(full, full.length - 16, full.length);

        JSONObject env = new JSONObject();
        env.put("secretId", secretId);
        env.put("ttlSeconds", ttlSeconds);
        env.put("burnAfterRead", burnAfterRead);
        env.put("salt", Base64.encodeToString(salt, Base64.NO_WRAP));
        env.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP));
        env.put("ciphertext", Base64.encodeToString(ct, Base64.NO_WRAP));
        env.put("tag", Base64.encodeToString(tag, Base64.NO_WRAP));
        return env;
    }

    public static JSONObject decryptEnvelope(String sharedToken, String secretId, int ttlSeconds,
                                             String saltB64, String ivB64, String ctB64, String tagB64) throws Exception {
        byte[] salt = Base64.decode(saltB64, Base64.DEFAULT);
        byte[] iv = Base64.decode(ivB64, Base64.DEFAULT);
        byte[] ct = Base64.decode(ctB64, Base64.DEFAULT);
        byte[] tag = Base64.decode(tagB64, Base64.DEFAULT);
        if (salt.length != 16 || iv.length != 12 || tag.length != 16) {
            throw new Exception("Malformed encrypted secret envelope");
        }

        byte[] combined = new byte[ct.length + tag.length];
        System.arraycopy(ct, 0, combined, 0, ct.length);
        System.arraycopy(tag, 0, combined, ct.length, tag.length);

        byte[] key = deriveEnvelopeKey(sharedToken, salt);
        byte[] aad = (secretId + ":" + ttlSeconds).getBytes(StandardCharsets.UTF_8);
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            cipher.updateAAD(aad);
            byte[] plain = cipher.doFinal(combined);
            String json = new String(plain, StandardCharsets.UTF_8);
            Arrays.fill(plain, (byte) 0);
            return new JSONObject(json);
        } finally {
            Arrays.fill(key, (byte) 0);
        }
    }

    public static String generateStrongPassword(int len) {
        String upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
        String lower = "abcdefghijkmnopqrstuvwxyz";
        String digits = "23456789";
        String symbols = "!@#$%^&*()-_=+[]{}";
        String all = upper + lower + digits + symbols;
        SecureRandom rng = new SecureRandom();
        char[] out = new char[Math.max(12, len)];
        out[0] = upper.charAt(rng.nextInt(upper.length()));
        out[1] = lower.charAt(rng.nextInt(lower.length()));
        out[2] = digits.charAt(rng.nextInt(digits.length()));
        out[3] = symbols.charAt(rng.nextInt(symbols.length()));
        for (int i = 4; i < out.length; i++) {
            out[i] = all.charAt(rng.nextInt(all.length()));
        }
        for (int i = out.length - 1; i > 0; i--) {
            int j = rng.nextInt(i + 1);
            char tmp = out[i];
            out[i] = out[j];
            out[j] = tmp;
        }
        return new String(out);
    }

    public synchronized SecretMeta storeIncoming(String secretId, String fromDeviceId, String fromName,
                                                 int ttlSeconds, boolean burnAfterRead, JSONObject payload) throws Exception {
        int clamped = Math.max(30, Math.min(24 * 3600, ttlSeconds > 0 ? ttlSeconds : 300));
        long now = System.currentTimeMillis();
        long expiresAt = now + clamped * 1000L;

        JSONObject sensitive = new JSONObject();
        sensitive.put("username", payload.optString("username", ""));
        sensitive.put("password", payload.optString("password", ""));
        sensitive.put("note", payload.optString("note", ""));
        byte[] plain = sensitive.toString().getBytes(StandardCharsets.UTF_8);

        byte[] iv = new byte[12];
        new SecureRandom().nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(ramKey, "AES"), new GCMParameterSpec(128, iv));
        byte[] ctAndTag = cipher.doFinal(plain);
        Arrays.fill(plain, (byte) 0);

        removeInternal(secretId, false);

        SecretMeta meta = new SecretMeta();
        meta.secretId = secretId;
        meta.fromDeviceId = fromDeviceId;
        meta.fromName = fromName != null ? fromName : "Peer";
        meta.label = payload.optString("label", "Shared Secret");
        meta.hasUsername = !payload.optString("username", "").isEmpty();
        meta.hasNote = !payload.optString("note", "").isEmpty();
        meta.burnAfterRead = burnAfterRead;
        meta.createdAt = now;
        meta.expiresAt = expiresAt;
        meta.ttlSeconds = clamped;

        StoredEntry se = new StoredEntry();
        se.meta = meta;
        se.iv = iv;
        se.ctAndTag = ctAndTag;
        se.expiryTask = scheduler.schedule(() -> burn(secretId), clamped, TimeUnit.SECONDS);

        items.put(secretId, se);
        emitUpdate();
        return meta;
    }

    public synchronized List<SecretMeta> listMetadata() {
        long now = System.currentTimeMillis();
        List<SecretMeta> out = new ArrayList<>();
        for (Map.Entry<String, StoredEntry> e : items.entrySet()) {
            if (e.getValue().meta.expiresAt <= now) {
                removeInternal(e.getKey(), false);
            } else {
                out.add(e.getValue().meta);
            }
        }
        Collections.sort(out, (a, b) -> Long.compare(b.createdAt, a.createdAt));
        return out;
    }

    public synchronized UnlockedSecret unlock(String secretId, boolean consumeIfBurn) throws Exception {
        StoredEntry se = items.get(secretId);
        if (se == null) throw new Exception("Secret has expired or been burned");
        if (System.currentTimeMillis() >= se.meta.expiresAt) {
            removeInternal(secretId, true);
            throw new Exception("Secret has expired");
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(ramKey, "AES"), new GCMParameterSpec(128, se.iv));
        byte[] plain = cipher.doFinal(se.ctAndTag);
        JSONObject obj = new JSONObject(new String(plain, StandardCharsets.UTF_8));
        Arrays.fill(plain, (byte) 0);

        UnlockedSecret res = new UnlockedSecret();
        res.meta = se.meta;
        res.username = obj.optString("username", "");
        res.password = obj.optString("password", "");
        res.note = obj.optString("note", "");
        res.burned = false;

        if (consumeIfBurn && se.meta.burnAfterRead) {
            removeInternal(secretId, true);
            res.burned = true;
        }
        return res;
    }

    public synchronized void burn(String secretId) {
        removeInternal(secretId, true);
    }

    public synchronized void burnAll() {
        for (String id : new ArrayList<>(items.keySet())) {
            removeInternal(id, false);
        }
        Arrays.fill(ramKey, (byte) 0);
        scheduler.shutdownNow();
    }

    private void removeInternal(String id, boolean emit) {
        StoredEntry se = items.remove(id);
        if (se != null) {
            if (se.expiryTask != null) se.expiryTask.cancel(false);
            if (se.iv != null) Arrays.fill(se.iv, (byte) 0);
            if (se.ctAndTag != null) Arrays.fill(se.ctAndTag, (byte) 0);
            if (emit) emitUpdate();
        }
    }

    public void emitUpdate() {
        if (listener != null) listener.onSecretsUpdated(listMetadata());
    }
}
