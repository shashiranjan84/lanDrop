'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { httpsJsonRequest } = require('./client');
const { CHUNK_THRESHOLD, hashAndChunkFile } = require('./fastcdc');

const IGNORED_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.pool-trash',
  '.git',
  '.svn',
  '.landropignore',
]);

function isIgnoredSegment(name) {
  if (!name) return true;
  if (IGNORED_NAMES.has(name)) return true;
  if (name.startsWith('.landrop-tmp-') || name.startsWith('.landrop-part-')) return true;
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

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function loadIgnoreMatcher(poolFolder) {
  const ignorePath = path.join(poolFolder, '.landropignore');
  if (!fs.existsSync(ignorePath)) return () => false;
  let raw = '';
  try {
    raw = fs.readFileSync(ignorePath, 'utf8');
  } catch {
    return () => false;
  }
  const rules = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const dirOnly = trimmed.endsWith('/');
    const clean = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    const hasSlash = clean.includes('/');
    rules.push({
      dirOnly,
      hasSlash,
      regex: globToRegex(clean),
      prefix: `${clean}/`,
    });
  }
  if (!rules.length) return () => false;

  return (relPath, isDir = false) => {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = norm.split('/').filter(Boolean);
    for (const r of rules) {
      if (r.hasSlash) {
        if (r.regex.test(norm) || norm.startsWith(r.prefix)) return true;
      } else {
        for (let i = 0; i < segments.length; i++) {
          const segIsDir = i < segments.length - 1 || isDir;
          if (r.dirOnly && !segIsDir) continue;
          if (r.regex.test(segments[i])) return true;
        }
      }
    }
    return false;
  };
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

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readRangeFromFd(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function writeAtOffsetFd(fd, offset, buf) {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written, offset + written);
  }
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
  constructor({ configStore, discovery, poolId = 'default' }) {
    super();
    this.configStore = configStore;
    this.discovery = discovery;
    this.poolId = String(poolId || 'default');
    this.statePath =
      this.poolId === 'default'
        ? path.join(configStore.dataDir, 'pool-state.json')
        : path.join(configStore.dataDir, `pool-state-${this.poolId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    const loaded = this._loadState();
    this.sessionId = loaded.sessionId;
    this.currentRev = loaded.currentRev;
    this.entries = loaded.entries; // { [relPath]: entry }
    this.peerStatuses = new Map(); // deviceId -> { deviceId, name, platform, host, status, lastSyncAt, error }
    this.peerCursors = new Map();  // deviceId -> { sessionId, rev, lastNotifiedLocalRev }
    this.activeTransfer = null;    // { relPath, peerName, transferredBytes, reusedBytes, totalBytes, mode, resumed }
    this.lastSyncStats = { bytesTransferred: 0, bytesReused: 0, chunksDownloaded: 0, chunksReused: 0 };
    this.watcher = null;
    this.pollTimer = null;
    this.watchDebounce = null;
    this.syncInFlight = false;
    this.inFlightPromise = null;
    this.pendingSync = false;
    this.pendingNotify = false;
    this.suppressWatchUntil = 0;
  }

  _loadState() {
    const fallback = { sessionId: crypto.randomUUID(), currentRev: 0, entries: {} };
    if (!fs.existsSync(this.statePath)) return fallback;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return fallback;
      // v2 envelope format: { version: 2, sessionId, currentRev, entries }
      if (parsed.version === 2 && parsed.entries && typeof parsed.entries === 'object') {
        return {
          sessionId: parsed.sessionId || crypto.randomUUID(),
          currentRev: Number(parsed.currentRev) || 0,
          entries: parsed.entries,
        };
      }
      // Migrate legacy v1 flat map seamlessly
      let maxRev = 0;
      for (const e of Object.values(parsed)) {
        if (e && typeof e === 'object') {
          if (!e.rev) e.rev = ++maxRev;
          else maxRev = Math.max(maxRev, Number(e.rev) || 0);
        }
      }
      return { sessionId: crypto.randomUUID(), currentRev: maxRev, entries: parsed };
    } catch {
      return fallback;
    }
  }

  _saveState() {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      const payload = {
        version: 2,
        sessionId: this.sessionId,
        currentRev: this.currentRev,
        entries: this.entries,
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      // ignore write errors
    }
  }

  _getPoolConfig() {
    if (typeof this.configStore.getPool === 'function') {
      const found = this.configStore.getPool(this.poolId);
      if (found) return found;
    }
    const cfg = this.configStore.getAll();
    if (this.poolId === 'default') {
      return {
        id: 'default',
        name: 'Default Pool',
        folder: cfg.poolFolder,
        enabled: Boolean(cfg.poolSyncEnabled),
        syncMode: 'all',
        tags: [],
        excludedPeers: Array.isArray(cfg.poolExcludedPeers) ? cfg.poolExcludedPeers : [],
      };
    }
    return {
      id: this.poolId,
      name: this.poolId,
      folder: '',
      enabled: false,
      syncMode: 'all',
      tags: [],
      excludedPeers: [],
    };
  }

  _poolQueryParam(prefix = '?') {
    if (this.poolId === 'default') return '';
    return `${prefix}poolId=${encodeURIComponent(this.poolId)}`;
  }

  isPeerEligible(peer) {
    if (!peer || !peer.trusted) return false;
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled) return false;
    const excluded = new Set(pcfg.excludedPeers || []);
    if (excluded.has(peer.deviceId)) return false;
    if (pcfg.syncMode === 'tags' && Array.isArray(pcfg.tags) && pcfg.tags.length > 0) {
      const peerTags = Array.isArray(peer.tags) ? peer.tags : [];
      return peerTags.some((t) => pcfg.tags.includes(t));
    }
    return true;
  }

  isPeerAllowedInbound(deviceId) {
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled) return false;
    const excluded = new Set(pcfg.excludedPeers || []);
    if (excluded.has(deviceId)) return false;
    if (pcfg.syncMode === 'tags' && Array.isArray(pcfg.tags) && pcfg.tags.length > 0) {
      const livePeer = this.discovery ? this.discovery.listPeers().find((p) => p.deviceId === deviceId) : null;
      const localTags = typeof this.configStore.getPeerLocalTags === 'function'
        ? this.configStore.getPeerLocalTags(deviceId)
        : [];
      const allTags = new Set([...(livePeer && Array.isArray(livePeer.tags) ? livePeer.tags : []), ...localTags]);
      const trusted = this.configStore.getTrustedDevice(deviceId);
      if (trusted && /web|ios/i.test(trusted.platform || '')) return true;
      return pcfg.tags.some((t) => allTags.has(t));
    }
    return true;
  }

  start() {
    this._setupWatcher();
    this._cleanupStalePartials();
    this.pollTimer = setInterval(() => {
      if (this._getPoolConfig().enabled) {
        this.syncNow().catch(() => {});
      }
    }, 30000);
    if (this._getPoolConfig().enabled) {
      setTimeout(() => this.syncNow().catch(() => {}), 1200);
    }
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this._closeWatcher();
  }

  onConfigChanged() {
    this.peerCursors.clear();
    this._setupWatcher();
    if (this._getPoolConfig().enabled) {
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
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled || !pcfg.folder) return;
    try {
      fs.mkdirSync(pcfg.folder, { recursive: true });
      this.watcher = fs.watch(pcfg.folder, { recursive: true }, (_event, filename) => {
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

  _cleanupStalePartials(maxAgeMs = 24 * 60 * 60 * 1000) {
    const poolFolder = this._getPoolConfig().folder;
    if (!poolFolder || !fs.existsSync(poolFolder)) return;
    const cutoff = Date.now() - maxAgeMs;
    const walk = (dir) => {
      let dirents = [];
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          if (d.name === '.pool-trash' || d.name === '.git') continue;
          walk(full);
        } else if (d.name.startsWith('.landrop-part-') || d.name.startsWith('.landrop-tmp-pool-')) {
          try {
            if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
          } catch {}
        }
      }
    };
    walk(poolFolder);
  }

  async scanLocal() {
    while (this._scanPromise) {
      await this._scanPromise;
    }
    this._scanPromise = this._doScanLocal().finally(() => {
      this._scanPromise = null;
    });
    return await this._scanPromise;
  }

  async _doScanLocal() {
    const cfg = this.configStore.getAll();
    const pcfg = this._getPoolConfig();
    const poolFolder = pcfg.folder;
    if (!poolFolder) return false;
    fs.mkdirSync(poolFolder, { recursive: true });

    const isUserIgnored = loadIgnoreMatcher(poolFolder);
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
          if (isUserIgnored(rel, true)) continue;
          await walk(full, rel);
        } else if (d.isFile()) {
          if (isUserIgnored(rel, false)) continue;
          seen.add(rel);
          let stat;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          const existing = this.entries[rel];
          const isRacyRecent = Math.abs(Date.now() - stat.mtimeMs) < 1500;
          if (
            existing &&
            !existing.deleted &&
            !isRacyRecent &&
            existing.size === stat.size &&
            Math.abs(existing.mtimeMs - stat.mtimeMs) < 1 &&
            (stat.size < CHUNK_THRESHOLD || Array.isArray(existing.chunks))
          ) {
            continue;
          }
          const hashed = await hashAndChunkFile(full);
          if (existing && !existing.deleted && existing.sha256 === hashed.sha256) {
            existing.size = stat.size;
            existing.mtimeMs = stat.mtimeMs;
            if (hashed.chunks && !existing.chunks) {
              existing.chunks = hashed.chunks;
              changed = true;
            }
            continue;
          }
          const now = Date.now();
          // Record the exact previous SHA-256 we edited from so ANY peer holding that hash updates in place!
          const prevSha = existing && !existing.deleted && existing.sha256 ? existing.sha256 : '';
          this.currentRev += 1;
          this.entries[rel] = {
            relPath: rel,
            sha256: hashed.sha256,
            baseSha256: prevSha,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            updatedAt: now,
            rev: this.currentRev,
            originDeviceId: cfg.deviceId,
            originName: cfg.deviceName,
            chunks: hashed.chunks,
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
        // Don't propagate tombstones for files that are now matched by .landropignore
        if (isUserIgnored(rel, false)) continue;
        // Guard against async race: never tombstone a file that currently exists on disk!
        const checkPath = resolveSafePoolPath(poolFolder, rel);
        if (checkPath && fs.existsSync(checkPath.full)) continue;
        this.currentRev += 1;
        entry.deleted = true;
        entry.deletedAt = now;
        entry.updatedAt = now;
        entry.rev = this.currentRev;
        entry.chunks = null;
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

  getManifestPayload({ sinceRev = 0, sessionId = '' } = {}) {
    const cfg = this.configStore.getAll();
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled) {
      return {
        enabled: false,
        poolId: this.poolId,
        poolName: pcfg.name,
        protocolVersion: 2,
        sessionId: this.sessionId,
        rev: this.currentRev,
        incremental: false,
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        files: [],
      };
    }

    const useIncremental =
      Boolean(sessionId) &&
      sessionId === this.sessionId &&
      Number.isFinite(sinceRev) &&
      sinceRev > 0 &&
      sinceRev <= this.currentRev;

    const all = Object.values(this.entries);
    const selected = useIncremental ? all.filter((e) => (Number(e.rev) || 0) > sinceRev) : all;

    // Strip chunk arrays from manifest so even 10,000+ file manifests stay compact;
    // clients fetch /api/pool/chunks only for large files that actually need transfer.
    const compactFiles = selected.map((e) => ({
      relPath: e.relPath,
      sha256: e.sha256 || '',
      baseSha256: e.baseSha256 || '',
      size: e.size || 0,
      mtimeMs: e.mtimeMs || 0,
      updatedAt: e.updatedAt || 0,
      rev: e.rev || 0,
      originDeviceId: e.originDeviceId || '',
      originName: e.originName || '',
      deleted: Boolean(e.deleted),
      permanentDelete: Boolean(e.permanentDelete),
      deletedAt: e.deletedAt || 0,
      hasChunks: Boolean(!e.deleted && Array.isArray(e.chunks) && e.chunks.length > 0),
    }));

    return {
      enabled: true,
      poolId: this.poolId,
      poolName: pcfg.name,
      protocolVersion: 2,
      sessionId: this.sessionId,
      rev: this.currentRev,
      incremental: useIncremental,
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      files: compactFiles,
    };
  }

  async getFileChunksPayload(relPath) {
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled || !pcfg.folder) return null;
    const resolved = resolveSafePoolPath(pcfg.folder, relPath);
    if (!resolved || !fs.existsSync(resolved.full)) return null;
    const stat = fs.statSync(resolved.full);
    if (!stat.isFile()) return null;

    const existing = this.entries[resolved.clean];
    if (
      existing &&
      !existing.deleted &&
      Array.isArray(existing.chunks) &&
      existing.chunks.length > 0 &&
      existing.size === stat.size &&
      Math.abs(existing.mtimeMs - stat.mtimeMs) < 5
    ) {
      return {
        relPath: resolved.clean,
        sha256: existing.sha256,
        size: existing.size,
        chunks: existing.chunks,
      };
    }

    const hashed = await hashAndChunkFile(resolved.full, { forceChunks: true });
    if (existing && !existing.deleted && existing.sha256 === hashed.sha256) {
      existing.chunks = hashed.chunks;
      this._saveState();
    }
    return {
      relPath: resolved.clean,
      sha256: hashed.sha256,
      size: hashed.size,
      chunks: hashed.chunks || [],
    };
  }

  getFileStreamInfo(relPath) {
    const pcfg = this._getPoolConfig();
    if (!pcfg.enabled || !pcfg.folder) return null;
    const resolved = resolveSafePoolPath(pcfg.folder, relPath);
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
    const pcfg = this._getPoolConfig();
    const activeFiles = Object.values(this.entries)
      .filter((e) => !e.deleted)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((e) => ({
        relPath: e.relPath,
        sha256: e.sha256,
        size: e.size,
        updatedAt: e.updatedAt,
        originName: e.originName,
        hasChunks: Boolean(Array.isArray(e.chunks) && e.chunks.length > 0),
      }));
    return {
      id: this.poolId,
      name: pcfg.name,
      enabled: Boolean(pcfg.enabled),
      poolFolder: pcfg.folder,
      folder: pcfg.folder,
      syncMode: pcfg.syncMode || 'all',
      tags: Array.isArray(pcfg.tags) ? pcfg.tags : [],
      excludedPeers: Array.isArray(pcfg.excludedPeers) ? pcfg.excludedPeers : [],
      files: activeFiles,
      totalBytes: activeFiles.reduce((sum, f) => sum + (f.size || 0), 0),
      peerStatuses: Array.from(this.peerStatuses.values()),
      syncing: this.syncInFlight,
      activeTransfer: this.activeTransfer,
    };
  }

  _emitState() {
    this.emit('pool-updated', this.getUiState());
  }

  async addLocalFilesToPool(filePaths) {
    const pcfg = this._getPoolConfig();
    if (!pcfg.folder) throw new Error('Pool folder not configured');
    fs.mkdirSync(pcfg.folder, { recursive: true });
    this.suppressWatchUntil = Date.now() + 2000;

    for (const src of filePaths || []) {
      if (!fs.existsSync(src)) continue;
      const stat = fs.statSync(src);
      const base = path.basename(src);
      if (isIgnoredSegment(base)) continue;
      const dest = path.join(pcfg.folder, base);
      if (stat.isFile()) {
        await fs.promises.copyFile(src, dest);
      } else if (stat.isDirectory()) {
        await fs.promises.cp(src, dest, { recursive: true });
      }
    }
    await this.scanLocal();
    if (pcfg.enabled) {
      await this.syncNow({ notifyPeers: true });
    }
    return this.getUiState();
  }

  async permanentDeleteLocalFile(relPath) {
    const cfg = this.configStore.getAll();
    const pcfg = this._getPoolConfig();
    const resolved = resolveSafePoolPath(pcfg.folder, relPath);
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
    this.currentRev += 1;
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
      rev: this.currentRev,
      chunks: null,
      originDeviceId: cfg.deviceId,
      originName: cfg.deviceName,
    };
    this._saveState();
    this._emitState();
  }

  async safeTrashLocalFile(relPath) {
    const pcfg = this._getPoolConfig();
    const resolved = resolveSafePoolPath(pcfg.folder, relPath);
    if (!resolved || !fs.existsSync(resolved.full)) return;
    const trashDir = path.join(pcfg.folder, '.pool-trash');
    fs.mkdirSync(trashDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trashDest = path.join(trashDir, `${stamp}_${path.basename(resolved.full)}`);
    this.suppressWatchUntil = Date.now() + 1500;
    try {
      fs.renameSync(resolved.full, trashDest);
    } catch {
      await fs.promises.copyFile(resolved.full, trashDest);
      fs.unlinkSync(resolved.full);
    }
  }

  async syncNow({ notifyPeers = false } = {}) {
    if (!this._getPoolConfig().enabled) return this.getUiState();
    if (this.syncInFlight && this.inFlightPromise) {
      this.pendingSync = true;
      if (notifyPeers) this.pendingNotify = true;
      await this.inFlightPromise;
      return this.getUiState();
    }

    const runLoop = async (initialNotify) => {
      let wantNotify = initialNotify;
      this.syncInFlight = true;
      this.lastSyncStats = { bytesTransferred: 0, bytesReused: 0, chunksDownloaded: 0, chunksReused: 0 };
      this._emitState();
      try {
        while (true) {
          this.pendingSync = false;
          this.pendingNotify = false;
          if (!this._getPoolConfig().enabled) break;

          const localChanged = await this.scanLocal();
          const peers = this.discovery ? this.discovery.listPeers() : [];

          const eligible = peers.filter((p) => this.isPeerEligible(p));
          // Sync peers sequentially within a pool so two peers holding the same file
          // never race on the same .landrop-part-* staging file or double-download it!
          for (const peer of eligible) {
            await this._syncWithPeer(peer, wantNotify || localChanged);
          }

          if (!this.pendingSync) break;
          wantNotify = this.pendingNotify;
        }
      } finally {
        this.activeTransfer = null;
        this.syncInFlight = false;
        this.inFlightPromise = null;
        this._emitState();
      }
      return this.getUiState();
    };

    this.inFlightPromise = runLoop(notifyPeers);
    return await this.inFlightPromise;
  }

  async _syncWithPeer(peer, notifyAfter = false) {
    const cfg = this.configStore.getAll();
    const pcfg = this._getPoolConfig();
    const trusted = this.configStore.getTrustedDevice(peer.deviceId);
    if (!trusted || !trusted.outgoingToken) return;

    const authHeaders = {
      Authorization: `Bearer ${trusted.outgoingToken}`,
      'X-Device-Id': cfg.deviceId,
    };

    const cursor = this.peerCursors.get(peer.deviceId) || null;
    const qsParts = [];
    if (this.poolId !== 'default') qsParts.push(`poolId=${encodeURIComponent(this.poolId)}`);
    if (cursor && cursor.sessionId && cursor.rev > 0) {
      qsParts.push(`sinceRev=${encodeURIComponent(cursor.rev)}`);
      qsParts.push(`sessionId=${encodeURIComponent(cursor.sessionId)}`);
    }
    const manifestQuery = qsParts.length ? `?${qsParts.join('&')}` : '';

    const candidates = Array.from(new Set([peer.verifiedHost, peer.host, ...(peer.hosts || [])].filter(Boolean)));
    let activeHost = candidates[0];
    let manifestData = null;

    for (const host of candidates) {
      try {
        const res = await httpsJsonRequest({
          host,
          port: peer.port,
          method: 'GET',
          reqPath: `/api/pool/manifest${manifestQuery}`,
          headers: authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
          timeoutMs: 8000,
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

    const isUserIgnored = loadIgnoreMatcher(pcfg.folder);
    let pulledOrDeleted = false;
    let allRemoteApplied = true;
    const remoteFiles = Array.isArray(manifestData.files) ? manifestData.files : [];

    // Small-files-first queue: apply deletes first, then smallest files -> largest files
    // so notes/docs sync instantly even while a multi-GB file is queued behind them!
    const orderedRemote = [...remoteFiles].sort((a, b) => {
      if (Boolean(a.deleted) !== Boolean(b.deleted)) return a.deleted ? -1 : 1;
      return (Number(a.size) || 0) - (Number(b.size) || 0);
    });

    for (const remote of orderedRemote) {
      const cleanRel = normalizeRelPath(remote.relPath);
      if (!cleanRel || isUserIgnored(cleanRel, false)) continue;
      const local = this.entries[cleanRel];

      // 1. Delete propagation (permanent if clicked Delete in UI, else safe move to .pool-trash)
      if (remote.deleted) {
        if (local && !local.deleted && (remote.deletedAt || remote.updatedAt || 0) > (local.updatedAt || 0)) {
          if (remote.permanentDelete) {
            const resolved = resolveSafePoolPath(pcfg.folder, cleanRel);
            this.suppressWatchUntil = Date.now() + 1500;
            if (resolved && fs.existsSync(resolved.full)) {
              try { fs.unlinkSync(resolved.full); } catch {}
            }
          } else {
            await this.safeTrashLocalFile(cleanRel);
          }
          this.currentRev += 1;
          this.entries[cleanRel] = {
            ...local,
            deleted: true,
            permanentDelete: Boolean(remote.permanentDelete),
            deletedAt: remote.deletedAt || remote.updatedAt || Date.now(),
            updatedAt: remote.updatedAt || Date.now(),
            rev: this.currentRev,
            chunks: null,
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

      // 4. Causal ancestor check (baseSha256):
      //    - If WE edited remote's exact current version (local.baseSha256 === remote.sha256), skip pull (remote should pull from us!)
      //    - If REMOTE edited our exact current version (remote.baseSha256 === local.sha256), update cleanly IN PLACE from ANY machine!
      //    - Backwards-compatible fallback: same originDeviceId + newer timestamp also updates in place.
      //    - Otherwise (both machines edited independently), preserve both via (conflict - peer) copy.
      if (local && !local.deleted && local.baseSha256 && local.baseSha256 === remote.sha256) {
        continue;
      }

      const isDirectDescendant = Boolean(
        local && !local.deleted && remote.baseSha256 && remote.baseSha256 === local.sha256
      );
      const isSameOriginUpdate = Boolean(
        local &&
          !local.deleted &&
          local.originDeviceId &&
          remote.originDeviceId &&
          local.originDeviceId === remote.originDeviceId
      );
      const isConflict = Boolean(
        local &&
          !local.deleted &&
          local.sha256 !== remote.sha256 &&
          !isDirectDescendant &&
          !isSameOriginUpdate
      );

      if (isConflict) {
        const conflictRel = makeConflictRelPath(cleanRel, remote.originName || peer.name);
        const existingConflict = this.entries[conflictRel];
        if (!existingConflict || existingConflict.sha256 !== remote.sha256) {
          const saved = await this._pullFileSmart({
            host: activeHost,
            port: peer.port,
            peerName: peer.name,
            remote,
            remoteRelPath: cleanRel,
            destRelPath: conflictRel,
            localBasisEntry: local,
            authHeaders,
            expectedFingerprint: trusted.fingerprint || null,
          });
          if (saved) {
            this.currentRev += 1;
            this.entries[conflictRel] = {
              relPath: conflictRel,
              sha256: saved.sha256,
              baseSha256: '',
              size: saved.size,
              mtimeMs: saved.mtimeMs,
              updatedAt: remote.updatedAt || Date.now(),
              rev: this.currentRev,
              originDeviceId: remote.originDeviceId || peer.deviceId,
              originName: remote.originName || peer.name,
              chunks: saved.chunks || null,
              deleted: false,
              deletedAt: 0,
            };
            pulledOrDeleted = true;
          } else {
            allRemoteApplied = false;
          }
        }
        continue;
      }

      // Normal pull: new file, direct causal descendant (baseSha256 match), or newer same-origin update
      const shouldPull =
        !local ||
        local.deleted ||
        isDirectDescendant ||
        (remote.updatedAt || 0) >= (local.updatedAt || 0);

      if (shouldPull) {
        const saved = await this._pullFileSmart({
          host: activeHost,
          port: peer.port,
          peerName: peer.name,
          remote,
          remoteRelPath: cleanRel,
          destRelPath: cleanRel,
          localBasisEntry: local && !local.deleted ? local : null,
          authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
        });
        if (saved) {
          this.currentRev += 1;
          this.entries[cleanRel] = {
            relPath: cleanRel,
            sha256: saved.sha256,
            baseSha256: remote.baseSha256 || '',
            size: saved.size,
            mtimeMs: saved.mtimeMs,
            updatedAt: remote.updatedAt || Date.now(),
            rev: this.currentRev,
            originDeviceId: remote.originDeviceId || peer.deviceId,
            originName: remote.originName || peer.name,
            chunks: saved.chunks || null,
            deleted: false,
            deletedAt: 0,
          };
          pulledOrDeleted = true;
        } else {
          allRemoteApplied = false;
        }
      }
    }

    if (pulledOrDeleted) {
      this._saveState();
    }

    // Advance incremental cursor only when every remote file in this batch succeeded
    const prevNotified = cursor ? cursor.lastNotifiedLocalRev || 0 : 0;
    if (allRemoteApplied && manifestData.sessionId && typeof manifestData.rev === 'number') {
      this.peerCursors.set(peer.deviceId, {
        sessionId: manifestData.sessionId,
        rev: manifestData.rev,
        lastNotifiedLocalRev: prevNotified,
      });
    }

    // Tell peer to pull our new/modified files or tombstones
    let peerNeedsPull = notifyAfter || this.currentRev > prevNotified;
    if (!peerNeedsPull && !manifestData.incremental) {
      const remoteMap = new Map(remoteFiles.map((f) => [f.relPath, f]));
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
        if (
          rf &&
          !local.deleted &&
          !rf.deleted &&
          local.sha256 !== rf.sha256 &&
          (local.baseSha256 === rf.sha256 || (local.updatedAt || 0) > (rf.updatedAt || 0))
        ) {
          peerNeedsPull = true;
          break;
        }
      }
    }

    if (peerNeedsPull) {
      const updatedCursor = this.peerCursors.get(peer.deviceId) || { sessionId: '', rev: 0, lastNotifiedLocalRev: 0 };
      updatedCursor.lastNotifiedLocalRev = this.currentRev;
      this.peerCursors.set(peer.deviceId, updatedCursor);

      httpsJsonRequest({
        host: activeHost,
        port: peer.port,
        method: 'POST',
        reqPath: `/api/pool/notify${this._poolQueryParam('?')}`,
        headers: authHeaders,
        expectedFingerprint: trusted.fingerprint || null,
        body: { fromDeviceId: cfg.deviceId, poolId: this.poolId },
        timeoutMs: 3000,
      }).catch(() => {});
    }

    this.peerStatuses.set(peer.deviceId, {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      host: activeHost,
      status: allRemoteApplied ? 'synced' : 'syncing',
      lastSyncAt: Date.now(),
    });
  }

  async _pullFileSmart({
    host,
    port,
    peerName,
    remote,
    remoteRelPath,
    destRelPath,
    localBasisEntry,
    authHeaders,
    expectedFingerprint,
  }) {
    const useDelta = Boolean(remote && remote.hasChunks && (Number(remote.size) || 0) >= CHUNK_THRESHOLD);
    if (useDelta) {
      const deltaRes = await this._downloadPoolFileDelta({
        host,
        port,
        peerName,
        remoteRelPath,
        destRelPath,
        expectedSha256: remote.sha256,
        totalSize: Number(remote.size) || 0,
        localBasisEntry,
        authHeaders,
        expectedFingerprint,
      });
      if (deltaRes) return deltaRes;
      // If chunk endpoint isn't supported (404), fall back cleanly to full download
      return null;
    }

    return await this._downloadPoolFileFull({
      host,
      port,
      peerName,
      remoteRelPath,
      destRelPath,
      expectedSha256: remote.sha256,
      totalSize: Number(remote.size) || 0,
      authHeaders,
      expectedFingerprint,
    });
  }

  async _downloadPoolFileDelta({
    host,
    port,
    peerName,
    remoteRelPath,
    destRelPath,
    expectedSha256,
    totalSize,
    localBasisEntry,
    authHeaders,
    expectedFingerprint,
  }) {
    const pcfg = this._getPoolConfig();
    const resolved = resolveSafePoolPath(pcfg.folder, destRelPath);
    if (!resolved) return null;

    // 1. Fetch remote FastCDC chunk map
    let chunkMeta;
    try {
      const res = await httpsJsonRequest({
        host,
        port,
        method: 'GET',
        reqPath: `/api/pool/chunks?path=${encodeURIComponent(remoteRelPath)}${this._poolQueryParam('&')}`,
        headers: authHeaders,
        expectedFingerprint,
        timeoutMs: 15000,
      });
      chunkMeta = res.data;
    } catch {
      return null;
    }

    const remoteChunks = Array.isArray(chunkMeta && chunkMeta.chunks) ? chunkMeta.chunks : [];
    const targetSha = (chunkMeta && chunkMeta.sha256) || expectedSha256 || '';
    const targetSize = Number((chunkMeta && chunkMeta.size) || totalSize || 0);
    if (!remoteChunks.length || !targetSha) {
      return await this._downloadPoolFileFull({
        host,
        port,
        peerName,
        remoteRelPath,
        destRelPath,
        expectedSha256: targetSha,
        totalSize: targetSize,
        authHeaders,
        expectedFingerprint,
      });
    }

    // 2. Build local reusable chunk index from existing basis file (if updating/replacing a file!)
    const localChunkIndex = new Map(); // sha256 -> { offset, length }
    let basisPath = null;
    if (localBasisEntry) {
      const basisResolved = resolveSafePoolPath(pcfg.folder, localBasisEntry.relPath || destRelPath);
      if (basisResolved && fs.existsSync(basisResolved.full)) {
        basisPath = basisResolved.full;
        let basisChunks = Array.isArray(localBasisEntry.chunks) ? localBasisEntry.chunks : null;
        if (!basisChunks) {
          try {
            const h = await hashAndChunkFile(basisPath, { forceChunks: true });
            basisChunks = h.chunks || [];
          } catch {
            basisChunks = [];
          }
        }
        for (const c of basisChunks) {
          if (c && c.h && !localChunkIndex.has(c.h)) {
            localChunkIndex.set(c.h, { o: c.o, l: c.l });
          }
        }
      }
    }

    // 3. Prepare resumable staging file + sidecar bitmap keyed by target SHA-256
    fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
    const tag = targetSha.slice(0, 16);
    const partPath = path.join(path.dirname(resolved.full), `.landrop-part-${tag}`);
    const stateSidecar = `${partPath}.json`;

    let doneSet = new Set();
    let resumed = false;
    if (fs.existsSync(partPath) && fs.existsSync(stateSidecar)) {
      try {
        const prev = JSON.parse(fs.readFileSync(stateSidecar, 'utf8'));
        if (prev && prev.targetSha === targetSha && prev.totalSize === targetSize && Array.isArray(prev.done)) {
          doneSet = new Set(prev.done);
          resumed = doneSet.size > 0;
        }
      } catch {}
    }

    const saveResumeState = () => {
      try {
        fs.writeFileSync(
          stateSidecar,
          JSON.stringify({ targetSha, totalSize: targetSize, done: Array.from(doneSet) }),
          { mode: 0o600 }
        );
      } catch {}
    };

    const partFd = fs.openSync(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
    let basisFd = null;
    if (basisPath) {
      try {
        basisFd = fs.openSync(basisPath, 'r');
      } catch {
        basisFd = null;
      }
    }

    let transferredBytes = 0;
    let reusedBytes = 0;
    let lastUiEmit = 0;
    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastUiEmit < 120) return;
      lastUiEmit = now;
      this.activeTransfer = {
        relPath: destRelPath,
        peerName,
        transferredBytes,
        reusedBytes,
        totalBytes: targetSize,
        mode: 'delta',
        resumed,
      };
      this._emitState();
    };

    // Count already-resumed chunks up front
    for (let i = 0; i < remoteChunks.length; i++) {
      if (doneSet.has(i)) {
        reusedBytes += remoteChunks[i].l;
      }
    }
    emitProgress(true);

    try {
      for (let i = 0; i < remoteChunks.length; i++) {
        const rc = remoteChunks[i];
        if (doneSet.has(i)) {
          // Verify resumed chunk on disk is intact before trusting it
          const existingBuf = readRangeFromFd(partFd, rc.o, rc.l);
          if (existingBuf.length === rc.l && sha256Buffer(existingBuf) === rc.h) {
            this.lastSyncStats.bytesReused += rc.l;
            this.lastSyncStats.chunksReused += 1;
            continue;
          }
          doneSet.delete(i);
          reusedBytes = Math.max(0, reusedBytes - rc.l);
        }

        // Try reusing matching chunk from local existing file (0 network bytes!)
        let chunkBuf = null;
        if (basisFd !== null && localChunkIndex.has(rc.h)) {
          const hit = localChunkIndex.get(rc.h);
          if (hit.l === rc.l) {
            const candidate = readRangeFromFd(basisFd, hit.o, hit.l);
            if (candidate.length === rc.l && sha256Buffer(candidate) === rc.h) {
              chunkBuf = candidate;
              reusedBytes += rc.l;
              this.lastSyncStats.bytesReused += rc.l;
              this.lastSyncStats.chunksReused += 1;
            }
          }
        }

        // Otherwise fetch just this byte range over TLS (up to 3 attempts with per-chunk 30s idle timeout)
        if (!chunkBuf) {
          for (let attempt = 0; attempt < 3; attempt++) {
            const fetched = await this._fetchFileRange({
              host,
              port,
              remoteRelPath,
              start: rc.o,
              end: rc.o + rc.l - 1,
              authHeaders,
              expectedFingerprint,
            });
            if (fetched && fetched.length === rc.l && sha256Buffer(fetched) === rc.h) {
              chunkBuf = fetched;
              transferredBytes += rc.l;
              this.lastSyncStats.bytesTransferred += rc.l;
              this.lastSyncStats.chunksDownloaded += 1;
              break;
            }
          }
          if (!chunkBuf) {
            // Leave staging file + resume sidecar intact so next sync resumes from here!
            saveResumeState();
            return null;
          }
        }

        writeAtOffsetFd(partFd, rc.o, chunkBuf);
        doneSet.add(i);
        saveResumeState();
        emitProgress(false);
      }

      fs.ftruncateSync(partFd, targetSize);
      fs.fsyncSync(partFd);
    } finally {
      try { fs.closeSync(partFd); } catch {}
      if (basisFd !== null) {
        try { fs.closeSync(basisFd); } catch {}
      }
    }

    // Final full-file SHA-256 verification before atomic swap
    const finalSha = await sha256File(partPath);
    if (finalSha.toLowerCase() !== targetSha.toLowerCase()) {
      try { fs.unlinkSync(partPath); } catch {}
      try { fs.unlinkSync(stateSidecar); } catch {}
      return null;
    }

    this.suppressWatchUntil = Date.now() + 1500;
    try {
      fs.renameSync(partPath, resolved.full);
      try { fs.unlinkSync(stateSidecar); } catch {}
      const stat = fs.statSync(resolved.full);
      emitProgress(true);
      return {
        sha256: finalSha,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        chunks: remoteChunks,
      };
    } catch {
      return null;
    }
  }

  _fetchFileRange({ host, port, remoteRelPath, start, end, authHeaders, expectedFingerprint }) {
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: host,
          port,
          path: `/api/pool/file?path=${encodeURIComponent(remoteRelPath)}${this._poolQueryParam('&')}`,
          method: 'GET',
          headers: {
            ...authHeaders,
            Range: `bytes=${start}-${end}`,
          },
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
            return resolve(null);
          }
          if (res.statusCode !== 206 && res.statusCode !== 200) {
            res.resume();
            return resolve(null);
          }

          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            if (res.statusCode === 200) {
              // Peer didn't honor Range (older server): slice requested window
              resolve(buf.subarray(start, end + 1));
            } else {
              resolve(buf);
            }
          });
          res.on('error', () => resolve(null));
        }
      );

      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  _downloadPoolFileFull({
    host,
    port,
    peerName,
    remoteRelPath,
    destRelPath,
    expectedSha256,
    totalSize,
    authHeaders,
    expectedFingerprint,
  }) {
    const pcfg = this._getPoolConfig();
    const resolved = resolveSafePoolPath(pcfg.folder, destRelPath);
    if (!resolved) return Promise.resolve(null);

    fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
    const tmpPath = path.join(
      path.dirname(resolved.full),
      `.landrop-tmp-pool-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    );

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
          path: `/api/pool/file?path=${encodeURIComponent(remoteRelPath)}${this._poolQueryParam('&')}`,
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
          let lastEmit = 0;

          res.on('data', (chunk) => {
            size += chunk.length;
            hash.update(chunk);
            const now = Date.now();
            if (totalSize >= 256 * 1024 && now - lastEmit > 150) {
              lastEmit = now;
              this.activeTransfer = {
                relPath: destRelPath,
                peerName,
                transferredBytes: size,
                reusedBytes: 0,
                totalBytes: totalSize || size,
                mode: 'full',
                resumed: false,
              };
              this._emitState();
            }
          });
          res.pipe(ws);

          ws.on('error', () => {
            cleanup();
            resolve(null);
          });
          ws.on('finish', async () => {
            const actualSha = hash.digest('hex');
            if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha.toLowerCase()) {
              cleanup();
              return resolve(null);
            }
            this.lastSyncStats.bytesTransferred += size;
            this.suppressWatchUntil = Date.now() + 1500;
            try {
              fs.renameSync(tmpPath, resolved.full);
              const stat = fs.statSync(resolved.full);
              let chunks = null;
              if (stat.size >= CHUNK_THRESHOLD) {
                try {
                  chunks = (await hashAndChunkFile(resolved.full)).chunks;
                } catch {}
              }
              resolve({ sha256: actualSha, size, mtimeMs: stat.mtimeMs, chunks });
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
  loadIgnoreMatcher,
};
