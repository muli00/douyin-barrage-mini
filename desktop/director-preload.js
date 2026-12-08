'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('douyinDesktop', {
  openDataDir: () => ipcRenderer.invoke('director:data'),
  startupError: () => ipcRenderer.invoke('director:status'),
  openLog: () => ipcRenderer.invoke('director:log'),
  openProduct: (url) => ipcRenderer.invoke('director:open-product', url),
  onProductExtracted: (listener) => {
    ipcRenderer.on('director:product-extracted', (_event, product) => listener(product));
  },
});
