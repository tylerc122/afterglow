// The parts of "Your week" that are just deciding: which search result is the
// song, what order the week plays in, and how to say why each one's there.
// No imports so the tests can load it straight from node.

export type Kind = 'new' | 'deep' | 'rabbit' | 'era'

/**
 * Where to look for a pick's song. One page of an artist search is usually
 * enough for someone new; for an artist I love, the first page is the songs I
 * already know, so deep cuts page further in (Spotify's pages overlap and wander
 * a bit, but they do go deeper).
 */
/** MusicBrainz spells with typographic hyphens and quotes ("S‐X", "Cam O’Bi"), Spotify's search wants plain ones */
export const searchName = (artist: string) =>
  artist
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/"/g, '')

export const searchPages = (kind: Kind) => (kind === 'deep' ? [0, 10, 20, 40] : [0])

export type Because = { name: string; plays?: number; loved?: boolean }

/** what the engine knows about a pick before it's found on Spotify */
export type Pick = {
  kind: Kind
  artist: string
  mbid?: string
  because: Because[]
  via?: string
  year?: number
  hn?: { people: number; quote: string; user?: string | null; url?: string | null }
  ambiguous?: boolean
  /** the loved artist's play count, for deep cuts */
  plays?: number
  /** how well known they are, for spreading a week across popularity */
  tier?: 'known' | 'mid' | 'deep'
}

/** lowercase, no accents or punctuation, "&" reads as "and", no leading "the" */
export function norm(s: string) {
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

export function titleKey(s: string) {
  return norm((s || '').replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, ''))
}

type Result = { uri: string; name: string; popularity?: number; duration_ms?: number; is_playable?: boolean; artists?: { name: string }[] }

// a skit or a 40 second intro is nobody's introduction to an artist
const FILLER = /\b(intro|outro|interlude|skit|prelude|reprise|commentary|interview)\b/i
const ALT = /\b(live|remix|remixed|demo|instrumental|karaoke|sped up|slowed|acoustic version|edit)\b/i

/**
 * The song to play for this artist out of up to 10 search results: theirs for
 * sure (the first credited artist is exactly them), something I haven't heard,
 * not filler, and the most popular of what's left. Search results stopped
 * carrying popularity in 2026, but an `artist:"X"` search comes back most
 * popular first anyway, so without the number the order stands in for it.
 * `heard(i)` says whether I've heard result i. `minOwn` is how many of the
 * results have to be theirs before I trust the name is the artist I mean (a
 * lone match is often someone else with the same name). Null when nothing's a
 * sure match, a wrong artist is worse than a missing slot.
 */
export function bestTrack<T extends Result>(results: T[], artist: string, heard: (i: number) => boolean, opts: { minOwn?: number } = {}): T | null {
  const want = norm(artist)
  const theirs = results.map((r, i) => ({ r, i })).filter(({ r }) => norm(r.artists?.[0]?.name ?? '') === want)
  if (theirs.length < (opts.minOwn ?? 1)) return null
  const ok = theirs
    .filter(({ r }) => r.is_playable !== false)
    .filter(({ r }) => (r.duration_ms ?? 180_000) >= 75_000 && !FILLER.test(r.name))
    .filter(({ i }) => !heard(i))
  if (!ok.length) return null
  // the original over a live take or a remix, unless that's all there is
  const plain = ok.filter(({ r }) => !ALT.test(r.name))
  const pool = plain.length ? plain : ok
  pool.sort((a, b) => (b.r.popularity ?? 0) - (a.r.popularity ?? 0) || a.i - b.i)
  return pool[0].r
}

// ---- weeks ----

/** Monday 00:00 local of the week `d` is in */
export function weekStart(d = new Date()) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7))
  return x
}

/** ISO week id, "2026-W50" */
export function weekId(d = new Date()) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const y = t.getUTCFullYear()
  const w = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7)
  return `${y}-W${String(w).padStart(2, '0')}`
}

