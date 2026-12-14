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
  setLiveState: (mode, platform) => ipcRenderer.send('director:live-state', mode, platform),
  onSelectPlatform: (listener) => {
    ipcRenderer.on('director:select-platform', (_event, key) => listener(key));
  },
  getAuth: (key) => ipcRenderer.invoke('director:auth-state', key),
  openLogin: (key) => ipcRenderer.invoke('director:login', key),
  switchAccount: (key) => ipcRenderer.invoke('director:switch', key),
  onAuth: (listener) => {
    ipcRenderer.on('director:auth', (_event, state) => listener(state));
  },
  getDouyinAuth: () => ipcRenderer.invoke('director:auth-state', 'douyin'),
  openDouyinLogin: () => ipcRenderer.invoke('director:login', 'douyin'),
  switchDouyinAccount: () => ipcRenderer.invoke('director:switch', 'douyin'),
  onDouyinAuth: (listener) => {
    ipcRenderer.on('director:auth', (_event, state) => { if (state.platform === 'douyin') listener(state); });
  },
});
