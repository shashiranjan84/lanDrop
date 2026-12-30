'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { decryptSecretEnvelope } = require('./secrets');

const PIN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_PIN_ATTEMPTS_PER_MIN = 5;

function sanitizeFilename(rawName) {
  // Strip any directory components and dangerous characters
  const base = path.basename(String(rawName || 'file').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '_')
    .trim();
  return cleaned || 'untitled_file';
}

function getUniqueDestPath(dropFolder, filename) {
  fs.mkdirSync(dropFolder, { recursive: true });
  const safeName = sanitizeFilename(filename);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;

  let candidate = path.join(dropFolder, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dropFolder, `${stem} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        req.destroy();
        return reject(new Error('Payload too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

class LanDropServer extends EventEmitter {
  constructor({ configStore, certInfo, poolManager = null, secretVault = null }) {
    super();
    this.configStore = configStore;
    this.certInfo = certInfo;
    this.poolManager = poolManager;
    this.secretVault = secretVault;
    this.server = null;
    this.currentPin = null;
    this.pinExpiresAt = 0;
    this.pinAttempts = new Map(); // ip -> [timestamps]
    this.transfers = new Map();   // transferId -> { id, fromDeviceId, fromName, status, files, createdAt, receivedFiles }
    this.regeneratePin();
  }

  regeneratePin() {
    const num = crypto.randomInt(0, 1000000);
    this.currentPin = String(num).padStart(6, '0');
    this.pinExpiresAt = Date.now() + PIN_TTL_MS;
    const state = this.getPinState();
    this.emit('pin-updated', state);
    return state;
  }

  getPinState() {
    if (Date.now() > this.pinExpiresAt) {
      return this.regeneratePin();
    }
    return {
      pin: this.currentPin,
      expiresAt: this.pinExpiresAt,
    };
  }

  start(portOverride, hostOverride) {
    return new Promise((resolve, reject) => {
      const cfg = this.configStore.getAll();
      const port = portOverride !== undefined ? portOverride : cfg.port;
      const host = hostOverride !== undefined ? hostOverride : (cfg.bindAddress || '0.0.0.0');

      const tryBind = (bindHost) => {
        const srv = https.createServer(
          {
            key: this.certInfo.key,
            cert: this.certInfo.cert,
            minVersion: 'TLSv1.2',
          },
          (req, res) => this._handleRequest(req, res)
        );

        srv.once('error', (err) => {
          if (bindHost !== '0.0.0.0' && (err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL')) {
            // Selected interface is currently unavailable — fall back to 0.0.0.0
            return tryBind('0.0.0.0');
          }
          reject(err);
        });

        srv.listen(port, bindHost, () => {
          this.server = srv;
          const addr = this.server.address();
          resolve({ port: addr.port, host: bindHost });
        });
      };

      tryBind(host);
    });
  }

  async restart(portOverride, hostOverride) {
    await this.stop();
    return this.start(portOverride, hostOverride);
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
    });
  }

  respondToTransfer(transferId, accept) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return null;
    if (transfer.status !== 'pending') return transfer;
    transfer.status = accept ? 'accepted' : 'declined';
    this.emit('transfer-updated', this._publicTransfer(transfer));
    return transfer;
  }

  _publicTransfer(t) {
    return {
      transferId: t.transferId,
      direction: 'receive',
      fromDeviceId: t.fromDeviceId,
      fromName: t.fromName,
      status: t.status,
      files: t.files,
      receivedFiles: t.receivedFiles,
      createdAt: t.createdAt,
    };
  }

  _checkPinRateLimit(ip) {
    const now = Date.now();
    const list = (this.pinAttempts.get(ip) || []).filter((ts) => now - ts < 60_000);
    if (list.length >= MAX_PIN_ATTEMPTS_PER_MIN) {
      this.pinAttempts.set(ip, list);
      return false;
    }
    list.push(now);
    this.pinAttempts.set(ip, list);
    return true;
  }

  _authenticate(req, urlObj = null) {
    let token = '';
    let deviceId = req.headers['x-device-id'] || '';
    const authHeader = req.headers['authorization'] || '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (urlObj) {
      // Allow query-param auth for direct browser/iOS Safari file downloads
      token = (urlObj.searchParams.get('token') || '').trim();
      if (!deviceId) deviceId = (urlObj.searchParams.get('deviceId') || '').trim();
    }
    if (!token || !deviceId) return null;
    const trusted = this.configStore.getTrustedDevice(deviceId);
    if (!trusted || !trusted.incomingToken) return null;
    if (!timingSafeEqualStr(token, trusted.incomingToken)) return null;
    return trusted;
  }

  async _handleRequest(req, res) {
    try {
      const url = new URL(req.url, 'https://localhost');
      const pathname = url.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const portalPath = path.join(__dirname, 'web-portal.html');
        if (fs.existsSync(portalPath)) {
          const html = fs.readFileSync(portalPath);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': html.length,
            'Cache-Control': 'no-store',
          });
          return res.end(html);
        }
      }

      if (req.method === 'GET' && pathname === '/api/info') {
        const cfg = this.configStore.getAll();
        const bindAddr = cfg.bindAddress || '0.0.0.0';
        return sendJson(res, 200, {
          app: 'LanDrop',
          protocolVersion: 1,
          deviceId: cfg.deviceId,
          name: cfg.deviceName,
          platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
          fingerprint: this.certInfo.fingerprint,
          tags: cfg.deviceTags || [],
          autoAccept: cfg.autoAccept,
          bindAddress: bindAddr,
          bindLocked: bindAddr !== '0.0.0.0',
        });
      }

      if (req.method === 'POST' && pathname === '/api/pair') {
        return await this._handlePair(req, res);
      }

      if (req.method === 'POST' && pathname === '/api/announce') {
        return await this._handleAnnounce(req, res);
      }

      if (req.method === 'POST' && pathname === '/api/transfer/prepare') {
        return await this._handlePrepare(req, res);
      }

      const statusMatch = pathname.match(/^\/api\/transfer\/status\/([a-zA-Z0-9_-]+)$/);
      if (req.method === 'GET' && statusMatch) {
        return this._handleStatus(req, res, statusMatch[1]);
      }

      const uploadMatch = pathname.match(/^\/api\/transfer\/upload\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/);
      if (req.method === 'POST' && uploadMatch) {
        return await this._handleUpload(req, res, uploadMatch[1], uploadMatch[2]);
      }

      if (req.method === 'GET' && pathname === '/api/pool/list') {
        return await this._handlePoolList(req, res);
      }

      if (req.method === 'GET' && pathname === '/api/pool/manifest') {
        return await this._handlePoolManifest(req, res, url);
      }

      if (req.method === 'GET' && pathname === '/api/pool/chunks') {
        return await this._handlePoolChunks(req, res, url.searchParams.get('path') || '', url);
      }

      if (req.method === 'GET' && pathname === '/api/pool/file') {
        return this._handlePoolFile(req, res, url.searchParams.get('path') || '', url);
      }

      if (req.method === 'POST' && pathname === '/api/pool/upload') {
        return await this._handlePoolUpload(req, res, url.searchParams.get('path') || '', url);
      }

      if (req.method === 'POST' && pathname === '/api/pool/notify') {
        return this._handlePoolNotify(req, res, url);
      }

      if (req.method === 'POST' && pathname === '/api/secret/send') {
        return await this._handleSecretSend(req, res);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      }
    }
  }

  async _handleSecretSend(req, res) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Device not paired or invalid token' });
    if (!this.secretVault) return sendJson(res, 503, { error: 'Secret vault unavailable' });

    const body = await readJsonBody(req, 64 * 1024);
    const { secretId, ttlSeconds, burnAfterRead, salt, iv, ciphertext, tag } = body || {};
    if (!secretId || !salt || !iv || !ciphertext || !tag) {
      return sendJson(res, 400, { error: 'Invalid encrypted secret payload' });
    }

    let payload;
    try {
      payload = decryptSecretEnvelope({
        sharedToken: sender.incomingToken,
        secretId: String(secretId),
        ttlSeconds: Number(ttlSeconds) || 300,
        salt,
        iv,
        ciphertext,
        tag,
      });
    } catch {
      return sendJson(res, 422, { error: 'AES-256-GCM decryption or authentication failed' });
    }

    if (!payload || typeof payload.password !== 'string' || !payload.password.length) {
      return sendJson(res, 400, { error: 'Secret password cannot be empty' });
    }

    const meta = this.secretVault.storeIncoming({
      secretId: String(secretId),
      fromDeviceId: sender.deviceId,
      fromName: sender.name,
      ttlSeconds: Number(ttlSeconds) || 300,
      burnAfterRead: Boolean(burnAfterRead),
      payload,
    });

    this.emit('secret-received', meta);
    return sendJson(res, 200, {
      ok: true,
      secretId: meta.secretId,
      expiresAt: meta.expiresAt,
    });
  }

  _resolvePoolManager(poolId = 'default') {
    if (!this.poolManager) return null;
    if (typeof this.poolManager.getPoolManager === 'function') {
      return this.poolManager.getPoolManager(poolId || 'default');
    }
    return (!poolId || poolId === 'default') ? this.poolManager : null;
  }

  async _handlePoolList(req, res) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const cfg = this.configStore.getAll();
    if (!this.poolManager) {
      return sendJson(res, 200, { deviceId: cfg.deviceId, deviceName: cfg.deviceName, pools: [] });
    }
    if (typeof this.poolManager.listAccessiblePoolsForPeer === 'function') {
      const payload = await this.poolManager.listAccessiblePoolsForPeer(sender.deviceId);
      return sendJson(res, 200, payload);
    }
    if (this.poolManager.isPeerAllowedInbound(sender.deviceId)) {
      await this.poolManager.scanLocal();
      const ui = this.poolManager.getUiState();
      return sendJson(res, 200, {
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        pools: [{ id: 'default', name: ui.name || 'Default Pool', enabled: ui.enabled, syncMode: ui.syncMode || 'all', tags: ui.tags || [], fileCount: ui.files.length, totalBytes: ui.totalBytes }],
      });
    }
    return sendJson(res, 200, { deviceId: cfg.deviceId, deviceName: cfg.deviceName, pools: [] });
  }

  async _handlePoolManifest(req, res, urlObj = null) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const poolId = urlObj ? String(urlObj.searchParams.get('poolId') || 'default') : 'default';
    const mgr = this._resolvePoolManager(poolId);
    const cfg = this.configStore.getAll();
    if (!mgr || !mgr.isPeerAllowedInbound(sender.deviceId)) {
      return sendJson(res, 200, { enabled: false, poolId, deviceId: cfg.deviceId, deviceName: cfg.deviceName, files: [] });
    }
    await mgr.scanLocal();
    const sinceRev = urlObj ? Number(urlObj.searchParams.get('sinceRev') || 0) : 0;
    const sessionId = urlObj ? String(urlObj.searchParams.get('sessionId') || '') : '';
    return sendJson(res, 200, mgr.getManifestPayload({ sinceRev, sessionId }));
  }

  async _handlePoolChunks(req, res, relPath, urlObj = null) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const poolId = urlObj ? String(urlObj.searchParams.get('poolId') || 'default') : 'default';
    const mgr = this._resolvePoolManager(poolId);
    if (!mgr || !mgr.isPeerAllowedInbound(sender.deviceId)) {
      return sendJson(res, 403, { error: 'Pool sync disabled for this peer' });
    }
    const payload = await mgr.getFileChunksPayload(relPath);
    if (!payload) return sendJson(res, 404, { error: 'Pool file not found' });
    return sendJson(res, 200, payload);
  }

  _handlePoolFile(req, res, relPath, urlObj = null) {
    const sender = this._authenticate(req, urlObj);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const poolId = urlObj ? String(urlObj.searchParams.get('poolId') || 'default') : 'default';
    const mgr = this._resolvePoolManager(poolId);
    if (!mgr || !mgr.isPeerAllowedInbound(sender.deviceId)) {
      return sendJson(res, 403, { error: 'Pool sync disabled for this peer' });
    }
    const info = mgr.getFileStreamInfo(relPath);
    if (!info) return sendJson(res, 404, { error: 'Pool file not found' });

    const rangeHeader = String(req.headers.range || '').trim();
    const rangeMatch = rangeHeader.match(/^bytes=(\d+)-(\d*)$/i);
    if (rangeMatch && info.size > 0) {
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] !== '' ? Math.min(Number(rangeMatch[2]), info.size - 1) : info.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= info.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
        return res.end();
      }
      const chunkLength = end - start + 1;
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${info.size}`,
        'Content-Length': chunkLength,
        'X-File-Sha256': info.sha256 || '',
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(info.fullPath, { start, end });
      rs.on('error', () => {
        if (!res.headersSent) sendJson(res, 500, { error: 'Read failed' });
        else res.destroy();
      });
      rs.pipe(res);
      return;
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': info.size,
      'X-File-Sha256': info.sha256 || '',
      'Cache-Control': 'no-store',
    };
    if (urlObj && urlObj.searchParams.get('download') === '1') {
      const dlName = path.basename(info.relPath).replace(/"/g, '_');
      headers['Content-Disposition'] = `attachment; filename="${dlName}"`;
    }
    res.writeHead(200, headers);
    const rs = fs.createReadStream(info.fullPath);
    rs.on('error', () => {
      if (!res.headersSent) sendJson(res, 500, { error: 'Read failed' });
      else res.destroy();
    });
    rs.pipe(res);
  }

  async _handlePoolUpload(req, res, rawRelPath, urlObj = null) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const poolId = urlObj ? String(urlObj.searchParams.get('poolId') || 'default') : 'default';
    const mgr = this._resolvePoolManager(poolId);
    if (!mgr || !mgr.isPeerAllowedInbound(sender.deviceId)) {
      return sendJson(res, 403, { error: 'Pool Sync is disabled on this host' });
    }
    const pcfg = mgr._getPoolConfig();
    if (!pcfg.enabled || !pcfg.folder) {
      return sendJson(res, 403, { error: 'Pool Sync is disabled on this host' });
    }
    const safeName = sanitizeFilename(rawRelPath || 'upload.bin');
    fs.mkdirSync(pcfg.folder, { recursive: true });
    const tmpPath = path.join(pcfg.folder, `.landrop-tmp-web-${Date.now()}`);
    const destPath = getUniqueDestPath(pcfg.folder, safeName);
    const ws = fs.createWriteStream(tmpPath);

    return new Promise((resolve) => {
      const cleanup = () => {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      };
      req.pipe(ws);
      req.on('aborted', () => { ws.destroy(); cleanup(); resolve(); });
      ws.on('error', (err) => {
        cleanup();
        if (!res.headersSent) sendJson(res, 500, { error: err.message });
        resolve();
      });
      ws.on('finish', async () => {
        try {
          fs.renameSync(tmpPath, destPath);
          await mgr.scanLocal();
          mgr.syncNow({ notifyPeers: true }).catch(() => {});
          sendJson(res, 200, { ok: true, savedName: path.basename(destPath), poolId });
        } catch (err) {
          cleanup();
          sendJson(res, 500, { error: err.message });
        }
        resolve();
      });
    });
  }

  _handlePoolNotify(req, res, urlObj = null) {
    const sender = this._authenticate(req);
    if (!sender) return sendJson(res, 401, { error: 'Unauthorized' });
    const poolId = urlObj ? String(urlObj.searchParams.get('poolId') || 'default') : 'default';
    const mgr = this._resolvePoolManager(poolId);
    if (mgr && mgr._getPoolConfig().enabled) {
      setTimeout(() => mgr.syncNow().catch(() => {}), 150);
    }
    return sendJson(res, 200, { ok: true });
  }

  async _handleAnnounce(req, res) {
    const body = await readJsonBody(req, 64 * 1024);
    const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const peersToLearn = [];
    if (body && body.deviceId && body.port) {
      peersToLearn.push({
        host: body.host || remoteIp,
        port: Number(body.port) || 53317,
        name: body.name || '',
      });
    }
    if (body && Array.isArray(body.knownPeers)) {
      for (const kp of body.knownPeers.slice(0, 20)) {
        if (kp && kp.host && kp.port) {
          peersToLearn.push({
            host: String(kp.host),
            port: Number(kp.port) || 53317,
            name: String(kp.name || ''),
          });
        }
      }
    }
    if (peersToLearn.length) {
      this.emit('peer-announced', peersToLearn);
    }
    return sendJson(res, 200, { ok: true });
  }

  async _handlePair(req, res) {
    const ip = req.socket.remoteAddress || 'unknown';
    if (!this._checkPinRateLimit(ip)) {
      return sendJson(res, 429, { error: 'Too many pairing attempts. Wait 1 minute and try again.' });
    }

    const body = await readJsonBody(req);
    const { deviceId, name, platform, fingerprint, pin, reverseToken } = body;
    if (!deviceId || !pin) {
      return sendJson(res, 400, { error: 'Missing deviceId or pin' });
    }

    const pinState = this.getPinState();
    if (!timingSafeEqualStr(String(pin).trim(), pinState.pin)) {
      return sendJson(res, 403, { error: 'Invalid pairing PIN' });
    }

    // Issue a strong random bearer token for this device to send files to us
    const incomingToken = crypto.randomBytes(32).toString('hex');
    const trusted = this.configStore.setTrustedDevice({
      deviceId: String(deviceId),
      name: String(name || 'Peer'),
      platform: String(platform || 'unknown'),
      fingerprint: String(fingerprint || ''),
      incomingToken,
      // If the initiator also provided a reverseToken, store it so we can send back to them immediately!
      ...(reverseToken ? { outgoingToken: String(reverseToken) } : {}),
    });

    // Rotate PIN after successful pairing for security
    this.regeneratePin();
    this.emit('trusted-updated', this.configStore.listTrustedDevices());

    const cfg = this.configStore.getAll();
    return sendJson(res, 200, {
      paired: true,
      authToken: incomingToken,
      deviceId: cfg.deviceId,
      name: cfg.deviceName,
      platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
      fingerprint: this.certInfo.fingerprint,
      trustedName: trusted.name,
    });
  }

  async _handlePrepare(req, res) {
    const sender = this._authenticate(req);
    if (!sender) {
      return sendJson(res, 401, { error: 'Device not paired or invalid token' });
    }

    const body = await readJsonBody(req);
    const files = Array.isArray(body.files) ? body.files : [];
    if (files.length === 0) {
      return sendJson(res, 400, { error: 'No files specified' });
    }

    const transferId = crypto.randomUUID();
    const cfg = this.configStore.getAll();
    const status = cfg.autoAccept ? 'accepted' : 'pending';

    const transfer = {
      transferId,
      fromDeviceId: sender.deviceId,
      fromName: sender.name,
      status,
      files: files.map((f, idx) => ({
        id: String(f.id || `f${idx}`),
        name: sanitizeFilename(f.name),
        size: Number(f.size) || 0,
        receivedBytes: 0,
        done: false,
        savedPath: null,
      })),
      receivedFiles: [],
      createdAt: Date.now(),
    };

    this.transfers.set(transferId, transfer);
    this.emit('transfer-incoming', this._publicTransfer(transfer));

    return sendJson(res, 200, {
      transferId,
      status: transfer.status,
      dropFolder: cfg.dropFolder,
    });
  }

  _handleStatus(req, res, transferId) {
    const sender = this._authenticate(req);
    if (!sender) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.fromDeviceId !== sender.deviceId) {
      return sendJson(res, 404, { error: 'Transfer not found' });
    }
    return sendJson(res, 200, {
      transferId: transfer.transferId,
      status: transfer.status,
    });
  }

  async _handleUpload(req, res, transferId, fileId) {
    const sender = this._authenticate(req);
    if (!sender) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.fromDeviceId !== sender.deviceId) {
      return sendJson(res, 404, { error: 'Transfer not found' });
    }
    if (transfer.status !== 'accepted') {
      return sendJson(res, 403, { error: `Transfer is ${transfer.status}` });
    }

    const fileMeta = transfer.files.find((f) => f.id === fileId);
    if (!fileMeta) {
      return sendJson(res, 404, { error: 'File ID not found in transfer' });
    }

    const cfg = this.configStore.getAll();
    const dropFolder = cfg.dropFolder;
    fs.mkdirSync(dropFolder, { recursive: true });

    const tmpPath = path.join(dropFolder, `.landrop-tmp-${transferId}-${fileId}-${Date.now()}`);
    const writeStream = fs.createWriteStream(tmpPath);
    const hash = crypto.createHash('sha256');
    const expectedSha256 = (req.headers['x-file-sha256'] || '').toLowerCase();

    let received = 0;
    let lastEmit = 0;

    return new Promise((resolve) => {
      const cleanupTmp = () => {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      };

      req.on('data', (chunk) => {
        received += chunk.length;
        hash.update(chunk);
        fileMeta.receivedBytes = received;

        const now = Date.now();
        if (now - lastEmit > 120) {
          lastEmit = now;
          this.emit('transfer-progress', {
            transferId,
            fileId,
            direction: 'receive',
            fileName: fileMeta.name,
            receivedBytes: received,
            totalBytes: fileMeta.size,
            fromName: transfer.fromName,
          });
        }
      });

      req.pipe(writeStream);

      req.on('aborted', () => {
        writeStream.destroy();
        cleanupTmp();
        resolve();
      });

      writeStream.on('error', (err) => {
        cleanupTmp();
        if (!res.headersSent) {
          sendJson(res, 500, { error: `Failed to write file: ${err.message}` });
        }
        resolve();
      });

      writeStream.on('finish', () => {
        const actualSha256 = hash.digest('hex').toLowerCase();
        if (expectedSha256 && expectedSha256 !== actualSha256) {
          cleanupTmp();
          sendJson(res, 422, { error: 'SHA-256 integrity check failed' });
          return resolve();
        }

        const destPath = getUniqueDestPath(dropFolder, fileMeta.name);
        try {
          fs.renameSync(tmpPath, destPath);
        } catch (err) {
          cleanupTmp();
          sendJson(res, 500, { error: `Failed to save file: ${err.message}` });
          return resolve();
        }

        fileMeta.done = true;
        fileMeta.receivedBytes = received;
        fileMeta.savedPath = destPath;
        transfer.receivedFiles.push({
          name: path.basename(destPath),
          savedPath: destPath,
          size: received,
          sha256: actualSha256,
        });

        this.emit('transfer-progress', {
          transferId,
          fileId,
          direction: 'receive',
          fileName: path.basename(destPath),
          receivedBytes: received,
          totalBytes: fileMeta.size || received,
          fromName: transfer.fromName,
          done: true,
          savedPath: destPath,
        });

        const allDone = transfer.files.every((f) => f.done);
        if (allDone) {
          transfer.status = 'completed';
          this.emit('transfer-completed', this._publicTransfer(transfer));
        }

        sendJson(res, 200, {
          ok: true,
          savedName: path.basename(destPath),
          size: received,
          sha256: actualSha256,
        });
        resolve();
      });
    });
  }
}

module.exports = {
  LanDropServer,
  sanitizeFilename,
  getUniqueDestPath,
};
