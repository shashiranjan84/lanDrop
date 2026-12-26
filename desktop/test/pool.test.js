'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer } = require('../src/server');
const { LanDropClient } = require('../src/client');
const { PoolSyncManager } = require('../src/pool');

function createMockDiscovery(peers) {
  return {
    listPeers: () => peers,
  };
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
    // Ignored junk file should never sync
    fs.writeFileSync(path.join(A.poolDir, '.DS_Store'), 'junk');

    await A.pool.syncNow();
    await B.pool.syncNow();
    await C.pool.syncNow();

    // Verify all 3 machines now have F1.txt and docs/F2.txt, and NO .DS_Store on B/C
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

    // 3. Conflict resolution (Keep both): A and B both create notes.txt with different content while offline
    fs.writeFileSync(path.join(A.poolDir, 'notes.txt'), 'Version from A');
    fs.writeFileSync(path.join(B.poolDir, 'notes.txt'), 'Version from B');
    await A.pool.scanLocal();
    await B.pool.scanLocal();
    await A.pool.syncNow();

    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'notes.txt'), 'utf8'), 'Version from A');
    assert.strictEqual(fs.readFileSync(path.join(A.poolDir, 'notes (conflict - MachineB).txt'), 'utf8'), 'Version from B');
    console.log('✓ Offline conflict resolution (keep both copies) verified');

    // 4. Permanent Delete from UI: A permanently deletes docs/F2.txt -> permanently removed from A, B, and C (not moved to .pool-trash)
    await A.pool.permanentDeleteLocalFile('docs/F2.txt');
    await B.pool.syncNow();
    await C.pool.syncNow();
    assert.ok(!fs.existsSync(path.join(A.poolDir, 'docs', 'F2.txt')), 'A must permanently delete docs/F2.txt');
    assert.ok(!fs.existsSync(path.join(B.poolDir, 'docs', 'F2.txt')), 'B must permanently delete docs/F2.txt');
    assert.ok(!fs.existsSync(path.join(C.poolDir, 'docs', 'F2.txt')), 'C must permanently delete docs/F2.txt');
    assert.ok(!fs.readdirSync(path.join(B.poolDir, '.pool-trash')).some((f) => f.endsWith('_F2.txt')), 'B must NOT keep F2.txt in .pool-trash on permanent delete');
    console.log('✓ Permanent Delete propagation across all synced machines verified');

    console.log('\nALL 3-DEVICE POOL SYNC TESTS PASSED!');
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
