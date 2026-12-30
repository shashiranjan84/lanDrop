package com.landrop.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.UUID;

public class ConfigStore {
    public static final int DEFAULT_PORT = 53317;
    public static final int DISCOVERY_PORT = 53318;

    private static final String PREFS = "landrop_prefs";
    private final SharedPreferences prefs;

    public static class TrustedDevice {
        public String deviceId;
        public String name;
        public String platform;
        public String fingerprint;
        public String incomingToken;
        public String outgoingToken;
    }

    public static class SavedPeer {
        public String host;
        public int port;
        public String label;
    }

    public static class PoolConfig {
        public String id = "default";
        public String name = "Default Pool";
        public String treeUri = "";
        public String folderLabel = "App Storage / lanDrop-Pool (Default)";
        public boolean enabled = false;
        public String syncMode = "all"; // all | tags
        public List<String> tags = new ArrayList<>();
    }

    public static String normalizeTag(String raw) {
        if (raw == null) return "";
        String s = raw.trim().toLowerCase().replaceAll("^#+", "").replaceAll("[^a-z0-9_-]", "");
        return s.length() > 24 ? s.substring(0, 24) : s;
    }

    public static List<String> normalizeTags(List<String> list) {
        List<String> out = new ArrayList<>();
        if (list == null) return out;
        for (String item : list) {
            String clean = normalizeTag(item);
            if (!clean.isEmpty() && !out.contains(clean)) out.add(clean);
        }
        return out;
    }

    public static String normalizePoolId(String raw) {
        if (raw == null) return "default";
        String s = raw.trim().toLowerCase().replaceAll("[^a-z0-9_-]+", "-").replaceAll("^-+|-+$", "");
        if (s.length() > 40) s = s.substring(0, 40);
        return s.isEmpty() ? "default" : s;
    }

    public ConfigStore(Context ctx) {
        this.prefs = ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if (!prefs.contains("deviceId")) {
            prefs.edit().putString("deviceId", UUID.randomUUID().toString()).apply();
        }
        if (!prefs.contains("deviceName")) {
            String model = Build.MODEL != null && !Build.MODEL.isEmpty() ? Build.MODEL : "Android";
            prefs.edit().putString("deviceName", model).apply();
        }
    }

    public String getDeviceId() {
        return prefs.getString("deviceId", "");
    }

    public String getDeviceName() {
        return prefs.getString("deviceName", "Android");
    }

    public void setDeviceName(String name) {
        if (name != null && !name.trim().isEmpty()) {
            prefs.edit().putString("deviceName", name.trim()).apply();
        }
    }

    public int getPort() {
        return prefs.getInt("port", DEFAULT_PORT);
    }

    public String getBindAddress() {
        return prefs.getString("bindAddress", "0.0.0.0");
    }

    public void setBindAddress(String addr) {
        prefs.edit().putString("bindAddress", (addr == null || addr.trim().isEmpty()) ? "0.0.0.0" : addr.trim()).apply();
    }

    public boolean isAutoAccept() {
        return prefs.getBoolean("autoAccept", true);
    }

    public void setAutoAccept(boolean autoAccept) {
        prefs.edit().putBoolean("autoAccept", autoAccept).apply();
    }

    public String getDropTreeUri() {
        return prefs.getString("dropTreeUri", "");
    }

    public String getDropFolderLabel() {
        return prefs.getString("dropFolderLabel", "Downloads/LanDrop (Default)");
    }

    public void setDropTreeUri(String uri, String label) {
        prefs.edit()
                .putString("dropTreeUri", uri == null ? "" : uri)
                .putString("dropFolderLabel", label == null ? "Downloads/LanDrop (Default)" : label)
                .apply();
    }

    public boolean isPoolSyncEnabled() {
        return prefs.getBoolean("poolSyncEnabled", false);
    }

    public void setPoolSyncEnabled(boolean enabled) {
        prefs.edit().putBoolean("poolSyncEnabled", enabled).apply();
    }

    public String getPoolTreeUri() {
        return prefs.getString("poolTreeUri", "");
    }

    public String getPoolFolderLabel() {
        return prefs.getString("poolFolderLabel", "App Storage / lanDrop-Pool (Default)");
    }

    public void setPoolTreeUri(String uri, String label) {
        prefs.edit()
                .putString("poolTreeUri", uri == null ? "" : uri)
                .putString("poolFolderLabel", label == null ? "App Storage / lanDrop-Pool (Default)" : label)
                .apply();
        PoolConfig def = getPool("default");
        if (def != null) {
            def.treeUri = uri == null ? "" : uri;
            def.folderLabel = label == null ? "App Storage / lanDrop-Pool (Default)" : label;
            upsertPool(def);
        }
    }

