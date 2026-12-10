// node --test test/  "Your week" taste profile and candidate scoring, on small fixtures
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const T = require('../electron/taste.cjs')

const NOW = Date.parse('2026-12-09T12:00:00Z')
let n = 0
/** one export row; `ms` defaults to a full 3 minute play */
function row(artist, title, { ms = 180_000, end = 'trackdone', skipped = false, ts = '2026-11-01T12:00:00Z', uri } = {}) {
  return {
    ts: new Date(Date.parse(ts) + n++ * 1000).toISOString(),
    ms_played: ms,
    master_metadata_track_name: title,
    master_metadata_album_artist_name: artist,
    spotify_track_uri: uri ?? `spotify:track:${T.norm(artist + title).replace(/ /g, '')}`,
    reason_end: end,
    skipped,
  }
}
const times = (k, f) => Array.from({ length: k }, (_, i) => f(i))

const rows = [
  ...times(40, (i) => row('Bill Evans', `Song ${i % 8}`)),
  ...times(12, (i) => row('Boards of Canada', `Track ${i % 4}`)),
  // started a lot, skipped almost every time
  ...times(10, (i) => row('Loud Band', `Noise ${i}`, { ms: 4_000, end: 'fwdbtn', skipped: true })),
  // heard once for two seconds, still counts as known
  row('Once Skipped', 'Blip', { ms: 2_000, end: 'fwdbtn', skipped: true }),
  // loved back in 2019, gone since
  // four songs a month for a year and a half, 2018 into 2019, then nothing
  ...times(72, (i) => row('Old Flame', `Era ${i % 5}`, { ts: new Date(Date.UTC(2018, Math.floor(i / 4), 10)).toISOString() })),
  // one big week in 2018 and never again is a binge, not an era
  ...times(40, (i) => row('One Binge', `Once ${i % 3}`, { ts: '2018-03-01T12:00:00Z' })),
]

test('profile: loved artists rank first, everyone ever played is known', () => {
  const p = T.buildProfile(rows, { now: NOW })
  assert.equal(p.artists[0].name, 'Bill Evans')
  const known = new Set(p.knownArtists)
  for (const a of ['Bill Evans', 'Boards of Canada', 'Loud Band', 'Once Skipped', 'Old Flame']) assert.ok(known.has(T.norm(a)), a)
  assert.ok(p.knownTracks.includes(T.trackKey('Bill Evans', 'Song 3')))
  // a remaster of a song I know is still a song I know
  assert.ok(p.knownTracks.includes(T.trackKey('Bill Evans', 'Song 3 - 2016 Remaster')))
})

test('profile: skipped artists are disliked, never seeds', () => {
  const p = T.buildProfile(rows, { now: NOW })
  const loud = p.artists.find((A) => A.name === 'Loud Band')
  assert.equal(loud.full, 0)
  assert.equal(loud.skips, 10)
  assert.deepEqual(
    T.dislikedArtists(p).map((A) => A.name),
    ['Loud Band'],
  )
  const seeds = T.pickSeeds(p)
  assert.ok(seeds.some((s) => s.name === 'Bill Evans'))
  assert.ok(!seeds.some((s) => s.name === 'Loud Band' || s.name === 'Once Skipped'))
})

test('profile: a 2019 love I drifted from is an era seed', () => {
  const p = T.buildProfile(rows, { now: NOW })
  const era = T.eraSeeds(p, { now: NOW })
  assert.deepEqual(
    era.map((s) => [s.name, s.year]),
    [['Old Flame', 2018]],
  )
})

test('profile: recent plays count more than old ones', () => {
  const p = T.buildProfile(
    [...times(10, () => row('Then', 'x', { ts: '2017-01-01T00:00:00Z' })), ...times(10, () => row('Now', 'y', { ts: '2026-11-01T00:00:00Z' }))],
    { now: NOW },
  )
  const by = Object.fromEntries(p.artists.map((A) => [A.name, A.score]))
  assert.ok(by.Now > by.Then)
  assert.ok(by.Then > 0)
})

