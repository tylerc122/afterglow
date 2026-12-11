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

const UA = 'Afterglow/0.1 ( https://github.com/tylerc122/afterglow )'
const MONTH = 30 * 86_400_000
const SIMILAR_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** bump when the profile's shape changes, so an old cached one gets rebuilt */
const PROFILE_VERSION = 2
/** ignore the bottom of a similar list, it's mostly people who shared one song */
const MIN_SIM = 0.12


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
  cache.genres ??= {}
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
    const vkey = `${key}|v${PROFILE_VERSION}`
    if (profile?.key === vkey) return profile
    const cached = readJson(PROFILE, null)
    if (cached?.key === vkey) return index(cached)
    const p = await new Promise((resolve, reject) => {
      const w = new Worker(workerPath, { workerData: { dir, mode: 'taste' } })
      w.once('message', (m) => (m.ok ? resolve(m.profile) : reject(new Error(m.error))))
      w.once('error', reject)
    })
    p.key = vkey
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

  /** MusicBrainz genres people voted on, for naming a mix; cached for good */
  async function genresFor(mbid) {
    if (cache.genres[mbid]) return cache.genres[mbid].list
    const r = await mb(`https://musicbrainz.org/ws/2/artist/${mbid}?inc=genres&fmt=json`)
    if (!r) return []
    const list = (r.genres ?? []).sort((a, b) => b.count - a.count).slice(0, 6).map((g) => g.name)
    cache.genres[mbid] = { at: Date.now(), list }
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
    const byKey = new Map(p.artists.map((A) => [A.key, A]))

    // everyone who can go looking: my taste right now (the groups are built from
    // these) plus the all-time and recent loves Everything has always used
    const nodes0 = T.tasteNodes(p, 120)
    const everything = T.pickSeeds(p)
    const maxScore = Math.max(1e-9, ...nodes0.map((A) => A.score))
    const pool = new Map(everything.map((s) => [s.key, s]))
    for (const A of nodes0)
      if (!pool.has(A.key)) pool.set(A.key, { key: A.key, name: A.name, plays: A.plays, topTrack: A.topTrack, weight: (A.score / maxScore) ** 0.4, mult: 1 })
    const { seeds: all, banned, bannedMbids, disliked: saidNo } = T.applyFeedback([...pool.values()], feedback)
    const seedOf = new Map(all.filter((s) => !s.loved).map((s) => [s.key, s]))
    const lovedHere = all.filter((s) => s.loved)
    const era = T.eraSeeds(p)
    const skipped = T.dislikedArtists(p, 20).map((A) => ({ key: A.key, name: A.name, topTrack: A.topTrack, weight: 1 }))

    // ids for everyone that goes looking (the slow part, one a second, but only the first time)
    const needId = [...all, ...era, ...skipped].filter((s) => !s.mbid)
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
    const fetchSimilar = (list, text) =>
      each(
        list.filter((x) => x.mbid && !similar[x.mbid]),
        3,
        async (x) => (similar[x.mbid] = await similarTo(x.mbid)),
        (d, n) => say('similar', d, n, `${text} (${d} of ${n})`),
      )
    await fetchSimilar([...all, ...era, ...disliked], 'Finding who sounds like them')

    // my taste groups, from who sounds like who and who I play together
    const nodes = nodes0.map((A) => ({ ...A, mbid: seedOf.get(A.key)?.mbid })).filter((n) => n.mbid)
    const groups = T.tasteGroups({ nodes, similar, colisten: p.colisten })
    say('genres', 0, groups.length, 'Naming your mixes')
    for (const g of groups) {
      // the artists it's named after first, so the subtitle matches the name
      const named = g.names.map((n) => T.norm(n))
      const order = [...named, ...g.members.filter((k) => !named.includes(k))]
      const top = order.slice(0, 4).map((k) => seedOf.get(k)?.mbid).filter(Boolean)
      const genres = []
      for (const m of top) genres.push(await genresFor(m))
      g.subtitle = T.groupSubtitle(genres)
    }

    const close = (c) => !T.nearKnown(c.name, known)
    const seedsFor = (keys) => {
      const names = new Set(keys.map((k) => byKey.get(k)?.name))
      const own = keys.map((k) => seedOf.get(k)).filter((s) => s?.mbid)
      // an artist I loved here joins the mix whose seeds found it
      const loved = lovedHere.filter((s) => s.mbid && (s.via ?? []).some((n) => names.has(n)))
      return [...own, ...loved]
    }
    const mixes = [
      ...groups.map((g) => ({
        id: `g:${g.members[0]}`,
        name: T.groupName(g.names),
        subtitle: g.subtitle,
        names: g.names,
        members: g.members,
        now: g.now,
        all: g.all,
        seeds: seedsFor(g.members).slice(0, 35),
      })),
      {
        id: 'all',
        name: 'Everything',
        subtitle: null,
        names: everything.slice(0, 3).map((s) => s.name),
        members: everything.map((s) => s.key),
        now: 1,
        all: 1,
        seeds: [...everything.map((s) => seedOf.get(s.key)).filter((s) => s?.mbid), ...lovedHere.filter((s) => s.mbid)],
      },
    ]
    // the group's whole membership counts when checking a candidate fits, not just its seeds
    const memberMbids = (m) => new Set(m.members.map((k) => seedOf.get(k)?.mbid).filter(Boolean))

    // rank without the popularity band first, then only ask about the ones that could make it
    const pre = new Map()
    for (const m of mixes) pre.set(m.id, T.scoreCandidates({ seeds: m.seeds, disliked, similar, known, banned, bannedMbids, hn, limit: 300, minSim: MIN_SIM }))
    const preEra = T.scoreCandidates({ seeds: era, disliked, similar, known, banned, bannedMbids, hn, limit: 80, minSim: MIN_SIM })
    say('popularity', 0, 1, 'Checking how many people listen to each')
    const popularity = await popularityOf([...[...pre.values()].flat(), ...preEra].map((c) => c.mbid))

    // the best of each mix, similar for real (two of my artists, or near the top
    // of one's list), so a guest on one song (Adam Levine on a Kanye track) is out
    for (const m of mixes) {
      const list = T.scoreCandidates({ seeds: m.seeds, disliked, similar, known, banned, bannedMbids, hn, popularity, band, limit: 200, minSim: MIN_SIM })
        .filter(close)
        .filter((c) => T.reallySimilar(c))
      m.newArtists = list.slice(0, 120).map((c) => ({ ...c, tier: T.tierOf(c.popularity?.users) }))
    }

    // two steps out, from each mix's best few new ones
    const holePre = new Map()
    for (const m of mixes) {
      const hop1 = m.newArtists.slice(0, 8)
      await fetchSimilar(hop1, 'Going down a rabbit hole or two')
      const direct = new Set([...pre.get(m.id).map((c) => c.mbid), ...m.seeds.map((s) => s.mbid)])
      holePre.set(m.id, { hop1, direct, list: T.rabbitHoles({ picks: hop1, similar, known, banned, direct, limit: 30 }) })
    }
    const holePop = await popularityOf([...holePre.values()].flatMap((h) => h.list.map((c) => c.mbid)))
    for (const m of mixes) {
      const { hop1, direct } = holePre.get(m.id)
      m.rabbitHoles = T.rabbitHoles({ picks: hop1, similar, known, banned, direct, popularity: holePop, band, limit: 10 }).filter(close).slice(0, 6)
    }

    // throwbacks: old loves that were real sustained taste, each in the mix it sounds most like
    const eraHome = new Map()
    for (const s of era) {
      let best = null
      let bv = 0.5
      for (const m of mixes.filter((x) => x.id !== 'all')) {
        const mine = memberMbids(m)
        const v = T.ownFit(similar[s.mbid], mine) / Math.sqrt(mine.size || 1)
        if (v > bv) {
          bv = v
          best = m.id
        }
      }
      eraHome.set(s.key, best)
    }
    for (const m of mixes) {
      const taken = new Set(m.newArtists.slice(0, 40).map((c) => c.mbid))
      const mine = era.filter((s) => m.id === 'all' || eraHome.get(s.key) === m.id)
      m.eraPicks = mine.flatMap((s) =>
        T.scoreCandidates({ seeds: [s], disliked, similar, known, banned, bannedMbids, hn, popularity, band, limit: 10, minSim: MIN_SIM })
          .filter((c) => !taken.has(c.mbid) && close(c))
          .slice(0, 3)
          .map((c) => ({ ...c, year: s.year })),
      )
    }

    // deep cuts come from the mix's own artists
    const lovedOf = (keys, n) =>
      keys
        .map((k) => byKey.get(k))
        .filter((A) => A && A.full >= 8 && !banned.has(A.key))
        .slice(0, n)
        .map((A) => ({ name: A.name, plays: A.plays, full: A.full, ms: A.ms, skipRate: Math.round(A.skipRate * 100) / 100, last: A.last }))
    for (const m of mixes) m.lovedArtists = lovedOf(m.id === 'all' ? p.artists.map((A) => A.key) : m.members, m.id === 'all' ? 50 : 30)

    say('done', 1, 1, 'Ready')
    return {
      builtAt: Date.now(),
      profile: {
        rows: p.rows,
        firstTs: p.firstTs,
        lastTs: p.lastTs,
        artists: p.knownArtists.length,
        tracks: p.knownUris.length,
        era: era.map((s) => ({ name: s.name, year: s.year, found: !!s.mbid, mix: eraHome.get(s.key) })),
        disliked: disliked.map((s) => s.name),
        band,
      },
      mixes: mixes.map(({ seeds, members, ...m }) => ({
        ...m,
        artists: members.slice(0, 10).map((k) => byKey.get(k)?.name ?? k),
        size: members.length,
        seeds: seeds.map((s) => ({ name: s.name, plays: s.plays, ...(s.loved ? { loved: true } : {}) })),
      })),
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
