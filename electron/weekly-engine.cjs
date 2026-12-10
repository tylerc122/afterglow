// The "Your week" engine: my streaming history plus the open music graph
// (MusicBrainz for ids, ListenBrainz for who sounds like who and how many people
// listen) → artists I've never played that I'll probably like, each with the
// seeds that found them. Plain Node, no Electron, so scripts/weekly can run it
// on the real history too. electron/weekly.cjs hooks it up to the window.
//
// Everything fetched is cached on disk, MusicBrainz ids forever and the rest for
// a month, so the first build takes a minute or two (MusicBrainz allows one
// request a second) and the weekly one after that only fetches what's new.

const { Worker } = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')
const T = require('./taste.cjs')

const UA = 'Afterglow/0.1 ( tylercollo1@gmail.com )'
const MONTH = 30 * 86_400_000
const SIMILAR_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function zipKey(dir) {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.zip')).sort()
    const live = path.join(dir, '.data', 'afterglow_live.ndjson')
    const parts = files.map((f) => {
      const s = fs.statSync(path.join(dir, f))
      return `${f}:${s.size}:${Math.floor(s.mtimeMs)}`
    })
    if (fs.existsSync(live)) parts.push(`live:${fs.statSync(live).size}`)
    return files.length ? parts.join('|') : null
  } catch {
    return null
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** the Hacker News list, by artist: how many people brought them up and the best thing someone said */
function loadHn(file) {
  const out = new Map()
  const data = readJson(file, null)
  for (const it of data?.items ?? []) {
    const key = T.norm(it.artist)
    const cur = out.get(key)
    if (cur && cur.people >= it.people) continue
    const q = it.quotes?.[0]
    const line = (q?.text ?? '').split('\n').find((l) => l.trim()) ?? ''
    out.set(key, { people: it.people, quote: line.length > 220 ? line.slice(0, 217).replace(/\s+\S*$/, '') + '…' : line, user: q?.user ?? null, url: q?.url ?? null })
  }
  return out
}

function createEngine({ dir, cacheDir, hnPath, fetch = globalThis.fetch, workerPath = path.join(__dirname, 'history-worker.cjs') }) {
  fs.mkdirSync(cacheDir, { recursive: true })
  const CACHE = path.join(cacheDir, 'weekly-cache.json')
  const PROFILE = path.join(cacheDir, 'weekly-profile.json')
  const cache = readJson(CACHE, {})
  cache.mbid ??= {}
  cache.similar ??= {}
  cache.pop ??= {}
  let dirty = false
  let saveTimer = null
  const save = (now) => {
    dirty = true
    clearTimeout(saveTimer)
    const write = () => {
      if (!dirty) return
      dirty = false
      try {
        fs.writeFileSync(CACHE, JSON.stringify(cache))
      } catch {}
    }
    if (now) write()
    else saveTimer = setTimeout(write, 2000)
  }

  // ---- the profile, rebuilt from the zips only when they (or the live plays) change ----

  let profile = null
  let known = null
  function index(p) {
    profile = p
    known = { artists: new Set(p.knownArtists), uris: new Set(p.knownUris), tracks: new Set(p.knownTracks) }
    return p
  }
  async function loadProfile() {
    const key = zipKey(dir)
    if (!key) throw new Error(`no streaming history in ${dir}`)
    if (profile?.key === key) return profile
    const cached = readJson(PROFILE, null)
    if (cached?.key === key) return index(cached)
    const p = await new Promise((resolve, reject) => {
      const w = new Worker(workerPath, { workerData: { dir, mode: 'taste' } })
      w.once('message', (m) => (m.ok ? resolve(m.profile) : reject(new Error(m.error))))
      w.once('error', reject)
    })
    p.key = key
    try {
      fs.writeFileSync(PROFILE, JSON.stringify(p))
    } catch {}
    return index(p)
  }
  /** for checking search results before a profile's built this session: whatever's on disk */
  function quickProfile() {
    if (profile) return profile
    const cached = readJson(PROFILE, null)
    return cached ? index(cached) : null
  }

  // ---- the network, politely ----

  let mbNext = 0
  async function mb(url) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = mbNext - Date.now()
      if (wait > 0) await sleep(wait)
      mbNext = Date.now() + 1100
      let res
      try {
        res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
      } catch {
        await sleep(1500 * (attempt + 1))
        continue
      }
      // "the web server is currently busy" comes back as a 503, sometimes as a 200 with an error
      if (res.status === 503 || res.status === 429) {
        await sleep(1500 * 2 ** attempt)
        continue
      }
      if (!res.ok) return null
      const body = await res.json().catch(() => null)
      if (body?.error) {
        await sleep(1500 * 2 ** attempt)
        continue
      }
      return body
    }
    return null
  }

  async function lb(url, init = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      let res
      try {
        res = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers ?? {}) } })
      } catch {
        await sleep(1000 * (attempt + 1))
        continue
      }
      if (res.status === 429 || res.status >= 500) {
        const reset = Number(res.headers.get('x-ratelimit-reset-in'))
        await sleep(reset > 0 ? reset * 1000 + 200 : 1000 * 2 ** attempt)
        continue
      }
      if (!res.ok) return null
      return res.json().catch(() => null)
    }
    return null
  }

  const q = (s) => encodeURIComponent(`"${s.replace(/["\\]/g, ' ')}"`)

  /**
   * name → MusicBrainz id. Plenty of names belong to more than one artist (there
   * are several Bill Evanses), so when more than one matches exactly, the song I
   * played most of theirs settles it.
   */
  async function mbidFor(name, topTrack) {
    const key = T.norm(name)
    const hit = cache.mbid[key]
    // (misses from before aliases were searched don't count, Kanye's under "Ye" now)
    if (hit && (hit.id || (hit.v === 2 && Date.now() - hit.at < MONTH))) return hit.id
    // aliases too: Ryo Fukui is 福居良 on MusicBrainz, Kanye West is Ye
    const r = await mb(`https://musicbrainz.org/ws/2/artist/?query=artist:${q(name)}%20OR%20alias:${q(name)}&fmt=json&limit=5`)
    if (!r) return null // couldn't ask, try again next build
    const same = (r.artists ?? []).filter(
      (a) => T.norm(a.name) === key || (a.aliases ?? []).some((al) => T.norm(al.name) === key),
    )
    let id = same[0]?.id ?? null
    if (same.length > 1 && topTrack) {
      const rec = await mb(`https://musicbrainz.org/ws/2/recording/?query=recording:${q(topTrack)}%20AND%20artist:${q(name)}&fmt=json&limit=10`)
      const ids = new Set(same.map((a) => a.id))
      const votes = new Map()
      for (const rr of rec?.recordings ?? [])
        for (const c of rr['artist-credit'] ?? []) if (ids.has(c.artist?.id)) votes.set(c.artist.id, (votes.get(c.artist.id) || 0) + 1)
      const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]
      if (best) id = best[0]
    }
    cache.mbid[key] = { id, at: Date.now(), v: 2 }
    save()
    return id
  }

  async function similarTo(mbid) {
    const hit = cache.similar[mbid]
    if (hit && Date.now() - hit.at < MONTH) return hit.list
    const r = await lb(`https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=${mbid}&algorithm=${SIMILAR_ALGO}`)
    if (!Array.isArray(r)) return hit?.list ?? []
    const list = r.map((s) => ({ artist_mbid: s.artist_mbid, name: s.name, comment: s.comment || '', score: s.score }))
    cache.similar[mbid] = { at: Date.now(), list }
    save()
    return list
  }

  async function popularityOf(mbids) {
    const todo = [...new Set(mbids)].filter((m) => !(cache.pop[m] && Date.now() - cache.pop[m].at < MONTH))
    for (let i = 0; i < todo.length; i += 100) {
      const chunk = todo.slice(i, i + 100)
      const r = await lb('https://api.listenbrainz.org/1/popularity/artist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ artist_mbids: chunk }),
      })
      if (!Array.isArray(r)) continue
      const got = new Set()
      for (const p of r) {
        if (!p?.artist_mbid) continue
        got.add(p.artist_mbid)
        cache.pop[p.artist_mbid] = { at: Date.now(), users: p.total_user_count ?? 0, listens: p.total_listen_count ?? 0 }
      }
      // nobody on ListenBrainz has played them, which is a real answer too
      for (const m of chunk) if (!got.has(m)) cache.pop[m] = { at: Date.now(), users: 0, listens: 0 }
      save()
    }
    const out = {}
    for (const m of mbids) if (cache.pop[m]) out[m] = { users: cache.pop[m].users, listens: cache.pop[m].listens }
    return out
  }

  /** run `fn` over a list `n` at a time, reporting as each one lands */
  async function each(list, n, fn, tick) {
    let i = 0
    let done = 0
    const lane = async () => {
      while (i < list.length) {
        const x = list[i++]
        await fn(x)
        tick(++done, list.length)
      }
    }
    await Promise.all(Array.from({ length: n }, lane))
  }

  // ---- the build ----

  let building = null
  function build(opts = {}) {
    building ??= run(opts).finally(() => {
      building = null
      save(true)
    })
    return building
  }

  async function run({ feedback = [], onProgress = () => {}, band = T.DEFAULT_BAND } = {}) {
    const say = (step, done, total, text) => onProgress({ step, done, total, text })
    say('reading', 0, 1, 'Reading ten years of listening')
    const p = await loadProfile()
    const known = new Set(p.knownArtists)
    const hn = loadHn(hnPath)

    const base = T.pickSeeds(p)
    const { seeds, banned, bannedMbids, disliked: saidNo } = T.applyFeedback(base, feedback)
    const era = T.eraSeeds(p, { skip: new Set(base.map((s) => s.key)) })
    const skipped = T.dislikedArtists(p, 20).map((A) => ({ key: A.key, name: A.name, topTrack: A.topTrack, weight: 1 }))

    // ids for everyone that goes looking (the slow part, one a second, but only the first time)
    const needId = [...seeds, ...era, ...skipped].filter((s) => !s.mbid)
    const fresh = needId.filter((s) => !cache.mbid[T.norm(s.name)]).length
    await each(
      needId,
      1,
      async (s) => (s.mbid = await mbidFor(s.name, s.topTrack)),
      (d, n) => say('matching', d, n, fresh ? `Looking up the artists you love (${d} of ${n})` : 'Looking up the artists you love'),
    )
    const disliked = [...skipped.filter((s) => s.mbid), ...saidNo]

    // who sounds like them
    const similar = {}
    const lookers = [...seeds, ...era, ...disliked].filter((s) => s.mbid)
    await each(
      lookers,
      3,
      async (s) => (similar[s.mbid] = await similarTo(s.mbid)),
      (d, n) => say('similar', d, n, `Finding who sounds like them (${d} of ${n})`),
    )

    // rank without the popularity band first, then only ask about the ones that could make it
    const pre = T.scoreCandidates({ seeds, disliked, similar, known, banned, bannedMbids, hn, limit: 800 })
    const preEra = T.scoreCandidates({ seeds: era, disliked, similar, known, banned, bannedMbids, hn, limit: 80 })
    say('popularity', 0, 1, 'Checking how many people listen to each')
    const popularity = await popularityOf([...pre, ...preEra].map((c) => c.mbid))
    const close = (c) => !T.nearKnown(c.name, known)
    const newArtists = T.scoreCandidates({ seeds, disliked, similar, known, banned, bannedMbids, hn, popularity, band, limit: 130 }).filter(close).slice(0, 120)

    // two steps out, from the best few new ones
    const hop1 = newArtists.slice(0, 8)
    await each(
      hop1,
      3,
      async (c) => (similar[c.mbid] = await similarTo(c.mbid)),
      (d, n) => say('rabbit', d, n, 'Going down a rabbit hole or two'),
    )
    const direct = new Set([...pre.map((c) => c.mbid), ...seeds.map((s) => s.mbid)])
    const holesPre = T.rabbitHoles({ picks: hop1, similar, known, banned, direct, limit: 40 })
    const holePop = await popularityOf(holesPre.map((c) => c.mbid))
    const holes = T.rabbitHoles({ picks: hop1, similar, known, banned, direct, popularity: holePop, band, limit: 10 }).filter(close).slice(0, 6)

    // "your 2019 self": new artists that sound like who I was into back then, a
    // few for each old love so the page can take a different year each week
    const taken = new Set(newArtists.slice(0, 40).map((c) => c.mbid))
    const eraPicks = era.flatMap((s) =>
      T.scoreCandidates({ seeds: [s], disliked, similar, known, banned, bannedMbids, hn, popularity, band, limit: 10 })
        .filter((c) => !taken.has(c.mbid) && close(c))
        .slice(0, 3)
        .map((c) => ({ ...c, year: s.year })),
    )

    const loved = p.artists
      .filter((A) => A.full >= 8 && !banned.has(A.key))
      .slice(0, 50)
      .map((A) => ({ name: A.name, plays: A.plays, full: A.full, ms: A.ms, skipRate: Math.round(A.skipRate * 100) / 100, last: A.last }))

    say('done', 1, 1, 'Ready')
    return {
      builtAt: Date.now(),
      profile: {
        rows: p.rows,
        firstTs: p.firstTs,
        lastTs: p.lastTs,
        artists: p.knownArtists.length,
        tracks: p.knownUris.length,
        seeds: seeds.map((s) => ({ name: s.name, plays: s.plays, found: !!s.mbid, ...(s.loved ? { loved: true } : {}) })),
        era: era.map((s) => ({ name: s.name, year: s.year, found: !!s.mbid })),
        disliked: disliked.map((s) => s.name),
        band,
      },
      newArtists,
      rabbitHoles: holes,
      eraPicks,
      lovedArtists: loved,
    }
  }

  /**
   * Have I heard these? tracks: [{ uri, name, artists: [names] }] →
   * [{ heard, knownArtist }]. A song counts as heard by uri or by artist + title,
   * so the remaster or the single version of something I know doesn't sneak in.
   */
  function check(tracks) {
    const p = quickProfile()
    if (!p || !known) return tracks.map(() => ({ heard: false, knownArtist: false, unknown: true }))
    return tracks.map((t) => {
      const names = (t.artists ?? []).filter(Boolean)
      const heard = known.uris.has(t.uri) || names.some((a) => known.tracks.has(T.trackKey(a, t.name)))
      return { heard, knownArtist: !!names[0] && known.artists.has(T.norm(names[0])) }
    })
  }

  return { build, check, loadProfile }
}

module.exports = { createEngine, zipKey, loadHn }