// ---- scoring ----

const seeds = [
  { key: 'bill evans', name: 'Bill Evans', mbid: 'be', plays: 412, weight: 1, mult: 1 },
  { key: 'boards of canada', name: 'Boards of Canada', mbid: 'boc', plays: 90, weight: 0.6, mult: 1 },
]
const similar = {
  be: [
    { artist_mbid: 'known1', name: 'The Boards of Canada', score: 100 }, // known, under a "the"
    { artist_mbid: 'new1', name: 'Quiet Pianist', score: 90 },
    { artist_mbid: 'new2', name: 'Both Sides', score: 50 },
    { artist_mbid: 'star', name: 'Superstar', score: 80 },
    { artist_mbid: 'tiny', name: 'Three Listeners', score: 70 },
  ],
  boc: [
    { artist_mbid: 'new2', name: 'Both Sides', score: 100 },
    { artist_mbid: 'near-loud', name: 'Loud Cousin', score: 60 },
  ],
  loud: [{ artist_mbid: 'near-loud', name: 'Loud Cousin', score: 100 }],
}
const known = new Set(['bill evans', 'boards of canada', 'loud band'])
const popularity = {
  new1: { users: 3000, listens: 90_000 },
  new2: { users: 12_000, listens: 300_000 },
  star: { users: 900_000, listens: 1e9 },
  tiny: { users: 3, listens: 40 },
  'near-loud': { users: 5000, listens: 1e5 },
}

test('candidates: known artists never come back as new', () => {
  const out = T.scoreCandidates({ seeds, similar, known })
  assert.ok(!out.some((c) => c.mbid === 'known1'))
  assert.ok(!out.some((c) => c.mbid === 'be' || c.mbid === 'boc'))
})

test('candidates: found by two seeds beats found by one, and says so', () => {
  const out = T.scoreCandidates({ seeds, similar, known, popularity })
  assert.equal(out[0].name, 'Both Sides')
  assert.deepEqual(
    out[0].because.map((b) => b.name),
    ['Boards of Canada', 'Bill Evans'],
  )
  assert.equal(out[0].because[1].plays, 412)
})

test('candidates: the popularity band drops superstars and near-nobodies', () => {
  const out = T.scoreCandidates({ seeds, similar, known, popularity, band: { min: 150, max: 60_000 } })
  const names = out.map((c) => c.name)
  assert.ok(!names.includes('Superstar'))
  assert.ok(!names.includes('Three Listeners'))
  assert.ok(names.includes('Quiet Pianist'))
  // without popularity numbers yet, nothing's dropped for it
  assert.ok(T.scoreCandidates({ seeds, similar, known }).some((c) => c.name === 'Superstar'))
  assert.ok(!T.inBand(undefined, T.DEFAULT_BAND))
})

test('candidates: sounding like an artist I skip counts against', () => {
  const without = T.scoreCandidates({ seeds, similar, known, popularity })
  const withDislike = T.scoreCandidates({ seeds, similar, known, popularity, disliked: [{ name: 'Loud Band', mbid: 'loud', weight: 1 }] })
  assert.ok(without.some((c) => c.name === 'Loud Cousin'))
  assert.ok(!withDislike.some((c) => c.name === 'Loud Cousin'))
})

test('candidates: hacker news favorites get a bump and carry the quote', () => {
  const hn = new Map([['quiet pianist', { people: 17, quote: 'changed my life' }]])
  const out = T.scoreCandidates({ seeds, similar, known, popularity, hn })
  assert.equal(out[0].name, 'Quiet Pianist')
  assert.equal(out[0].hn.people, 17)
})

