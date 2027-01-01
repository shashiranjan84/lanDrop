package com.landrop.app;

import org.json.JSONObject;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class DiscoveryManager {
    public static class Peer {
        public String deviceId;
        public String name;
        public String platform;
        public String host;
        public String verifiedHost;
        public boolean bindLocked;
        public final List<String> hosts = new ArrayList<>();
        public int port;
        public String fingerprint;
        public String source; // lan | tailscale | manual
        public final List<String> selfTags = new ArrayList<>();
        public final List<String> localTags = new ArrayList<>();
        public final List<String> tags = new ArrayList<>();
        public boolean trusted;
        public long lastSeen;
    }

    public static class LocalAddress {
        public final String ip;
        public final boolean isTailscale;

        public LocalAddress(String ip, boolean isTailscale) {
            this.ip = ip;
            this.isTailscale = isTailscale;
        }
    }

    public interface Listener {
        void onPeersUpdated(List<Peer> peers);
    }

    private final ConfigStore config;
    private final String fingerprint;
    private final Listener listener;
    private final Map<String, Peer> peers = new ConcurrentHashMap<>();
    private final Map<String, Long> lastProbedHostAt = new ConcurrentHashMap<>();
    private DatagramSocket socket;
    private volatile boolean running = false;
    private volatile boolean foregroundMode = false;
    private volatile long lastBroadcastAt = 0;
    private volatile long lastPollAt = 0;
    private ScheduledExecutorService scheduler;

    public DiscoveryManager(ConfigStore config, String fingerprint, Listener listener) {
        this.config = config;
        this.fingerprint = fingerprint;
        this.listener = listener;
    }

    public static boolean isTailscaleIp(String ip) {
        if (ip == null) return false;
        String[] parts = ip.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            return a == 100 && b >= 64 && b <= 127;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    public static List<LocalAddress> getLocalAddresses() {
        List<LocalAddress> out = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip != null) {
                            out.add(new LocalAddress(ip, isTailscaleIp(ip)));
                        }
                    }
                }
            }
        } catch (Exception ignored) {}
        out.sort((a, b) -> Boolean.compare(b.isTailscale, a.isTailscale));
        return out;
    }

    public void setForegroundMode(boolean fg) {
        boolean was = this.foregroundMode;
        this.foregroundMode = fg;
        if (fg && !was && running && scheduler != null && !scheduler.isShutdown()) {
            scheduler.execute(() -> {
                broadcastPresence();
                pollSavedPeers();
            });
        }
    }

    public boolean isForegroundMode() {
        return foregroundMode;
    }

    public boolean wasHostProbedRecently(String host, long windowMs) {
        if (host == null || host.isEmpty()) return true;
        Long ts = lastProbedHostAt.get(host);
        if (ts != null && (System.currentTimeMillis() - ts) < windowMs) return true;
        for (Peer p : peers.values()) {
            if ((host.equals(p.host) || host.equals(p.verifiedHost))
                    && (System.currentTimeMillis() - p.lastSeen) < windowMs) {
                return true;
            }
        }
        return false;
    }

    public void start() {
        if (running) return;
        running = true;
        new Thread(this::listenLoop, "LanDrop-UDP").start();
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleAtFixedRate(this::tick, 2, 5, TimeUnit.SECONDS);
    }

    private void tick() {
        if (!running) return;
        long now = System.currentTimeMillis();
        // Foreground: broadcast every 5s, poll Tailscale peers every 12s.
        // Background: gentle 30s UDP beacon (so LAN desktops still see phone) and ZERO active TLS polling
        // (desktops reach phone directly on :53317 and phone responds passively with near-zero battery).
        long broadcastInterval = foregroundMode ? 5_000L : 30_000L;
        if (now - lastBroadcastAt >= broadcastInterval) {
            lastBroadcastAt = now;
            broadcastPresence();
        }
        if (foregroundMode && (now - lastPollAt >= 12_000L)) {
            lastPollAt = now;
            pollSavedPeers();
        }
        pruneStale();
    }

    public void stop() {
        running = false;
        if (scheduler != null) scheduler.shutdownNow();
        if (socket != null) {
            try { socket.close(); } catch (Exception ignored) {}
            socket = null;
        }
    }

    private void listenLoop() {
        try {
            socket = new DatagramSocket(null);
            socket.setReuseAddress(true);
            socket.setBroadcast(true);
            socket.bind(new java.net.InetSocketAddress(ConfigStore.DISCOVERY_PORT));
            byte[] buf = new byte[4096];
            while (running) {
                DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                socket.receive(pkt);
                String text = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8);
                try {
                    JSONObject o = new JSONObject(text);
                    if (!"LanDrop".equals(o.optString("app"))) continue;
                    String devId = o.optString("deviceId", "");
                    if (devId.isEmpty() || devId.equals(config.getDeviceId())) continue;
                    String host = pkt.getAddress().getHostAddress();
                    Peer p = new Peer();
                    p.deviceId = devId;
                    p.name = o.optString("name", host);
                    p.platform = o.optString("platform", "Desktop");
                    p.bindLocked = o.optBoolean("bindLocked", false);
                    org.json.JSONArray addrs = o.optJSONArray("addresses");
                    List<String> adv = new ArrayList<>();
                    if (addrs != null) {
                        for (int i = 0; i < addrs.length(); i++) {
                            String a = addrs.optString(i, "");
                            if (!a.isEmpty() && !adv.contains(a)) adv.add(a);
                        }
                    }
                    if (p.bindLocked && !adv.isEmpty()) {
                        p.host = adv.get(0);
                        p.hosts.addAll(adv);
                    } else {
                        p.host = host;
                        p.hosts.add(host);
                        for (String a : adv) {
                            if (!p.hosts.contains(a)) p.hosts.add(a);
                        }
                    }
                    p.port = o.optInt("port", ConfigStore.DEFAULT_PORT);
                    for (String a : p.hosts) {
                        if (isTailscaleIp(a)) {
                            config.addSavedPeer(a, p.port, p.name);
                        }
                    }
                    p.fingerprint = o.optString("fingerprint", "");
                    org.json.JSONArray tagArr = o.optJSONArray("tags");
                    if (tagArr != null) {
                        for (int i = 0; i < tagArr.length(); i++) {
                            String t = ConfigStore.normalizeTag(tagArr.optString(i, ""));
                            if (!t.isEmpty() && !p.selfTags.contains(t)) p.selfTags.add(t);
                        }
                    }
                    p.source = isTailscaleIp(p.host) ? "tailscale" : "lan";
                    p.lastSeen = System.currentTimeMillis();
                    upsertPeer(p);
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
    }

    public void broadcastPresence() {
        if (socket == null || socket.isClosed()) return;
        try {
            String bindAddr = config.getBindAddress();
            if (bindAddr != null && !"0.0.0.0".equals(bindAddr) && isTailscaleIp(bindAddr)) {
                // Bound strictly to Tailscale — do not broadcast over LAN
                return;
            }

            JSONObject o = new JSONObject();
            o.put("app", "LanDrop");
            o.put("protocolVersion", 1);
            o.put("deviceId", config.getDeviceId());
            o.put("name", config.getDeviceName());
            o.put("platform", "Android");
            o.put("port", config.getPort());
            o.put("fingerprint", fingerprint);
            org.json.JSONArray tagArr = new org.json.JSONArray();
            for (String t : config.getDeviceTags()) tagArr.put(t);
            o.put("tags", tagArr);
            org.json.JSONArray addrs = new org.json.JSONArray();
            if (bindAddr != null && !"0.0.0.0".equals(bindAddr)) {
                addrs.put(bindAddr);
            } else {
                for (LocalAddress la : getLocalAddresses()) addrs.put(la.ip);
            }
            o.put("addresses", addrs);
            o.put("bindLocked", bindAddr != null && !"0.0.0.0".equals(bindAddr));
            byte[] data = o.toString().getBytes(StandardCharsets.UTF_8);

            List<InetAddress> targets = new ArrayList<>();
            targets.add(InetAddress.getByName("255.255.255.255"));
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    if (ia.getBroadcast() != null) targets.add(ia.getBroadcast());
                }
            }
            for (InetAddress t : targets) {
                try {
                    socket.send(new DatagramPacket(data, data.length, t, ConfigStore.DISCOVERY_PORT));
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
    }

    public void pollSavedPeers() {
        for (ConfigStore.SavedPeer sp : config.getSavedPeers()) {
            try {
                probeAndAdd(sp.host, sp.port, false);
            } catch (Exception ignored) {}
        }
    }

    public Peer probeAndAdd(String host, int port, boolean save) throws Exception {
        lastProbedHostAt.put(host, System.currentTimeMillis());
        JSONObject info = TransferClient.fetchInfo(host, port);
        String devId = info.optString("deviceId", "");
        if (devId.isEmpty() || devId.equals(config.getDeviceId())) {
            throw new Exception("Invalid or self device");
        }
        Peer p = new Peer();
        p.deviceId = devId;
        p.name = info.optString("name", host);
        p.platform = info.optString("platform", "Desktop");
        p.host = host;
        p.verifiedHost = host;
        p.bindLocked = info.optBoolean("bindLocked", false);
        p.hosts.add(host);
        p.port = port;
        p.fingerprint = info.optString("fingerprint", "");
        org.json.JSONArray tagArr = info.optJSONArray("tags");
        if (tagArr != null) {
            for (int i = 0; i < tagArr.length(); i++) {
                String t = ConfigStore.normalizeTag(tagArr.optString(i, ""));
                if (!t.isEmpty() && !p.selfTags.contains(t)) p.selfTags.add(t);
            }
        }
        p.source = (isTailscaleIp(host) || host.toLowerCase().endsWith(".ts.net")) ? "tailscale" : "manual";
        p.lastSeen = System.currentTimeMillis();
        if (save) config.addSavedPeer(host, port, p.name);
        upsertPeer(p);
        return p;
    }

    public void refreshTrustFlags() {
        for (Peer p : peers.values()) {
            ConfigStore.TrustedDevice td = config.getTrustedDevice(p.deviceId);
            p.trusted = td != null && td.outgoingToken != null && !td.outgoingToken.isEmpty();
            mergeTags(p, null);
        }
        notifyListener();
    }

    private void mergeTags(Peer p, Peer existing) {
        if (p.selfTags.isEmpty() && existing != null && !existing.selfTags.isEmpty()) {
            p.selfTags.addAll(existing.selfTags);
        }
        p.localTags.clear();
        p.localTags.addAll(config.getPeerLocalTags(p.deviceId));
        p.tags.clear();
        for (String t : p.selfTags) if (!p.tags.contains(t)) p.tags.add(t);
        for (String t : p.localTags) if (!p.tags.contains(t)) p.tags.add(t);
    }

    public void setPreferredHost(String deviceId, String workingHost) {
        Peer p = peers.get(deviceId);
        if (p == null || workingHost == null || workingHost.isEmpty()) return;
        p.host = workingHost;
        p.verifiedHost = workingHost;
        p.hosts.remove(workingHost);
        p.hosts.add(0, workingHost);
        notifyListener();
    }

    private void upsertPeer(Peer p) {
        Peer existing = peers.get(p.deviceId);
        ConfigStore.TrustedDevice td = config.getTrustedDevice(p.deviceId);
        if (td != null && p.name != null && !p.name.isEmpty() && !p.name.equals(td.name)) {
            td.name = p.name;
            config.setTrustedDevice(td);
        }
        p.trusted = td != null && td.outgoingToken != null && !td.outgoingToken.isEmpty();

        if (p.bindLocked) {
            p.verifiedHost = p.host;
            if (!p.hosts.contains(p.host)) p.hosts.add(0, p.host);
        } else {
            List<String> merged = new ArrayList<>();
            if (existing != null && existing.verifiedHost != null && !existing.verifiedHost.isEmpty()) {
                merged.add(existing.verifiedHost);
            }
            if (p.verifiedHost != null && !p.verifiedHost.isEmpty() && !merged.contains(p.verifiedHost)) {
                merged.add(p.verifiedHost);
            }
            if (existing != null && existing.host != null && !merged.contains(existing.host)) {
                merged.add(existing.host);
            }
            if (p.host != null && !merged.contains(p.host)) merged.add(p.host);
            for (String h : p.hosts) {
                if (h != null && !h.isEmpty() && !merged.contains(h)) merged.add(h);
            }
            if (existing != null) {
                for (String h : existing.hosts) {
                    if (h != null && !h.isEmpty() && !merged.contains(h)) merged.add(h);
                }
            }
            p.hosts.clear();
            p.hosts.addAll(merged);

            if (p.verifiedHost != null && !p.verifiedHost.isEmpty()) {
                p.host = p.verifiedHost;
            } else if (existing != null && existing.verifiedHost != null && !existing.verifiedHost.isEmpty()) {
                p.verifiedHost = existing.verifiedHost;
                p.host = existing.verifiedHost;
            } else if (existing != null && existing.host != null && !existing.host.isEmpty()) {
                p.host = existing.host;
            }
        }

        mergeTags(p, existing);
        peers.put(p.deviceId, p);
        notifyListener();
    }

    private void pruneStale() {
        long now = System.currentTimeMillis();
        boolean changed = false;
        for (Map.Entry<String, Peer> e : peers.entrySet()) {
            long ttl = "lan".equals(e.getValue().source) ? 45_000L : 90_000L;
            if (now - e.getValue().lastSeen > ttl) {
                peers.remove(e.getKey());
                changed = true;
            }
        }
        if (changed) notifyListener();
    }

    public List<Peer> listPeers() {
        List<Peer> list = new ArrayList<>(peers.values());
        Collections.sort(list, (a, b) -> a.name.compareToIgnoreCase(b.name));
        return list;
    }

    private void notifyListener() {
        if (listener != null) listener.onPeersUpdated(listPeers());
    }
}
