// Taste, for "Your week". Plain functions with no Electron or network in them,
// so the tests can feed them small fixtures:
//  - buildProfile(rows): who I love, who I skip, everyone and every song I've
//    ever played, from the streaming history rows
//  - pickSeeds / applyFeedback: which loved artists go looking for new ones,
//    nudged by what I loved or turned down in earlier weeks
//  - scoreCandidates: similar-artist lists in, ranked new artists out, with the
//    seeds that put each one there

const STREAM_MS = 30_000
const DAY = 86_400_000
const YEAR = 365 * DAY

/** lowercase, no accents or punctuation, "&" reads as "and", no leading "the" */
function norm(s) {
  return (s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^the /, '')
    .replace(/\s+/g, ' ')
}

/** a song's title without the "(2016 Remaster)" / "- Live at ..." tails, so versions count as one song */
function titleKey(s) {
  return norm((s || '').replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, ''))
}
const trackKey = (artist, title) => `${norm(artist)}|${titleKey(title)}`

/** how much a play from `t` counts now: halves every two years, never below 0.3 so old loves stay loves */
const recency = (t, now) => Math.max(0.3, 0.5 ** ((now - t) / (2 * YEAR)))

/** current taste: halves every ~7.5 months, so last year is most of it */
const CURRENT_HALF_LIFE = 0.625 * YEAR
/** how much of an artist's weight is all-time love vs what's on now */
const ALL_TIME_SHARE = 0.28
/** two plays more than this far apart are different listening sessions */
const SESSION_GAP = 30 * 60_000

/**
 * rows: export rows (ts, ms_played, master_metadata_*, spotify_track_uri, reason_end, skipped)
 * Every artist and song I've ever started counts as known, even a 2 second skip.
 */
