// The only bridge between the page and the Mac: listening history in, live plays
// out, and what's playing right now out to my site.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('afterglow', {
  historySummary: (force) => ipcRenderer.invoke('history:summary', !!force),
  appendLive: (rows) => ipcRenderer.invoke('history:live', rows),
  // a new export landed in the folder and the summary's been rebuilt
  onHistoryChanged: (fn) => void ipcRenderer.on('history:changed', () => fn()),
  // what this app is playing, for tylercollo.com (main adds the secret and posts it)
  nowPlaying: (state) => ipcRenderer.send('listening:state', state),
})