    public synchronized List<String> getDeviceTags() {
        List<String> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs.getString("deviceTags", "[]"));
            for (int i = 0; i < arr.length(); i++) {
                String t = normalizeTag(arr.optString(i, ""));
                if (!t.isEmpty() && !out.contains(t)) out.add(t);
            }
        } catch (Exception ignored) {}
        return out;
    }

    public synchronized void setDeviceTags(List<String> tags) {
        JSONArray arr = new JSONArray();
        for (String t : normalizeTags(tags)) arr.put(t);
        prefs.edit().putString("deviceTags", arr.toString()).apply();
    }

    public synchronized List<String> getPeerLocalTags(String deviceId) {
        List<String> out = new ArrayList<>();
        if (deviceId == null || deviceId.isEmpty()) return out;
        try {
            JSONObject map = new JSONObject(prefs.getString("peerLocalTags", "{}"));
            JSONArray arr = map.optJSONArray(deviceId);
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String t = normalizeTag(arr.optString(i, ""));
                    if (!t.isEmpty() && !out.contains(t)) out.add(t);
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    public synchronized void setPeerLocalTags(String deviceId, List<String> tags) {
        if (deviceId == null || deviceId.isEmpty()) return;
        try {
            JSONObject map = new JSONObject(prefs.getString("peerLocalTags", "{}"));
            List<String> clean = normalizeTags(tags);
            if (clean.isEmpty()) {
                map.remove(deviceId);
            } else {
                JSONArray arr = new JSONArray();
                for (String t : clean) arr.put(t);
                map.put(deviceId, arr);
            }
            prefs.edit().putString("peerLocalTags", map.toString()).apply();
        } catch (Exception ignored) {}
    }

    public synchronized List<PoolConfig> getPools() {
        List<PoolConfig> list = new ArrayList<>();
        boolean hasDefault = false;
        try {
            JSONArray arr = new JSONArray(prefs.getString("pools_v3", "[]"));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                PoolConfig p = new PoolConfig();
                p.id = normalizePoolId(o.optString("id", "default"));
                p.name = o.optString("name", "default".equals(p.id) ? "Default Pool" : p.id);
                p.treeUri = o.optString("treeUri", "");
                p.folderLabel = o.optString("folderLabel", "App Storage / lanDrop-Pool/" + p.id);
                p.enabled = o.optBoolean("enabled", false);
                p.syncMode = "tags".equals(o.optString("syncMode", "all")) ? "tags" : "all";
                JSONArray tArr = o.optJSONArray("tags");
                if (tArr != null) {
                    List<String> tl = new ArrayList<>();
                    for (int j = 0; j < tArr.length(); j++) tl.add(tArr.optString(j, ""));
                    p.tags = normalizeTags(tl);
                }
                if ("default".equals(p.id)) hasDefault = true;
                list.add(p);
            }
        } catch (Exception ignored) {}
        if (!hasDefault) {
            PoolConfig def = new PoolConfig();
            def.id = "default";
            def.name = "Default Pool";
            def.treeUri = getPoolTreeUri();
            def.folderLabel = getPoolFolderLabel();
            def.enabled = isPoolSyncEnabled();
            def.syncMode = "all";
            list.add(0, def);
        }
        return list;
    }

    public synchronized PoolConfig getPool(String poolId) {
        String id = normalizePoolId(poolId);
        for (PoolConfig p : getPools()) {
            if (id.equals(p.id)) return p;
        }
        return null;
    }

    public synchronized void upsertPool(PoolConfig pool) {
        if (pool == null) return;
        pool.id = normalizePoolId(pool.id);
        pool.tags = normalizeTags(pool.tags);
        List<PoolConfig> all = getPools();
        boolean replaced = false;
        for (int i = 0; i < all.size(); i++) {
            if (pool.id.equals(all.get(i).id)) {
                all.set(i, pool);
                replaced = true;
                break;
            }
        }
        if (!replaced) all.add(pool);
        savePools(all);
        if ("default".equals(pool.id)) {
            prefs.edit()
                    .putBoolean("poolSyncEnabled", pool.enabled)
                    .putString("poolTreeUri", pool.treeUri == null ? "" : pool.treeUri)
                    .putString("poolFolderLabel", pool.folderLabel == null ? "App Storage / lanDrop-Pool (Default)" : pool.folderLabel)
                    .apply();
        }
    }

    public synchronized void removePool(String poolId) {
        String id = normalizePoolId(poolId);
        if ("default".equals(id)) return;
        List<PoolConfig> next = new ArrayList<>();
        for (PoolConfig p : getPools()) {
            if (!id.equals(p.id)) next.add(p);
        }
        savePools(next);
    }

    private void savePools(List<PoolConfig> list) {
        try {
            JSONArray arr = new JSONArray();
            for (PoolConfig p : list) {
                JSONObject o = new JSONObject();
                o.put("id", p.id);
                o.put("name", p.name);
                o.put("treeUri", p.treeUri == null ? "" : p.treeUri);
                o.put("folderLabel", p.folderLabel == null ? "" : p.folderLabel);
                o.put("enabled", p.enabled);
                o.put("syncMode", "tags".equals(p.syncMode) ? "tags" : "all");
                JSONArray ta = new JSONArray();
                if (p.tags != null) for (String t : p.tags) ta.put(t);
                o.put("tags", ta);
                arr.put(o);
            }
            prefs.edit().putString("pools_v3", arr.toString()).apply();
        } catch (Exception ignored) {}
    }

    public synchronized void setTrustedDevice(TrustedDevice dev) {
        try {
            JSONObject all = new JSONObject(prefs.getString("trustedDevices", "{}"));
            JSONObject existing = all.optJSONObject(dev.deviceId);
            if (existing == null) existing = new JSONObject();
            existing.put("deviceId", dev.deviceId);
            if (dev.name != null) existing.put("name", dev.name);
            if (dev.platform != null) existing.put("platform", dev.platform);
            if (dev.fingerprint != null) existing.put("fingerprint", dev.fingerprint);
            if (dev.incomingToken != null && !dev.incomingToken.isEmpty()) {
                existing.put("incomingToken", dev.incomingToken);
            }
            if (dev.outgoingToken != null && !dev.outgoingToken.isEmpty()) {
                existing.put("outgoingToken", dev.outgoingToken);
            }
            all.put(dev.deviceId, existing);
            prefs.edit().putString("trustedDevices", all.toString()).apply();
        } catch (Exception ignored) {}
    }

    public synchronized TrustedDevice getTrustedDevice(String deviceId) {
        if (deviceId == null || deviceId.isEmpty()) return null;
        try {
            JSONObject all = new JSONObject(prefs.getString("trustedDevices", "{}"));
            JSONObject o = all.optJSONObject(deviceId);
            if (o == null) return null;
            TrustedDevice d = new TrustedDevice();
            d.deviceId = o.optString("deviceId", deviceId);
            d.name = o.optString("name", "Peer");
            d.platform = o.optString("platform", "unknown");
            d.fingerprint = o.optString("fingerprint", "");
            d.incomingToken = o.optString("incomingToken", "");
            d.outgoingToken = o.optString("outgoingToken", "");
            return d;
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized List<TrustedDevice> listTrustedDevices() {
        List<TrustedDevice> list = new ArrayList<>();
        try {
            JSONObject all = new JSONObject(prefs.getString("trustedDevices", "{}"));
            Iterator<String> it = all.keys();
            while (it.hasNext()) {
                String k = it.next();
                TrustedDevice d = getTrustedDevice(k);
                if (d != null) list.add(d);
            }
        } catch (Exception ignored) {}
        return list;
    }

    public synchronized void removeTrustedDevice(String deviceId) {
        try {
            JSONObject all = new JSONObject(prefs.getString("trustedDevices", "{}"));
            all.remove(deviceId);
            prefs.edit().putString("trustedDevices", all.toString()).apply();
        } catch (Exception ignored) {}
    }

    public synchronized void addSavedPeer(String host, int port, String label) {
        try {
            JSONArray arr = new JSONArray(prefs.getString("savedPeers", "[]"));
            JSONArray next = new JSONArray();
            boolean updated = false;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                if (o.optString("host").equalsIgnoreCase(host) && o.optInt("port", DEFAULT_PORT) == port) {
                    o.put("label", label != null && !label.isEmpty() ? label : host);
                    updated = true;
                }
                next.put(o);
            }
            if (!updated) {
                JSONObject o = new JSONObject();
                o.put("host", host.trim());
                o.put("port", port);
                o.put("label", label != null && !label.isEmpty() ? label : host.trim());
                next.put(o);
            }
            prefs.edit().putString("savedPeers", next.toString()).apply();
        } catch (Exception ignored) {}
    }

    public synchronized List<SavedPeer> getSavedPeers() {
        List<SavedPeer> list = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs.getString("savedPeers", "[]"));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                SavedPeer p = new SavedPeer();
                p.host = o.optString("host", "");
                p.port = o.optInt("port", DEFAULT_PORT);
                p.label = o.optString("label", p.host);
                if (!p.host.isEmpty()) list.add(p);
            }
        } catch (Exception ignored) {}
        return list;
    }
}