function buildProfile(rows, { now = Date.now() } = {}) {
  // the export has no song lengths, the longest I ever played a song is a decent stand-in
  const longest = new Map()
  for (const r of rows) {
    const u = r.spotify_track_uri
    if (u && (r.ms_played || 0) > (longest.get(u) || 0)) longest.set(u, r.ms_played || 0)
  }

  const artists = new Map()
  const knownUris = new Set()
  const knownTracks = new Set()
  let firstTs = Infinity
  let lastTs = 0

  for (const r of rows) {
    const name = r.master_metadata_album_artist_name
    const uri = r.spotify_track_uri
    if (!name || !uri) continue
    const t = Date.parse(r.ts)
    if (!Number.isFinite(t)) continue
    firstTs = Math.min(firstTs, t)
    lastTs = Math.max(lastTs, t)
    knownUris.add(uri)
    if (r.master_metadata_track_name) knownTracks.add(trackKey(name, r.master_metadata_track_name))

    const key = norm(name)
    let A = artists.get(key)
    if (!A) {
      A = { key, name, starts: 0, plays: 0, full: 0, skips: 0, ms: 0, love: 0, cur: 0, all: 0, skipW: 0, recent: 0, first: t, last: t, years: {}, months: new Map(), top: new Map() }
      artists.set(key, A)
    }
    const ms = r.ms_played || 0
    const len = longest.get(uri) || 0
    const full = ms >= STREAM_MS && (r.reason_end === 'trackdone' || r.afterglow_estimated_ms === true || (len >= 60_000 && ms >= 0.8 * len))
    const skip = ms < STREAM_MS && (r.skipped === true || r.reason_end === 'fwdbtn')
    const w = recency(t, now)
    const v = full ? 1 : ms >= STREAM_MS ? 0.4 : 0

    A.starts++
    if (ms >= STREAM_MS) A.plays++
    if (full) A.full++
    if (skip) A.skips++
    A.ms += ms
    A.love += v * w
    A.cur += v * 0.5 ** ((now - t) / CURRENT_HALF_LIFE)
    A.all += v
    A.skipW += skip ? w : 0
    if (now - t < YEAR) A.recent += v
    const y = new Date(t).getFullYear()
    A.years[y] = (A.years[y] || 0) + v
    if (full) {
      const m = `${y}-${new Date(t).getMonth()}`
      A.months.set(m, (A.months.get(m) || 0) + 1)
    }
    A.first = Math.min(A.first, t)
    A.last = Math.max(A.last, t)
    if (v) A.top.set(r.master_metadata_track_name, (A.top.get(r.master_metadata_track_name) || 0) + v)
  }

  // weight = mostly what's on now, partly all-time love, both scaled to the top artist
  let maxCur = 1e-9
  let maxAll = 1e-9
  for (const A of artists.values()) {
    maxCur = Math.max(maxCur, A.cur)
    maxAll = Math.max(maxAll, A.all)
  }
  const list = [...artists.values()].map((A) => {
    const skipRate = A.starts ? A.skips / A.starts : 0
    // a lot of skipping takes the shine off, but never more than half of it
    const keep = 1 - 0.5 * Math.min(1, skipRate)
    const score = ((1 - ALL_TIME_SHARE) * (A.cur / maxCur) + ALL_TIME_SHARE * (A.all / maxAll)) * keep
    let peakYear = null
    for (const [y, v] of Object.entries(A.years)) if (peakYear === null || v > A.years[peakYear]) peakYear = Number(y)
    const topTrack = [...A.top.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    // months with real listening (3+ finished songs), for telling a phase from a binge
    const activeMonths = [...A.months.values()].filter((n) => n >= 3).length
    const { top, months, ...rest } = A
    return { ...rest, skipRate, score, peakYear, topTrack, activeMonths, completion: A.starts ? A.full / A.starts : 0 }
  })
  list.sort((a, b) => b.score - a.score)

  return {
    colisten: coListening(rows, list.slice(0, 200).map((A) => A.key)),
    rows: rows.length,
    firstTs: Number.isFinite(firstTs) ? firstTs : 0,
    lastTs,
    builtFor: now,
    artists: list,
    knownArtists: [...artists.keys()],
    knownUris: [...knownUris],
    knownTracks: [...knownTracks],
  }
}

/**
 * Who I play in the same sittings. A session is plays with no gap over 30
 * minutes; each pair of artists in it gets 1/(n-1), so a 40-artist shuffle of
 * Liked songs barely says anything and a focused hour says a lot. Normalized
 * like a cosine, so it's 0..1 and big artists don't win just for being big.
 * Returns [keyA, keyB, value] for pairs worth keeping.
 */
function coListening(rows, keys) {
  const want = new Set(keys)
  const sorted = rows
    .filter((r) => r.master_metadata_album_artist_name && (r.ms_played || 0) >= STREAM_MS)
    .map((r) => ({ t: Date.parse(r.ts), k: norm(r.master_metadata_album_artist_name) }))
    .filter((r) => Number.isFinite(r.t) && want.has(r.k))
    .sort((a, b) => a.t - b.t)
  const pair = new Map()
  const seen = new Map()
  const flush = (set) => {
    if (set.size < 2) return
    const list = [...set]
    const w = 1 / (list.length - 1)
    for (const k of list) seen.set(k, (seen.get(k) || 0) + w)
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const id = list[i] < list[j] ? `${list[i]}|${list[j]}` : `${list[j]}|${list[i]}`
        pair.set(id, (pair.get(id) || 0) + w)
      }
  }
  let cur = new Set()
  let last = -Infinity
  for (const r of sorted) {
    if (r.t - last > SESSION_GAP) {
      flush(cur)
      cur = new Set()
    }
    cur.add(r.k)
    last = r.t
  }
  flush(cur)
  const out = []
  for (const [id, c] of pair) {
    const [a, b] = id.split('|')
    const v = c / Math.sqrt(seen.get(a) * seen.get(b))
    if (v >= 0.01) out.push([a, b, Math.round(v * 1000) / 1000])
  }
  return out
}

