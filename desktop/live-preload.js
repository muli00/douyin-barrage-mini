'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.executeInMainWorld({
  func: () => {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      configurable: true,
      get: () => undefined,
    });
  },
});

if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('douyinLiveIdle', {
    getState: () => ipcRenderer.invoke('live-idle:get'),
    openLogin: () => ipcRenderer.invoke('live-idle:login'),
    switchAccount: () => ipcRenderer.invoke('live-idle:switch'),
    openDirector: () => ipcRenderer.invoke('live-idle:director'),
    onState: (listener) => {
      ipcRenderer.on('live-idle:state', (_event, state) => listener(state));
    },
  });
}
