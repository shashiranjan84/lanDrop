'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { httpsJsonRequest } = require('./client');
const { normalizePoolId, normalizeTags } = require('./config');
const { PoolSyncManager } = require('./pool');

/**
 * MultiPoolManager orchestrates multiple independent PoolSyncManager instances
 * (each with its own local folder, FastCDC delta state, tag filter, and toggle)
 * AND auto-discovers available pools advertised by paired peers for 1-click Join.
 */
class MultiPoolManager extends EventEmitter {
  constructor({ configStore, discovery }) {
    super();
    this.configStore = configStore;
    this.discovery = discovery;
    this.managers = new Map(); // poolId -> PoolSyncManager
    this.discoveredPools = new Map(); // poolId -> { id, name, fromDeviceId, fromName, tags, syncMode, fileCount, totalBytes }
    this.discoverTimer = null;
    this._syncManagersWithConfig(false);
  }

  _syncManagersWithConfig(startNew = true) {
    const pools = this.configStore.getPools();
    const activeIds = new Set(pools.map((p) => p.id));

    // Stop & remove deleted pools
    for (const [id, mgr] of Array.from(this.managers.entries())) {
      if (!activeIds.has(id)) {
        mgr.stop();
        this.managers.delete(id);
      }
    }

    // Create missing pool managers
    for (const p of pools) {
      if (!this.managers.has(p.id)) {
        const mgr = new PoolSyncManager({
          configStore: this.configStore,
          discovery: this.discovery,
          poolId: p.id,
        });
        mgr.on('pool-updated', () => this._emitAll());
        this.managers.set(p.id, mgr);
        if (startNew) mgr.start();
      }
      // Remove from discovered list once joined locally
      this.discoveredPools.delete(p.id);
    }
  }

  start() {
    for (const mgr of this.managers.values()) {
      mgr.start();
    }
    this.discoverTimer = setInterval(() => {
      this.discoverPeerPools().catch(() => {});
    }, 12000);
    setTimeout(() => this.discoverPeerPools().catch(() => {}), 1800);
  }

  stop() {
    if (this.discoverTimer) clearInterval(this.discoverTimer);
    for (const mgr of this.managers.values()) {
      mgr.stop();
    }
  }

  getPoolManager(poolId = 'default') {
    const id = normalizePoolId(poolId);
    return this.managers.get(id) || null;
  }

  onConfigChanged(poolId = null) {
    this._syncManagersWithConfig(true);
    if (poolId) {
      const mgr = this.getPoolManager(poolId);
      if (mgr) mgr.onConfigChanged();
    } else {
      for (const mgr of this.managers.values()) {
        mgr.onConfigChanged();
      }
    }
    this._emitAll();
  }

  createPool({ id, name, folder, enabled = true, syncMode = 'all', tags = [] }) {
    const cleanName = String(name || '').trim() || 'New Pool';
    let cleanId = normalizePoolId(id || cleanName);
    if (this.configStore.getPool(cleanId)) {
      cleanId = `${cleanId}-${Date.now().toString(36).slice(-4)}`;
    }
    const cleanFolder =
      String(folder || '').trim() || path.join(os.homedir(), 'lanDrop-Pools', cleanId);
    fs.mkdirSync(cleanFolder, { recursive: true });

    const created = this.configStore.upsertPool({
      id: cleanId,
      name: cleanName,
      folder: cleanFolder,
      enabled: Boolean(enabled),
      syncMode: syncMode === 'tags' ? 'tags' : 'all',
      tags: normalizeTags(tags),
      excludedPeers: [],
    });
    this._syncManagersWithConfig(true);
    const mgr = this.getPoolManager(created.id);
    if (mgr && created.enabled) {
      mgr.syncNow({ notifyPeers: true }).catch(() => {});
    }
    this._emitAll();
    return this.getUiState();
  }

  joinDiscoveredPool({ id, name, folder, syncMode = 'tags', tags = [] }) {
    const cleanId = normalizePoolId(id);
    if (!cleanId) throw new Error('Invalid pool ID');
    const cleanFolder =
      String(folder || '').trim() || path.join(os.homedir(), 'lanDrop-Pools', cleanId);
    fs.mkdirSync(cleanFolder, { recursive: true });

    const created = this.configStore.upsertPool({
      id: cleanId,
      name: String(name || cleanId).trim(),
      folder: cleanFolder,
      enabled: true,
      syncMode: syncMode === 'tags' && tags.length ? 'tags' : 'all',
      tags: normalizeTags(tags),
      excludedPeers: [],
    });
    this.discoveredPools.delete(cleanId);
    this._syncManagersWithConfig(true);
    const mgr = this.getPoolManager(created.id);
    if (mgr) {
      mgr.syncNow({ notifyPeers: true }).catch(() => {});
    }
    this._emitAll();
    return this.getUiState();
  }