/** artists I mostly skip: started a few times, hardly ever finished */
function dislikedArtists(profile, n = 25) {
  return profile.artists
    .filter((A) => A.starts >= 4 && A.skipRate >= 0.6 && A.full <= Math.max(1, 0.15 * A.starts))
    .sort((a, b) => b.skips - a.skips)
    .slice(0, n)
}

/**
 * The artists that go looking for new ones: my all-time loves plus whatever's
 * been on lately. Weight is love to the 0.4 so the very top one doesn't drown
 * out everyone else (8,000 Drake plays shouldn't bury the jazz corner).
 */
function pickSeeds(profile, { allTime = 40, recent = 20 } = {}) {
  const loved = profile.artists.filter((A) => A.full >= 5)
  const byLove = loved.slice(0, allTime)
  const byRecent = [...loved].sort((a, b) => b.recent - a.recent).filter((A) => A.recent >= 5).slice(0, recent)
  const seen = new Set()
  const out = []
  for (const A of [...byLove, ...byRecent]) {
    if (seen.has(A.key)) continue
    seen.add(A.key)
    out.push(A)
  }
  const max = Math.max(1e-9, ...out.map((A) => A.score))
  return out.map((A) => ({ key: A.key, name: A.name, plays: A.plays, topTrack: A.topTrack, weight: (A.score / max) ** 0.4, mult: 1 }))
}

/**
 * Real taste, not a phase: lots of finished songs over a long stretch (14+
 * months of real listening, and not mostly skipped). A meme summer (Yung Gravy
 * in 2019, 11 months) or a kids' show that was on in the background doesn't make it.
 */
const sustained = (A) => A.full >= 40 && A.activeMonths >= 14 && A.completion >= 0.3

/**
 * Artists I was really into a few years back and have drifted away from, one per
 * year at most: "your 2019 self" seeds.
 */
function eraSeeds(profile, { now = profile.builtFor || Date.now(), n = 6, skip = new Set() } = {}) {
  const thisYear = new Date(now).getFullYear()
  const best = new Map()
  for (const A of profile.artists) {
    const y = A.peakYear
    // (artists that are still regular seeds don't need a throwback slot)
    if (!y || y > thisYear - 3 || A.full < 10 || skip.has(A.key)) continue
    const peak = A.years[y] || 0
    const lately = (A.years[thisYear] || 0) + (A.years[thisYear - 1] || 0)
    if (peak < 15 || lately > 0.1 * peak) continue
    if (!sustained(A)) continue
    if (!best.has(y) || peak > best.get(y).peak) best.set(y, { A, peak })
  }
  return [...best.values()]
    .sort((a, b) => b.peak - a.peak)
    .slice(0, n)
    .map(({ A, peak }) => ({ key: A.key, name: A.name, plays: A.plays, topTrack: A.topTrack, year: A.peakYear, weight: 1, mult: 1, peak }))
}

/**
 * Feedback from earlier weeks, newest last:
 *   { type: 'love' | 'no' | 'soft', artist, mbid?, seeds: [seed names] }
 * Love: the artist joins the seeds, and the seeds that found it get louder.
 * Not for me: the artist's gone for good, its lookalikes count against, and the
 * seeds that suggested it get quieter. A quick skip is half a "not for me", two
 * of them and it's gone too. For a deep cut (a song by an artist I already
 * love) it's only ever about that one song, which the page keeps out itself.
 */
