'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { httpsJsonRequest } = require('./client');

const IGNORED_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.pool-trash',
  '.git',
  '.svn',
]);

function isIgnoredSegment(name) {
  if (!name) return true;
  if (IGNORED_NAMES.has(name)) return true;
  if (name.startsWith('.landrop-tmp-')) return true;
  if (name.endsWith('.tmp') || name.endsWith('.part') || name.endsWith('.crdownload')) return true;
  return false;
}

function normalizeRelPath(raw) {
  const norm = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..' || isIgnoredSegment(seg)) return null;
  }
  return parts.join('/');
}

function resolveSafePoolPath(poolFolder, relPath) {
  const clean = normalizeRelPath(relPath);
  if (!clean) return null;
  const root = path.resolve(poolFolder);
  const full = path.resolve(root, clean);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { clean, full };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function formatFingerprint(fp256) {
  return fp256.replace(/:/g, '').toUpperCase().match(/.{1,4}/g).join(':');
}

function makeConflictRelPath(relPath, peerName) {
  const safePeer = String(peerName || 'peer').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'peer';
  const dir = path.posix.dirname(relPath);
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const candidateName = `${stem} (conflict - ${safePeer})${ext}`;
  return dir === '.' ? candidateName : `${dir}/${candidateName}`;
}

class PoolSyncManager extends EventEmitter {
  constructor({ configStore, discovery }) {
    super();
    this.configStore = configStore;
    this.discovery = discovery;
    this.statePath = path.join(configStore.dataDir, 'pool-state.json');
    this.entries = this._loadState(); // { [relPath]: entry }
    this.peerStatuses = new Map();    // deviceId -> { deviceId, name, platform, host, status, lastSyncAt, error }
    this.watcher = null;
    this.pollTimer = null;
    this.watchDebounce = null;
    this.syncInFlight = false;
    this.suppressWatchUntil = 0;
  }

  _loadState() {
    if (!fs.existsSync(this.statePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  _saveState() {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.entries, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      // ignore write errors
    }
  }

  start() {
    this._setupWatcher();
    this.pollTimer = setInterval(() => {
      if (this.configStore.getAll().poolSyncEnabled) {
        this.syncNow().catch(() => {});
      }
    }, 8000);
    if (this.configStore.getAll().poolSyncEnabled) {
      setTimeout(() => this.syncNow().catch(() => {}), 1200);
    }
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this._closeWatcher();
  }

  onConfigChanged() {
    this._setupWatcher();
    if (this.configStore.getAll().poolSyncEnabled) {
      this.syncNow().catch(() => {});
    } else {
      this._emitState();
    }
  }

  _closeWatcher() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }

  _setupWatcher() {
    this._closeWatcher();
    const cfg = this.configStore.getAll();
    if (!cfg.poolSyncEnabled || !cfg.poolFolder) return;
    try {
      fs.mkdirSync(cfg.poolFolder, { recursive: true });
      this.watcher = fs.watch(cfg.poolFolder, { recursive: true }, (_event, filename) => {
        if (Date.now() < this.suppressWatchUntil) return;
        if (filename && filename.split(/[\\/]/).some((s) => isIgnoredSegment(s))) return;
        clearTimeout(this.watchDebounce);
        this.watchDebounce = setTimeout(() => {
          this.syncNow({ notifyPeers: true }).catch(() => {});
        }, 700);
      });
      this.watcher.on('error', () => {});
    } catch {
      // Recursive fs.watch may not be supported on some filesystems; polling still handles sync
    }
  }

  async scanLocal() {
    const cfg = this.configStore.getAll();
    const poolFolder = cfg.poolFolder;
    if (!poolFolder) return false;
    fs.mkdirSync(poolFolder, { recursive: true });

    const seen = new Set();
    let changed = false;

    const walk = async (dir, prefix) => {
      let dirents = [];
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (isIgnoredSegment(d.name)) continue;
        const full = path.join(dir, d.name);
        const rel = prefix ? `${prefix}/${d.name}` : d.name;
        if (d.isDirectory()) {
          await walk(full, rel);
        } else if (d.isFile()) {
          seen.add(rel);
          let stat;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          const existing = this.entries[rel];
          if (
            existing &&
            !existing.deleted &&
            existing.size === stat.size &&
            Math.abs(existing.mtimeMs - stat.mtimeMs) < 5
          ) {
            continue;
          }
          const hash = await sha256File(full);
          if (existing && !existing.deleted && existing.sha256 === hash) {
            existing.size = stat.size;
            existing.mtimeMs = stat.mtimeMs;
            continue;
          }
          const now = Date.now();
          this.entries[rel] = {
            relPath: rel,
            sha256: hash,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            updatedAt: now,
            originDeviceId: cfg.deviceId,
            originName: cfg.deviceName,
            deleted: false,
            deletedAt: 0,
          };
          changed = true;
        }
      }
    };

    await walk(poolFolder, '');

    // Mark missing files as tombstones (Safe Delete propagation)
    const now = Date.now();
    for (const [rel, entry] of Object.entries(this.entries)) {
      if (!entry.deleted && !seen.has(rel)) {
        entry.deleted = true;
        entry.deletedAt = now;
        entry.updatedAt = now;
        entry.originDeviceId = cfg.deviceId;
        entry.originName = cfg.deviceName;
        changed = true;
      }
    }

    if (changed) {
      this._saveState();
      this._emitState();
    }
    return changed;
  }

  getManifestPayload() {
    const cfg = this.configStore.getAll();
    if (!cfg.poolSyncEnabled) {
      return { enabled: false, deviceId: cfg.deviceId, deviceName: cfg.deviceName, files: [] };
    }
    return {
      enabled: true,
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      files: Object.values(this.entries),
    };
  }

  getFileStreamInfo(relPath) {
    const cfg = this.configStore.getAll();
    if (!cfg.poolSyncEnabled || !cfg.poolFolder) return null;
    const resolved = resolveSafePoolPath(cfg.poolFolder, relPath);
    if (!resolved || !fs.existsSync(resolved.full)) return null;
    const stat = fs.statSync(resolved.full);
    if (!stat.isFile()) return null;
    const entry = this.entries[resolved.clean];
    return {
      relPath: resolved.clean,
      fullPath: resolved.full,
      size: stat.size,
      sha256: entry ? entry.sha256 : '',
    };
  }

  getUiState() {
    const cfg = this.configStore.getAll();
    const activeFiles = Object.values(this.entries)
      .filter((e) => !e.deleted)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return {
      enabled: Boolean(cfg.poolSyncEnabled),
      poolFolder: cfg.poolFolder,
      excludedPeers: Array.isArray(cfg.poolExcludedPeers) ? cfg.poolExcludedPeers : [],
      files: activeFiles,
      totalBytes: activeFiles.reduce((sum, f) => sum + (f.size || 0), 0),
      peerStatuses: Array.from(this.peerStatuses.values()),
      syncing: this.syncInFlight,
    };
  }

  _emitState() {
    this.emit('pool-updated', this.getUiState());
  }

  async addLocalFilesToPool(filePaths) {
    const cfg = this.configStore.getAll();
    if (!cfg.poolFolder) throw new Error('Pool folder not configured');
    fs.mkdirSync(cfg.poolFolder, { recursive: true });
    this.suppressWatchUntil = Date.now() + 1500;

    for (const src of filePaths || []) {
      if (!fs.existsSync(src)) continue;
      const stat = fs.statSync(src);
      const base = path.basename(src);
      if (isIgnoredSegment(base)) continue;
      const dest = path.join(cfg.poolFolder, base);
      if (stat.isFile()) {
        fs.copyFileSync(src, dest);
      } else if (stat.isDirectory()) {
        fs.cpSync(src, dest, { recursive: true });
      }
    }
    await this.scanLocal();
    if (cfg.poolSyncEnabled) {
      await this.syncNow({ notifyPeers: true });
    }
    return this.getUiState();
  }

  async permanentDeleteLocalFile(relPath) {
    const cfg = this.configStore.getAll();
    const resolved = resolveSafePoolPath(cfg.poolFolder, relPath);
    if (!resolved) return;
    this.suppressWatchUntil = Date.now() + 1500;
    try {
      if (fs.existsSync(resolved.full)) {
        fs.unlinkSync(resolved.full);
      }
    } catch {
      // ignore
    }
    const now = Date.now();
    const existing = this.entries[resolved.clean] || {
      relPath: resolved.clean,
      sha256: '',
      size: 0,
      mtimeMs: 0,
    };
    this.entries[resolved.clean] = {
      ...existing,
      deleted: true,
      permanentDelete: true,
      deletedAt: now,
      updatedAt: now,
      originDeviceId: cfg.deviceId,
      originName: cfg.deviceName,
    };
    this._saveState();
    this._emitState();
  }

  async safeTrashLocalFile(relPath) {
    const cfg = this.configStore.getAll();
    const resolved = resolveSafePoolPath(cfg.poolFolder, relPath);
    if (!resolved || !fs.existsSync(resolved.full)) return;
    const trashDir = path.join(cfg.poolFolder, '.pool-trash');
    fs.mkdirSync(trashDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trashDest = path.join(trashDir, `${stamp}_${path.basename(resolved.full)}`);
    this.suppressWatchUntil = Date.now() + 1500;
    try {
      fs.renameSync(resolved.full, trashDest);
    } catch {
      fs.copyFileSync(resolved.full, trashDest);
      fs.unlinkSync(resolved.full);
    }
  }

  async syncNow({ notifyPeers = false } = {}) {
    const cfg = this.configStore.getAll();
    if (!cfg.poolSyncEnabled) return this.getUiState();
    if (this.syncInFlight) return this.getUiState();

    this.syncInFlight = true;
    this._emitState();
    try {
      const localChanged = await this.scanLocal();
      const peers = this.discovery ? this.discovery.listPeers() : [];
      const excluded = new Set(cfg.poolExcludedPeers || []);

      const eligible = peers.filter((p) => p.trusted && !excluded.has(p.deviceId));
      await Promise.all(eligible.map((peer) => this._syncWithPeer(peer, notifyPeers || localChanged)));
    } finally {
      this.syncInFlight = false;
      this._emitState();
    }
    return this.getUiState();
  }

  async _syncWithPeer(peer, notifyAfter = false) {
    const cfg = this.configStore.getAll();
    const trusted = this.configStore.getTrustedDevice(peer.deviceId);
    if (!trusted || !trusted.outgoingToken) return;

    const authHeaders = {
      Authorization: `Bearer ${trusted.outgoingToken}`,
      'X-Device-Id': cfg.deviceId,
    };

    const candidates = Array.from(new Set([peer.verifiedHost, peer.host, ...(peer.hosts || [])].filter(Boolean)));
    let activeHost = candidates[0];
    let manifestData = null;

    for (const host of candidates) {
      try {
        const res = await httpsJsonRequest({
          host,
          port: peer.port,
          method: 'GET',
          reqPath: '/api/pool/manifest',
          headers: authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
          timeoutMs: 5000,
        });
        activeHost = host;
        manifestData = res.data;
        break;
      } catch (err) {
        if (/401|403|fingerprint/i.test(err.message || '')) {
          this.peerStatuses.set(peer.deviceId, {
            deviceId: peer.deviceId,
            name: peer.name,
            platform: peer.platform,
            host,
            status: 'error',
            error: err.message,
            lastSyncAt: Date.now(),
          });
          return;
        }
      }
    }

    if (!manifestData) {
      this.peerStatuses.set(peer.deviceId, {
        deviceId: peer.deviceId,
        name: peer.name,
        platform: peer.platform,
        host: peer.host,
        status: 'offline',
        lastSyncAt: Date.now(),
      });
      return;
    }

    if (!manifestData.enabled) {
      this.peerStatuses.set(peer.deviceId, {
        deviceId: peer.deviceId,
        name: peer.name,
        platform: peer.platform,
        host: activeHost,
        status: 'paused',
        lastSyncAt: Date.now(),
      });
      return;
    }

    this.peerStatuses.set(peer.deviceId, {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      host: activeHost,
      status: 'syncing',
      lastSyncAt: Date.now(),
    });
    this._emitState();

    let pulledOrDeleted = false;
    const remoteFiles = Array.isArray(manifestData.files) ? manifestData.files : [];

    for (const remote of remoteFiles) {
      const cleanRel = normalizeRelPath(remote.relPath);
      if (!cleanRel) continue;
      const local = this.entries[cleanRel];

      // 1. Delete propagation (permanent if clicked Delete in UI, else safe move to .pool-trash)
      if (remote.deleted) {
        if (local && !local.deleted && (remote.deletedAt || remote.updatedAt || 0) > (local.updatedAt || 0)) {
          if (remote.permanentDelete) {
            const resolved = resolveSafePoolPath(cfg.poolFolder, cleanRel);
            this.suppressWatchUntil = Date.now() + 1500;
            if (resolved && fs.existsSync(resolved.full)) {
              try { fs.unlinkSync(resolved.full); } catch {}
            }
          } else {
            await this.safeTrashLocalFile(cleanRel);
          }
          this.entries[cleanRel] = {
            ...local,
            deleted: true,
            permanentDelete: Boolean(remote.permanentDelete),
            deletedAt: remote.deletedAt || remote.updatedAt || Date.now(),
            updatedAt: remote.updatedAt || Date.now(),
          };
          pulledOrDeleted = true;
        }
        continue;
      }

      // 2. Local tombstone newer than remote file -> skip pull (remote will trash it when it syncs with us)
      if (local && local.deleted && (local.deletedAt || local.updatedAt || 0) > (remote.updatedAt || 0)) {
        continue;
      }

      // 3. Same content already present
      if (local && !local.deleted && local.sha256 === remote.sha256) {
        continue;
      }

      // 4. New file, or same-origin update, or conflict!
      const isConflict =
        local &&
        !local.deleted &&
        local.sha256 !== remote.sha256 &&
        local.originDeviceId &&
        remote.originDeviceId &&
        local.originDeviceId !== remote.originDeviceId;

      if (isConflict) {
        const conflictRel = makeConflictRelPath(cleanRel, remote.originName || peer.name);
        const existingConflict = this.entries[conflictRel];
        if (!existingConflict || existingConflict.sha256 !== remote.sha256) {
          const saved = await this._downloadPoolFile({
            host: activeHost,
            port: peer.port,
            remoteRelPath: cleanRel,
            destRelPath: conflictRel,
            expectedSha256: remote.sha256,
            authHeaders,
            expectedFingerprint: trusted.fingerprint || null,
          });
          if (saved) {
            this.entries[conflictRel] = {
              relPath: conflictRel,
              sha256: saved.sha256,
              size: saved.size,
              mtimeMs: saved.mtimeMs,
              updatedAt: remote.updatedAt || Date.now(),
              originDeviceId: remote.originDeviceId || peer.deviceId,
              originName: remote.originName || peer.name,
              deleted: false,
              deletedAt: 0,
            };
            pulledOrDeleted = true;
          }
        }
        continue;
      }

      // Normal pull (new file or newer update)
      if (!local || local.deleted || (remote.updatedAt || 0) >= (local.updatedAt || 0)) {
        const saved = await this._downloadPoolFile({
          host: activeHost,
          port: peer.port,
          remoteRelPath: cleanRel,
          destRelPath: cleanRel,
          expectedSha256: remote.sha256,
          authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
        });
        if (saved) {
          this.entries[cleanRel] = {
            relPath: cleanRel,
            sha256: saved.sha256,
            size: saved.size,
            mtimeMs: saved.mtimeMs,
            updatedAt: remote.updatedAt || Date.now(),
            originDeviceId: remote.originDeviceId || peer.deviceId,
            originName: remote.originName || peer.name,
            deleted: false,
            deletedAt: 0,
          };
          pulledOrDeleted = true;
        }
      }
    }

    if (pulledOrDeleted) {
      this._saveState();
    }

    // Tell peer to pull our new files/tombstones if we have anything they don't
    const remoteMap = new Map(remoteFiles.map((f) => [f.relPath, f]));
    let peerNeedsPull = notifyAfter;
    if (!peerNeedsPull) {
      for (const local of Object.values(this.entries)) {
        const rf = remoteMap.get(local.relPath);
        if (!rf && !local.deleted) {
          peerNeedsPull = true;
          break;
        }
        if (rf && !rf.deleted && local.deleted && (local.deletedAt || 0) > (rf.updatedAt || 0)) {
          peerNeedsPull = true;
          break;
        }
        if (rf && !local.deleted && !rf.deleted && local.sha256 !== rf.sha256 && (local.updatedAt || 0) > (rf.updatedAt || 0)) {
          peerNeedsPull = true;
          break;
        }
      }
    }

    if (peerNeedsPull) {
      httpsJsonRequest({
        host: activeHost,
        port: peer.port,
        method: 'POST',
        reqPath: '/api/pool/notify',
        headers: authHeaders,
        expectedFingerprint: trusted.fingerprint || null,
        body: { fromDeviceId: cfg.deviceId },
        timeoutMs: 3000,
      }).catch(() => {});
    }

    this.peerStatuses.set(peer.deviceId, {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      host: activeHost,
      status: 'synced',
      lastSyncAt: Date.now(),
    });
  }

  _downloadPoolFile({ host, port, remoteRelPath, destRelPath, expectedSha256, authHeaders, expectedFingerprint }) {
    const cfg = this.configStore.getAll();
    const resolved = resolveSafePoolPath(cfg.poolFolder, destRelPath);
    if (!resolved) return Promise.resolve(null);

    fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
    const tmpPath = path.join(path.dirname(resolved.full), `.landrop-tmp-pool-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    return new Promise((resolve) => {
      const cleanup = () => {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      };

      const req = https.request(
        {
          hostname: host,
          port,
          path: `/api/pool/file?path=${encodeURIComponent(remoteRelPath)}`,
          method: 'GET',
          headers: authHeaders,
          rejectUnauthorized: false,
          minVersion: 'TLSv1.2',
          timeout: 30000,
        },
        (res) => {
          const peerCert =
            res.socket && typeof res.socket.getPeerCertificate === 'function'
              ? res.socket.getPeerCertificate(true)
              : null;
          const actualFp = peerCert && peerCert.fingerprint256 ? formatFingerprint(peerCert.fingerprint256) : '';
          if (expectedFingerprint && actualFp && expectedFingerprint !== actualFp) {
            req.destroy();
            cleanup();
            return resolve(null);
          }
          if (res.statusCode !== 200) {
            res.resume();
            cleanup();
            return resolve(null);
          }

          const ws = fs.createWriteStream(tmpPath);
          const hash = crypto.createHash('sha256');
          let size = 0;

          res.on('data', (chunk) => {
            size += chunk.length;
            hash.update(chunk);
          });
          res.pipe(ws);

          ws.on('error', () => {
            cleanup();
            resolve(null);
          });
          ws.on('finish', () => {
            const actualSha = hash.digest('hex');
            if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha.toLowerCase()) {
              cleanup();
              return resolve(null);
            }
            this.suppressWatchUntil = Date.now() + 1500;
            try {
              fs.renameSync(tmpPath, resolved.full);
              const stat = fs.statSync(resolved.full);
              resolve({ sha256: actualSha, size, mtimeMs: stat.mtimeMs });
            } catch {
              cleanup();
              resolve(null);
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        cleanup();
        resolve(null);
      });
      req.on('error', () => {
        cleanup();
        resolve(null);
      });
      req.end();
    });
  }
}

module.exports = {
  PoolSyncManager,
  normalizeRelPath,
  resolveSafePoolPath,
};
