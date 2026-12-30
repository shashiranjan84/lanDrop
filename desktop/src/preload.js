'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('landrop', {
  getState: () => ipcRenderer.invoke('get-state'),
  updateSettings: (patch) => ipcRenderer.invoke('update-settings', patch),
  setDeviceTags: (tags) => ipcRenderer.invoke('set-device-tags', tags),
  setPeerLocalTags: (deviceId, tags) => ipcRenderer.invoke('set-peer-local-tags', { deviceId, tags }),
  pickFolder: (defaultPath) => ipcRenderer.invoke('pick-folder', defaultPath),
  chooseDropFolder: () => ipcRenderer.invoke('choose-drop-folder'),
  openDropFolder: () => ipcRenderer.invoke('open-drop-folder'),
  choosePoolFolder: (poolId = 'default') => ipcRenderer.invoke('choose-pool-folder', poolId),
  openPoolFolder: (poolId = 'default') => ipcRenderer.invoke('open-pool-folder', poolId),
  poolCreate: (payload) => ipcRenderer.invoke('pool-create', payload),
  poolUpdate: (poolId, patch) => ipcRenderer.invoke('pool-update', { poolId, patch }),
  poolDelete: (poolId) => ipcRenderer.invoke('pool-delete', poolId),
  poolJoin: (discovered) => ipcRenderer.invoke('pool-join', discovered),
  poolDiscover: () => ipcRenderer.invoke('pool-discover'),
  poolSyncNow: (poolId = 'default') => ipcRenderer.invoke('pool-sync-now', poolId),
  poolAddFiles: (filePaths, poolId = 'default') => ipcRenderer.invoke('pool-add-files', { poolId, filePaths }),
  poolDeleteFile: (relPath, poolId = 'default') => ipcRenderer.invoke('pool-delete-file', { poolId, relPath }),
  poolRevealFile: (relPath, poolId = 'default') => ipcRenderer.invoke('pool-reveal-file', { poolId, relPath }),
  generatePassword: (length) => ipcRenderer.invoke('generate-password', length),
  sendSecret: (payload) => ipcRenderer.invoke('send-secret', payload),
  unlockSecret: (secretId, action) => ipcRenderer.invoke('unlock-secret', { secretId, action }),
  burnSecret: (secretId) => ipcRenderer.invoke('burn-secret', secretId),
  installContextMenu: () => ipcRenderer.invoke('install-context-menu'),
  uninstallContextMenu: () => ipcRenderer.invoke('uninstall-context-menu'),
  clearQueuedFiles: () => ipcRenderer.invoke('clear-queued-files'),
  revealFile: (filePath) => ipcRenderer.invoke('reveal-file', filePath),
  deleteFile: (filePath) => ipcRenderer.invoke('delete-file', filePath),
  regeneratePin: () => ipcRenderer.invoke('regenerate-pin'),
  addPeer: (host, port, label) => ipcRenderer.invoke('add-peer', { host, port, label }),
  removeSavedPeer: (host, port) => ipcRenderer.invoke('remove-saved-peer', { host, port }),
  pairPeer: (peer, pin) => ipcRenderer.invoke('pair-peer', { peer, pin }),
  revokeDevice: (deviceId) => ipcRenderer.invoke('revoke-device', deviceId),
  pickFilesToSend: () => ipcRenderer.invoke('pick-files-to-send'),
  sendFiles: (peer, filePaths) => ipcRenderer.invoke('send-files', { peer, filePaths }),
  respondTransfer: (transferId, accept) => ipcRenderer.invoke('respond-transfer', { transferId, accept }),
  refreshDiscovery: () => ipcRenderer.invoke('refresh-discovery'),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file.path || '';
    }
  },
  onEvent: (channel, callback) => {
    const allowed = [
      'peers-updated',
      'addresses-updated',
      'pool-updated',
      'secrets-updated',
      'secret-received',
      'clipboard-cleared',
      'queued-files-updated',
      'pin-updated',
      'trusted-updated',
      'transfer-incoming',
      'transfer-updated',
      'transfer-progress',
      'transfer-completed',
      'send-progress',
      'send-status',
    ];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
