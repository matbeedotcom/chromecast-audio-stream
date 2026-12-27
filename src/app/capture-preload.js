'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  onConfigure: (handler) => ipcRenderer.on('configure', (_event, config) => handler(config)),
  ready: () => ipcRenderer.send('capture-ready'),
  allowMute: (allowed) => ipcRenderer.invoke('allow-mute', allowed),
  block: (pcm, mic) => ipcRenderer.send('block', pcm, mic),
  state: (state) => ipcRenderer.send('capture-state', state),
});