function applyFeedback(seeds, feedback = []) {
  const byKey = new Map(seeds.map((s) => [s.key, { ...s }]))
  const banned = new Set()
  const bannedMbids = new Set()
  const softs = new Map()
  const extraSeeds = []
  const disliked = []
  const mid = seeds.length ? [...seeds].sort((a, b) => a.weight - b.weight)[Math.floor(seeds.length / 2)].weight : 0.5

  for (const f of feedback) {
    const key = norm(f.artist)
    const step = f.type === 'love' ? 1.15 : f.type === 'no' ? 0.85 : f.type === 'soft' ? 0.93 : 1
    for (const s of f.seeds ?? []) {
      const seed = byKey.get(norm(s))
      if (seed) seed.mult = Math.min(1.8, Math.max(0.4, seed.mult * step))
    }
    if (f.type === 'love' && !byKey.has(key) && !extraSeeds.some((s) => s.key === key)) {
      extraSeeds.push({ key, name: f.artist, mbid: f.mbid, plays: 0, weight: mid, mult: 1, loved: true, via: f.seeds ?? [] })
    }
    // turning down one song by an artist I love is about the song, it just doesn't come back
    if ((f.type === 'no' || f.type === 'soft') && f.kind !== 'deep') {
      const n = (softs.get(key) || 0) + (f.type === 'no' ? 2 : 1)
      softs.set(key, n)
      if (n >= 2) {
        banned.add(key)
        if (f.mbid) bannedMbids.add(f.mbid)
      }
      if (f.mbid && !disliked.some((d) => d.mbid === f.mbid)) disliked.push({ key, name: f.artist, mbid: f.mbid, weight: f.type === 'no' ? 1 : 0.5 })
    }
  }
  return { seeds: [...byKey.values(), ...extraSeeds], banned, bannedMbids, disliked }
}

/** one letter apart, the cheap way (no full edit distance needed for "at most one") */
function oneOff(a, b) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1)
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1)
}

/**
 * A known artist spelled slightly differently ("Steve Lacey" on ListenBrainz is
 * the Steve Lacy I play). Only for longer names, short ones are too often
 * really someone else (dodie isn't Odie).
 */
function nearKnown(name, known) {
  const k = norm(name)
  if (k.length < 8) return false
  for (const x of known) if (oneOff(k, x)) return true
  return false
}

/** in the popularity band: enough people listen that it's real, few enough that it's not on every playlist */
function inBand(pop, band) {
  if (!pop) return false
  return pop.users >= band.min && pop.users <= band.max
}

// ListenBrainz people, not Spotify's: Radiohead has ~460k, Boards of Canada ~180k
const DEFAULT_BAND = { min: 150, max: 40_000 }

/**
 * seeds:     [{ key, name, mbid, weight, mult, plays }]
 * disliked:  [{ name, mbid, weight }] (artists I skip, and ones I said no to)
 * similar:   { mbid: [{ artist_mbid, name, comment, score }] } from ListenBrainz
 * known:     Set of norm()'d names I've ever played
 * popularity:{ mbid: { users, listens } }, or null to skip the band (before it's fetched)
 * hn:        Map norm(name) → { people, quote } from the Hacker News list
 */