test('feedback: not for me bans the artist and quiets the seed, love does the opposite', () => {
  const fb = [
    { type: 'no', artist: 'Quiet Pianist', mbid: 'new1', seeds: ['Bill Evans'] },
    { type: 'love', artist: 'Both Sides', mbid: 'new2', seeds: ['Boards of Canada'] },
  ]
  const r = T.applyFeedback(seeds, fb)
  assert.ok(r.banned.has('quiet pianist'))
  assert.ok(r.bannedMbids.has('new1'))
  assert.equal(r.seeds.find((s) => s.name === 'Bill Evans').mult, 0.85)
  assert.equal(r.seeds.find((s) => s.name === 'Boards of Canada').mult, 1.15)
  assert.ok(r.seeds.some((s) => s.name === 'Both Sides' && s.loved))
  assert.deepEqual(
    r.disliked.map((d) => d.mbid),
    ['new1'],
  )
  const out = T.scoreCandidates({ seeds: r.seeds, similar, known, popularity, banned: r.banned, bannedMbids: r.bannedMbids })
  assert.ok(!out.some((c) => c.name === 'Quiet Pianist'))
})

test('feedback: one quick skip is a nudge, two and the artist is gone', () => {
  const one = T.applyFeedback(seeds, [{ type: 'soft', artist: 'Both Sides', mbid: 'new2', seeds: [] }])
  assert.ok(!one.banned.has('both sides'))
  const two = T.applyFeedback(seeds, [
    { type: 'soft', artist: 'Both Sides', mbid: 'new2', seeds: [] },
    { type: 'soft', artist: 'Both Sides', mbid: 'new2', seeds: [] },
  ])
  assert.ok(two.banned.has('both sides'))
})

test('rabbit holes only find what the seeds would not have', () => {
  const picks = [{ name: 'Both Sides', mbid: 'new2', score: 1, because: [{ name: 'Boards of Canada', plays: 90 }] }]
  const sim = { new2: [{ artist_mbid: 'new1', name: 'Quiet Pianist', score: 100 }, { artist_mbid: 'deep', name: 'Deep Thing', score: 80 }] }
  const out = T.rabbitHoles({ picks, similar: sim, known, direct: new Set(['new1']), popularity: { deep: { users: 400 } } })
  assert.deepEqual(
    out.map((c) => [c.name, c.via]),
    [['Deep Thing', 'Both Sides']],
  )
})

test('a known artist one letter off still counts as known, only for longer names', () => {
  const known = new Set(['steve lacy', 'odie', 'bill evans'])
  assert.ok(T.nearKnown('Steve Lacey', known))
  assert.ok(T.nearKnown('Bill Evans', known))
  assert.ok(!T.nearKnown('dodie', known))
  assert.ok(!T.nearKnown('Steve Reich', known))
})

test('feedback: not for me on a deep cut leaves the loved artist alone', () => {
  const r = T.applyFeedback(seeds, [{ type: 'no', kind: 'deep', artist: 'Bill Evans', seeds: [] }])
  assert.ok(!r.banned.has('bill evans'))
  assert.equal(r.disliked.length, 0)
})

// ---- taste groups ----

const node = (key, mbid, o = {}) => ({ key, name: key, mbid, cur: 10, all: 10, score: 1, full: 100, activeMonths: 20, completion: 0.6, ...o })
const sim = (list) => list.map(([artist_mbid, score]) => ({ artist_mbid, name: artist_mbid, score }))

test('groups: artists that list each other end up together, a meme phase gets no mix', () => {
  const nodes = [
    node('a1', 'A1'), node('a2', 'A2'), node('a3', 'A3'), node('a4', 'A4'),
    node('b1', 'B1'), node('b2', 'B2'), node('b3', 'B3'), node('b4', 'B4'),
    // three artists from one summer: alike, but never sustained
    node('m1', 'M1', { activeMonths: 3 }), node('m2', 'M2', { activeMonths: 3 }), node('m3', 'M3', { activeMonths: 2 }),
  ]
  const ring = (ids) => Object.fromEntries(ids.map((id) => [id, sim(ids.filter((x) => x !== id).map((x) => [x, 100]))]))
  const similar = { ...ring(['A1', 'A2', 'A3', 'A4']), ...ring(['B1', 'B2', 'B3', 'B4']), ...ring(['M1', 'M2', 'M3']) }
  const groups = T.tasteGroups({ nodes, similar, colisten: [] })
  assert.equal(groups.length, 2)
  const sets = groups.map((g) => [...g.members].sort().join(','))
  assert.ok(sets.includes('a1,a2,a3,a4'))
  assert.ok(sets.includes('b1,b2,b3,b4'))
  assert.equal(groups[0].names.length, 3)
})

