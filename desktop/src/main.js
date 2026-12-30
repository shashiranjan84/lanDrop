'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, powerMonitor, shell, systemPreferences } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadOrCreateCert } = require('./cert');
const { ConfigStore } = require('./config');
const { DiscoveryManager, getLocalNetworkAddresses } = require('./discovery');
const { LanDropServer } = require('./server');
const { LanDropClient } = require('./client');
const { MultiPoolManager } = require('./multi-pool');
const { SecretVault, generateStrongPassword } = require('./secrets');
const { verifySystemUser } = require('./os-auth');
const { LocalRpcServer } = require('./local-rpc');
const {
  getContextMenuStatus,
  installContextMenu,
  uninstallContextMenu,
  consumeFinderQueue,
  extractSendPathsFromArgv,
} = require('./context-menu');

let mainWindow = null;
let configStore = null;
let certInfo = null;
let server = null;
let discovery = null;
let client = null;
let poolManager = null;
let secretVault = null;
let localRpc = null;
let queueWatcher = null;
let queuedFiles = []; // [{ path, name, size, isDir }]
let clipboardClearTimer = null;
let lastCopiedSecret = null;
let activePort = 53317;
let activeBindAddress = '0.0.0.0';

function sendToUI(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function enqueueFilesForSend(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  const existingSet = new Set(queuedFiles.map((f) => f.path));
  let added = false;
  for (const p of paths) {
    if (!p || existingSet.has(p) || !fs.existsSync(p)) continue;
    try {
      const st = fs.statSync(p);
      queuedFiles.push({
        path: p,
        name: path.basename(p),
        size: st.isFile() ? st.size : 0,
        isDir: st.isDirectory(),
      });
      existingSet.add(p);
      added = true;
    } catch {}
  }
  if (added) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    sendToUI('queued-files-updated', queuedFiles);
  }
}

function checkFinderQueue() {
  if (!configStore) return;
  const paths = consumeFinderQueue(configStore.dataDir);
  if (paths.length) enqueueFilesForSend(paths);
}

function startQueueWatcher() {
  if (!configStore) return;
  try {
    queueWatcher = fs.watch(configStore.dataDir, (_event, filename) => {
      if (filename === '.finder-queue') {
        setTimeout(checkFinderQueue, 80);
      }
    });
    queueWatcher.on('error', () => {});
  } catch {}
}

async function startServices() {
  configStore = new ConfigStore();
  const cfg = configStore.getAll();
  certInfo = loadOrCreateCert(configStore.dataDir, cfg.deviceId);
  server = new LanDropServer({ configStore, certInfo });
  client = new LanDropClient({ configStore, certInfo });

  try {
    const bound = await server.start(cfg.port, cfg.bindAddress || '0.0.0.0');
    activePort = bound.port;
    activeBindAddress = bound.host;
  } catch (err) {
    // Fallback to ephemeral port on all interfaces if default port is occupied (do not overwrite saved port)
    const bound = await server.start(0, '0.0.0.0');
    activePort = bound.port;
    activeBindAddress = bound.host;
  }

  discovery = new DiscoveryManager({
    configStore,
    fingerprint: certInfo.fingerprint,
  });

  poolManager = new MultiPoolManager({ configStore, discovery });
  secretVault = new SecretVault();
  server.poolManager = poolManager;
  server.secretVault = secretVault;

  discovery.on('peers-updated', (peers) => sendToUI('peers-updated', peers));
  discovery.on('addresses-updated', async (addresses) => {
    sendToUI('addresses-updated', addresses);
    // If the user's chosen Bind Interface just appeared (e.g. Tailscale reconnected) while we were on fallback, rebind cleanly!
    const wanted = configStore.getAll().bindAddress || '0.0.0.0';
    if (wanted !== '0.0.0.0' && activeBindAddress !== wanted && addresses.some((a) => a.address === wanted)) {
      try {
        const bound = await server.restart(activePort, wanted);
        activePort = bound.port;
        activeBindAddress = bound.host;
      } catch {}
    }
  });
  discovery.on('trusted-updated', (list) => sendToUI('trusted-updated', list));
  poolManager.on('pool-updated', (poolState) => sendToUI('pool-updated', poolState));
  secretVault.on('vault-updated', (list) => sendToUI('secrets-updated', list));
  server.on('secret-received', (meta) => sendToUI('secret-received', meta));
  server.on('pin-updated', (pinState) => sendToUI('pin-updated', pinState));
  server.on('trusted-updated', (list) => {
    discovery.refreshTrustFlags();
    sendToUI('trusted-updated', list);
  });
  server.on('transfer-incoming', (t) => sendToUI('transfer-incoming', t));
  server.on('transfer-updated', (t) => sendToUI('transfer-updated', t));
  server.on('transfer-progress', (p) => sendToUI('transfer-progress', p));
  server.on('transfer-completed', (t) => sendToUI('transfer-completed', t));
  server.on('peer-announced', (entries) => discovery.handleAnnouncedPeers(entries));

  discovery.start();
  poolManager.start();

  localRpc = new LocalRpcServer({
    dataDir: configStore.dataDir,
    discovery,
    client,
    onProgress: (p) => sendToUI('send-progress', p),
    onStatus: (s) => sendToUI('send-status', s),
    onSentNotification: ({ fileCount, succeeded, failed }) => {
      if (Notification.isSupported()) {
        const title = failed.length ? 'lanDrop — Transfer Issue' : 'lanDrop — Sent ✓';
        const body = failed.length
          ? `Sent to: ${succeeded.join(', ') || 'none'}. Failed: ${failed.join('; ')}`
          : `Sent ${fileCount} item${fileCount === 1 ? '' : 's'} to ${succeeded.join(', ')}`;
        new Notification({ title, body }).show();
      }
    },
  });
  await localRpc.start();

  startQueueWatcher();
  checkFinderQueue();
  enqueueFilesForSend(extractSendPathsFromArgv(process.argv));
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 840,
    minHeight: 620,
    title: 'lanDrop',
    backgroundColor: isMac ? '#00000000' : '#13161c',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 16, y: 16 },
          vibrancy: 'sidebar',
          visualEffectState: 'active',
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.on('focus', () => checkFinderQueue());
  mainWindow.webContents.on('did-finish-load', () => {
    checkFinderQueue();
    if (queuedFiles.length) {
      sendToUI('queued-files-updated', queuedFiles);
    }
  });
}

