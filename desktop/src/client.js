'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { encryptSecretEnvelope } = require('./secrets');

function formatFingerprint(fp256) {
  return fp256.replace(/:/g, '').toUpperCase().match(/.{1,4}/g).join(':');
}

function httpsJsonRequest({ host, port, method, reqPath, headers = {}, body = null, expectedFingerprint = null, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = payload.length;
    }

    const req = https.request(
      {
        hostname: host,
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
        timeout: timeoutMs,
      },
      (res) => {
        const peerCert = res.socket.getPeerCertificate(true);
        const actualFp = peerCert && peerCert.fingerprint256 ? formatFingerprint(peerCert.fingerprint256) : '';
        if (expectedFingerprint && actualFp && expectedFingerprint !== actualFp) {
          req.destroy();
          return reject(
            new Error(
              `TLS fingerprint mismatch! Expected ${expectedFingerprint.slice(0, 19)}..., got ${actualFp.slice(0, 19)}...`
            )
          );
        }

        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = { raw: text };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, data: json, fingerprint: actualFp });
          } else {
            reject(new Error((json && json.error) || `HTTP ${res.statusCode}`));
          }
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function collectFilesFromPaths(inputPaths) {
  const results = [];
  function walk(targetPath, baseName) {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
      results.push({
        filePath: targetPath,
        name: baseName || path.basename(targetPath),
        size: stat.size,
      });
    } else if (stat.isDirectory()) {
      const entries = fs.readdirSync(targetPath);
      for (const entry of entries) {
        if (entry.startsWith('.')) continue;
        walk(path.join(targetPath, entry), entry);
      }
    }
  }
  for (const p of inputPaths) {
    if (fs.existsSync(p)) {
      walk(p);
    }
  }
  return results;
}

function getCandidateHosts(hostOrPeer, hosts) {
  const set = new Set();
  if (typeof hostOrPeer === 'string' && hostOrPeer) {
    set.add(hostOrPeer);
  } else if (hostOrPeer && typeof hostOrPeer === 'object') {
    if (hostOrPeer.verifiedHost) set.add(hostOrPeer.verifiedHost);
    if (hostOrPeer.host) set.add(hostOrPeer.host);
    if (Array.isArray(hostOrPeer.hosts)) {
      hostOrPeer.hosts.forEach((h) => h && set.add(h));
    }
  }
  if (Array.isArray(hosts)) {
    hosts.forEach((h) => h && set.add(h));
  }
  return Array.from(set);
}

function isNetworkConnectError(err) {
  if (!err) return false;
  const code = err.code || '';
  if (
    [
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EHOSTDOWN',
      'ECONNRESET',
      'EPIPE',
      'ENOTFOUND',
      'EADDRNOTAVAIL',
    ].includes(code)
  ) {
    return true;
  }
  return /timed out|socket hang up|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ECONNRESET/i.test(err.message || '');
}

async function resolveBestReachableHost(candidates, port, expectedFingerprint = null) {
  if (candidates.length <= 1) return candidates[0];
  try {
    return await Promise.any(
      candidates.map(async (host) => {
        await httpsJsonRequest({
          host,
          port,
          method: 'GET',
          reqPath: '/api/info',
          expectedFingerprint,
          timeoutMs: 2500,
        });
        return host;
      })
    );
  } catch {
    return candidates[0];
  }
}

class LanDropClient {
  constructor({ configStore, certInfo }) {
    this.configStore = configStore;
    this.certInfo = certInfo;
  }

