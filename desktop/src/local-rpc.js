'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

function getRpcInfoPath(dataDir) {
  return path.join(dataDir, '.local-rpc.json');
}

function readJson(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(c);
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

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// Loopback-only (127.0.0.1) authenticated IPC server so macOS Finder Quick Actions
// and Windows Explorer right-click scripts can list live peers and send files in the
// background without ever switching to the lanDrop window.
class LocalRpcServer {
  constructor({ dataDir, discovery, client, onProgress, onStatus, onSentNotification }) {
    this.dataDir = dataDir;
    this.discovery = discovery;
    this.client = client;
    this.onProgress = onProgress;
    this.onStatus = onStatus;
    this.onSentNotification = onSentNotification;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.port = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res));
      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        const infoPath = getRpcInfoPath(this.dataDir);
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.writeFileSync(
          infoPath,
          JSON.stringify({ port: this.port, token: this.token, pid: process.pid }),
          { mode: 0o600 }
        );
        resolve({ port: this.port });
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      try {
        const infoPath = getRpcInfoPath(this.dataDir);
        if (fs.existsSync(infoPath)) fs.unlinkSync(infoPath);
      } catch {}
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
  }

  _checkAuth(req) {
    const tok = String(req.headers['x-local-token'] || '');
    if (tok.length !== this.token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(tok, 'utf8'), Buffer.from(this.token, 'utf8'));
  }

  async _handle(req, res) {
    if (!this._checkAuth(req)) {
      return sendJson(res, 401, { error: 'Unauthorized local RPC' });
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/local/peers') {
        const peers = this.discovery
          .listPeers()
          .filter((p) => p.trusted)
          .map((p) => ({
            deviceId: p.deviceId,
            name: p.name,
            platform: p.platform,
            host: p.host,
            source: p.source,
            tags: Array.isArray(p.tags) ? p.tags : [],
          }));
        const tagMap = new Map();
        for (const p of peers) {
          for (const t of p.tags) {
            if (!tagMap.has(t)) tagMap.set(t, []);
            tagMap.get(t).push(p);
          }
        }
        const groups = Array.from(tagMap.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([tag, list]) => ({
            tag,
            deviceIds: list.map((p) => p.deviceId),
            names: list.map((p) => p.name),
          }));
        return sendJson(res, 200, { peers, groups });
      }

      if (req.method === 'POST' && url.pathname === '/local/send') {
        const body = await readJson(req);
        const rawIds = Array.isArray(body.deviceIds) ? body.deviceIds : (body.deviceIds ? [body.deviceIds] : []);
        const rawPaths = Array.isArray(body.filePaths) ? body.filePaths : (body.filePaths ? [body.filePaths] : []);
        const deviceIds = rawIds.map((x) => String(x || '').trim()).filter(Boolean);
        const filePaths = rawPaths.map((x) => String(x || '').trim()).filter((p) => p && fs.existsSync(p));
        if (!deviceIds.length || !filePaths.length) {
          return sendJson(res, 400, { error: 'Missing deviceIds or filePaths' });
        }

        const allPeers = this.discovery.listPeers();
        const targets = allPeers.filter((p) => p.trusted && deviceIds.includes(p.deviceId));
        if (!targets.length) {
          return sendJson(res, 404, { error: 'Selected peer(s) are offline or not paired' });
        }

        const results = await Promise.allSettled(
          targets.map(async (peer) => {
            const r = await this.client.sendFiles({
              peer,
              filePaths,
              onProgress: this.onProgress,
              onStatus: (s) => {
                if (this.onStatus) this.onStatus({ ...s, peerName: peer.name });
              },
            });
            if (r && r.workingHost) {
              this.discovery.setPreferredHost(peer.deviceId, r.workingHost);
            }
            return { deviceId: peer.deviceId, name: peer.name };
          })
        );

        const succeeded = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.name);
        const failed = results
          .map((r, i) => (r.status === 'rejected' ? `${targets[i].name}: ${r.reason?.message || 'failed'}` : null))
          .filter(Boolean);

        if (this.onSentNotification) {
          this.onSentNotification({ fileCount: filePaths.length, succeeded, failed });
        }

        return sendJson(res, 200, {
          ok: failed.length === 0,
          fileCount: filePaths.length,
          succeeded,
          failed,
        });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal error' });
    }
  }
}

module.exports = {
  LocalRpcServer,
  getRpcInfoPath,
};