function registerIpc() {
  ipcMain.handle('get-state', () => {
    const cfg = configStore.getAll();
    return {
      config: cfg,
      platform: process.platform,
      port: activePort,
      bindAddress: activeBindAddress,
      fingerprint: certInfo.fingerprint,
      pinState: server.getPinState(),
      addresses: getLocalNetworkAddresses(),
      peers: discovery.listPeers(),
      trustedDevices: configStore.listTrustedDevices(),
      savedPeers: configStore.getSavedPeers(),
      pool: poolManager.getUiState(),
      secrets: secretVault.listMetadata(),
      contextMenu: getContextMenuStatus(),
      queuedFiles,
    };
  });

  ipcMain.handle('update-settings', async (_event, patch) => {
    const prevBind = configStore.getAll().bindAddress || '0.0.0.0';
    const updated = configStore.update(patch);
    if (patch.bindAddress !== undefined && patch.bindAddress !== prevBind) {
      const bound = await server.restart(activePort, updated.bindAddress || '0.0.0.0');
      activePort = bound.port;
      activeBindAddress = bound.host;
      discovery.broadcastPresence();
      await discovery.pollSavedPeers();
    } else {
      discovery.broadcastPresence();
      if (patch.deviceName !== undefined) {
        discovery.pollSavedPeers().catch(() => {});
      }
    }
    if (patch.poolSyncEnabled !== undefined || patch.poolFolder !== undefined || patch.poolExcludedPeers !== undefined) {
      poolManager.onConfigChanged('default');
    }
    if (patch.deviceTags !== undefined) {
      discovery.broadcastPresence();
      discovery.pollSavedPeers().catch(() => {});
      poolManager.discoverPeerPools().catch(() => {});
    }
    return {
      ...updated,
      activeBindAddress,
      activePort,
      addresses: getLocalNetworkAddresses(),
      peers: discovery.listPeers(),
      pool: poolManager.getUiState(),
    };
  });

  ipcMain.handle('choose-drop-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Drop Folder for Incoming Files',
      defaultPath: configStore.getAll().dropFolder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    const folder = res.filePaths[0];
    configStore.update({ dropFolder: folder });
    return folder;
  });

  ipcMain.handle('open-drop-folder', async () => {
    const folder = configStore.getAll().dropFolder;
    await shell.openPath(folder);
    return true;
  });

  ipcMain.handle('reveal-file', (_event, filePath) => {
    if (filePath) shell.showItemInFolder(filePath);
    return true;
  });

  ipcMain.handle('delete-file', async (_event, filePath) => {
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('No file path provided');
    }
    const resolvedTarget = path.resolve(filePath);
    const resolvedDrop = path.resolve(configStore.getAll().dropFolder);
    const rel = path.relative(resolvedDrop, resolvedTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Can only delete files inside the Drop Folder');
    }
    if (!fs.existsSync(resolvedTarget)) {
      return { deleted: true, alreadyGone: true };
    }
    try {
      await shell.trashItem(resolvedTarget);
    } catch {
      fs.unlinkSync(resolvedTarget);
    }
    return { deleted: true };
  });

  ipcMain.handle('regenerate-pin', () => server.regeneratePin());

  ipcMain.handle('add-peer', async (_event, { host, port, label }) => {
    const cleanHost = String(host || '').trim();
    const cleanPort = Number(port) || 53317;
    if (!cleanHost) throw new Error('Enter an IP address or Tailscale hostname');
    const peer = await discovery.probePeer(cleanHost, cleanPort);
    configStore.addSavedPeer(cleanHost, cleanPort, label || peer.name);
    return {
      peer,
      savedPeers: configStore.getSavedPeers(),
      peers: discovery.listPeers(),
    };
  });

  ipcMain.handle('remove-saved-peer', (_event, { host, port }) => {
    const saved = configStore.removeSavedPeer(host, port);
    return saved;
  });

  ipcMain.handle('pair-peer', async (_event, { peer, pin }) => {
    const latestPeer = discovery.listPeers().find((p) => p.deviceId === peer.deviceId) || peer;
    const trusted = await client.pairWithPeer({
      host: latestPeer.host,
      hosts: latestPeer.hosts,
      port: latestPeer.port,
      pin,
    });
    if (trusted.workingHost) {
      discovery.setPreferredHost(trusted.deviceId, trusted.workingHost);
    }
    discovery.refreshTrustFlags();
    const trustedDevices = configStore.listTrustedDevices();
    sendToUI('trusted-updated', trustedDevices);
    return { trusted, trustedDevices, peers: discovery.listPeers() };
  });

  ipcMain.handle('revoke-device', (_event, deviceId) => {
    configStore.removeTrustedDevice(deviceId);
    discovery.refreshTrustFlags();
    const trustedDevices = configStore.listTrustedDevices();
    sendToUI('trusted-updated', trustedDevices);
    return { trustedDevices, peers: discovery.listPeers() };
  });

  ipcMain.handle('pick-files-to-send', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Files to Send',
      properties: ['openFile', 'multiSelections'],
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('send-files', async (_event, { peer, filePaths }) => {
    const latestPeer = discovery.listPeers().find((p) => p.deviceId === peer.deviceId) || peer;
    const res = await client.sendFiles({
      peer: latestPeer,
      filePaths,
      onProgress: (p) => sendToUI('send-progress', p),
      onStatus: (s) => sendToUI('send-status', { ...s, peerName: latestPeer.name }),
    });
    if (res && res.workingHost) {
      discovery.setPreferredHost(latestPeer.deviceId, res.workingHost);
    }
    return res;
  });

  ipcMain.handle('respond-transfer', (_event, { transferId, accept }) => {
    return server.respondToTransfer(transferId, accept);
  });

  ipcMain.handle('set-device-tags', async (_event, tags) => {
    const updated = configStore.setDeviceTags(tags);
    discovery.broadcastPresence();
    discovery.pollSavedPeers().catch(() => {});
    poolManager.discoverPeerPools().catch(() => {});
    return { deviceTags: updated, config: configStore.getAll() };
  });

  ipcMain.handle('set-peer-local-tags', (_event, { deviceId, tags }) => {
    configStore.setPeerLocalTags(deviceId, tags);
    discovery.refreshTrustFlags();
    poolManager.onConfigChanged();
    return { peers: discovery.listPeers(), pool: poolManager.getUiState() };
  });

  ipcMain.handle('pick-folder', async (_event, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Folder for Sync Pool',
      defaultPath: defaultPath || configStore.getAll().poolFolder,
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  ipcMain.handle('choose-pool-folder', async (_event, poolId = 'default') => {
    const pcfg = configStore.getPool(poolId) || configStore.getPool('default');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: `Select Folder for "${pcfg ? pcfg.name : 'Pool'}"`,
      defaultPath: pcfg ? pcfg.folder : configStore.getAll().poolFolder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    const folder = res.filePaths[0];
    return poolManager.updatePool(poolId || 'default', { folder });
  });

  ipcMain.handle('open-pool-folder', async (_event, poolId = 'default') => {
    const pcfg = configStore.getPool(poolId) || configStore.getPool('default');
    if (!pcfg || !pcfg.folder) return false;
    fs.mkdirSync(pcfg.folder, { recursive: true });
    await shell.openPath(pcfg.folder);
    return true;
  });

  ipcMain.handle('pool-create', (_event, payload) => {
    return poolManager.createPool(payload || {});
  });

  ipcMain.handle('pool-update', (_event, { poolId, patch }) => {
    return poolManager.updatePool(poolId || 'default', patch || {});
  });

  ipcMain.handle('pool-delete', (_event, poolId) => {
    return poolManager.deletePool(poolId);
  });

  ipcMain.handle('pool-join', async (_event, discovered) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: `Choose Local Folder to Join "${discovered.name || discovered.id}"`,
      defaultPath: configStore.getAll().poolFolder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return poolManager.joinDiscoveredPool({
      id: discovered.id,
      name: discovered.name,
      folder: res.filePaths[0],
      syncMode: discovered.syncMode || (discovered.tags && discovered.tags.length ? 'tags' : 'all'),
      tags: discovered.tags || [],
    });
  });

  ipcMain.handle('pool-discover', async () => {
    await poolManager.discoverPeerPools();
    return poolManager.getUiState();
  });

  ipcMain.handle('pool-sync-now', async (_event, poolId = 'default') => {
    await poolManager.syncPool(poolId || 'default', { notifyPeers: true });
    await poolManager.discoverPeerPools().catch(() => {});
    return poolManager.getUiState();
  });

  ipcMain.handle('pool-add-files', async (_event, arg) => {
    const isObj = arg && !Array.isArray(arg) && typeof arg === 'object';
    const poolId = isObj ? (arg.poolId || 'default') : 'default';
    let paths = isObj ? arg.filePaths : arg;
    if (!Array.isArray(paths) || !paths.length) {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Add Files to Sync Pool',
        properties: ['openFile', 'multiSelections'],
      });
      if (res.canceled || !res.filePaths.length) return poolManager.getUiState();
      paths = res.filePaths;
    }
    const mgr = poolManager.getPoolManager(poolId);
    if (mgr) await mgr.addLocalFilesToPool(paths);
    return poolManager.getUiState();
  });

  ipcMain.handle('pool-delete-file', async (_event, arg) => {
    const isObj = arg && typeof arg === 'object';
    const poolId = isObj ? (arg.poolId || 'default') : 'default';
    const relPath = isObj ? arg.relPath : arg;
    const mgr = poolManager.getPoolManager(poolId);
    if (mgr) {
      await mgr.permanentDeleteLocalFile(relPath);
      if (mgr._getPoolConfig().enabled) {
        await mgr.syncNow({ notifyPeers: true });
      }
    }
    return poolManager.getUiState();
  });

  ipcMain.handle('pool-reveal-file', (_event, arg) => {
    const isObj = arg && typeof arg === 'object';
    const poolId = isObj ? (arg.poolId || 'default') : 'default';
    const relPath = isObj ? arg.relPath : arg;
    const mgr = poolManager.getPoolManager(poolId);
    const info = mgr ? mgr.getFileStreamInfo(relPath) : null;
    if (info && info.fullPath) shell.showItemInFolder(info.fullPath);
    return true;
  });

  ipcMain.handle('generate-password', (_event, length) => {
    return generateStrongPassword(Number(length) || 20);
  });

  ipcMain.handle('send-secret', async (_event, { peer, label, username, password, note, ttlSeconds, burnAfterRead }) => {
    const latestPeer = discovery.listPeers().find((p) => p.deviceId === peer.deviceId) || peer;
    const res = await client.sendSecret({
      peer: latestPeer,
      label,
      username,
      password,
      note,
      ttlSeconds,
      burnAfterRead,
    });
    if (res && res.workingHost) {
      discovery.setPreferredHost(latestPeer.deviceId, res.workingHost);
    }
    return res;
  });

  ipcMain.handle('unlock-secret', async (_event, { secretId, action }) => {
    const reason = action === 'copy' ? 'copy a shared password to clipboard' : 'reveal a shared password';
    const auth = await verifySystemUser(reason, systemPreferences);
    if (!auth.ok) {
      throw new Error(auth.error || 'System authentication failed');
    }

    if (action === 'copy') {
      const unlocked = secretVault.unlock(secretId, { consumeIfBurn: true });
      clipboard.writeText(unlocked.password);
      lastCopiedSecret = unlocked.password;
      if (clipboardClearTimer) clearTimeout(clipboardClearTimer);
      clipboardClearTimer = setTimeout(() => {
        try {
          if (lastCopiedSecret && clipboard.readText() === lastCopiedSecret) {
            clipboard.clear();
          }
        } catch {}
        lastCopiedSecret = null;
        sendToUI('clipboard-cleared', { secretId });
      }, 30_000);
      return {
        copied: true,
        burned: unlocked.burned,
        clearInSeconds: 30,
        secrets: secretVault.listMetadata(),
      };
    }

    // Reveal action: return decrypted fields; if burnAfterRead, burn after 15s (or when user hides)
    const unlocked = secretVault.unlock(secretId, { consumeIfBurn: false });
    if (unlocked.burnAfterRead) {
      setTimeout(() => {
        secretVault.burn(secretId, 'burned-after-view');
      }, 15_000);
    }
    return {
      secretId: unlocked.secretId,
      username: unlocked.username,
      password: unlocked.password,
      note: unlocked.note,
      burnAfterRead: unlocked.burnAfterRead,
      autoHideSeconds: 15,
    };
  });

  ipcMain.handle('burn-secret', (_event, secretId) => {
    secretVault.burn(secretId, 'manual');
    return secretVault.listMetadata();
  });

  ipcMain.handle('install-context-menu', () => {
    return installContextMenu({ execPath: process.execPath, dataDir: configStore.dataDir });
  });

  ipcMain.handle('uninstall-context-menu', () => {
    return uninstallContextMenu(configStore.dataDir);
  });

  ipcMain.handle('clear-queued-files', () => {
    queuedFiles = [];
    sendToUI('queued-files-updated', queuedFiles);
    return queuedFiles;
  });

  ipcMain.handle('refresh-discovery', async () => {
    discovery.broadcastPresence();
    await discovery.pollSavedPeers();
    return {
      addresses: getLocalNetworkAddresses(),
      peers: discovery.listPeers(),
    };
  });
}

