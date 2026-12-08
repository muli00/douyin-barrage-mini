'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopNavigation', {
  getState: () => ipcRenderer.invoke('navigation:get'),
  act: (action) => ipcRenderer.invoke('navigation:act', action),
  setSplitRatio: (ratio) => ipcRenderer.send('navigation:split-ratio', ratio),
  onState: (listener) => {
    ipcRenderer.on('navigation:state', (_event, state) => listener(state));
  },
});
