'use strict';

const { contextBridge } = require('electron');

contextBridge.executeInMainWorld({
  func: () => {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      configurable: true,
      get: () => undefined,
    });
  },
});