  async pairWithPeer({ host, hosts, port, pin }) {
    const cfg = this.configStore.getAll();
    const candidates = getCandidateHosts(host, hosts);
    if (!candidates.length) throw new Error('No peer host address available');

    // Generate a reverseToken so the peer can ALSO send files back to us immediately after pairing!
    const reverseToken = crypto.randomBytes(32).toString('hex');
    const body = {
      deviceId: cfg.deviceId,
      name: cfg.deviceName,
      platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
      fingerprint: this.certInfo.fingerprint,
      pin: String(pin).trim(),
      reverseToken,
    };

    let lastErr = null;
    for (const candidateHost of candidates) {
      try {
        const { data, fingerprint } = await httpsJsonRequest({
          host: candidateHost,
          port,
          method: 'POST',
          reqPath: '/api/pair',
          body,
          timeoutMs: 6000,
        });

        const trusted = this.configStore.setTrustedDevice({
          deviceId: data.deviceId,
          name: data.name || candidateHost,
          platform: data.platform || 'unknown',
          fingerprint: fingerprint || data.fingerprint || '',
          outgoingToken: data.authToken,
          incomingToken: reverseToken,
        });

        return { ...trusted, workingHost: candidateHost };
      } catch (err) {
        lastErr = err;
        if (!isNetworkConnectError(err)) {
          // Non-network error (e.g. Invalid PIN 403) — fail immediately without trying other IPs
          throw err;
        }
      }
    }
    throw lastErr || new Error('Could not reach peer on any known IP address');
  }

  async sendFiles({ peer, filePaths, onProgress, onStatus }) {
    const cfg = this.configStore.getAll();
    const trusted = this.configStore.getTrustedDevice(peer.deviceId);
    if (!trusted || !trusted.outgoingToken) {
      throw new Error('Peer is not paired yet. Pair with their 6-digit PIN first.');
    }

    const collected = collectFilesFromPaths(filePaths);
    if (collected.length === 0) {
      throw new Error('No files found to send.');
    }

    const filesManifest = collected.map((f, idx) => ({
      id: `f${idx}`,
      name: f.name,
      size: f.size,
      filePath: f.filePath,
    }));

    const authHeaders = {
      Authorization: `Bearer ${trusted.outgoingToken}`,
      'X-Device-Id': cfg.deviceId,
    };

    if (onStatus) onStatus({ stage: 'preparing', fileCount: filesManifest.length });

    const candidates = getCandidateHosts(peer);
    if (!candidates.length) {
      throw new Error('No peer host address available.');
    }

    // Quickly race GET /api/info across all candidate IPs so dead/virtual subnets never stall or fail the transfer
    const bestHost = await resolveBestReachableHost(candidates, peer.port, trusted.fingerprint || null);
    const orderedCandidates = [bestHost, ...candidates.filter((h) => h !== bestHost)];

    let prepRes = null;
    let activeHost = bestHost;
    let lastErr = null;
    for (const candidateHost of orderedCandidates) {
      try {
        prepRes = await httpsJsonRequest({
          host: candidateHost,
          port: peer.port,
          method: 'POST',
          reqPath: '/api/transfer/prepare',
          headers: authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
          timeoutMs: 6000,
          body: {
            files: filesManifest.map(({ id, name, size }) => ({ id, name, size })),
          },
        });
        activeHost = candidateHost;
        break;
      } catch (err) {
        lastErr = err;
        if (!isNetworkConnectError(err)) throw err;
      }
    }
    if (!prepRes) {
      throw lastErr || new Error('Could not reach peer on any known IP address');
    }

    const { transferId } = prepRes.data;
    let status = prepRes.data.status;

    if (status === 'pending') {
      if (onStatus) onStatus({ stage: 'waiting_approval', transferId });
      const deadline = Date.now() + 2 * 60 * 1000;
      while (status === 'pending') {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for receiver to accept.');
        }
        await new Promise((r) => setTimeout(r, 800));
        const st = await httpsJsonRequest({
          host: activeHost,
          port: peer.port,
          method: 'GET',
          reqPath: `/api/transfer/status/${transferId}`,
          headers: authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
        });
        status = st.data.status;
      }
    }

    if (status !== 'accepted') {
      throw new Error('Receiver declined the transfer.');
    }

    if (onStatus) onStatus({ stage: 'uploading', transferId });

    const results = [];
    for (const file of filesManifest) {
      const sha256 = await computeFileSha256(file.filePath);
      const res = await this._uploadSingleFile({
        host: activeHost,
        port: peer.port,
        transferId,
        file,
        sha256,
        authHeaders,
        expectedFingerprint: trusted.fingerprint || null,
        peerName: peer.name,
        onProgress,
      });
      results.push(res);
    }