/** same seed, same numbers, so a week's picks don't change if it's rebuilt */
export function seeded(seed: string) {
  let h = 1779033703 ^ seed.length
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507)
    h = Math.imul(h ^ (h >>> 13), 3266489909)
    h ^= h >>> 16
    return (h >>> 0) / 4294967296
  }
}

/** n items from a list, earlier ones more likely, without repeats */
export function weightedSample<T>(list: T[], n: number, rand: () => number, weight: (x: T, i: number) => number) {
  const pool = list.map((x, i) => ({ x, w: Math.max(1e-6, weight(x, i)) }))
  const out: T[] = []
  while (out.length < n && pool.length) {
    const total = pool.reduce((s, p) => s + p.w, 0)
    let r = rand() * total
    let j = 0
    while (j < pool.length - 1 && (r -= pool[j].w) > 0) j++
    out.push(pool.splice(j, 1)[0].x)
  }
  return out
}

/** at most `max` per key, keeping order; the rest go to the back in case they're needed */
export function capBy<T>(list: T[], key: (x: T) => string, max: number): T[] {
  const n = new Map<string, number>()
  const keep: T[] = []
  const rest: T[] = []
  for (const x of list) {
    const k = key(x)
    const c = n.get(k) ?? 0
    n.set(k, c + 1)
    ;(c < max ? keep : rest).push(x)
  }
  return [...keep, ...rest]
}

/**
 * Order the week so it flows: no two songs found by the same seed back to back,
 * deep cuts and the odd ones spread through instead of bunched at the end, and
 * the best new pick first, since that's the one the page opens on.
 */
export function interleave<T extends { kind: Kind; because: Because[]; artist: string }>(items: T[]): T[] {
  const left = [...items]
  const out: T[] = []
  const counts: Record<Kind, number> = { new: 0, deep: 0, rabbit: 0, era: 0 }
  for (const it of items) counts[it.kind]++
  const placed: Record<Kind, number> = { new: 0, deep: 0, rabbit: 0, era: 0 }
  while (left.length) {
    const pos = out.length
    const recent = out.slice(-2)
    const recentSeeds = new Set(recent.flatMap((r) => [r.artist, ...r.because.map((b) => b.name)].map(norm)))
    let best = 0
    let bestScore = -Infinity
    for (let j = 0; j < left.length; j++) {
      const it = left[j]
      // how far behind its even spread this kind is (deep cuts every ~4th song and so on)
      const due = counts[it.kind] ? ((pos + 1) * counts[it.kind]) / items.length - placed[it.kind] : 0
      const clash = [it.artist, ...it.because.map((b) => b.name)].some((n) => recentSeeds.has(norm(n)))
      const sameKind = recent.at(-1)?.kind === it.kind && it.kind !== 'new'
      const s = due * 2 - (clash ? 3 : 0) - (sameKind ? 2 : 0) - j * 0.01 - (pos === 0 && it.kind !== 'new' ? 10 : 0)
      if (s > bestScore) {
        bestScore = s
        best = j
      }
    }
    const [it] = left.splice(best, 1)
    placed[it.kind]++
    out.push(it)
  }
  return out
}

// ---- planning a week ----

/** what the main process hands back (electron/weekly-engine.cjs) */
export type Tier = 'known' | 'mid' | 'deep'
export type Candidate = {
  name: string
  mbid: string
  score: number
  because: Because[]
  via?: string
  year?: number
  hn?: Pick['hn']
  ambiguous?: boolean
  tier?: Tier
  popularity?: { users: number; listens: number }
}
export type Loved = { name: string; plays: number; full: number; ms: number; last: number }
/** one taste group's mix (or Everything, id "all") */
export type Mix = {
  id: string
  name: string
  subtitle: string | null
  /** its biggest artists right now, the name is made from these */
  names: string[]
  /** its top artists, for the switcher's small print */
  artists: string[]
  size: number
  /** share of my listening now (last year or so) and all-time, 0..1 */
  now: number
  all: number
  newArtists: Candidate[]
  rabbitHoles: Candidate[]
  eraPicks: Candidate[]
  lovedArtists: Loved[]
}
export type Candidates = {
  builtAt: number
  profile: { rows: number; firstTs: number; artists: number }
  mixes: Mix[]
}

