'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopNavigation', {
  onTheme: (listener) => {
    ipcRenderer.on('ui:theme', (_event, theme) => listener(theme));
    listener(window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  },
  getState: () => ipcRenderer.invoke('navigation:get'),
  act: (action) => ipcRenderer.invoke('navigation:act', action),
  setSplitRatio: (ratio) => ipcRenderer.send('navigation:split-ratio', ratio),
  onState: (listener) => {
    ipcRenderer.on('navigation:state', (_event, state) => listener(state));
  },
});
