'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('douyinDesktop', {
  onTheme: (listener) => {
    ipcRenderer.on('ui:theme', (_event, theme) => listener(theme));
    listener(window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  },
  toggleTheme: () => ipcRenderer.invoke('director:toggle-theme'),
  openDataDir: () => ipcRenderer.invoke('director:data'),
  startupError: () => ipcRenderer.invoke('director:status'),
  openLog: () => ipcRenderer.invoke('director:log'),
  openProduct: (url) => ipcRenderer.invoke('director:open-product', url),
  onProductExtracted: (listener) => {
    ipcRenderer.on('director:product-extracted', (_event, product) => listener(product));
  },
  getDouyinAuth: () => ipcRenderer.invoke('director:douyin-auth-state'),
  openDouyinLogin: () => ipcRenderer.invoke('director:douyin-login'),
  switchDouyinAccount: () => ipcRenderer.invoke('director:douyin-switch'),
  onDouyinAuth: (listener) => {
    ipcRenderer.on('director:douyin-auth', (_event, state) => listener(state));
  },
});