function scoreCandidates({ seeds, disliked = [], similar, known, banned = new Set(), bannedMbids = new Set(), popularity = null, band = DEFAULT_BAND, hn = new Map(), limit = 120, minSim = 0 }) {
  const seedMbids = new Set(seeds.map((s) => s.mbid).filter(Boolean))
  const cands = new Map()
  const add = (s) => {
    let c = cands.get(s.artist_mbid)
    if (!c) cands.set(s.artist_mbid, (c = { mbid: s.artist_mbid, name: s.name, comment: s.comment || '', score: 0, penalty: 0, from: [] }))
    return c
  }
  for (const seed of seeds) {
    const list = seed.mbid ? similar[seed.mbid] : null
    if (!list?.length) continue
    const max = Math.max(...list.map((s) => s.score)) || 1
    for (const s of list) {
      // the long tail of a list is mostly people who were on one song together
      if (s.score / max < minSim) continue
      const v = (s.score / max) * seed.weight * (seed.mult ?? 1)
      const c = add(s)
      c.score += v
      c.from.push({ name: seed.name, plays: seed.plays, v, loved: !!seed.loved })
      c.bestSim = Math.max(c.bestSim ?? 0, s.score / max)
    }
  }
  for (const d of disliked) {
    const list = d.mbid ? similar[d.mbid] : null
    if (!list?.length) continue
    const max = Math.max(...list.map((s) => s.score)) || 1
    for (const s of list) {
      const c = cands.get(s.artist_mbid)
      if (c) c.penalty += (s.score / max) * (d.weight ?? 1)
    }
  }

  const out = []
  for (const c of cands.values()) {
    const key = norm(c.name)
    if (!key || known.has(key) || banned.has(key) || bannedMbids.has(c.mbid) || seedMbids.has(c.mbid)) continue
    let score = c.score - 0.7 * c.penalty
    if (score <= 0) continue
    const h = hn.get(key)
    if (h) score *= 1 + 0.12 * Math.log2(1 + h.people)
    const pop = popularity ? popularity[c.mbid] : null
    if (popularity && !inBand(pop, band)) continue
    // inside the band, the less known the better, gently (20k listeners scores ~0.8 of 2k)
    if (pop) score /= 1 + 0.25 * Math.log10(Math.max(1, pop.users / 2000))
    const because = c.from
      .sort((a, b) => b.v - a.v)
      .slice(0, 3)
      .map(({ name, plays, loved }) => ({ name, plays, ...(loved ? { loved } : {}) }))
    out.push({
      name: c.name,
      mbid: c.mbid,
      score: Math.round(score * 1000) / 1000,
      because,
      seeds: c.from.length,
      bestSim: Math.round((c.bestSim ?? 0) * 100) / 100,
      ...(c.comment ? { ambiguous: true } : {}),
      ...(pop ? { popularity: pop } : {}),
      ...(h ? { hn: h } : {}),
    })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, limit)
}

/**
 * Two steps out: artists similar to my best new picks that none of my own
 * seeds would have found directly.
 */
function rabbitHoles({ picks, similar, known, banned = new Set(), direct, popularity = null, band = DEFAULT_BAND, limit = 6 }) {
  const top = picks[0]?.score || 1
  const out = new Map()
  for (const p of picks) {
    const list = similar[p.mbid]
    if (!list?.length) continue
    const max = Math.max(...list.map((s) => s.score)) || 1
    for (const s of list) {
      const key = norm(s.name)
      if (!key || known.has(key) || banned.has(key) || direct.has(s.artist_mbid)) continue
      if (popularity && !inBand(popularity[s.artist_mbid], band)) continue
      const v = (p.score / top) * (s.score / max)
      const cur = out.get(s.artist_mbid)
      if (!cur || v > cur.score)
        out.set(s.artist_mbid, {
          name: s.name,
          mbid: s.artist_mbid,
          score: Math.round(v * 1000) / 1000,
          via: p.name,
          because: p.because.slice(0, 1),
          ...(s.comment ? { ambiguous: true } : {}),
          ...(popularity?.[s.artist_mbid] ? { popularity: popularity[s.artist_mbid] } : {}),
        })
    }
  }
  return [...out.values()].sort((a, b) => b.score - a.score).slice(0, limit)
}

// ---- taste groups ----

/**
 * The artists that make up my taste right now, the ones groups are built from:
 * my top artists by weight (mostly current), each with enough finished plays
 * that they're really mine.
 */
function tasteNodes(profile, n = 120) {
  return profile.artists.filter((A) => A.full >= 8).slice(0, n)
}

/**
 * How alike two of my artists are, 0..1, from three things: whether
 * ListenBrainz lists them as similar (both directions, one-way counts for half),
 * whether their similar lists overlap, and whether I play them in the same
 * sittings. Returns a function (keyA, keyB) → weight.
 */
