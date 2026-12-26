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
