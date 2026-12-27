'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('audioCast', {
  onState: (handler) => ipcRenderer.on('state', (_event, state) => handler(state)),
  call: async (name, ...args) => {
    const { value, error } = await ipcRenderer.invoke('action', name, ...args);
    if (error) throw new Error(error);
    return value;
  },
});
