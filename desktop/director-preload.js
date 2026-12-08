'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('douyinDesktop', {
  openDataDir: () => ipcRenderer.invoke('director:data'),
  startupError: () => ipcRenderer.invoke('director:status'),
  openLog: () => ipcRenderer.invoke('director:log'),
});
