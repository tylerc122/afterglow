// "Your week" in the app: the engine (weekly-engine.cjs) runs here in the main
// process, where there's no CORS and the cache can live on disk next to the
// app's other data. The page asks for candidates once a week (or on reroll) and
// checks search results against everything I've heard.

const { app, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { createEngine } = require('./weekly-engine.cjs')

function hnPath() {
  const built = path.join(__dirname, '..', 'dist', 'discover.json')
  return fs.existsSync(built) ? built : path.join(__dirname, '..', 'public', 'discover.json')
}

function registerWeekly({ historyDir }) {
  let engine = null
  let dir = null
  const get = () => {
    const d = historyDir()
    if (!engine || d !== dir) {
      dir = d
      engine = createEngine({ dir, cacheDir: app.getPath('userData'), hnPath: hnPath() })
    }
    return engine
  }

  ipcMain.handle('weekly:candidates', async (e, opts = {}) => {
    try {
      return await get().build({
        feedback: Array.isArray(opts.feedback) ? opts.feedback : [],
        onProgress: (p) => !e.sender.isDestroyed() && e.sender.send('weekly:progress', p),
      })
    } catch (err) {
      return { error: String(err?.message || err) }
    }
  })
  // one-time import: a week built outside the app (scripts/weekly/sample-week.mjs) dropped in
  // the data folder as week-seed.json, used once and renamed so it never comes back
  ipcMain.handle('weekly:seed', () => {
    const f = path.join(app.getPath('userData'), 'week-seed.json')
    try {
      const w = JSON.parse(fs.readFileSync(f, 'utf8'))
      fs.renameSync(f, f + '.imported')
      return w && Array.isArray(w.tracks) && w.tracks.length ? w : null
    } catch {
      return null
    }
  })
  ipcMain.handle('weekly:check', (_e, tracks) => (Array.isArray(tracks) ? get().check(tracks) : []))
}

module.exports = { registerWeekly }
