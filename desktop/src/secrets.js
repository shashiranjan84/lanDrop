'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');

const MIN_TTL_SEC = 30;
const MAX_TTL_SEC = 24 * 60 * 60;

function deriveEnvelopeKey(sharedToken, saltBuf) {
  const hmac = crypto.createHmac('sha256', Buffer.from(String(sharedToken), 'utf8'));
  hmac.update(saltBuf);
  hmac.update(Buffer.from('landrop-secret-v1', 'utf8'));
  return hmac.digest(); // 32 bytes (AES-256)
}

function encryptSecretEnvelope({ sharedToken, secretId, ttlSeconds, payload }) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveEnvelopeKey(sharedToken, salt);
  const aad = Buffer.from(`${secretId}:${ttlSeconds}`, 'utf8');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Zero sensitive buffers
  plaintext.fill(0);
  key.fill(0);

  return {
    secretId,
    ttlSeconds,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
  };
}

function decryptSecretEnvelope({ sharedToken, secretId, ttlSeconds, salt, iv, ciphertext, tag }) {
  const saltBuf = Buffer.from(String(salt || ''), 'base64');
  const ivBuf = Buffer.from(String(iv || ''), 'base64');
  const ctBuf = Buffer.from(String(ciphertext || ''), 'base64');
  const tagBuf = Buffer.from(String(tag || ''), 'base64');
  if (saltBuf.length !== 16 || ivBuf.length !== 12 || tagBuf.length !== 16) {
    throw new Error('Malformed encrypted secret envelope');
  }

  const key = deriveEnvelopeKey(sharedToken, saltBuf);
  const aad = Buffer.from(`${secretId}:${ttlSeconds}`, 'utf8');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
    decipher.setAAD(aad);
    decipher.setAuthTag(tagBuf);
    const plainBuf = Buffer.concat([decipher.update(ctBuf), decipher.final()]);
    const parsed = JSON.parse(plainBuf.toString('utf8'));
    plainBuf.fill(0);
    return parsed;
  } finally {
    key.fill(0);
  }
}

function generateStrongPassword(length = 20) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*()-_=+[]{}';
  const all = upper + lower + digits + symbols;
  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];
  while (chars.length < length) {
    chars.push(all[crypto.randomInt(all.length)]);
  }
  // Fisher-Yates shuffle with CSPRNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

// RAM-only encrypted vault: secrets NEVER touch disk, are re-encrypted in RAM under a
// per-session ephemeral AES-256-GCM key, and auto-expire when TTL elapses.
class SecretVault extends EventEmitter {
  constructor() {
    super();
    this.ramKey = crypto.randomBytes(32);
    this.items = new Map(); // secretId -> { meta, iv, ciphertext, tag, timer }
  }

  storeIncoming({ secretId, fromDeviceId, fromName, ttlSeconds, burnAfterRead, payload }) {
    const clampedTtl = Math.max(MIN_TTL_SEC, Math.min(MAX_TTL_SEC, Number(ttlSeconds) || 300));
    const now = Date.now();
    const expiresAt = now + clampedTtl * 1000;

    // Re-wrap sensitive fields under ephemeral RAM-only key so plaintext is not sitting in memory
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.ramKey, iv);
    const sensitive = Buffer.from(
      JSON.stringify({
        username: String(payload.username || ''),
        password: String(payload.password || ''),
        note: String(payload.note || ''),
      }),
      'utf8'
    );
    const ciphertext = Buffer.concat([cipher.update(sensitive), cipher.final()]);
    const tag = cipher.getAuthTag();
    sensitive.fill(0);

    // Clear any existing entry with same ID
    this._removeInternal(secretId, false);

    const timer = setTimeout(() => {
      this.burn(secretId, 'expired');
    }, clampedTtl * 1000);
    if (timer.unref) timer.unref();

    const meta = {
      secretId,
      fromDeviceId,
      fromName: String(fromName || 'Peer'),
      label: String(payload.label || 'Shared Secret').slice(0, 120),
      hasUsername: Boolean(payload.username),
      hasNote: Boolean(payload.note),
      burnAfterRead: Boolean(burnAfterRead),
      createdAt: now,
      expiresAt,
      ttlSeconds: clampedTtl,
    };

    this.items.set(secretId, { meta, iv, ciphertext, tag, timer });
    this.emit('vault-updated', this.listMetadata());
    return meta;
  }

  listMetadata() {
    const now = Date.now();
    const out = [];
    for (const [id, entry] of this.items.entries()) {
      if (entry.meta.expiresAt <= now) {
        this._removeInternal(id, false);
        continue;
      }
      out.push({ ...entry.meta });
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  unlock(secretId, { consumeIfBurn = false } = {}) {
    const entry = this.items.get(secretId);
    if (!entry) throw new Error('Secret has expired or been burned');
    if (Date.now() >= entry.meta.expiresAt) {
      this.burn(secretId, 'expired');
      throw new Error('Secret has expired');
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.ramKey, entry.iv);
    decipher.setAuthTag(entry.tag);
    const plainBuf = Buffer.concat([decipher.update(entry.ciphertext), decipher.final()]);
    const decrypted = JSON.parse(plainBuf.toString('utf8'));
    plainBuf.fill(0);

    const result = {
      ...entry.meta,
      username: decrypted.username,
      password: decrypted.password,
      note: decrypted.note,
      burned: false,
    };

    if (consumeIfBurn && entry.meta.burnAfterRead) {
      this._removeInternal(secretId, true);
      result.burned = true;
    }

    return result;
  }

  burn(secretId, reason = 'burned') {
    const existed = this._removeInternal(secretId, true);
    if (existed) {
      this.emit('secret-burned', { secretId, reason });
    }
    return existed;
  }

  burnAll() {
    for (const id of Array.from(this.items.keys())) {
      this._removeInternal(id, false);
    }
    this.ramKey.fill(0);
    this.ramKey = crypto.randomBytes(32);
    this.emit('vault-updated', []);
  }

  _removeInternal(secretId, emitUpdate) {
    const entry = this.items.get(secretId);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.ciphertext) entry.ciphertext.fill(0);
    if (entry.iv) entry.iv.fill(0);
    if (entry.tag) entry.tag.fill(0);
    this.items.delete(secretId);
    if (emitUpdate) {
      this.emit('vault-updated', this.listMetadata());
    }
    return true;
  }
}

module.exports = {
  SecretVault,
  encryptSecretEnvelope,
  decryptSecretEnvelope,
  generateStrongPassword,
  deriveEnvelopeKey,
};