export type Lane = { want: number; picks: Pick[] }

const asPick = (kind: Kind, c: Candidate): Pick => ({ kind, artist: c.name, mbid: c.mbid, because: c.because, via: c.via, year: c.year, hn: c.hn, ambiguous: c.ambiguous, tier: c.tier })

/** one artist under two names in one week ("Bill Evans" and "Bill Evans Trio") is one too many */
const SUFFIX = / (trio|quartet|quintet|sextet|band|orchestra|ensemble|and friends|and his orchestra|group)$/
const baseName = (s: string) => norm(s).replace(SUFFIX, '')
export function dropNearDuplicates<T>(list: T[], name: (x: T) => string): T[] {
  const seen: string[] = []
  return list.filter((x) => {
    const b = baseName(name(x))
    if (seen.some((s) => s === b || (Math.min(s.length, b.length) >= 4 && (s.startsWith(b + ' ') || b.startsWith(s + ' '))))) return false
    seen.push(b)
    return true
  })
}

/** how the 20 new artists split across popularity: some near the seeds' level, most in the middle, some way off the path */
export const TIER_SHARE: Record<Tier, number> = { known: 0.3, mid: 0.4, deep: 0.3 }

/**
 * Who to look for this week, in the order to try them, more than needed since
 * some won't be on Spotify: 20 new artists, 8 deep cuts from the mix's own
 * artists I love, one rabbit hole and one throwback. New artists are spread
 * across popularity tiers and across seeds (two per seed at most up front).
 * `usedNew` / `usedDeep` are artists from recent weeks (and this week's, on a
 * reroll, and other mixes this week) so they don't come back.
 */
export function planWeek(
  mix: Pick_<Mix, 'newArtists' | 'rabbitHoles' | 'eraPicks' | 'lovedArtists'>,
  { id, roll, usedNew, usedDeep }: { id: string; roll: number; usedNew: Set<string>; usedDeep: Set<string> },
) {
  const rand = seeded(`${id}:${roll}`)
  const fresh = (c: Candidate) => !usedNew.has(norm(c.name))
  const pool = dropNearDuplicates(mix.newArtists.filter(fresh), (c) => c.name).slice(0, 90)

  // each tier sampled on its own (twice what it needs, some won't be on Spotify), then dealt out in turn
  const want = 20
  const byTier = (t: Tier) => pool.filter((c) => (c.tier ?? 'mid') === t)
  const decks = (['known', 'mid', 'deep'] as Tier[]).map((t) => weightedSample(byTier(t), Math.round(want * TIER_SHARE[t] * 2), rand, (c) => c.score))
  const dealt: Candidate[] = []
  for (let i = 0; decks.some((d) => d.length); i++) {
    // deal in the 30/40/30 ratio: known, mid, deep, mid, known, mid, deep...
    const order = [1, 0, 2, 1, 0, 1, 2, 1, 0, 2]
    const d = decks[order[i % order.length]]
    if (d.length) dealt.push(d.shift()!)
    else {
      const any = decks.find((x) => x.length)
      if (any) dealt.push(any.shift()!)
    }
  }
  // no more than two per seed up front, so one artist's lookalikes don't take the whole week
  const newPool = capBy(dealt, (c) => c.because[0]?.name ?? '', 2)
  const holes = weightedSample(mix.rabbitHoles.filter(fresh), 3, rand, (c) => c.score)
  // one old year per week, taking turns (the next year along if Spotify has none of that one's)
  const years = [...new Set(mix.eraPicks.map((c) => c.year))]
  const from = years.length ? (hash(id) + roll) % years.length : 0
  const order = [...years.slice(from), ...years.slice(0, from)]
  const era = order.flatMap((y) => mix.eraPicks.filter((c) => c.year === y && fresh(c)))
  const deepPool = weightedSample(
    mix.lovedArtists.filter((a) => !usedDeep.has(norm(a.name))),
    14,
    rand,
    (a) => Math.sqrt(a.plays),
  )
  const lanes: Lane[] = [
    { want, picks: newPool.map((c) => asPick('new', c)) },
    { want: 8, picks: deepPool.map((a) => ({ kind: 'deep' as const, artist: a.name, because: [], plays: a.plays })) },
    { want: 1, picks: holes.map((c) => asPick('rabbit', c)) },
    { want: 1, picks: era.map((c) => asPick('era', c)) },
  ]
  // a slot that comes up empty goes to another new artist
  const extra = pool.filter((c) => !dealt.includes(c)).map((c) => asPick('new', c))
  return { lanes, extra, total: lanes.reduce((n, l) => n + l.want, 0) }
}
type Pick_<T, K extends keyof T> = { [P in K]: T[P] }

