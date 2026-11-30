const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ecWidget', {
  hide: () => ipcRenderer.send('widget-hide'),
})