let servicesCleanedUp = false;
async function cleanupServices() {
  if (servicesCleanedUp) return;
  servicesCleanedUp = true;
  if (localRpc) await localRpc.stop();
  if (queueWatcher) {
    try { queueWatcher.close(); } catch {}
    queueWatcher = null;
  }
  if (clipboardClearTimer) clearTimeout(clipboardClearTimer);
  try {
    if (lastCopiedSecret && clipboard.readText() === lastCopiedSecret) {
      clipboard.clear();
    }
  } catch {}
  if (secretVault) secretVault.burnAll();
  if (poolManager) poolManager.stop();
  if (discovery) discovery.stop();
  if (server) await server.stop();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Handle macOS "Open With -> lanDrop" or Dock drag-and-drop
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (filePath) enqueueFilesForSend([filePath]);
  });

  app.on('second-instance', (_event, argv) => {
    const incoming = extractSendPathsFromArgv(argv);
    if (incoming.length) enqueueFilesForSend(incoming);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    await startServices();
    registerIpc();
    createWindow();

    // After waking from sleep, verify server listener & refresh discovery automatically
    powerMonitor.on('resume', async () => {
      try {
        const cfg = configStore.getAll();
        const bound = await server.restart(activePort, cfg.bindAddress || '0.0.0.0');
        activePort = bound.port;
        activeBindAddress = bound.host;
      } catch {}
      if (discovery) {
        discovery.broadcastPresence();
        discovery.pollSavedPeers();
      }
    });

    app.on('activate', () => {
      checkFinderQueue();
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', async () => {
    await cleanupServices();
  });
}

app.on('window-all-closed', async () => {
  // On macOS, closing the window keeps lanDrop alive in the Dock so it continues
  // receiving files, syncing Pool Folder, and handling Finder Right-Click sends!
  // Only shut down services on Windows/Linux (or on macOS when actually quitting via before-quit).
  if (process.platform !== 'darwin') {
    await cleanupServices();
    app.quit();
  }
});
