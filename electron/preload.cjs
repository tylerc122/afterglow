// The only bridge between the page and the Mac: listening history in, live plays
// out, "Your week" picks in, and what's playing right now out to my site.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('afterglow', {
  historySummary: (force) => ipcRenderer.invoke('history:summary', !!force),
  appendLive: (rows) => ipcRenderer.invoke('history:live', rows),
  // a new export landed in the folder and the summary's been rebuilt
  onHistoryChanged: (fn) => void ipcRenderer.on('history:changed', () => fn()),
  // "Your week": new artists from my history and the open music graph, with progress while it builds
  weeklyCandidates: (opts) => ipcRenderer.invoke('weekly:candidates', opts),
  weeklySeed: () => ipcRenderer.invoke('weekly:seed'),
  weeklyCheck: (tracks) => ipcRenderer.invoke('weekly:check', tracks),
  onWeeklyProgress: (fn) => void ipcRenderer.on('weekly:progress', (_e, p) => fn(p)),
  // play counts and monthly listeners, from Spotify's web player (main asks it)
  webArtist: (id) => ipcRenderer.invoke('web:artist', id),
  webAlbum: (id) => ipcRenderer.invoke('web:album', id),
  // what this app is playing, for tylercollo.com (main adds the secret and posts it)
  nowPlaying: (state) => ipcRenderer.send('listening:state', state),
})
