'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('landrop', {
  getState: () => ipcRenderer.invoke('get-state'),
  updateSettings: (patch) => ipcRenderer.invoke('update-settings', patch),
  chooseDropFolder: () => ipcRenderer.invoke('choose-drop-folder'),
  openDropFolder: () => ipcRenderer.invoke('open-drop-folder'),
  choosePoolFolder: () => ipcRenderer.invoke('choose-pool-folder'),
  openPoolFolder: () => ipcRenderer.invoke('open-pool-folder'),
  poolSyncNow: () => ipcRenderer.invoke('pool-sync-now'),
  poolAddFiles: (filePaths) => ipcRenderer.invoke('pool-add-files', filePaths),
  poolDeleteFile: (relPath) => ipcRenderer.invoke('pool-delete-file', relPath),
  poolRevealFile: (relPath) => ipcRenderer.invoke('pool-reveal-file', relPath),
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
