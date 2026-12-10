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
      A = { key, name, starts: 0, plays: 0, full: 0, skips: 0, ms: 0, love: 0, skipW: 0, recent: 0, first: t, last: t, years: {}, top: new Map() }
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
    A.skipW += skip ? w : 0
    if (now - t < YEAR) A.recent += v
    const y = new Date(t).getFullYear()
    A.years[y] = (A.years[y] || 0) + v
    A.first = Math.min(A.first, t)
    A.last = Math.max(A.last, t)
    if (v) A.top.set(r.master_metadata_track_name, (A.top.get(r.master_metadata_track_name) || 0) + v)
  }

  const list = [...artists.values()].map((A) => {
    const skipRate = A.starts ? A.skips / A.starts : 0
    // a lot of skipping takes the shine off, but never more than half of it
    const score = A.love * (1 - 0.5 * Math.min(1, skipRate))
    let peakYear = null
    for (const [y, v] of Object.entries(A.years)) if (peakYear === null || v > A.years[peakYear]) peakYear = Number(y)
    const topTrack = [...A.top.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    const { top, ...rest } = A
    return { ...rest, skipRate, score, peakYear, topTrack }
  })
  list.sort((a, b) => b.score - a.score)

  return {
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
    // a phase, not one binge: at least two years with real listening
    if (Object.values(A.years).filter((v) => v >= 10).length < 2) continue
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
      extraSeeds.push({ key, name: f.artist, mbid: f.mbid, plays: 0, weight: mid, mult: 1, loved: true })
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
function scoreCandidates({ seeds, disliked = [], similar, known, banned = new Set(), bannedMbids = new Set(), popularity = null, band = DEFAULT_BAND, hn = new Map(), limit = 120 }) {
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
      const v = (s.score / max) * seed.weight * (seed.mult ?? 1)
      const c = add(s)
      c.score += v
      c.from.push({ name: seed.name, plays: seed.plays, v, loved: !!seed.loved })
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
  DEFAULT_BAND,
}
