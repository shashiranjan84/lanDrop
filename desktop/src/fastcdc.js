'use strict';

const crypto = require('crypto');
const fs = require('fs');

// Deterministic FastCDC (Content-Defined Chunking) parameters — identical across Desktop (JS) and Android (Java).
const CHUNK_THRESHOLD = 1 * 1024 * 1024; // Files >= 1 MB use FastCDC chunk maps
const MIN_CHUNK = 512 * 1024;            // 512 KB minimum chunk
const AVG_CHUNK = 1 * 1024 * 1024;       // 1 MB target average chunk
const MAX_CHUNK = 4 * 1024 * 1024;       // 4 MB hard maximum chunk

// Normalized FastCDC masks: stricter before AVG_CHUNK, looser after AVG_CHUNK
const MASK_S = 0x001fffff; // 21 bits
const MASK_L = 0x0007ffff; // 19 bits

// Deterministic 256-entry Gear hash table derived from SHA-256 so JS and Java produce bit-for-bit identical cuts.
const GEAR = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  const h = crypto.createHash('sha256').update(`lanDrop-FastCDC-v1-${i}`).digest();
  GEAR[i] = h.readUInt32BE(0);
}

/**
 * Single-pass streaming hash + FastCDC chunker.
 * Reads the file in 64 KB blocks (constant RAM regardless of file size) and returns:
 *   { sha256, size, chunks: [{ o, l, h }, ...] | null }
 * For files smaller than CHUNK_THRESHOLD (unless forceChunks=true), chunks is null.
 */
function hashAndChunkFile(filePath, { forceChunks = false } = {}) {
  return new Promise((resolve, reject) => {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      return reject(err);
    }

    const wantChunks = forceChunks || stat.size >= CHUNK_THRESHOLD;
    const fileHash = crypto.createHash('sha256');
    const chunks = wantChunks ? [] : null;

    let chunkHash = wantChunks ? crypto.createHash('sha256') : null;
    let chunkStart = 0;
    let chunkLen = 0;
    let fp = 0;
    let totalSize = 0;

    const flushChunk = () => {
      if (!wantChunks || chunkLen <= 0) return;
      chunks.push({
        o: chunkStart,
        l: chunkLen,
        h: chunkHash.digest('hex'),
      });
      chunkStart += chunkLen;
      chunkLen = 0;
      fp = 0;
      chunkHash = crypto.createHash('sha256');
    };

    const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });

    rs.on('data', (buf) => {
      fileHash.update(buf);
      totalSize += buf.length;
      if (!wantChunks) return;

      let pos = 0;
      const n = buf.length;
      while (pos < n) {
        // Fast-skip inside MIN_CHUNK without rolling Gear hash
        if (chunkLen < MIN_CHUNK) {
          const skip = Math.min(MIN_CHUNK - chunkLen, n - pos);
          chunkHash.update(buf.subarray(pos, pos + skip));
          chunkLen += skip;
          pos += skip;
          if (pos >= n) break;
        }

        // Scan until cut point or end of buffer
        const segStart = pos;
        let cut = false;
        while (pos < n) {
          const b = buf[pos];
          fp = ((fp << 1) + GEAR[b]) >>> 0;
          pos += 1;
          chunkLen += 1;
          const mask = chunkLen < AVG_CHUNK ? MASK_S : MASK_L;
          if ((fp & mask) === 0 || chunkLen >= MAX_CHUNK) {
            cut = true;
            break;
          }
        }
        if (pos > segStart) {
          chunkHash.update(buf.subarray(segStart, pos));
        }
        if (cut) {
          flushChunk();
        }
      }
    });

    rs.on('end', () => {
      if (wantChunks && chunkLen > 0) {
        flushChunk();
      }
      resolve({
        sha256: fileHash.digest('hex'),
        size: totalSize,
        chunks: wantChunks ? chunks : null,
      });
    });

    rs.on('error', reject);
  });
}

module.exports = {
  CHUNK_THRESHOLD,
  MIN_CHUNK,
  AVG_CHUNK,
  MAX_CHUNK,
  GEAR,
  hashAndChunkFile,
};