test('groups: the one I play most now comes first', () => {
  const nodes = [
    ...['a1', 'a2', 'a3'].map((k) => node(k, k.toUpperCase(), { cur: 1, all: 50 })),
    ...['b1', 'b2', 'b3'].map((k) => node(k, k.toUpperCase(), { cur: 30, all: 5 })),
  ]
  const ring = (ids) => Object.fromEntries(ids.map((id) => [id, sim(ids.filter((x) => x !== id).map((x) => [x, 100]))]))
  const groups = T.tasteGroups({ nodes, similar: { ...ring(['A1', 'A2', 'A3']), ...ring(['B1', 'B2', 'B3']) }, colisten: [] })
  assert.deepEqual(
    groups.map((g) => g.members[0][0]),
    ['b', 'a'],
  )
  assert.ok(groups[0].now > groups[1].now)
})

test('groups are named after their biggest artists, with a plain subtitle only when it is obvious', () => {
  assert.equal(T.groupName(['Clairo', 'beabadoobee', 'Laufey']), 'Clairo, beabadoobee & Laufey')
  assert.equal(T.groupName(['Ryo Fukui', 'Lamp']), 'Ryo Fukui & Lamp')
  assert.equal(T.groupSubtitle([['hip hop', 'trap'], ['east coast hip hop'], ['jazz rap'], []]), 'rap')
  assert.equal(T.groupSubtitle([['bedroom pop', 'indie pop'], ['bedroom pop'], ['jazz pop']]), 'bedroom pop')
  assert.equal(T.groupSubtitle([['jazz'], ['indie pop'], ['math rock']]), null)
  assert.equal(T.groupSubtitle([['jazz']]), null)
})

test('real similarity: two seeds, or high on one list, not the long tail of one', () => {
  assert.ok(T.reallySimilar({ seeds: 2, bestSim: 0.1 }))
  assert.ok(T.reallySimilar({ seeds: 1, bestSim: 0.7 }))
  assert.ok(!T.reallySimilar({ seeds: 1, bestSim: 0.2 }))
})

test('sustained taste needs a long stretch of finished plays', () => {
  assert.ok(T.sustained({ full: 200, activeMonths: 30, completion: 0.45 }))
  assert.ok(!T.sustained({ full: 220, activeMonths: 11, completion: 0.5 })) // a meme summer
  assert.ok(!T.sustained({ full: 123, activeMonths: 2, completion: 0.8 })) // kids' show in the background
})

test('co-listening: a focused session says more than a 40-artist shuffle', () => {
  const at = (min) => new Date(Date.UTC(2026, 0, 1, 12, min)).toISOString()
  const r = (artist, min) => ({ ts: at(min), ms_played: 200_000, master_metadata_album_artist_name: artist })
  const rows = [
    // a sitting of just X and Y
    r('X', 0), r('Y', 4), r('X', 8),
    // hours later, one huge shuffle that happens to have X and Z in it
    ...['X', 'Z', ...Array.from({ length: 38 }, (_, i) => `Other ${i}`)].map((a, i) => r(a, 300 + i * 3)),
  ]
  const keys = ['x', 'y', 'z', ...Array.from({ length: 38 }, (_, i) => `other ${i}`)]
  const co = new Map(T.coListening(rows, keys).map(([a, b, v]) => [[a, b].sort().join('|'), v]))
  assert.ok((co.get('x|y') ?? 0) > (co.get('x|z') ?? 0))
})

test('popularity tiers', () => {
  assert.equal(T.tierOf(30_000), 'known')
  assert.equal(T.tierOf(4_000), 'mid')
  assert.equal(T.tierOf(300), 'deep')
})
