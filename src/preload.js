'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  pickFolder: () => ipcRenderer.invoke('folder:pick'),
  pickCookiesFile: () => ipcRenderer.invoke('cookies:pick'),
  taskMenu: (url) => ipcRenderer.invoke('task:menu', url),
  openFolder: () => ipcRenderer.invoke('folder:open'),
  extract: (urls, limit, mode, force, opts) => ipcRenderer.invoke('extract', { urls, limit, mode, force, opts }),
  startDownload: (links, mode, limit, opts) => ipcRenderer.invoke('download:start', { links, mode, limit, opts }),
  stopDownload: (url) => ipcRenderer.invoke('download:stop', url),
  listDownloads: () => ipcRenderer.invoke('download:list'),
  cancelExtract: (url) => ipcRenderer.invoke('extract:cancel', url),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  updateEngine: () => ipcRenderer.invoke('engine:update'),
  checkUpdate: (manual) => ipcRenderer.invoke('update:check', manual),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  detectProxy: () => ipcRenderer.invoke('proxy:detect'),
  testYoutube: () => ipcRenderer.invoke('proxy:test-youtube'),
  powerAction: (action) => ipcRenderer.invoke('power:action', action),
  winMinimize: () => ipcRenderer.send('window:minimize'),
  winMaximize: () => ipcRenderer.send('window:maximize'),
  winClose: () => ipcRenderer.send('window:close'),
  on: (channel, fn) => {
    const allowed = ['status', 'log', 'download:destination', 'download:progress',
      'download:skipped', 'download:error-line', 'download:done',
      'update:available', 'update:progress', 'window:maximized', 'extract:progress', 'extract:enrich',
      'extract:row', 'extract:error', 'download:stage', 'task:delete', 'task:retry-source', 'task:redownload'];
    if (allowed.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
});
