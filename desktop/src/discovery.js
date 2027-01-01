'use strict';

const { execFile } = require('child_process');
const dgram = require('dgram');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const { DISCOVERY_PORT, normalizeTags } = require('./config');

function findTailscaleBin() {
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
          '/opt/homebrew/bin/tailscale',
          '/usr/local/bin/tailscale',
          'tailscale',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Tailscale\\tailscale.exe',
            'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
            'tailscale.exe',
          ]
        : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale'];

  for (const bin of candidates) {
    if (bin.includes('/') || bin.includes('\\')) {
      if (fs.existsSync(bin)) return bin;
    } else {
      return bin;
    }
  }
  return 'tailscale';
}

function getTailscaleOnlinePeerIps() {
  return new Promise((resolve) => {
    const bin = findTailscaleBin();
    execFile(bin, ['status', '--json'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      try {
        const data = JSON.parse(stdout);
        const ips = [];
        for (const peer of Object.values(data.Peer || {})) {
          if (!peer || !peer.Online || !Array.isArray(peer.TailscaleIPs)) continue;
          const v4 = peer.TailscaleIPs.find((ip) => typeof ip === 'string' && isTailscaleIp(ip));
          if (v4) ips.push({ host: v4, port: 53317, label: peer.HostName || v4 });
        }
        resolve(ips);
      } catch {
        resolve([]);
      }
    });
  });
}

function isTailscaleIp(ip) {
  // Tailscale uses CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function getLocalNetworkAddresses() {
  const ifaces = os.networkInterfaces();
  const addresses = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const tailscale = isTailscaleIp(info.address) || /tailscale|utun/i.test(name) && isTailscaleIp(info.address);
      addresses.push({
        interface: name,
        address: info.address,
        netmask: info.netmask,
        type: tailscale ? 'tailscale' : 'lan',
      });
    }
  }
  // Put Tailscale and primary LAN first
  addresses.sort((a, b) => (a.type === 'tailscale' ? -1 : 1) - (b.type === 'tailscale' ? -1 : 1));
  return addresses;
}

function computeBroadcastAddress(ip, netmask) {
  const ipParts = ip.split('.').map(Number);
  const maskParts = netmask.split('.').map(Number);
  if (ipParts.length !== 4 || maskParts.length !== 4) return '255.255.255.255';
  return ipParts.map((octet, i) => (octet | (~maskParts[i] & 0xff)) & 0xff).join('.');
}

function postAnnounce(host, port, payload, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = https.request(
      {
        hostname: host,
        port,
        path: '/api/announce',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(true));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.write(body);
    req.end();
  });
}

