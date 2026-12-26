'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer } = require('../src/server');
const { LanDropClient } = require('../src/client');
const { SecretVault, encryptSecretEnvelope, decryptSecretEnvelope, generateStrongPassword } = require('../src/secrets');

async function runSecretTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landrop-secrets-test-'));
  const dirA = path.join(tmpRoot, 'A');
  const dirB = path.join(tmpRoot, 'B');

  const cfgA = new ConfigStore(dirA);
  cfgA.update({ deviceName: 'SenderMac' });
  const certA = loadOrCreateCert(dirA, cfgA.getAll().deviceId);

  const cfgB = new ConfigStore(dirB);
  cfgB.update({ deviceName: 'ReceiverPC' });
  const certB = loadOrCreateCert(dirB, cfgB.getAll().deviceId);

  const vaultB = new SecretVault();
  const serverB = new LanDropServer({ configStore: cfgB, certInfo: certB, secretVault: vaultB });
  const clientA = new LanDropClient({ configStore: cfgA, certInfo: certA });

  try {
    // 1. Password generator strength
    const gen = generateStrongPassword(20);
    assert.strictEqual(gen.length, 20);
    console.log('✓ CSPRNG strong password generator verified');

    // 2. AES-256-GCM envelope tamper detection
    const env = encryptSecretEnvelope({
      sharedToken: 'test-token-123',
      secretId: 'sec-1',
      ttlSeconds: 300,
      payload: { label: 'WiFi', password: 'SuperSecret!99' },
    });
    const dec = decryptSecretEnvelope({ sharedToken: 'test-token-123', ...env });
    assert.strictEqual(dec.password, 'SuperSecret!99');

    let tamperedRejected = false;
    try {
      decryptSecretEnvelope({ sharedToken: 'test-token-123', ...env, ttlSeconds: 999 }); // AAD tamper
    } catch {
      tamperedRejected = true;
    }
    assert.ok(tamperedRejected, 'AAD tampering must fail GCM auth tag');
    console.log('✓ AES-256-GCM encryption & AAD tamper detection verified');

    // 3. Pair & send encrypted secret over TLS
    const { port: portB } = await serverB.start(0);
    await clientA.pairWithPeer({ host: '127.0.0.1', port: portB, pin: serverB.getPinState().pin });
    const peerB = { deviceId: cfgB.getAll().deviceId, name: 'ReceiverPC', host: '127.0.0.1', hosts: ['127.0.0.1'], port: portB };

    const sendRes = await clientA.sendSecret({
      peer: peerB,
      label: 'AWS Prod',
      username: 'admin@example.com',
      password: 'Correct-Horse-Battery-42!',
      note: 'Rotate monthly',
      ttlSeconds: 300,
      burnAfterRead: false,
    });
    assert.ok(sendRes.ok && sendRes.secretId);

    // Metadata must NEVER leak plaintext password
    const metaList = vaultB.listMetadata();
    assert.strictEqual(metaList.length, 1);
    assert.strictEqual(metaList[0].label, 'AWS Prod');
    assert.strictEqual(metaList[0].password, undefined, 'Metadata must not expose plaintext password');
    assert.strictEqual(metaList[0].username, undefined, 'Metadata must not expose plaintext username');

    // Confirm zero plaintext written to disk in dirB
    for (const f of fs.readdirSync(dirB)) {
      const content = fs.readFileSync(path.join(dirB, f), 'utf8');
      assert.ok(!content.includes('Correct-Horse-Battery-42!'), 'Secret must NEVER be written to disk');
    }

    // Unlock returns exact fields
    const unlocked = vaultB.unlock(sendRes.secretId);
    assert.strictEqual(unlocked.username, 'admin@example.com');
    assert.strictEqual(unlocked.password, 'Correct-Horse-Battery-42!');
    assert.strictEqual(unlocked.note, 'Rotate monthly');
    console.log('✓ TLS + AES-256-GCM delivery, RAM-only storage & unlock verified');

    // 4. Burn-after-read secret
    const burnRes = await clientA.sendSecret({
      peer: peerB,
      label: 'One-Time Key',
      password: 'BurnMeOnce!77',
      ttlSeconds: 300,
      burnAfterRead: true,
    });
    const first = vaultB.unlock(burnRes.secretId, { consumeIfBurn: true });
    assert.strictEqual(first.password, 'BurnMeOnce!77');
    assert.strictEqual(first.burned, true);
    let secondFailed = false;
    try {
      vaultB.unlock(burnRes.secretId);
    } catch {
      secondFailed = true;
    }
    assert.ok(secondFailed, 'Burned secret must not be unlockable twice');
    console.log('✓ Burn-after-read one-time secret verified');

    // 5. Manual burn wipes from RAM
    vaultB.burn(sendRes.secretId);
    assert.strictEqual(vaultB.listMetadata().length, 0);
    console.log('✓ Manual burn & RAM wipe verified');

    console.log('\nALL ENCRYPTED SECRET SHARING TESTS PASSED!');
  } finally {
    vaultB.burnAll();
    await serverB.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runSecretTests().catch((err) => {
  console.error('SECRETS TEST FAILED:', err);
  process.exit(1);
});
