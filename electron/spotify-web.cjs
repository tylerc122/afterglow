// Play counts and monthly listeners. The public Web API doesn't have them, only
// Spotify's own web player does (its "pathfinder" GraphQL), and that only takes
// the web player's token, not ours. So: open open.spotify.com in a hidden, muted
// window for a few seconds, note the headers it sends, close it, and ask
// pathfinder ourselves with them for the next ~50 minutes. The query hashes
// come out of the web player's script, so when Spotify ships a new one we just
// read them again.
//
// The hidden window is kept as light as it gets: no images, fonts, ads,
// trackers or DRM, everything it asks for after the one request we wanted is
// cancelled, and its service worker is wiped so nothing keeps running once it's
// closed. The headers and hashes are saved to disk, so a relaunch within their
// lifetime doesn't open it again.

const { BrowserWindow, session: electronSession } = require('electron')
const fs = require('node:fs')

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const PATHFINDER = 'https://api-partner.spotify.com/pathfinder/v2/query'
const TOKEN_LIFE = 50 * 60_000
const HASH_LIFE = 12 * 3_600_000
const CACHE_LIFE = 6 * 3_600_000

// what the hidden web player doesn't need to get as far as its first pathfinder request
// (it does need its stylesheets, it waits on them before starting up)
const SKIP_TYPES = new Set(['image', 'media', 'font', 'object', 'ping', 'cspReport', 'subFrame', 'webSocket'])
const SKIP_HOSTS = /(^|\.)(cookielaw\.org|sentry\.io|google\.com|googletagmanager\.com|doubleclick\.net|scorecardresearch\.com)$/
const SKIP_PATHS = /\/(gabo-receiver-service|widevine-license|library-import|melody)\//
function skip(d) {
  if (SKIP_TYPES.has(d.resourceType)) return true
  // prefetch hints for the rest of the player's routes
  if (d.resourceType === 'other' && /\.(css|js)(\?|$)/.test(d.url)) return true
  try {
    const u = new URL(d.url)
    return SKIP_HOSTS.test(u.hostname) || SKIP_PATHS.test(u.pathname)
  } catch {
    return false
  }
}