    if (onStatus) onStatus({ stage: 'completed', transferId, results });
    return { transferId, results, workingHost: activeHost };
  }

  async sendSecret({ peer, label, username, password, note, ttlSeconds = 300, burnAfterRead = false }) {
    const cfg = this.configStore.getAll();
    const trusted = this.configStore.getTrustedDevice(peer.deviceId);
    if (!trusted || !trusted.outgoingToken) {
      throw new Error('Peer is not paired yet. Pair with their 6-digit PIN first.');
    }
    if (!password || !String(password).length) {
      throw new Error('Enter a password or secret to send.');
    }

    const secretId = crypto.randomUUID();
    const clampedTtl = Math.max(30, Math.min(24 * 3600, Number(ttlSeconds) || 300));
    const envelope = encryptSecretEnvelope({
      sharedToken: trusted.outgoingToken,
      secretId,
      ttlSeconds: clampedTtl,
      payload: {
        label: String(label || 'Shared Secret').slice(0, 120),
        username: String(username || ''),
        password: String(password),
        note: String(note || ''),
      },
    });

    const authHeaders = {
      Authorization: `Bearer ${trusted.outgoingToken}`,
      'X-Device-Id': cfg.deviceId,
    };

    const candidates = getCandidateHosts(peer);
    if (!candidates.length) throw new Error('No peer host address available.');
    const bestHost = await resolveBestReachableHost(candidates, peer.port, trusted.fingerprint || null);
    const orderedCandidates = [bestHost, ...candidates.filter((h) => h !== bestHost)];

    let lastErr = null;
    for (const candidateHost of orderedCandidates) {
      try {
        const res = await httpsJsonRequest({
          host: candidateHost,
          port: peer.port,
          method: 'POST',
          reqPath: '/api/secret/send',
          headers: authHeaders,
          expectedFingerprint: trusted.fingerprint || null,
          timeoutMs: 6000,
          body: {
            ...envelope,
            burnAfterRead: Boolean(burnAfterRead),
          },
        });
        return { ...res.data, workingHost: candidateHost };
      } catch (err) {
        lastErr = err;
        if (!isNetworkConnectError(err)) throw err;
      }
    }
    throw lastErr || new Error('Could not reach peer on any known IP address');
  }

  _uploadSingleFile({ host, port, transferId, file, sha256, authHeaders, expectedFingerprint, peerName, onProgress }) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: host,
          port,
          path: `/api/transfer/upload/${transferId}/${file.id}`,
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/octet-stream',
            'Content-Length': file.size,
            'X-File-Sha256': sha256,
          },
          rejectUnauthorized: false,
          minVersion: 'TLSv1.2',
        },
        (res) => {
          const peerCert = res.socket.getPeerCertificate(true);
          const actualFp = peerCert && peerCert.fingerprint256 ? formatFingerprint(peerCert.fingerprint256) : '';
          if (expectedFingerprint && actualFp && expectedFingerprint !== actualFp) {
            req.destroy();
            return reject(new Error('TLS certificate fingerprint mismatch during upload!'));
          }

          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = {};
            try {
              json = text ? JSON.parse(text) : {};
            } catch {
              json = {};
            }
            if (res.statusCode >= 200 && res.statusCode < 300) {
              if (onProgress) {
                onProgress({
                  transferId,
                  fileId: file.id,
                  direction: 'send',
                  fileName: file.name,
                  sentBytes: file.size,
                  totalBytes: file.size,
                  toName: peerName,
                  done: true,
                });
              }
              resolve(json);
            } else {
              reject(new Error(json.error || `Upload failed (HTTP ${res.statusCode})`));
            }
          });
        }
      );

      req.on('error', reject);

      const stream = fs.createReadStream(file.filePath, { highWaterMark: 256 * 1024 });
      let sent = 0;
      let lastEmit = 0;

      stream.on('data', (chunk) => {
        sent += chunk.length;
        const now = Date.now();
        if (onProgress && now - lastEmit > 120) {
          lastEmit = now;
          onProgress({
            transferId,
            fileId: file.id,
            direction: 'send',
            fileName: file.name,
            sentBytes: sent,
            totalBytes: file.size,
            toName: peerName,
            done: false,
          });
        }
      });

      stream.on('error', (err) => {
        req.destroy(err);
        reject(err);
      });

      stream.pipe(req);
    });
  }
}

module.exports = {
  LanDropClient,
  httpsJsonRequest,
  collectFilesFromPaths,
};
