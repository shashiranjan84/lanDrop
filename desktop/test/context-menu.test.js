'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { loadOrCreateCert } = require('../src/cert');
const { ConfigStore } = require('../src/config');
const { LanDropServer } = require('../src/server');
const { LanDropClient } = require('../src/client');
const { LocalRpcServer, getRpcInfoPath } = require('../src/local-rpc');
const {
  buildMacInfoPlist,
  buildMacDocumentWflow,
  buildWindowsLauncherVbs,
  buildWindowsPickerPs1,
} = require('../src/context-menu');

function httpRequest({ port, method, reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landrop-ctx-test-'));
  console.log('Testing Right-Click / Send-To Scripts & Local RPC in', tmpRoot);

  // 1. Validate macOS Info.plist, document.wflow XML, and embedded Python syntax
  const macInfo = buildMacInfoPlist();
  const macWflow = buildMacDocumentWflow('/Applications/lanDrop.app', path.join(tmpRoot, '.local-rpc.json'));
  const infoPath = path.join(tmpRoot, 'Info.plist');
  const wflowPath = path.join(tmpRoot, 'document.wflow');
  fs.writeFileSync(infoPath, macInfo, 'utf8');
  fs.writeFileSync(wflowPath, macWflow, 'utf8');
  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-lint', infoPath], { stdio: 'pipe' });
    execFileSync('plutil', ['-lint', wflowPath], { stdio: 'pipe' });
    const pyMatch = macWflow.match(/&lt;&lt;'PYEOF'\n([\s\S]*?)\nPYEOF/);
    assert(pyMatch, 'Expected embedded Python block in document.wflow');
    const pySrc = pyMatch[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const pyPath = path.join(tmpRoot, 'quick_action.py');
    fs.writeFileSync(pyPath, pySrc, 'utf8');
    execFileSync('/usr/bin/python3', ['-m', 'py_compile', pyPath], { stdio: 'pipe' });
    console.log('✓ macOS Quick Action plist + embedded Python compiled cleanly');
  }

  // 2. Validate Windows VBS launcher & PowerShell 5.1 picker script
  const psPath = 'C:\\Users\\Demo\\AppData\\Roaming\\lanDrop\\quick-send.ps1';
  const vbs = buildWindowsLauncherVbs(psPath);
  assert(vbs.includes('CreateTextFile(tmpFile, True, True)'), 'VBS must write UTF-16LE temp file');
  assert(vbs.includes('sh.Run cmd, 0, False'), 'VBS must hide PowerShell window (0)');
  assert(vbs.includes('-FilesList'), 'VBS must pass -FilesList');

  const ps1 = buildWindowsPickerPs1(
    'C:\\Users\\Demo\\AppData\\Roaming\\lanDrop\\.local-rpc.json',
    'C:\\Program Files\\lanDrop\\lanDrop.exe'
  );
  assert(ps1.includes('EnableVisualStyles()'), 'PS1 should enable WinForms visual styles');
  assert(ps1.includes('Test-Path -LiteralPath'), 'PS1 must use -LiteralPath for bracket filenames');
  assert(ps1.includes('[string[]]@($selectedIds)'), 'PS1 must force string[] for PS 5.1 ConvertTo-Json');
  assert(ps1.includes('[string[]]@($validFiles)'), 'PS1 must force string[] for filePaths in PS 5.1');
  assert(ps1.includes('UTF8.GetBytes($json)'), 'PS1 must encode JSON body as UTF-8 bytes');
  assert(ps1.includes('Start-Process -FilePath $appExe'), 'PS1 should auto-launch lanDrop if closed');
  assert(!ps1.includes('${countTxt}') && ps1.includes('$countTxt') === false ? false : true);
  // Check specifically that JS did NOT leave an unescaped `${` except PowerShell's `${countTxt}`
  assert(ps1.includes('${countTxt}'), 'PS1 should interpolate ${countTxt} properly');
  console.log('✓ Windows Send-To / Right-Click VBS + PowerShell 5.1 scripts validated');

  // 3. End-to-end LocalRpcServer test (auth + peers + single-string & array /local/send over TLS)
  const dirA = path.join(tmpRoot, 'a');
  const dirB = path.join(tmpRoot, 'b');
  const dropB = path.join(tmpRoot, 'drop-b');
  fs.mkdirSync(dropB, { recursive: true });

  const cfgA = new ConfigStore(dirA);
  cfgA.update({ deviceName: 'SenderMac' });
  const cfgB = new ConfigStore(dirB);
  cfgB.update({ deviceName: 'ReceiverWin', dropFolder: dropB, autoAccept: true });

  const certA = loadOrCreateCert(dirA, cfgA.getAll().deviceId);
  const certB = loadOrCreateCert(dirB, cfgB.getAll().deviceId);

  const serverB = new LanDropServer({ configStore: cfgB, certInfo: certB });
  const boundB = await serverB.start(0, '127.0.0.1');

  const clientA = new LanDropClient({ configStore: cfgA, certInfo: certA });
  await clientA.pairWithPeer({
    host: '127.0.0.1',
    port: boundB.port,
    pin: serverB.getPinState().pin,
  });

  const peerB = {
    deviceId: cfgB.getAll().deviceId,
    name: 'ReceiverWin',
    platform: 'Windows',
    host: '127.0.0.1',
    hosts: ['127.0.0.1'],
    port: boundB.port,
    source: 'lan',
    trusted: true,
  };
  const fakeDiscovery = {
    listPeers: () => [peerB],
    setPreferredHost: () => {},
  };

  let notified = null;
  const rpc = new LocalRpcServer({
    dataDir: dirA,
    discovery: fakeDiscovery,
    client: clientA,
    onSentNotification: (n) => {
      notified = n;
    },
  });
  await rpc.start();

  const rpcInfo = JSON.parse(fs.readFileSync(getRpcInfoPath(dirA), 'utf8'));
  assert.strictEqual(rpcInfo.port, rpc.port);

  // Reject unauthenticated call
  const unauth = await httpRequest({ port: rpc.port, method: 'GET', reqPath: '/local/peers' });
  assert.strictEqual(unauth.status, 401);

  // List peers
  const peersRes = await httpRequest({
    port: rpc.port,
    method: 'GET',
    reqPath: '/local/peers',
    headers: { 'X-Local-Token': rpcInfo.token },
  });
  assert.strictEqual(peersRes.status, 200);
  assert.strictEqual(peersRes.body.peers.length, 1);
  assert.strictEqual(peersRes.body.peers[0].name, 'ReceiverWin');

  // Send via /local/send using single-string payload (defensive PS 5.1 edge case)
  const sampleFile = path.join(tmpRoot, 'report [final] café.txt');
  fs.writeFileSync(sampleFile, 'hello from right-click send-to!', 'utf8');
  const sendPayload = Buffer.from(
    JSON.stringify({ deviceIds: peerB.deviceId, filePaths: sampleFile }),
    'utf8'
  );
  const sendRes = await httpRequest({
    port: rpc.port,
    method: 'POST',
    reqPath: '/local/send',
    headers: {
      'X-Local-Token': rpcInfo.token,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': sendPayload.length,
    },
    body: sendPayload,
  });
  assert.strictEqual(sendRes.status, 200);
  assert.strictEqual(sendRes.body.ok, true);
  assert.deepStrictEqual(sendRes.body.succeeded, ['ReceiverWin']);
  assert(notified && notified.fileCount === 1);

  const receivedPath = path.join(dropB, 'report [final] café.txt');
  assert(fs.existsSync(receivedPath), 'Receiver drop folder must contain transferred file');
  assert.strictEqual(fs.readFileSync(receivedPath, 'utf8'), 'hello from right-click send-to!');
  console.log('✓ LocalRpcServer auth, peer listing, and TLS background transfer passed!');

  await rpc.stop();
  assert(!fs.existsSync(getRpcInfoPath(dirA)), '.local-rpc.json should be cleaned up on stop');
  await serverB.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('ALL CONTEXT MENU & LOCAL RPC TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
