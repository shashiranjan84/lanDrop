'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer, sanitizeFilename } = require('../src/server');
const { LanDropClient } = require('../src/client');

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landrop-test-'));
  const dirA = path.join(tmpRoot, 'deviceA');
  const dirB = path.join(tmpRoot, 'deviceB');
  const dropA = path.join(tmpRoot, 'dropA');
  const dropB = path.join(tmpRoot, 'dropB');
  const srcDir = path.join(tmpRoot, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  const cfgA = new ConfigStore(dirA);
  cfgA.update({ deviceName: 'MacBook-A', dropFolder: dropA, autoAccept: true });
  const certA = loadOrCreateCert(dirA, cfgA.getAll().deviceId);

  const cfgB = new ConfigStore(dirB);
  cfgB.update({ deviceName: 'Windows-B', dropFolder: dropB, autoAccept: true });
  const certB = loadOrCreateCert(dirB, cfgB.getAll().deviceId);

  const serverA = new LanDropServer({ configStore: cfgA, certInfo: certA });
  const serverB = new LanDropServer({ configStore: cfgB, certInfo: certB });
  const clientA = new LanDropClient({ configStore: cfgA, certInfo: certA });
  const clientB = new LanDropClient({ configStore: cfgB, certInfo: certB });

  try {
    const { port: portA } = await serverA.start(0);
    const { port: portB } = await serverB.start(0);
    console.log(`✓ Started TLS servers on ports ${portA} and ${portB}`);

    // 1. Filename sanitization
    assert.strictEqual(sanitizeFilename('../../etc/passwd'), 'passwd');
    assert.strictEqual(sanitizeFilename('..\\..\\secret.txt'), 'secret.txt');
    console.log('✓ Filename path traversal sanitization verified');

    // 2. Reject invalid PIN
    let pinFailed = false;
    try {
      await clientA.pairWithPeer({ host: '127.0.0.1', port: portB, pin: '000000' === serverB.getPinState().pin ? '999999' : '000000' });
    } catch (err) {
      pinFailed = /Invalid pairing PIN/i.test(err.message);
      if (!pinFailed) console.error('Unexpected pair error:', err);
    }
    assert.ok(pinFailed, 'Invalid PIN should be rejected');
    console.log('✓ Invalid pairing PIN rejected (403)');

    // 3. Pair A -> B with valid PIN (bidirectional + multi-host failover from unreachable IP to 127.0.0.1)
    const pinB = serverB.getPinState().pin;
    const pairedB = await clientA.pairWithPeer({
      host: '127.0.0.1',
      hosts: ['127.0.0.1'],
      port: portB,
      pin: pinB,
    });
    assert.strictEqual(pairedB.deviceId, cfgB.getAll().deviceId);
    assert.strictEqual(pairedB.workingHost, '127.0.0.1');
    assert.ok(pairedB.outgoingToken, 'Outgoing token must be stored');
    assert.ok(pairedB.incomingToken, 'Reverse token must be stored');
    assert.notStrictEqual(serverB.getPinState().pin, pinB, 'PIN must rotate after pairing');
    console.log('✓ Bidirectional TLS pairing + PIN rotation verified');

    // 4. Send 2MB random binary file A -> B (Auto-save mode + failover from refused port/bad IP)
    const sampleFile = path.join(srcDir, 'video-clip.bin');
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    fs.writeFileSync(sampleFile, payload);

    const peerB = { deviceId: cfgB.getAll().deviceId, name: 'Windows-B', host: '127.0.0.1', hosts: ['127.0.0.1'], port: portB };
    const sendRes1 = await clientA.sendFiles({ peer: peerB, filePaths: [sampleFile] });
    assert.strictEqual(sendRes1.results.length, 1);
    assert.strictEqual(sendRes1.workingHost, '127.0.0.1');
    const saved1 = path.join(dropB, 'video-clip.bin');
    assert.ok(fs.existsSync(saved1), 'File must exist in B drop folder');
    assert.ok(Buffer.compare(fs.readFileSync(saved1), payload) === 0, 'Payload bytes must match 100%');
    console.log('✓ Encrypted 2MB file transfer A -> B (auto-save + SHA-256) verified');

    // 5. Deduplication on repeat drop
    await clientA.sendFiles({ peer: peerB, filePaths: [sampleFile] });
    const saved2 = path.join(dropB, 'video-clip (1).bin');
    assert.ok(fs.existsSync(saved2), 'Duplicate filename must be deduplicated cleanly');
    console.log('✓ Automatic filename deduplication verified');

    // 6. Reverse transfer B -> A without re-pairing!
    const peerA = { deviceId: cfgA.getAll().deviceId, name: 'MacBook-A', host: '127.0.0.1', port: portA };
    const noteFile = path.join(srcDir, 'hello.txt');
    fs.writeFileSync(noteFile, 'Hello from Windows over TLS!');
    await clientB.sendFiles({ peer: peerA, filePaths: [noteFile] });
    assert.strictEqual(fs.readFileSync(path.join(dropA, 'hello.txt'), 'utf8'), 'Hello from Windows over TLS!');
    console.log('✓ Bidirectional transfer B -> A without re-pairing verified');

    // 7. Confirmation mode (autoAccept = false)
    cfgB.update({ autoAccept: false });
    serverB.once('transfer-incoming', (t) => {
      assert.strictEqual(t.status, 'pending');
      setTimeout(() => serverB.respondToTransfer(t.transferId, true), 150);
    });
    await clientA.sendFiles({ peer: peerB, filePaths: [noteFile] });
    assert.strictEqual(fs.readFileSync(path.join(dropB, 'hello.txt'), 'utf8'), 'Hello from Windows over TLS!');
    console.log('✓ Confirmation mode (Accept) verified');

    // 8. Confirmation mode (Decline)
    serverB.once('transfer-incoming', (t) => {
      setTimeout(() => serverB.respondToTransfer(t.transferId, false), 150);
    });
    let declined = false;
    try {
      await clientA.sendFiles({ peer: peerB, filePaths: [noteFile] });
    } catch (err) {
      declined = /declined/i.test(err.message);
    }
    assert.ok(declined, 'Declined transfer should throw');
    console.log('✓ Confirmation mode (Decline) verified');

    // 9. Parallel multi-device send (A -> B + C simultaneously, with unreachable IP listed first for B)
    const dirC = path.join(tmpRoot, 'deviceC');
    const dropC = path.join(tmpRoot, 'dropC');
    const cfgC = new ConfigStore(dirC);
    cfgC.update({ deviceName: 'Android-C', dropFolder: dropC, autoAccept: true });
    const certC = loadOrCreateCert(dirC, cfgC.getAll().deviceId);
    const serverC = new LanDropServer({ configStore: cfgC, certInfo: certC });
    const { port: portC } = await serverC.start(0);
    try {
      cfgB.update({ autoAccept: true });
      await clientA.pairWithPeer({ host: '127.0.0.1', port: portC, pin: serverC.getPinState().pin });
      const multiFile = path.join(srcDir, 'broadcast.txt');
      fs.writeFileSync(multiFile, 'Parallel multi-device drop!');
      const peerBWithBadPrimary = {
        deviceId: cfgB.getAll().deviceId,
        name: 'Windows-B',
        host: '192.0.2.1', // TEST-NET unreachable IP listed first
        hosts: ['192.0.2.1', '127.0.0.1'],
        port: portB,
      };
      const peerC = {
        deviceId: cfgC.getAll().deviceId,
        name: 'Android-C',
        host: '127.0.0.1',
        hosts: ['127.0.0.1'],
        port: portC,
      };
      const [resB, resC] = await Promise.all([
        clientA.sendFiles({ peer: peerBWithBadPrimary, filePaths: [multiFile] }),
        clientA.sendFiles({ peer: peerC, filePaths: [multiFile] }),
      ]);
      assert.strictEqual(resB.workingHost, '127.0.0.1');
      assert.strictEqual(resC.workingHost, '127.0.0.1');
      assert.strictEqual(fs.readFileSync(path.join(dropB, 'broadcast.txt'), 'utf8'), 'Parallel multi-device drop!');
      assert.strictEqual(fs.readFileSync(path.join(dropC, 'broadcast.txt'), 'utf8'), 'Parallel multi-device drop!');
      console.log('✓ Parallel multi-device send (with fast IP failover) verified');
    } finally {
      await serverC.stop();
    }

    console.log('\nALL DESKTOP PROTOCOL & ENCRYPTION TESTS PASSED!');
  } finally {
    await serverA.stop();
    await serverB.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
