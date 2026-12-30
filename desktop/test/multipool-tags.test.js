'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer } = require('../src/server');
const { LanDropClient } = require('../src/client');
const { MultiPoolManager } = require('../src/multi-pool');
const { LocalRpcServer, getRpcInfoPath } = require('../src/local-rpc');

function httpJson({ port, method, reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landrop-v3-test-'));

  const makeNode = (label, selfTags) => {
    const dir = path.join(tmpRoot, label);
    const defaultPoolDir = path.join(tmpRoot, `pool-default-${label}`);
    fs.mkdirSync(defaultPoolDir, { recursive: true });
    const cfg = new ConfigStore(dir);
    cfg.update({
      deviceName: label,
      deviceTags: selfTags,
      dropFolder: path.join(tmpRoot, `drop-${label}`),
      poolFolder: defaultPoolDir,
      poolSyncEnabled: true,
    });
    const cert = loadOrCreateCert(dir, cfg.getAll().deviceId);
    const server = new LanDropServer({ configStore: cfg, certInfo: cert });
    const client = new LanDropClient({ configStore: cfg, certInfo: cert });
    return { label, dir, defaultPoolDir, cfg, cert, server, client, port: 0, multi: null };
  };

  const A = makeNode('WorkMac', ['work', 'studio']);
  const B = makeNode('WorkPC', ['work']);
  const C = makeNode('PersonalPhone', ['personal', 'phones']);

  try {
    A.port = (await A.server.start(0)).port;
    B.port = (await B.server.start(0)).port;
    C.port = (await C.server.start(0)).port;

    // Pair all 3
    await A.client.pairWithPeer({ host: '127.0.0.1', port: B.port, pin: B.server.getPinState().pin });
    await A.client.pairWithPeer({ host: '127.0.0.1', port: C.port, pin: C.server.getPinState().pin });
    await B.client.pairWithPeer({ host: '127.0.0.1', port: C.port, pin: C.server.getPinState().pin });

    // Local tag override: A also locally tags B as 'qa'
    A.cfg.setPeerLocalTags(B.cfg.getAll().deviceId, ['qa']);

    const peerObj = (viewer, target) => {
      const selfTags = target.cfg.getAll().deviceTags;
      const localTags = viewer.cfg.getPeerLocalTags(target.cfg.getAll().deviceId);
      return {
        deviceId: target.cfg.getAll().deviceId,
        name: target.label,
        platform: 'macOS',
        host: '127.0.0.1',
        hosts: ['127.0.0.1'],
        port: target.port,
        source: 'lan',
        trusted: true,
        selfTags,
        localTags,
        tags: Array.from(new Set([...selfTags, ...localTags])),
      };
    };

    A.discovery = { listPeers: () => [peerObj(A, B), peerObj(A, C)] };
    B.discovery = { listPeers: () => [peerObj(B, A), peerObj(B, C)] };
    C.discovery = { listPeers: () => [peerObj(C, A), peerObj(C, B)] };

    A.multi = new MultiPoolManager({ configStore: A.cfg, discovery: A.discovery });
    B.multi = new MultiPoolManager({ configStore: B.cfg, discovery: B.discovery });
    C.multi = new MultiPoolManager({ configStore: C.cfg, discovery: C.discovery });
    A.server.poolManager = A.multi;
    B.server.poolManager = B.multi;
    C.server.poolManager = C.multi;

    // 1. Create a second tag-scoped pool on A: "Work Docs" (#work only)
    const workDirA = path.join(tmpRoot, 'work-A');
    const workDirB = path.join(tmpRoot, 'work-B');
    A.multi.createPool({
      id: 'work-docs',
      name: 'Work Docs',
      folder: workDirA,
      enabled: true,
      syncMode: 'tags',
      tags: ['work'],
    });
    fs.writeFileSync(path.join(workDirA, 'roadmap.md'), 'Confidential Work Roadmap');
    fs.writeFileSync(path.join(A.defaultPoolDir, 'everyone.txt'), 'Shared in Default Pool');

    // 2. Auto-discovery: B (#work) should discover "Work Docs"; C (#personal) must NOT!
    const discB = await B.multi.discoverPeerPools();
    const discC = await C.multi.discoverPeerPools();
    assert.strictEqual(discB.length, 1, 'WorkPC (#work) should discover Work Docs');
    assert.strictEqual(discB[0].id, 'work-docs');
    assert.strictEqual(discC.length, 0, 'PersonalPhone (#personal) must NOT discover #work-only pool');
    console.log('✓ Tag-scoped auto-discovery (/api/pool/list) verified');

    // 3. 1-click Join on B -> pulls Work Docs cleanly without mixing into Default Pool
    B.multi.joinDiscoveredPool({
      id: discB[0].id,
      name: discB[0].name,
      folder: workDirB,
      syncMode: 'tags',
      tags: discB[0].tags,
    });
    await B.multi.syncAll();
    await C.multi.syncAll();

    assert.strictEqual(fs.readFileSync(path.join(workDirB, 'roadmap.md'), 'utf8'), 'Confidential Work Roadmap');
    assert.ok(!fs.existsSync(path.join(B.defaultPoolDir, 'roadmap.md')), 'Work Docs file must stay isolated from Default Pool');
    assert.strictEqual(fs.readFileSync(path.join(B.defaultPoolDir, 'everyone.txt'), 'utf8'), 'Shared in Default Pool');
    assert.strictEqual(fs.readFileSync(path.join(C.defaultPoolDir, 'everyone.txt'), 'utf8'), 'Shared in Default Pool');
    console.log('✓ Multi-pool isolation + 1-click Join verified (Default Pool + Work Docs independent)');

    // 4. Verify LocalRpcServer exposes tag groups (#work, #qa, #personal, #phones) for Right-Click / Send To
    const rpc = new LocalRpcServer({ dataDir: A.dir, discovery: A.discovery, client: A.client });
    await rpc.start();
    const rpcInfo = JSON.parse(fs.readFileSync(getRpcInfoPath(A.dir), 'utf8'));
    const res = await httpJson({
      port: rpc.port,
      method: 'GET',
      reqPath: '/local/peers',
      headers: { 'X-Local-Token': rpcInfo.token },
    });
    assert.strictEqual(res.status, 200);
    const groupTags = res.body.groups.map((g) => g.tag);
    assert.ok(groupTags.includes('work'), 'Local RPC groups must include #work');
    assert.ok(groupTags.includes('qa'), 'Local RPC groups must include local tag #qa');
    assert.ok(groupTags.includes('phones'), 'Local RPC groups must include #phones');
    await rpc.stop();
    console.log('✓ Local RPC tag groups (#work, #qa, #phones) for Right-Click / Send To verified');

    console.log('\nALL v3.0.0 MULTI-POOL & DEVICE TAG TESTS PASSED!');
  } finally {
    A.multi && A.multi.stop();
    B.multi && B.multi.stop();
    C.multi && C.multi.stop();
    await A.server.stop();
    await B.server.stop();
    await C.server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('MULTIPOOL-TAGS TEST FAILED:', err);
  process.exit(1);
});