function fetchPeerInfo(host, port, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: host,
        port,
        path: '/api/info',
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        // Capture peer certificate immediately before keep-alive detaches res.socket on 'end'
        const peerCert = res.socket && typeof res.socket.getPeerCertificate === 'function'
          ? res.socket.getPeerCertificate(true)
          : null;
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 32768) req.destroy();
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          try {
            const info = JSON.parse(body);
            let actualFingerprint = info.fingerprint;
            if (peerCert && peerCert.fingerprint256) {
              actualFingerprint = peerCert.fingerprint256.replace(/:/g, '').toUpperCase().match(/.{1,4}/g).join(':');
            }
            resolve({ ...info, fingerprint: actualFingerprint });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Connection timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

class DiscoveryManager extends EventEmitter {
  constructor({ configStore, fingerprint, discoveryPort = DISCOVERY_PORT }) {
    super();
    this.configStore = configStore;
    this.fingerprint = fingerprint;
    this.discoveryPort = discoveryPort;
    this.peers = new Map(); // deviceId -> peer object
    this.socket = null;
    this.broadcastTimer = null;
    this.pollTimer = null;
    this.pruneTimer = null;
    this.ifaceTimer = null;
    this.lastAddrSignature = '';
    this.lastAnnouncedToPeer = new Map(); // deviceId -> { at, sig }
  }

  start() {
    this._startUdp();
    this.broadcastTimer = setInterval(() => this.broadcastPresence(), 8000);
    this.pollTimer = setInterval(() => this.pollSavedPeers(), 15000);
    this.pruneTimer = setInterval(() => this._pruneStalePeers(), 10000);
    this.ifaceTimer = setInterval(() => this._checkLocalInterfaces(), 12000);
    setTimeout(() => {
      this._checkLocalInterfaces();
      this.broadcastPresence();
      this.pollSavedPeers();
    }, 300);
  }

  stop() {
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.ifaceTimer) clearInterval(this.ifaceTimer);
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  _checkLocalInterfaces() {
    const addrs = getLocalNetworkAddresses();
    const sig = addrs.map((a) => `${a.interface}:${a.address}`).join('|');
    if (sig !== this.lastAddrSignature) {
      this.lastAddrSignature = sig;
      this.emit('addresses-updated', addrs);
    }
  }

  _startUdp() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => {
      this.emit('error', err);
    });
    sock.on('message', (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString('utf8'));
        if (data.app !== 'LanDrop' || !data.deviceId) return;
        const cfg = this.configStore.getAll();
        if (data.deviceId === cfg.deviceId) return;

        const bindLocked = Boolean(data.bindLocked);
        const advertised = Array.isArray(data.addresses)
          ? data.addresses.filter((a) => typeof a === 'string' && a)
          : [];
        const candidateHosts = bindLocked && advertised.length > 0 ? [...advertised] : [rinfo.address];
        if (!bindLocked) {
          for (const a of advertised) {
            if (!candidateHosts.includes(a)) candidateHosts.push(a);
          }
        }

        // Auto-remember any peer Tailscale IP so we can still find it if it switches to Tailscale-only!
        for (const a of candidateHosts) {
          if (isTailscaleIp(a)) {
            this.configStore.addSavedPeer(a, Number(data.port) || 53317, data.name || a);
          }
        }

        this._upsertPeer({
          deviceId: data.deviceId,
          name: data.name || rinfo.address,
          platform: data.platform || 'unknown',
          selfTags: Array.isArray(data.tags) ? normalizeTags(data.tags) : undefined,
          host: candidateHosts[0],
          hosts: candidateHosts,
          bindLocked,
          port: Number(data.port) || 53317,
          fingerprint: data.fingerprint || '',
          source: isTailscaleIp(candidateHosts[0]) ? 'tailscale' : 'lan',
          lastSeen: Date.now(),
        });
      } catch {
        // ignore malformed packets
      }
    });
    sock.bind(this.discoveryPort, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }
    });
    this.socket = sock;
  }

  broadcastPresence() {
    if (!this.socket) return;
    const cfg = this.configStore.getAll();
    const localAddrs = getLocalNetworkAddresses();
    const bindAddr = cfg.bindAddress || '0.0.0.0';
    // If bound strictly to a Tailscale IP, don't broadcast on LAN interfaces
    if (bindAddr !== '0.0.0.0' && isTailscaleIp(bindAddr)) {
      return;
    }

    const advertisedAddrs =
      bindAddr !== '0.0.0.0'
        ? [bindAddr]
        : localAddrs.map((a) => a.address);

    const payload = Buffer.from(
      JSON.stringify({
        app: 'LanDrop',
        protocolVersion: 1,
        deviceId: cfg.deviceId,
        name: cfg.deviceName,
        platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
        port: cfg.port,
        fingerprint: this.fingerprint,
        tags: cfg.deviceTags || [],
        addresses: advertisedAddrs,
        bindLocked: bindAddr !== '0.0.0.0',
      })
    );

    const targets = new Set();
    if (bindAddr !== '0.0.0.0') {
      const match = localAddrs.find((a) => a.address === bindAddr);
      if (match && match.netmask) {
        targets.add(computeBroadcastAddress(match.address, match.netmask));
      } else {
        targets.add('255.255.255.255');
      }
    } else {
      targets.add('255.255.255.255');
      for (const addr of localAddrs) {
        if (addr.type === 'lan' && addr.netmask) {
          targets.add(computeBroadcastAddress(addr.address, addr.netmask));
        }
      }
    }

    for (const target of targets) {
      try {
        this.socket.send(payload, 0, payload.length, this.discoveryPort, target);
      } catch {
        // ignore send errors on transient interfaces
      }
    }
  }

  async pollSavedPeers() {
    const saved = this.configStore.getSavedPeers();
    const tsPeers = await getTailscaleOnlinePeerIps();
    const cfg = this.configStore.getAll();

    // Combine manually saved peers + live online Tailscale tailnet peers (deduped by host:port)
    const seen = new Set();
    const targets = [];
    for (const entry of [...saved, ...tsPeers]) {
      const key = `${entry.host}:${entry.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(entry);
    }

    const myAddrs = getLocalNetworkAddresses();
    const myTailscale = myAddrs.find((a) => a.type === 'tailscale');
    const myHost =
      cfg.bindAddress && cfg.bindAddress !== '0.0.0.0'
        ? cfg.bindAddress
        : (myTailscale ? myTailscale.address : (myAddrs[0] ? myAddrs[0].address : ''));

    await Promise.all(
      targets.map(async (entry) => {
        try {
          const info = await fetchPeerInfo(entry.host, entry.port, 5000);
          if (!info.deviceId || info.deviceId === cfg.deviceId) return;
          const bindLocked = Boolean(info.bindLocked);
          const isTs = isTailscaleIp(entry.host) || /\.ts\.net$/i.test(entry.host);
          if (isTs) {
            this.configStore.addSavedPeer(entry.host, entry.port, info.name || entry.label || entry.host);
          }
          this._upsertPeer({
            deviceId: info.deviceId,
            name: info.name || entry.label || entry.host,
            platform: info.platform || 'unknown',
            selfTags: Array.isArray(info.tags) ? normalizeTags(info.tags) : undefined,
            host: entry.host,
            hosts: [entry.host],
            bindLocked,
            port: entry.port,
            fingerprint: info.fingerprint || '',
            source: isTs ? 'tailscale' : 'manual',
            lastSeen: Date.now(),
          });

          // Push our own Tailscale address + active Tailscale peers back only when changed or every 60s
          // so sleeping Android phones aren't hammered with redundant TLS /api/announce handshakes.
          if (isTs && myHost && isTailscaleIp(myHost)) {
            const knownPeers = Array.from(this.peers.values())
              .filter((p) => p.deviceId !== info.deviceId && isTailscaleIp(p.host))
              .map((p) => ({ host: p.host, port: p.port, name: p.name }));
            const announceSig = `${cfg.deviceName}|${myHost}|${knownPeers.map((k) => k.host).sort().join(',')}`;
            const prevAnn = this.lastAnnouncedToPeer.get(info.deviceId);
            const nowMs = Date.now();
            if (!prevAnn || prevAnn.sig !== announceSig || nowMs - prevAnn.at >= 60_000) {
              this.lastAnnouncedToPeer.set(info.deviceId, { at: nowMs, sig: announceSig });
              postAnnounce(entry.host, entry.port, {
                deviceId: cfg.deviceId,
                name: cfg.deviceName,
                host: myHost,
                port: cfg.port,
                knownPeers,
              });
            }
          }
        } catch {
          // peer offline or not running lanDrop
        }
      })
    );
  }

  async handleAnnouncedPeers(entries) {
    const cfg = this.configStore.getAll();
    const myAddrs = new Set(getLocalNetworkAddresses().map((a) => a.address));
    let addedAny = false;
    for (const entry of entries || []) {
      if (!entry || !entry.host || myAddrs.has(entry.host)) continue;
      const port = Number(entry.port) || 53317;
      if (isTailscaleIp(entry.host)) {
        this.configStore.addSavedPeer(entry.host, port, entry.name || entry.host);
        addedAny = true;
      }
    }
    if (addedAny) {
      // Immediately probe announced peers so they appear right away
      await Promise.all(
        (entries || []).map(async (entry) => {
          if (!entry || !entry.host || myAddrs.has(entry.host)) return;
          try {
            const info = await fetchPeerInfo(entry.host, Number(entry.port) || 53317, 4000);
            if (!info.deviceId || info.deviceId === cfg.deviceId) return;
            this._upsertPeer({
              deviceId: info.deviceId,
              name: info.name || entry.name || entry.host,
              platform: info.platform || 'unknown',
              selfTags: Array.isArray(info.tags) ? normalizeTags(info.tags) : undefined,
              host: entry.host,
              hosts: [entry.host],
              bindLocked: Boolean(info.bindLocked),
              port: Number(entry.port) || 53317,
              fingerprint: info.fingerprint || '',
              source: isTailscaleIp(entry.host) ? 'tailscale' : 'manual',
              lastSeen: Date.now(),
            });
          } catch {
            // ignore unreachable
          }
        })
      );
    }
  }

  async probePeer(host, port) {
    const info = await fetchPeerInfo(host, port, 4000);
    const cfg = this.configStore.getAll();
    if (info.deviceId === cfg.deviceId) {
      throw new Error('Cannot add this device as a peer');
    }
    const peer = this._upsertPeer({
      deviceId: info.deviceId,
      name: info.name || host,
      platform: info.platform || 'unknown',
      selfTags: Array.isArray(info.tags) ? normalizeTags(info.tags) : undefined,
      host,
      port: Number(port) || 53317,
      fingerprint: info.fingerprint || '',
      source: isTailscaleIp(host) || /\.ts\.net$/i.test(host) ? 'tailscale' : 'manual',
      lastSeen: Date.now(),
    });
    return peer;
  }

  setPreferredHost(deviceId, workingHost) {
    const peer = this.peers.get(deviceId);
    if (!peer || !workingHost) return;
    peer.host = workingHost;
    peer.verifiedHost = workingHost;
    const hosts = Array.isArray(peer.hosts) ? peer.hosts.filter((h) => h !== workingHost) : [];
    peer.hosts = [workingHost, ...hosts];
    if (isTailscaleIp(workingHost) || /\.ts\.net$/i.test(workingHost)) {
      peer.source = 'tailscale';
    }
    this.emit('peers-updated', this.listPeers());
  }

  _upsertPeer(peer) {
    const existing = this.peers.get(peer.deviceId);
    const trusted = this.configStore.getTrustedDevice(peer.deviceId);

    // Sync renamed peer name into trustedDevices so sidebar & incoming transfers reflect the new name
    if (trusted && peer.name && trusted.name !== peer.name) {
      this.configStore.setTrustedDevice({ deviceId: peer.deviceId, name: peer.name });
      this.emit('trusted-updated', this.configStore.listTrustedDevices());
    }

    // If the remote peer explicitly locked its Bind Interface, replace stale hosts immediately!
    let mergedHosts;
    let primaryHost = peer.host;
    let verifiedHost = existing ? existing.verifiedHost : null;

    if (peer.bindLocked) {
      mergedHosts = Array.from(new Set([peer.host, ...(peer.hosts || [])].filter(Boolean)));
      primaryHost = peer.host;
      verifiedHost = peer.host;
    } else {
      // Merge all known candidate hosts so multi-interface peers never lose a reachable IP
      const hostSet = new Set();
      if (existing && existing.verifiedHost) hostSet.add(existing.verifiedHost);
      if (peer.source === 'tailscale' || peer.source === 'manual') hostSet.add(peer.host);
      if (existing && existing.host) hostSet.add(existing.host);
      if (peer.host) hostSet.add(peer.host);
      if (Array.isArray(peer.hosts)) peer.hosts.forEach((h) => h && hostSet.add(h));
      if (existing && Array.isArray(existing.hosts)) existing.hosts.forEach((h) => h && hostSet.add(h));
      mergedHosts = Array.from(hostSet);

      if (peer.source === 'manual' || (peer.source === 'tailscale' && !existing)) {
        primaryHost = peer.host;
        verifiedHost = peer.host;
      } else if (existing && existing.verifiedHost) {
        primaryHost = existing.verifiedHost;
      } else if (existing && existing.host) {
        primaryHost = existing.host;
      }
    }

    const selfTags = Array.isArray(peer.selfTags)
      ? normalizeTags(peer.selfTags)
      : (existing && Array.isArray(existing.selfTags) ? existing.selfTags : []);
    const localTags = typeof this.configStore.getPeerLocalTags === 'function'
      ? this.configStore.getPeerLocalTags(peer.deviceId)
      : [];
    const tags = Array.from(new Set([...selfTags, ...localTags]));

    const enriched = {
      ...peer,
      selfTags,
      localTags,
      tags,
      host: primaryHost,
      hosts: mergedHosts,
      verifiedHost,
      source: isTailscaleIp(primaryHost) || /\.ts\.net$/i.test(primaryHost) ? 'tailscale' : peer.source,
      trusted: Boolean(trusted && trusted.outgoingToken),
      fingerprintMismatch: Boolean(
        trusted && trusted.fingerprint && peer.fingerprint && trusted.fingerprint !== peer.fingerprint
      ),
    };
    this.peers.set(peer.deviceId, enriched);
    this.emit('peers-updated', this.listPeers());
    return enriched;
  }

  _pruneStalePeers() {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers.entries()) {
      const ttl = peer.source === 'lan' ? 65000 : 50000;
      if (now - peer.lastSeen > ttl) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.emit('peers-updated', this.listPeers());
    }
  }

  refreshTrustFlags() {
    for (const [id, peer] of this.peers.entries()) {
      const trusted = this.configStore.getTrustedDevice(id);
      peer.trusted = Boolean(trusted && trusted.outgoingToken);
      peer.fingerprintMismatch = Boolean(
        trusted && trusted.fingerprint && peer.fingerprint && trusted.fingerprint !== peer.fingerprint
      );
      const localTags = typeof this.configStore.getPeerLocalTags === 'function'
        ? this.configStore.getPeerLocalTags(id)
        : [];
      const selfTags = Array.isArray(peer.selfTags) ? peer.selfTags : [];
      peer.localTags = localTags;
      peer.tags = Array.from(new Set([...selfTags, ...localTags]));
    }
    this.emit('peers-updated', this.listPeers());
  }

  listPeers() {
    return Array.from(this.peers.values()).sort((a, b) => a.name.localeCompare(b.name));
  }
}

module.exports = {
  DiscoveryManager,
  getLocalNetworkAddresses,
  getTailscaleOnlinePeerIps,
  isTailscaleIp,
  fetchPeerInfo,
};
