'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Minimal pure-JS ASN.1 DER encoder for self-signed X.509 v3 certificates.
// Works identically on macOS, Windows, and Linux with zero external dependencies (no openssl required).

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, items);
}

function derSet(items) {
  return derTag(0x31, items);
}

function derInteger(bufOrNum) {
  let buf;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) {
      buf = Buffer.from([0]);
    } else {
      const bytes = [];
      let n = bufOrNum;
      while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
      }
      buf = Buffer.from(bytes);
    }
  } else {
    buf = Buffer.from(bufOrNum);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctetString(buf) {
  return derTag(0x04, buf);
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derGeneralizedTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const s =
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x18, Buffer.from(s, 'ascii'));
}

function derContext(tagNum, content) {
  return derTag(0xa0 | tagNum, content);
}

function derName(cn) {
  // OID 2.5.4.3 = commonName, 2.5.4.10 = organizationName
  const cnAttr = derSet([derSequence([derOid('2.5.4.3'), derUtf8String(cn)])]);
  const orgAttr = derSet([derSequence([derOid('2.5.4.10'), derUtf8String('LanDrop')])]);
  return derSequence([orgAttr, cnAttr]);
}

function toPem(der, label) {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function computeFingerprint(certDer) {
  const hex = crypto.createHash('sha256').update(certDer).digest('hex').toUpperCase();
  return hex.match(/.{1,4}/g).join(':');
}

function computeFingerprintFromPem(certPem) {
  const b64 = certPem
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  return computeFingerprint(Buffer.from(b64, 'base64'));
}

function generateSelfSignedCert(commonName = 'LanDrop Device') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = derSequence([derOid('1.2.840.113549.1.1.11'), derNull()]);

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f; // positive integer
  if (serialBytes[0] === 0) serialBytes[0] = 0x01;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);

  const name = derName(commonName);

  // Basic Constraints (2.5.29.19): CA=false
  const basicConstraints = derSequence([
    derOid('2.5.29.19'),
    derOctetString(derSequence([])),
  ]);

  // Extended Key Usage (2.5.29.37): serverAuth + clientAuth
  const eku = derSequence([
    derOid('2.5.29.37'),
    derOctetString(derSequence([derOid('1.3.6.1.5.5.7.3.1'), derOid('1.3.6.1.5.5.7.3.2')])),
  ]);

  const extensions = derContext(3, [derSequence([basicConstraints, eku])]);

  const tbsCert = derSequence([
    derContext(0, [derInteger(2)]), // X.509 v3
    derInteger(serialBytes),
    sigAlg,
    name,
    derSequence([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]),
    name,
    publicKey, // Already DER-encoded SubjectPublicKeyInfo
    extensions,
  ]);

  const signer = crypto.createSign('SHA256');
  signer.update(tbsCert);
  signer.end();
  const signature = signer.sign(privateKey);

  const certDer = derSequence([tbsCert, sigAlg, derBitString(signature)]);
  const certPem = toPem(certDer, 'CERTIFICATE');
  const fingerprint = computeFingerprint(certDer);

  return {
    key: privateKey,
    cert: certPem,
    fingerprint,
  };
}

function loadOrCreateCert(dataDir, deviceId) {
  const keyPath = path.join(dataDir, 'device-key.pem');
  const certPath = path.join(dataDir, 'device-cert.pem');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    const key = fs.readFileSync(keyPath, 'utf8');
    const cert = fs.readFileSync(certPath, 'utf8');
    return {
      key,
      cert,
      fingerprint: computeFingerprintFromPem(cert),
    };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = generateSelfSignedCert(`landrop-${deviceId.slice(0, 8)}`);
  fs.writeFileSync(keyPath, generated.key, { mode: 0o600 });
  fs.writeFileSync(certPath, generated.cert, { mode: 0o644 });
  return generated;
}

module.exports = {
  generateSelfSignedCert,
  loadOrCreateCert,
  computeFingerprint,
  computeFingerprintFromPem,
};
