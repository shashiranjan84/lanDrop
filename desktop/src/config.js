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

function normalizeTag(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
}

function normalizeTags(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = normalizeTag(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizePoolId(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || 'default';
}

function normalizePoolEntry(raw, fallbackFolder) {
  const id = normalizePoolId(raw && raw.id);
  const name = String((raw && raw.name) || (id === 'default' ? 'Default Pool' : id)).trim().slice(0, 60) || 'Sync Pool';
  const folder = String((raw && raw.folder) || fallbackFolder || getDefaultPoolFolder()).trim();
  const syncMode = raw && raw.syncMode === 'tags' ? 'tags' : 'all';
  const tags = normalizeTags(raw && raw.tags);
  const excludedPeers = Array.isArray(raw && raw.excludedPeers) ? Array.from(new Set(raw.excludedPeers.map(String))) : [];
  return {
    id,
    name,
    folder,
    enabled: Boolean(raw && raw.enabled),
    syncMode,
    tags,
    excludedPeers,
  };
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
      deviceTags: [],
      peerLocalTags: {},
      port: DEFAULT_PORT,
      bindAddress: '0.0.0.0',
      dropFolder: getDefaultDropFolder(),
      autoAccept: true,
      poolFolder: getDefaultPoolFolder(),
      poolSyncEnabled: false,
      poolExcludedPeers: [],
      pools: null,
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
    merged.deviceTags = normalizeTags(merged.deviceTags);
    if (!merged.peerLocalTags || typeof merged.peerLocalTags !== 'object') {
      merged.peerLocalTags = {};
    } else {
      const cleanedMap = {};
      for (const [k, v] of Object.entries(merged.peerLocalTags)) {
        const cleaned = normalizeTags(v);
        if (cleaned.length) cleanedMap[k] = cleaned;
      }
      merged.peerLocalTags = cleanedMap;
    }

    // Migrate legacy single-pool settings into multi-pool array seamlessly
    if (!Array.isArray(merged.pools) || merged.pools.length === 0) {
      merged.pools = [
        normalizePoolEntry(
          {
            id: 'default',
            name: 'Default Pool',
            folder: merged.poolFolder || getDefaultPoolFolder(),
            enabled: Boolean(merged.poolSyncEnabled),
            syncMode: 'all',
            tags: [],
            excludedPeers: merged.poolExcludedPeers || [],
          },
          getDefaultPoolFolder()
        ),
      ];
    } else {
      const seenIds = new Set();
      const normalized = [];
      for (const p of merged.pools) {
        const entry = normalizePoolEntry(p, getDefaultPoolFolder());
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        normalized.push(entry);
      }
      if (!seenIds.has('default')) {
        normalized.unshift(
          normalizePoolEntry(
            {
              id: 'default',
              name: 'Default Pool',
              folder: merged.poolFolder || getDefaultPoolFolder(),
              enabled: Boolean(merged.poolSyncEnabled),
              syncMode: 'all',
              tags: [],
              excludedPeers: merged.poolExcludedPeers || [],
            },
            getDefaultPoolFolder()
          )
        );
      }
      merged.pools = normalized;
    }

    this.data = merged;
    this._syncLegacyDefaultPoolFields();
    this.save();
    return merged;
  }

  _syncLegacyDefaultPoolFields() {
    const def = (this.data.pools || []).find((p) => p.id === 'default');
    if (def) {
      this.data.poolFolder = def.folder;
      this.data.poolSyncEnabled = Boolean(def.enabled);
      this.data.poolExcludedPeers = [...(def.excludedPeers || [])];
    }
  }

  _ensureDropFolder() {
    try {
      fs.mkdirSync(this.data.dropFolder, { recursive: true });
    } catch {
      // Fallback if custom folder is temporarily unavailable
    }
    for (const p of this.data.pools || []) {
      if (p.enabled && p.folder) {
        try {
          fs.mkdirSync(p.folder, { recursive: true });
        } catch {
          // ignore
        }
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
    return {
      ...this.data,
      deviceTags: [...(this.data.deviceTags || [])],
      peerLocalTags: { ...(this.data.peerLocalTags || {}) },
      pools: (this.data.pools || []).map((p) => ({
        ...p,
        tags: [...(p.tags || [])],
        excludedPeers: [...(p.excludedPeers || [])],
      })),
    };
  }

  update(patch) {
    const allowed = [
      'deviceName',
      'deviceTags',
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
        this.data[key] = key === 'deviceTags' ? normalizeTags(patch[key]) : patch[key];
      }
    }

    // Keep default pool in sync when legacy poolFolder / poolSyncEnabled / poolExcludedPeers are updated
    const def = (this.data.pools || []).find((p) => p.id === 'default');
    if (def) {
      if (patch.poolFolder !== undefined) def.folder = patch.poolFolder;
      if (patch.poolSyncEnabled !== undefined) def.enabled = Boolean(patch.poolSyncEnabled);
      if (patch.poolExcludedPeers !== undefined) {
        def.excludedPeers = Array.isArray(patch.poolExcludedPeers) ? [...patch.poolExcludedPeers] : [];
      }
    }
    this._syncLegacyDefaultPoolFields();
    this._ensureDropFolder();
    this.save();
    return this.getAll();
  }

  setDeviceTags(tags) {
    this.data.deviceTags = normalizeTags(tags);
    this.save();
    return [...this.data.deviceTags];
  }

  getPeerLocalTags(deviceId) {
    return [...((this.data.peerLocalTags && this.data.peerLocalTags[deviceId]) || [])];
  }

  setPeerLocalTags(deviceId, tags) {
    const clean = normalizeTags(tags);
    if (!this.data.peerLocalTags || typeof this.data.peerLocalTags !== 'object') {
      this.data.peerLocalTags = {};
    }
    if (clean.length) this.data.peerLocalTags[deviceId] = clean;
    else delete this.data.peerLocalTags[deviceId];
    this.save();
    return clean;
  }

  getPools() {
    return (this.data.pools || []).map((p) => ({
      ...p,
      tags: [...(p.tags || [])],
      excludedPeers: [...(p.excludedPeers || [])],
    }));
  }

  getPool(poolId = 'default') {
    const id = normalizePoolId(poolId);
    const found = (this.data.pools || []).find((p) => p.id === id);
    if (!found) return null;
    return {
      ...found,
      tags: [...(found.tags || [])],
      excludedPeers: [...(found.excludedPeers || [])],
    };
  }

  upsertPool(pool) {
    const entry = normalizePoolEntry(pool, path.join(os.homedir(), 'lanDrop-Pools', normalizePoolId(pool && pool.id)));
    const idx = (this.data.pools || []).findIndex((p) => p.id === entry.id);
    if (idx >= 0) {
      this.data.pools[idx] = entry;
    } else {
      this.data.pools.push(entry);
    }
    this._syncLegacyDefaultPoolFields();
    this._ensureDropFolder();
    this.save();
    return this.getPool(entry.id);
  }

  removePool(poolId) {
    const id = normalizePoolId(poolId);
    if (id === 'default') {
      throw new Error('Default pool cannot be removed (you can toggle it OFF instead)');
    }
    this.data.pools = (this.data.pools || []).filter((p) => p.id !== id);
    this.save();
    return this.getPools();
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
  normalizeTag,
  normalizeTags,
  normalizePoolId,
};
