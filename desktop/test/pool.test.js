'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer } = require('../src/server');
const { LanDropClient } = require('../src/client');
const { PoolSyncManager } = require('../src/pool');
const { hashAndChunkFile } = require('../src/fastcdc');

function createMockDiscovery(peers) {
  return {
    listPeers: () => peers,
  };
}

function deterministicBytes(size, seed = 'landrop-seed') {
  const out = Buffer.allocUnsafe(size);
  let offset = 0;
  let block = 0;
  while (offset < size) {
    const h = crypto.createHash('sha256').update(`${seed}-${block++}`).digest();
    const n = Math.min(h.length, size - offset);
    h.copy(out, offset, 0, n);
    offset += n;
  }
  return out;
}

async function runPoolTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landrop-pool-test-'));

  const makeNode = (label) => {
    const dir = path.join(tmpRoot, label);
    const poolDir = path.join(tmpRoot, `pool-${label}`);
    fs.mkdirSync(poolDir, { recursive: true });
    const cfg = new ConfigStore(dir);
    cfg.update({
      deviceName: label,
      dropFolder: path.join(tmpRoot, `drop-${label}`),
      poolFolder: poolDir,
      poolSyncEnabled: true,
    });
    const cert = loadOrCreateCert(dir, cfg.getAll().deviceId);
    const server = new LanDropServer({ configStore: cfg, certInfo: cert });
    const client = new LanDropClient({ configStore: cfg, certInfo: cert });
    return { label, dir, poolDir, cfg, cert, server, client, port: 0, pool: null };
  };

  const A = makeNode('MachineA');
  const B = makeNode('MachineB');
  const C = makeNode('MachineC');

  try {
    A.port = (await A.server.start(0)).port;
    B.port = (await B.server.start(0)).port;
    C.port = (await C.server.start(0)).port;

    // Pair all 3 in a full mesh (A<->B, A<->C, B<->C)
    await A.client.pairWithPeer({ host: '127.0.0.1', port: B.port, pin: B.server.getPinState().pin });
    await A.client.pairWithPeer({ host: '127.0.0.1', port: C.port, pin: C.server.getPinState().pin });
    await B.client.pairWithPeer({ host: '127.0.0.1', port: C.port, pin: C.server.getPinState().pin });

    const peerObj = (node) => ({
      deviceId: node.cfg.getAll().deviceId,
      name: node.label,
      platform: 'macOS',
      host: '127.0.0.1',
      hosts: ['127.0.0.1'],
      port: node.port,
      trusted: true,
    });

    A.pool = new PoolSyncManager({ configStore: A.cfg, discovery: createMockDiscovery([peerObj(B), peerObj(C)]) });
    B.pool = new PoolSyncManager({ configStore: B.cfg, discovery: createMockDiscovery([peerObj(A), peerObj(C)]) });
    C.pool = new PoolSyncManager({ configStore: C.cfg, discovery: createMockDiscovery([peerObj(A), peerObj(B)]) });
    A.server.poolManager = A.pool;
    B.server.poolManager = B.pool;
    C.server.poolManager = C.pool;

    // 1. Machine A adds F1.txt, Machine B adds nested docs/F2.txt, Machine C has nothing
    fs.writeFileSync(path.join(A.poolDir, 'F1.txt'), 'Hello from Machine A');
    fs.mkdirSync(path.join(B.poolDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(B.poolDir, 'docs', 'F2.txt'), 'Nested file from Machine B');
    fs.writeFileSync(path.join(A.poolDir, '.DS_Store'), 'junk');

    await A.pool.syncNow();
    await B.pool.syncNow();
    await C.pool.syncNow();

    for (const node of [A, B, C]) {
      assert.strictEqual(fs.readFileSync(path.join(node.poolDir, 'F1.txt'), 'utf8'), 'Hello from Machine A');
      assert.strictEqual(fs.readFileSync(path.join(node.poolDir, 'docs', 'F2.txt'), 'utf8'), 'Nested file from Machine B');
    }
    assert.ok(!fs.existsSync(path.join(B.poolDir, '.DS_Store')), '.DS_Store must be ignored');
    console.log('✓ 3-device mesh sync (F1 on A, nested docs/F2 on B -> A, B, C all have both) verified');

    // 2. Safe Delete propagation: A deletes F1.txt -> B & C move F1.txt to .pool-trash
    await A.pool.safeTrashLocalFile('F1.txt');
    await A.pool.scanLocal();
    await B.pool.syncNow();
    await C.pool.syncNow();

    assert.ok(!fs.existsSync(path.join(B.poolDir, 'F1.txt')), 'B should remove F1.txt from active pool');
    assert.ok(!fs.existsSync(path.join(C.poolDir, 'F1.txt')), 'C should remove F1.txt from active pool');
    assert.ok(fs.readdirSync(path.join(B.poolDir, '.pool-trash')).some((f) => f.endsWith('_F1.txt')), 'B must move F1.txt to .pool-trash');
    assert.ok(fs.readdirSync(path.join(C.poolDir, '.pool-trash')).some((f) => f.endsWith('_F1.txt')), 'C must move F1.txt to .pool-trash');
    console.log('✓ Safe Delete propagation to .pool-trash verified across all peers');

    // 3. True offline conflict resolution (Keep both): A and B both create notes.txt independently
    fs.writeFileSync(path.join(A.poolDir, 'notes.txt'), 'Version from A');
    fs.writeFileSync(path.join(B.poolDir, 'notes.txt'), 'Version from B');
    await A.pool.scanLocal();
    await B.pool.scanLocal();
    await A.pool.syncNow();

    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'notes.txt'), 'utf8'), 'Version from A');
    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'notes (conflict - MachineB).txt'), 'utf8'), 'Version from B');
    console.log('✓ Offline conflict resolution (keep both copies) verified');

    // 4. Permanent Delete from UI: A permanently deletes docs/F2.txt -> permanently removed from A, B, and C
    await A.pool.permanentDeleteLocalFile('docs/F2.txt');
    await B.pool.syncNow();
    await C.pool.syncNow();
    assert.ok(!fs.existsSync(path.join(A.poolDir, 'docs', 'F2.txt')), 'A must permanently delete docs/F2.txt');
    assert.ok(!fs.existsSync(path.join(B.poolDir, 'docs', 'F2.txt')), 'B must permanently delete docs/F2.txt');
    assert.ok(!fs.existsSync(path.join(C.poolDir, 'docs', 'F2.txt')), 'C must permanently delete docs/F2.txt');
    assert.ok(!fs.readdirSync(path.join(B.poolDir, '.pool-trash')).some((f) => f.endsWith('_F2.txt')), 'B must NOT keep F2.txt in .pool-trash on permanent delete');
    console.log('✓ Permanent Delete propagation across all synced machines verified');

    // 5. Cross-machine in-place replacement (baseSha256):
    //    A creates shared.txt -> synced to B & C -> B replaces it -> A & C update IN PLACE (no conflict!)
    fs.writeFileSync(path.join(A.poolDir, 'shared.txt'), 'Version 1 from A');
    await A.pool.scanLocal();
    await B.pool.syncNow();
    await C.pool.syncNow();
    assert.strictEqual(fs.readFileSync(path.join(B.poolDir, 'shared.txt'), 'utf8'), 'Version 1 from A');
    assert.strictEqual(fs.readFileSync(path.join(C.poolDir, 'shared.txt'), 'utf8'), 'Version 1 from A');

    // Now B replaces shared.txt (different origin than A!)
    fs.writeFileSync(path.join(B.poolDir, 'shared.txt'), 'Version 2 replaced on B');
    await B.pool.scanLocal();
    await A.pool.syncNow();
    await C.pool.syncNow();

    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'shared.txt'), 'utf8'), 'Version 2 replaced on B');
    assert.strictEqual(fs.readFileSync(path.join(C.poolDir, 'shared.txt'), 'utf8'), 'Version 2 replaced on B');
    assert.ok(!fs.existsSync(path.join(A.poolDir, 'shared (conflict - MachineB).txt')), 'Cross-machine edit must NOT create false conflict');

    // Chain edit on C -> A & B update in place to Version 3
    fs.writeFileSync(path.join(C.poolDir, 'shared.txt'), 'Version 3 replaced on C');
    await C.pool.scanLocal();
    await A.pool.syncNow();
    await B.pool.syncNow();
    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'shared.txt'), 'utf8'), 'Version 3 replaced on C');
    assert.strictEqual(fs.readFileSync(path.join(B.poolDir, 'shared.txt'), 'utf8'), 'Version 3 replaced on C');
    console.log('✓ Cross-machine baseSha256 in-place replacement (A -> B -> C) verified');

    // 6. FastCDC Delta Sync on a 6 MB file with PREPENDED bytes (shifts all fixed offsets!)
    const bigPathA = path.join(A.poolDir, 'big.bin');
    const bigPathB = path.join(B.poolDir, 'big.bin');
    const origBuf = deterministicBytes(6 * 1024 * 1024, 'fastcdc-big');
    fs.writeFileSync(bigPathA, origBuf);
    await A.pool.scanLocal();
    await B.pool.syncNow();
    assert.ok(fs.readFileSync(bigPathB).equals(origBuf), 'Initial 6 MB sync to B must match bit-for-bit');

    // Prepend 37 bytes on B (defeats fixed-size chunking, tests FastCDC rolling cut recovery!)
    const prepend = Buffer.from('PREPENDED-HEADER-BYTES-37-BYTES-HERE!');
    const editedBuf = Buffer.concat([prepend, origBuf]);
    fs.writeFileSync(bigPathB, editedBuf);
    await B.pool.scanLocal();
    await A.pool.syncNow();

    assert.ok(fs.readFileSync(bigPathA).equals(editedBuf), 'Delta-updated 6 MB file on A must match bit-for-bit');
    assert.ok(
      A.pool.lastSyncStats.bytesReused >= 3 * 1024 * 1024,
      `Expected >= 3 MB reused locally via FastCDC, got ${A.pool.lastSyncStats.bytesReused}`
    );
    assert.ok(
      A.pool.lastSyncStats.bytesTransferred < 3 * 1024 * 1024,
      `Expected < 3 MB transferred over wire via FastCDC delta, got ${A.pool.lastSyncStats.bytesTransferred}`
    );
    console.log(
      `✓ FastCDC delta sync after 37-byte prepend on 6 MB file verified ` +
      `(reused ${(A.pool.lastSyncStats.bytesReused / 1048576).toFixed(2)} MB locally, ` +
      `sent only ${(A.pool.lastSyncStats.bytesTransferred / 1048576).toFixed(2)} MB)`
    );

    // 7. Resumable transfer from partial staging file + sidecar bitmap
    // Let any async /api/pool/notify from test #6 settle, then pre-stage B's partial file BEFORE A exposes resume.bin
    await new Promise((r) => setTimeout(r, 250));
    const resumePathA = path.join(A.poolDir, 'resume.bin');
    const resumePathB = path.join(B.poolDir, 'resume.bin');
    const resumeTmp = path.join(tmpRoot, 'resume-staging.bin');
    const resumeBuf = deterministicBytes(5 * 1024 * 1024, 'resume-file');
    fs.writeFileSync(resumeTmp, resumeBuf);

    const resumeMeta = await hashAndChunkFile(resumeTmp, { forceChunks: true });
    assert.ok(resumeMeta.chunks.length >= 3, '5 MB file should produce at least 3 FastCDC chunks');
    // Simulate B having already downloaded chunks 0 & 1 before Wi-Fi dropped
    const tag = resumeMeta.sha256.slice(0, 16);
    const partPath = path.join(B.poolDir, `.landrop-part-${tag}`);
    const sidecarPath = `${partPath}.json`;
    const partFd = fs.openSync(partPath, 'w+');
    for (const idx of [0, 1]) {
      const ch = resumeMeta.chunks[idx];
      fs.writeSync(partFd, resumeBuf, ch.o, ch.l, ch.o);
    }
    fs.closeSync(partFd);
    fs.writeFileSync(sidecarPath, JSON.stringify({ targetSha: resumeMeta.sha256, totalSize: resumeBuf.length, done: [0, 1] }));

    fs.renameSync(resumeTmp, resumePathA);
    await A.pool.scanLocal();
    await B.pool.syncNow();
    assert.ok(fs.readFileSync(resumePathB).equals(resumeBuf), 'Resumed 5 MB file on B must match bit-for-bit');
    assert.ok(!fs.existsSync(sidecarPath), 'Resume sidecar must be cleaned up after completion');
    assert.ok(B.pool.lastSyncStats.chunksReused >= 2, `Expected >= 2 resumed chunks, got ${B.pool.lastSyncStats.chunksReused}`);
    console.log(
      `✓ Resumable transfer verified (${B.pool.lastSyncStats.chunksReused} chunks resumed, ` +
      `${B.pool.lastSyncStats.chunksDownloaded} remaining chunks downloaded)`
    );

    // 8. Incremental manifest (sinceRev + sessionId)
    const revBefore = A.pool.currentRev;
    const emptyInc = A.pool.getManifestPayload({ sinceRev: revBefore, sessionId: A.pool.sessionId });
    assert.strictEqual(emptyInc.incremental, true);
    assert.strictEqual(emptyInc.files.length, 0, 'Unchanged incremental manifest must return 0 entries');

    fs.writeFileSync(path.join(A.poolDir, 'delta-check.txt'), 'tiny update');
    await A.pool.scanLocal();
    const oneInc = A.pool.getManifestPayload({ sinceRev: revBefore, sessionId: A.pool.sessionId });
    assert.strictEqual(oneInc.incremental, true);
    assert.strictEqual(oneInc.files.length, 1);
    assert.strictEqual(oneInc.files[0].relPath, 'delta-check.txt');
    console.log('✓ Incremental manifest (sinceRev + sessionId) verified');

    // 9. .landropignore rules
    fs.writeFileSync(path.join(A.poolDir, '.landropignore'), '# ignore big build artifacts\nnode_modules/\n*.iso\nbuild/cache/*\n');
    fs.mkdirSync(path.join(A.poolDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(A.poolDir, 'node_modules', 'pkg', 'index.js'), 'ignored');
    fs.writeFileSync(path.join(A.poolDir, 'linux.iso'), 'ignored-iso');
    fs.mkdirSync(path.join(A.poolDir, 'build', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(A.poolDir, 'build', 'cache', 'temp.bin'), 'ignored-cache');
    fs.writeFileSync(path.join(A.poolDir, 'keep-me.txt'), 'synced-file');

    await A.pool.scanLocal();
    await B.pool.syncNow();
    assert.strictEqual(fs.readFileSync(path.join(B.poolDir, 'keep-me.txt'), 'utf8'), 'synced-file');
    assert.ok(!fs.existsSync(path.join(B.poolDir, 'linux.iso')), '*.iso must be ignored');
    assert.ok(!fs.existsSync(path.join(B.poolDir, 'node_modules', 'pkg', 'index.js')), 'node_modules/ must be ignored');
    assert.ok(!fs.existsSync(path.join(B.poolDir, 'build', 'cache', 'temp.bin')), 'build/cache/* must be ignored');
    console.log('✓ .landropignore filtering verified');

    console.log('\nALL POOL SYNC v2 TESTS PASSED!');
  } finally {
    await A.server.stop();
    await B.server.stop();
    await C.server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runPoolTests().catch((err) => {
  console.error('POOL TEST FAILED:', err);
  process.exit(1);
});
