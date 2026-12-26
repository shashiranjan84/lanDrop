'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_PORT = 53317;
const DISCOVERY_PORT = 53318;

function getDefaultDataDir() {
  if (process.env.LANDROP_DATA_DIR) return process.env.LANDROP_DATA_DIR;
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'LanDrop');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'LanDrop');
  }
  return path.join(home, '.config', 'landrop');
}

function getDefaultDropFolder() {
  return path.join(os.homedir(), 'Downloads', 'LanDrop');
}

function getDefaultPoolFolder() {
  return path.join(os.homedir(), 'lanDrop-Pool');
}

class ConfigStore {
  constructor(dataDir = getDefaultDataDir()) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.data = this._load();
    this._ensureDropFolder();
  }

  _load() {
    let parsed = {};
    if (fs.existsSync(this.configPath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      } catch {
        parsed = {};
      }
    }

    const defaults = {
      deviceId: crypto.randomUUID(),
      deviceName: os.hostname().replace(/\.local$/i, '') || 'Desktop',
      port: DEFAULT_PORT,
      bindAddress: '0.0.0.0',
      dropFolder: getDefaultDropFolder(),
      autoAccept: true,
      poolFolder: getDefaultPoolFolder(),
      poolSyncEnabled: false,
      poolExcludedPeers: [],
      trustedDevices: {}, // { [deviceId]: { deviceId, name, platform, fingerprint, incomingToken, outgoingToken, pairedAt } }
      savedPeers: [],     // [{ host, port, label }] for Tailscale / VPN / manual IPs
    };

    const merged = { ...defaults, ...parsed };
    if (!merged.trustedDevices || typeof merged.trustedDevices !== 'object') {
      merged.trustedDevices = {};
    }
    if (!Array.isArray(merged.savedPeers)) {
      merged.savedPeers = [];
    }
    if (!Array.isArray(merged.poolExcludedPeers)) {
      merged.poolExcludedPeers = [];
    }
    this.data = merged;
    this.save();
    return merged;
  }

  _ensureDropFolder() {
    try {
      fs.mkdirSync(this.data.dropFolder, { recursive: true });
    } catch {
      // Fallback if custom folder is temporarily unavailable
    }
    if (this.data.poolSyncEnabled && this.data.poolFolder) {
      try {
        fs.mkdirSync(this.data.poolFolder, { recursive: true });
      } catch {
        // ignore
      }
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
  }

  getAll() {
    return { ...this.data };
  }

  update(patch) {
    const allowed = [
      'deviceName',
      'port',
      'bindAddress',
      'dropFolder',
      'autoAccept',
      'poolFolder',
      'poolSyncEnabled',
      'poolExcludedPeers',
    ];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        this.data[key] = patch[key];
      }
    }
    this._ensureDropFolder();
    this.save();
    return this.getAll();
  }

  setTrustedDevice(device) {
    const existing = this.data.trustedDevices[device.deviceId] || {};
    this.data.trustedDevices[device.deviceId] = {
      ...existing,
      ...device,
      pairedAt: existing.pairedAt || new Date().toISOString(),
    };
    this.save();
    return this.data.trustedDevices[device.deviceId];
  }

  getTrustedDevice(deviceId) {
    return this.data.trustedDevices[deviceId] || null;
  }

  removeTrustedDevice(deviceId) {
    delete this.data.trustedDevices[deviceId];
    this.save();
  }

  listTrustedDevices() {
    return Object.values(this.data.trustedDevices);
  }

  addSavedPeer(host, port = DEFAULT_PORT, label = '') {
    const cleanHost = String(host).trim();
    const cleanPort = Number(port) || DEFAULT_PORT;
    if (!cleanHost) return this.data.savedPeers;
    const idx = this.data.savedPeers.findIndex(
      (p) => p.host.toLowerCase() === cleanHost.toLowerCase() && p.port === cleanPort
    );
    if (idx >= 0) {
      if (label) this.data.savedPeers[idx].label = label;
    } else {
      this.data.savedPeers.push({ host: cleanHost, port: cleanPort, label: label || cleanHost });
    }
    this.save();
    return [...this.data.savedPeers];
  }

  removeSavedPeer(host, port = DEFAULT_PORT) {
    const cleanHost = String(host).trim().toLowerCase();
    const cleanPort = Number(port) || DEFAULT_PORT;
    this.data.savedPeers = this.data.savedPeers.filter(
      (p) => !(p.host.toLowerCase() === cleanHost && p.port === cleanPort)
    );
    this.save();
    return [...this.data.savedPeers];
  }

  getSavedPeers() {
    return [...this.data.savedPeers];
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_PORT,
  DISCOVERY_PORT,
  getDefaultDataDir,
  getDefaultDropFolder,
  getDefaultPoolFolder,
};