// Its own throwaway session, signed out: a signed-in web player would show up as
// one of my Spotify Connect devices, and pathfinder doesn't care who's asking.
function createSpotifyWeb({ session = electronSession.fromPartition('afterglow-web-player'), store = null } = {}) {
  // what's on disk from the last run, if it's still good
  const saved = (() => {
    try {
      return store ? JSON.parse(fs.readFileSync(store, 'utf8')) : {}
    } catch {
      return {}
    }
  })()
  let auth = saved.auth && Date.now() - saved.auth.at < TOKEN_LIFE ? saved.auth : null // { headers, at }
  let authing = null
  let hashes = saved.hashes && Date.now() - saved.hashes.at < HASH_LIFE ? saved.hashes : null // { ops: { name: hash }, at }
  let hashing = null
  const cache = new Map()
  const persist = () => {
    if (!store) return
    try {
      fs.writeFileSync(store, JSON.stringify({ auth, hashes }), { mode: 0o600 })
    } catch {}
  }

  // only ever the hidden window's session, never the app's own
  let open = false
  session.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !open || skip(d) }))

  /** open the web player hidden, wait for its first pathfinder request, keep its headers */
  function getAuth(force = false) {
    if (!force && auth && Date.now() - auth.at < TOKEN_LIFE) return Promise.resolve(auth.headers)
    authing ??= new Promise((resolve, reject) => {
      open = true
      const win = new BrowserWindow({
        show: false,
        width: 800,
        height: 600,
        webPreferences: { session, sandbox: true, contextIsolation: true, backgroundThrottling: false, webgl: false, spellcheck: false },
      })
      win.webContents.setAudioMuted(true)
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const wcId = win.webContents.id
      let done = false
      const finish = (err, headers) => {
        if (done) return
        done = true
        clearTimeout(timer)
        open = false
        session.webRequest.onBeforeSendHeaders(null)
        if (!win.isDestroyed()) win.destroy()
        // its service worker would otherwise keep downloading the whole player in the background
        session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }).catch(() => {})
        if (err) return reject(err)
        auth = { headers, at: Date.now() }
        persist()
        resolve(headers)
      }
      const timer = setTimeout(() => finish(new Error('the Spotify web player never sent a request')), 30_000)
      // only this window's requests, never the app's own (which use our OAuth token)
      session.webRequest.onBeforeSendHeaders({ urls: ['https://api-partner.spotify.com/*'] }, (d, cb) => {
        cb({ requestHeaders: d.requestHeaders })
        if (d.webContentsId !== wcId) return
        const h = Object.fromEntries(Object.entries(d.requestHeaders).map(([k, v]) => [k.toLowerCase(), v]))
        if (!h.authorization || !h['client-token']) return
        finish(null, {
          authorization: h.authorization,
          'client-token': h['client-token'],
          'app-platform': h['app-platform'] || 'WebPlayer',
          ...(h['spotify-app-version'] ? { 'spotify-app-version': h['spotify-app-version'] } : {}),
        })
      })
      win.loadURL('https://open.spotify.com/', { userAgent: UA }).catch((e) => finish(e))
    }).finally(() => (authing = null))
    return authing
  }

  /** the persisted query hashes, read out of the web player's own script */
  function getHashes(force = false) {
    if (!force && hashes && Date.now() - hashes.at < HASH_LIFE) return Promise.resolve(hashes.ops)
    hashing ??= (async () => {
      const html = await (await fetch('https://open.spotify.com/', { headers: { 'User-Agent': UA } })).text()
      const scripts = [...html.matchAll(/src="(https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/[^"]+\.js)"/g)].map((m) => m[1])
      const ops = {}
      for (const src of scripts) {
        const js = await (await fetch(src, { headers: { 'User-Agent': UA } })).text()
        for (const m of js.matchAll(/"([A-Za-z]+)","(?:query|mutation)","([0-9a-f]{64})"/g)) ops[m[1]] ??= m[2]
        if (ops.queryArtistOverview && ops.getAlbum) break
      }
      if (!ops.queryArtistOverview || !ops.getAlbum) throw new Error('couldn’t find the web player’s queries')
      hashes = { ops, at: Date.now() }
      persist()
      return ops
    })().finally(() => (hashing = null))
    return hashing
  }

  async function query(operationName, variables, attempt = 0) {
    const [headers, ops] = await Promise.all([getAuth(attempt > 0 && attempt !== 2), getHashes(attempt === 2)])
    const res = await fetch(PATHFINDER, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json;charset=UTF-8', accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash: ops[operationName] } } }),
    })
    // 401: the token ran out, get a new one. A stale hash: read the script again.
    if (res.status === 401 && attempt === 0) return query(operationName, variables, 1)
    const j = await res.json().catch(() => null)
    const stale = j?.errors?.some((e) => /PersistedQueryNotFound|persisted/i.test(e.message ?? ''))
    if ((stale || res.status === 412) && attempt < 2) return query(operationName, variables, 2)
    if (!res.ok || !j?.data) throw new Error(`pathfinder ${res.status}: ${j?.errors?.[0]?.message ?? 'no data'}`)
    return j.data
  }

  const cached = async (key, fn) => {
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_LIFE) return hit.value
    const value = await fn()
    cache.set(key, { value, at: Date.now() })
    return value
  }

  const idOf = (uri) => (uri ?? '').split(':').pop()
  const plays = (v) => (v == null || v === '' ? null : Number(v))
  // cover sizes, read off Spotify's image ids when pathfinder leaves them out
  const SIZES = { ab67616d00004851: 64, ab67616d00001e02: 300, ab67616d0000b273: 640 }
  const sources = (cover) => (cover?.sources ?? []).map((s) => ({ url: s.url, width: s.width ?? SIZES[(s.url ?? '').split('/').pop().slice(0, 16)] ?? null }))

  /** monthly listeners, followers, and the popular songs with their plays */
  function artist(id) {
    return cached(`artist:${id}`, async () => {
      const d = await query('queryArtistOverview', { uri: `spotify:artist:${id}`, locale: '', preReleaseV2: false })
      const a = d.artistUnion
      if (!a || a.__typename === 'NotFound') throw new Error('no such artist')
      return {
        monthlyListeners: a.stats?.monthlyListeners ?? null,
        followers: a.stats?.followers ?? null,
        worldRank: a.stats?.worldRank || null,
        top: (a.discography?.topTracks?.items ?? [])
          .map((x) => x.track)
          .filter(Boolean)
          .map((t) => ({
            id: t.id ?? idOf(t.uri),
            uri: t.uri,
            name: t.name,
            playcount: plays(t.playcount),
            durationMs: t.duration?.totalMilliseconds ?? 0,
            explicit: t.contentRating?.label === 'EXPLICIT',
            artists: (t.artists?.items ?? []).map((r) => ({ id: idOf(r.uri), name: r.profile?.name ?? '' })),
            albumId: idOf(t.albumOfTrack?.uri),
            albumName: t.albumOfTrack?.name ?? '',
            images: sources(t.albumOfTrack?.coverArt),
          })),
      }
    })
  }

  /** every song on an album with its plays, by track id */
  function album(id) {
    return cached(`album:${id}`, async () => {
      const out = {}
      for (let offset = 0; offset < 1000; offset += 300) {
        const d = await query('getAlbum', { uri: `spotify:album:${id}`, locale: '', offset, limit: 300 })
        const tracks = d.albumUnion?.tracksV2 ?? d.albumUnion?.tracks
        for (const it of tracks?.items ?? []) {
          const t = it.track
          if (t?.uri) out[idOf(t.uri)] = plays(t.playcount)
        }
        if (!tracks || offset + 300 >= (tracks.totalCount ?? 0)) break
      }
      return out
    })
  }

  return { artist, album, query }
}

function registerSpotifyWeb({ ipcMain, app }) {
  const web = createSpotifyWeb({ store: app ? require('node:path').join(app.getPath('userData'), 'web-player.json') : null })
  const safe = (fn) => async (_e, id) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(id)) return { error: 'bad id' }
    try {
      return await fn(id)
    } catch (e) {
      console.warn('spotify web:', e?.message ?? e)
      return { error: String(e?.message ?? e) }
    }
  }
  ipcMain.handle('web:artist', safe(web.artist))
  ipcMain.handle('web:album', safe(web.album))
  return web
}

module.exports = { createSpotifyWeb, registerSpotifyWeb }
