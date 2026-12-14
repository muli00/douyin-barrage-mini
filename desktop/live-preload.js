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
    onTheme: (listener) => {
      ipcRenderer.on('ui:theme', (_event, theme) => listener(theme));
      listener(window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    },
    getState: () => ipcRenderer.invoke('live-idle:get'),
    openLogin: () => ipcRenderer.invoke('live-idle:login'),
    switchAccount: () => ipcRenderer.invoke('live-idle:switch'),
    openDirector: () => ipcRenderer.invoke('live-idle:director'),
    onState: (listener) => {
      ipcRenderer.on('live-idle:state', (_event, state) => listener(state));
    },
  });
}