function tasteGraph({ nodes, similar, colisten = [], coScale = 0.4, coWeight = 0.25, sharedWeight = 0.45 }) {
  const byMbid = new Map(nodes.filter((n) => n.mbid).map((n) => [n.mbid, n.key]))
  const lb = new Map()
  const id = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`)
  for (const A of nodes) {
    const list = A.mbid ? similar[A.mbid] : null
    if (!list?.length) continue
    const max = Math.max(...list.map((s) => s.score)) || 1
    for (const s of list) {
      const b = byMbid.get(s.artist_mbid)
      if (!b || b === A.key) continue
      const k = id(A.key, b)
      lb.set(k, (lb.get(k) || 0) + (s.score / max) / 2)
    }
  }
  // and whether their similar lists overlap: two jazz pianists might not list each
  // other, but they both list Bill Evans and Oscar Peterson
  // (an artist on everyone's list, Frank Ocean, Radiohead, says little, so rarer shared names count more)
  const df = new Map()
  for (const A of nodes) for (const s of (A.mbid && similar[A.mbid]) || []) df.set(s.artist_mbid, (df.get(s.artist_mbid) || 0) + 1)
  const idf = (m) => Math.log((nodes.length + 1) / (1 + (df.get(m) || 0)))
  const vec = new Map()
  for (const A of nodes) {
    const list = A.mbid ? similar[A.mbid] : null
    if (!list?.length) continue
    const max = Math.max(...list.map((s) => s.score)) || 1
    const v = new Map([[A.mbid, idf(A.mbid)]])
    for (const s of list) v.set(s.artist_mbid, (s.score / max) * idf(s.artist_mbid))
    let n = 0
    for (const x of v.values()) n += x * x
    vec.set(A.key, { v, n: Math.sqrt(n) })
  }
  const shared = new Map()
  const sharedOf = (a, b) => {
    const k = id(a, b)
    if (shared.has(k)) return shared.get(k)
    const A = vec.get(a)
    const B = vec.get(b)
    let dot = 0
    if (A && B) for (const [m, x] of A.v) dot += x * (B.v.get(m) || 0)
    const r = A && B ? dot / (A.n * B.n) : 0
    shared.set(k, r)
    return r
  }
  const co = new Map(colisten.map(([a, b, v]) => [id(a, b), Math.min(1, v / coScale)]))
  const edge = (a, b) => {
    const k = id(a, b)
    return (1 - coWeight - sharedWeight) * Math.min(1, lb.get(k) || 0) + sharedWeight * sharedOf(a, b) + coWeight * (co.get(k) || 0)
  }
  /** just the ListenBrainz half: do they actually sound alike, whatever I play them with */
  edge.lb = (a, b) => Math.max(Math.min(1, lb.get(id(a, b)) || 0), sharedOf(a, b))
  return edge
}

/**
 * Average-linkage clustering: keep joining the two groups whose members are
 * most alike on average, until no two are alike enough. keys in, groups of keys
 * out, biggest first.
 */
function cluster(keys, edge, threshold) {
  let groups = keys.map((k) => [k])
  // running sums of edges between groups, so a merge is just adding rows
  let sum = groups.map((g, i) => groups.map((h, j) => (i === j ? 0 : edge(g[0], h[0]))))
  for (;;) {
    let best = -1
    let bi = -1
    let bj = -1
    for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++) {
        const v = sum[i][j] / (groups[i].length * groups[j].length)
        if (v > best) {
          best = v
          bi = i
          bj = j
        }
      }
    if (best < threshold || bi < 0) break
    groups[bi] = [...groups[bi], ...groups[bj]]
    for (let k = 0; k < groups.length; k++) {
      sum[bi][k] += sum[bj][k]
      sum[k][bi] = sum[bi][k]
    }
    sum[bi][bi] = 0
    groups.splice(bj, 1)
    sum.splice(bj, 1)
    for (const row of sum) row.splice(bj, 1)
  }
  return groups.sort((a, b) => b.length - a.length)
}

/**
 * My taste groups: clusters of my artists that sound alike and that I play
 * together, big enough to deserve a mix of their own. Leftovers join the group
 * they're closest to, or stay out (they still count in Everything).
 *   nodes: tasteNodes() with mbids filled in
 * Returns groups biggest-now first: { members (keys, by weight), names (top 3
 * right now), now (share of my current listening), all (share all-time) }.
 */
function tasteGroups({ nodes, similar, colisten, threshold = null, minShare = 0.03, maxGroups = 7 }) {
  const edge = tasteGraph({ nodes, similar, colisten })
  // how picky to be about "alike" depends on the person: try a range and keep the
  // one that gives the most real groups (a loose one ties, so groups stay broad)
  const totals = {
    now: nodes.reduce((t, n) => t + n.cur, 0) || 1,
    all: nodes.reduce((t, n) => t + n.all, 0) || 1,
    w: nodes.reduce((t, n) => t + n.score, 0) || 1,
  }
  let groups = []
  let at = threshold
  if (threshold === null) {
    for (let t = 0.04; t <= 0.3 + 1e-9; t += 0.01) {
      const gs = groupsAt(nodes, edge, t, minShare, totals)
      if (gs.length <= maxGroups && gs.length > groups.length) {
        groups = gs
        at = t
      }
    }
  } else groups = groupsAt(nodes, edge, threshold, minShare, totals)

  // one group that swallowed a third of everything (rap and R&B and whatever I
  // played next to them) gets split once, at the loosest point it comes apart
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const out = []
  for (const g of groups) {
    if (g.members.length <= Math.max(30, nodes.length / 3) || groups.length >= maxGroups) {
      out.push(g)
      continue
    }
    let split = null
    for (let t = at + 0.02; t <= 0.5 + 1e-9 && !split; t += 0.01) {
      const sub = groupsAt(
        g.members.map((k) => byKey.get(k)),
        edge,
        t,
        minShare,
        totals,
      )
      if (sub.length >= 2 && out.length + sub.length + (groups.length - 1) <= maxGroups) split = sub
    }
    out.push(...(split ?? [g]))
  }
  return out.sort((a, b) => b.now - a.now)
}

function groupsAt(nodes, edge, threshold, minShare, totals) {
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const raw = cluster(
    nodes.map((n) => n.key),
    edge,
    threshold,
  )
  const totalNow = totals.now
  const totalAll = totals.all
  const totalW = totals.w
  const weightOf = (g) => g.reduce((t, k) => t + byKey.get(k).score, 0)
  // a mix needs a few artists, a real share of my listening, and real sustained taste behind it
  const ok = (g) => g.length >= 3 && weightOf(g) / totalW >= minShare && g.some((k) => sustained(byKey.get(k)))
  const keep = raw.filter(ok).map((g) => ({ core: new Set(g), all: [...g] }))
  for (const g of raw.filter((g) => !ok(g)))
    for (const k of g) {
      // only if it really belongs: alike on average, and sounding like (not just
      // played next to) a few of the group. A leftover in the wrong mix is worse than none
      let best = null
      let bv = threshold * 0.7
      for (const h of keep) {
        const v = h.all.reduce((t, m) => t + edge(k, m), 0) / h.all.length
        const alike = [...h.core].filter((m) => edge.lb(k, m) >= 0.1).length
        if (v > bv && alike >= 2) {
          bv = v
          best = h
        }
      }
      if (best) best.all.push(k)
    }
  return keep
    .map(({ core, all: g }) => {
      const members = g.map((k) => byKey.get(k)).sort((a, b) => b.score - a.score)
      const now = members.reduce((t, n) => t + n.cur, 0) / totalNow
      const all = members.reduce((t, n) => t + n.all, 0) / totalAll
      // named after the core it grew from, never a leftover that joined later
      const names = members.filter((n) => core.has(n.key)).sort((a, b) => b.cur - a.cur).slice(0, 3).map((n) => n.name)
      return { members: members.map((n) => n.key), names, now, all }
    })
    .sort((a, b) => b.now - a.now)
}

/** "Clairo, beabadoobee & Laufey" */
const groupName = (names) => (names.length < 3 ? names.join(' & ') : `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`)

// MusicBrainz genres people agree on, said plainly; anything not here gets no subtitle
const PLAIN = [
  [/^(hip hop|hip-hop|rap|trap|southern hip hop|east coast hip hop|west coast hip hop|conscious hip hop|pop rap|alternative hip hop|abstract hip hop|jazz rap|emo rap|cloud rap|drill)$/, 'rap'],
  [/^bedroom pop$/, 'bedroom pop'],
  [/^(indie pop|chamber pop|art pop)$/, 'indie pop'],
  [/^(dream pop|shoegaze)$/, 'dream pop'],
  [/^(indie rock|alternative rock|garage rock)$/, 'indie rock'],
  [/^(psychedelic pop|psychedelic rock|neo-psychedelia)$/, 'psychedelic'],
  [/^(latin pop|latin|pop latino|latin alternative|rock en español|bolero|mexican|trova|son jarocho|cumbia|reggaeton)$/, 'Latin'],
  [/^(jazz|hard bop|bebop|cool jazz|modal jazz|post-bop|jazz fusion|vocal jazz|jazz pop|bossa nova)$/, 'jazz'],
  [/^city pop$/, 'city pop'],
  [/^(r&b|contemporary r&b|alternative r&b|neo soul|soul)$/, 'R&B'],
  [/^(singer-songwriter|folk|indie folk)$/, 'singer-songwriter'],
  [/^(electronic|house|techno|ambient|idm|downtempo)$/, 'electronic'],
  [/^(pop|dance-pop|electropop|synth-pop)$/, 'pop'],
  [/^(classical|film score|soundtrack)$/, 'soundtracks'],
]
const plainGenre = (g) => PLAIN.find(([re]) => re.test(g.toLowerCase()))?.[1] ?? null

/**
 * A short subtitle for a group, only when it's obvious: the plain genre that at
 * least half of its top artists (with genres on MusicBrainz) share.
 *   genres: [[genre names] for each of the group's top artists]
 */
function groupSubtitle(genres) {
  const tagged = genres.filter((g) => g?.length)
  if (tagged.length < 2) return null
  const count = new Map()
  for (const g of tagged) for (const p of new Set(g.map(plainGenre).filter(Boolean))) count.set(p, (count.get(p) || 0) + 1)
  const [best] = [...count.entries()].sort((a, b) => b[1] - a[1])
  return best && best[1] >= Math.max(2, Math.ceil(tagged.length / 2)) ? best[0] : null
}

/**
 * Similar for real, not just the long tail of one list: found by two or more of
 * my artists, or reasonably high on one's list. This alone doesn't catch every
 * guest on one big track (Adam Levine sits at 0.52 of Kanye's top), the rest
 * get caught when their own Spotify search turns out to be mostly other
 * people's songs (see bestTrack's minOwn).
 */
const reallySimilar = (c, min = 0.3) => c.seeds >= 2 || (c.bestSim ?? 0) >= min

/**
 * Does a candidate's own similar list point back at the group? A guest on one
 * huge song (Adam Levine on a Kanye track) shows up in Kanye's list, but his own
 * list is Maroon 5 and pop radio, none of the group. Sum of similarity to the
 * group's artists, 0..lots.
 */
function ownFit(list, groupMbids) {
  if (!list?.length) return 0
  const max = Math.max(...list.map((s) => s.score)) || 1
  let fit = 0
  for (const s of list) if (groupMbids.has(s.artist_mbid)) fit += s.score / max
  return fit
}

/** popularity tiers inside the band, so a week has some near the seeds' level and some well off the path */
function tierOf(users) {
  if (!users) return 'deep'
  return users >= 10_000 ? 'known' : users >= 2_000 ? 'mid' : 'deep'
}

module.exports = {
  norm,
  titleKey,
  trackKey,
  buildProfile,
  dislikedArtists,
  pickSeeds,
  eraSeeds,
  applyFeedback,
  scoreCandidates,
  rabbitHoles,
  inBand,
  nearKnown,
  sustained,
  tasteNodes,
  tasteGraph,
  cluster,
  tasteGroups,
  groupName,
  groupSubtitle,
  plainGenre,
  ownFit,
  reallySimilar,
  tierOf,
  coListening,
  DEFAULT_BAND,
}
