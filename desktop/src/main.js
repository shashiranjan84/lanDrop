'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadOrCreateCert } = require('./cert');
const { ConfigStore } = require('./config');
const { DiscoveryManager, getLocalNetworkAddresses } = require('./discovery');
const { LanDropServer } = require('./server');
const { LanDropClient } = require('./client');
const { PoolSyncManager } = require('./pool');

let mainWindow = null;
let configStore = null;
let certInfo = null;
let server = null;
let discovery = null;
let client = null;
let poolManager = null;
let activePort = 53317;
let activeBindAddress = '0.0.0.0';

function sendToUI(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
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

  poolManager = new PoolSyncManager({ configStore, discovery });
  server.poolManager = poolManager;

  discovery.on('peers-updated', (peers) => sendToUI('peers-updated', peers));
  discovery.on('addresses-updated', (addresses) => sendToUI('addresses-updated', addresses));
  discovery.on('trusted-updated', (list) => sendToUI('trusted-updated', list));
  poolManager.on('pool-updated', (poolState) => sendToUI('pool-updated', poolState));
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
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 820,
    minHeight: 620,
    title: 'lanDrop — Encrypted Local & VPN File Transfer',
    backgroundColor: '#0b0f17',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function registerIpc() {
  ipcMain.handle('get-state', () => {
    const cfg = configStore.getAll();
    return {
      config: cfg,
      port: activePort,
      bindAddress: activeBindAddress,
      fingerprint: certInfo.fingerprint,
      pinState: server.getPinState(),
      addresses: getLocalNetworkAddresses(),
      peers: discovery.listPeers(),
      trustedDevices: configStore.listTrustedDevices(),
      savedPeers: configStore.getSavedPeers(),
      pool: poolManager.getUiState(),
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
    }
    if (patch.poolSyncEnabled !== undefined || patch.poolFolder !== undefined || patch.poolExcludedPeers !== undefined) {
      poolManager.onConfigChanged();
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

  ipcMain.handle('choose-pool-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Pool Folder for Multi-Device Sync',
      defaultPath: configStore.getAll().poolFolder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    const folder = res.filePaths[0];
    configStore.update({ poolFolder: folder });
    poolManager.onConfigChanged();
    return poolManager.getUiState();
  });

  ipcMain.handle('open-pool-folder', async () => {
    const folder = configStore.getAll().poolFolder;
    fs.mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
    return true;
  });

  ipcMain.handle('pool-sync-now', async () => {
    return await poolManager.syncNow({ notifyPeers: true });
  });

  ipcMain.handle('pool-add-files', async (_event, filePaths) => {
    let paths = filePaths;
    if (!Array.isArray(paths) || !paths.length) {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Add Files to Pool Folder',
        properties: ['openFile', 'multiSelections'],
      });
      if (res.canceled || !res.filePaths.length) return poolManager.getUiState();
      paths = res.filePaths;
    }
    return await poolManager.addLocalFilesToPool(paths);
  });

  ipcMain.handle('pool-delete-file', async (_event, relPath) => {
    await poolManager.permanentDeleteLocalFile(relPath);
    if (configStore.getAll().poolSyncEnabled) {
      await poolManager.syncNow({ notifyPeers: true });
    }
    return poolManager.getUiState();
  });

  ipcMain.handle('pool-reveal-file', (_event, relPath) => {
    const info = poolManager.getFileStreamInfo(relPath);
    if (info && info.fullPath) shell.showItemInFolder(info.fullPath);
    return true;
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

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    await startServices();
    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', async () => {
  if (poolManager) poolManager.stop();
  if (discovery) discovery.stop();
  if (server) await server.stop();
  if (process.platform !== 'darwin') app.quit();
});