  updatePool(poolId, patch) {
    const id = normalizePoolId(poolId);
    const existing = this.configStore.getPool(id);
    if (!existing) throw new Error(`Pool "${id}" not found`);
    this.configStore.upsertPool({
      ...existing,
      ...patch,
      id,
    });
    this.onConfigChanged(id);
    return this.getUiState();
  }

  deletePool(poolId) {
    const id = normalizePoolId(poolId);
    this.configStore.removePool(id);
    const mgr = this.managers.get(id);
    if (mgr) {
      mgr.stop();
      this.managers.delete(id);
    }
    this._emitAll();
    return this.getUiState();
  }

  async syncPool(poolId = 'default', opts = {}) {
    const mgr = this.getPoolManager(poolId);
    if (mgr) await mgr.syncNow(opts);
    return this.getUiState();
  }

  async syncAll(opts = {}) {
    await Promise.all(Array.from(this.managers.values()).map((m) => m.syncNow(opts).catch(() => {})));
    await this.discoverPeerPools().catch(() => {});
    return this.getUiState();
  }

  async listAccessiblePoolsForPeer(deviceId) {
    const cfg = this.configStore.getAll();
    const out = [];
    for (const mgr of this.managers.values()) {
      if (!mgr.isPeerAllowedInbound(deviceId)) continue;
      await mgr.scanLocal();
      const ui = mgr.getUiState();
      out.push({
        id: ui.id,
        name: ui.name,
        enabled: ui.enabled,
        syncMode: ui.syncMode,
        tags: ui.tags,
        fileCount: ui.files.length,
        totalBytes: ui.totalBytes,
      });
    }
    return {
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      pools: out,
    };
  }

  async discoverPeerPools() {
    const cfg = this.configStore.getAll();
    const peers = this.discovery ? this.discovery.listPeers().filter((p) => p.trusted) : [];
    const localIds = new Set(this.configStore.getPools().map((p) => p.id));
    const found = new Map();

    await Promise.all(
      peers.map(async (peer) => {
        const trusted = this.configStore.getTrustedDevice(peer.deviceId);
        if (!trusted || !trusted.outgoingToken) return;
        const authHeaders = {
          Authorization: `Bearer ${trusted.outgoingToken}`,
          'X-Device-Id': cfg.deviceId,
        };
        const candidates = Array.from(new Set([peer.verifiedHost, peer.host, ...(peer.hosts || [])].filter(Boolean)));
        for (const host of candidates) {
          try {
            const res = await httpsJsonRequest({
              host,
              port: peer.port,
              method: 'GET',
              reqPath: '/api/pool/list',
              headers: authHeaders,
              expectedFingerprint: trusted.fingerprint || null,
              timeoutMs: 4000,
            });
            const list = Array.isArray(res.data && res.data.pools) ? res.data.pools : [];
            for (const p of list) {
              if (!p || !p.id || !p.enabled || localIds.has(p.id)) continue;
              if (!found.has(p.id)) {
                found.set(p.id, {
                  id: p.id,
                  name: p.name || p.id,
                  fromDeviceId: peer.deviceId,
                  fromName: peer.name,
                  syncMode: p.syncMode || 'all',
                  tags: Array.isArray(p.tags) ? p.tags : [],
                  fileCount: Number(p.fileCount) || 0,
                  totalBytes: Number(p.totalBytes) || 0,
                });
              }
            }
            break;
          } catch {
            // Older peer (v2.2.0) without /api/pool/list or offline
          }
        }
      })
    );

    const prevSig = JSON.stringify(Array.from(this.discoveredPools.values()));
    this.discoveredPools = found;
    const nextSig = JSON.stringify(Array.from(this.discoveredPools.values()));
    if (prevSig !== nextSig) {
      this._emitAll();
    }
    return Array.from(this.discoveredPools.values());
  }

  getUiState() {
    const orderedIds = this.configStore.getPools().map((p) => p.id);
    const pools = [];
    for (const id of orderedIds) {
      const mgr = this.managers.get(id);
      if (mgr) pools.push(mgr.getUiState());
    }
    const defaultPool = pools.find((p) => p.id === 'default') || pools[0] || null;
    return {
      // Backwards-compatible legacy default-pool snapshot + full v3 multi-pool array
      ...(defaultPool || { enabled: false, poolFolder: '', files: [], totalBytes: 0, peerStatuses: [], syncing: false }),
      pools,
      discoveredPools: Array.from(this.discoveredPools.values()),
    };
  }

  _emitAll() {
    this.emit('pool-updated', this.getUiState());
  }
}

module.exports = {
  MultiPoolManager,
};
