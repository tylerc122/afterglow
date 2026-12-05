// Tells my site (tylercollo.com) what's playing in Afterglow. Spotify's
// /currently-playing never reports a Web Playback SDK device to other apps, so
// the site's "Listening now" never saw Afterglow. The page sends its playback
// state over IPC (on play, pause, song change, seek, and a heartbeat while
// playing), and this posts it with a shared secret, one request at a time,
// always the latest state. The secret stays here in the main process.
//
// Config: $AFTERGLOW_SITE_SECRET and $AFTERGLOW_SITE_URL, else
// { "site": { "secret": "...", "url": "..." } } in config.json in the app's
// data folder (~/Library/Application Support/Afterglow). No secret, no pushes.

const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_URL = 'https://tylercollo.com'
const TIMEOUT_MS = 5000

function readConfig(userData) {
  let site = {}
  try {
    site = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8')).site ?? {}
  } catch {}
  const secret = process.env.AFTERGLOW_SITE_SECRET || site.secret || ''
  const url = (process.env.AFTERGLOW_SITE_URL || site.url || DEFAULT_URL).replace(/\/+$/, '')
  return { secret, url }
}

const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : undefined)
const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)

/** only the fields the site takes, whatever the page sent */
function clean(s) {
  if (!s || typeof s !== 'object' || typeof s.title !== 'string' || typeof s.isPlaying !== 'boolean') return null
  return {
    title: str(s.title),
    artist: str(s.artist),
    album: str(s.album),
    albumImageUrl: str(s.albumImageUrl, 1000),
    songUrl: str(s.songUrl, 1000),
    durationMs: num(s.durationMs),
    progressMs: num(s.progressMs),
    itemType: s.itemType === 'episode' ? 'episode' : 'track',
    isPlaying: s.isPlaying,
  }
}

/**
 * One request in flight at most; anything that arrives meanwhile replaces the
 * pending state, so a burst of skips ends with the last song, never out of order.
 */
function createReporter({ url, secret, fetch = globalThis.fetch, now = Date.now, log = console.warn }) {
  let last = null
  let lastAt = 0
  let pending = null
  let running = null
  let failing = false

  async function post({ state, at }) {
    // progress drifts while it waits in line, so move it to the moment it goes out
    const progressMs = state.isPlaying
      ? Math.min((state.progressMs ?? 0) + Math.max(0, now() - at), state.durationMs ?? Infinity)
      : state.progressMs
    try {
      const res = await fetch(`${url}/api/listening/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ ...state, progressMs, sentAt: now() }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (failing) log('site listening: back to normal')
      failing = false
    } catch (e) {
      // say it once, not every heartbeat
      if (!failing) log(`site listening: push failed (${e?.message || e})`)
      failing = true
    }
  }

  function drain() {
    if (running) return running
    running = (async () => {
      while (pending) {
        const next = pending
        pending = null
        await post(next)
      }
      running = null
    })()
    return running
  }

  return {
    enabled: !!secret,
    /** the page's latest state, progress as of `at` (ms since epoch) */
    update(raw) {
      if (!secret) return Promise.resolve()
      const state = clean(raw)
      if (!state) return Promise.resolve()
      last = state
      lastAt = Number.isFinite(raw.at) ? raw.at : now()
      pending = { state, at: lastAt }
      return drain()
    },
    /** the window closed or the app's quitting: whatever was playing has stopped */
    stop() {
      if (!secret || !last?.isPlaying) return Promise.resolve()
      const progressMs = Math.min((last.progressMs ?? 0) + (now() - lastAt), last.durationMs ?? Infinity)
      last = { ...last, isPlaying: false, progressMs }
      pending = { state: last, at: now() }
      return drain()
    },
    get playing() {
      return !!last?.isPlaying
    },
  }
}

/** wires the IPC channel and quit/close handling into the app */
function registerListening({ app, ipcMain }) {
  const { url, secret } = readConfig(app.getPath('userData'))
  const reporter = createReporter({ url, secret })
  ipcMain.on('listening:state', (_e, state) => void reporter.update(state))
  if (!reporter.enabled) return reporter

  // let the "stopped" push go out before quitting, but never hold quit up long
  let quitting = false
  app.on('before-quit', (e) => {
    if (quitting || !reporter.playing) return
    e.preventDefault()
    quitting = true
    const timer = new Promise((r) => setTimeout(r, 1500))
    Promise.race([reporter.stop(), timer]).finally(() => app.quit())
  })
  return reporter
}

module.exports = { registerListening, createReporter, readConfig }