/** a small stable number from a string */
function hash(s: string) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0
  return h
}

/** an error with `stop` set ends the whole build (Spotify's search is cooling off for hours), anything else just skips that pick */
export class StopBuild extends Error {
  stop = true
}
const stopOrSkip = (e: unknown): null => {
  if (e instanceof StopBuild || (e as any)?.stop) throw e
  return null
}

/**
 * Look the plan up, `lanes` searches at a time across all lanes, each lane
 * stopping once it has enough, then top up from `extra`. `find` resolves a
 * pick to a song or null.
 */
export async function fillWeek<T>(
  plan: { lanes: Lane[]; extra: Pick[]; total: number },
  find: (p: Pick) => Promise<T | null>,
  onFound: (n: number) => void = () => {},
  lanes = 2,
) {
  const found: T[] = []
  const got = new Map(plan.lanes.map((l) => [l, 0]))
  const queue = plan.lanes.flatMap((l) => l.picks.map((p) => ({ lane: l, p })))
  let qi = 0
  let tried = 0
  const worker = async () => {
    while (qi < queue.length) {
      const { lane, p } = queue[qi++]
      if ((got.get(lane) ?? 0) >= lane.want) continue
      tried++
      const t = await find(p).catch(stopOrSkip)
      if (t && (got.get(lane) ?? 0) < lane.want) {
        got.set(lane, (got.get(lane) ?? 0) + 1)
        found.push(t)
        onFound(found.length)
      }
    }
  }
  await Promise.all(Array.from({ length: lanes }, worker))
  for (const p of plan.extra) {
    if (found.length >= plan.total) break
    tried++
    const t = await find(p).catch(stopOrSkip)
    if (t) {
      found.push(t)
      onFound(found.length)
    }
  }
  return { found, tried }
}

// ---- saying why ----

const times = (n?: number) => (n ? `${n.toLocaleString()} ${n === 1 ? 'time' : 'times'}` : '')

/** one plain sentence, the first thing under the song */
export function why(p: Pick): string {
  const [a, b] = p.because
  if (p.kind === 'deep') return p.plays ? `You’ve played ${p.artist} ${times(p.plays)}, never this one` : `A ${p.artist} song you haven’t heard`
  if (p.kind === 'rabbit' && p.via) return a ? `Two steps from ${a.name}, by way of ${p.via}` : `By way of ${p.via}`
  if (p.kind === 'era' && a) return p.year ? `For your ${p.year} self, sounds like ${a.name}` : `Sounds like ${a.name}, from a while back`
  if (p.hn && p.hn.people >= 3 && a) return `${p.hn.people} people on Hacker News swear by them, and they sound like ${a.name}`
  if (a?.loved) return `Because you loved ${a.name} here`
  if (a && b) return `Sounds like ${a.name} and ${b.name}`
  if (a?.plays) return `Because you’ve played ${a.name} ${times(a.plays)}`
  if (a) return `Sounds like ${a.name}`
  return 'New to you'
}

export const KIND_LABEL: Record<Kind, string> = {
  new: 'New to you',
  deep: 'One you haven’t heard',
  rabbit: 'Rabbit hole',
  era: 'From back then',
}
