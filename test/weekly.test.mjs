// node --test test/  picking songs and ordering the week (src/lib/weeklyPick.ts)
import assert from 'node:assert/strict'
import test from 'node:test'
import { StopBuild, bestTrack, capBy, dropNearDuplicates, fillWeek, interleave, planWeek, searchName, weekId, why } from '../src/lib/weeklyPick.ts'

const tr = (name, artist, extra = {}) => ({ uri: `spotify:track:${name}`, name, duration_ms: 200_000, artists: [{ name: artist }], ...extra })

test('bestTrack takes the first unheard song that is really theirs', () => {
  const results = [tr('Hit', 'Peach Pit'), tr('Other Hit', 'Peach Pit'), tr('Feature', 'Someone Else'), tr('Third', 'Peach Pit')]
  assert.equal(bestTrack(results, 'Peach Pit', () => false).name, 'Hit')
  assert.equal(bestTrack(results, 'Peach Pit', (i) => i === 0).name, 'Other Hit')
  assert.equal(bestTrack(results, 'peach pit', (i) => i < 2).name, 'Third')
})

test('bestTrack skips filler and prefers the original over a live take', () => {
  const results = [tr('Intro', 'X Band'), tr('Song (Live at Home)', 'X Band'), tr('Short', 'X Band', { duration_ms: 40_000 }), tr('Song', 'X Band')]
  assert.equal(bestTrack(results, 'X Band', () => false).name, 'Song')
  assert.equal(bestTrack(results.slice(0, 3), 'X Band', () => false).name, 'Song (Live at Home)')
})

test('bestTrack would rather leave a slot empty than guess the artist', () => {
  // only a feature credit, or one stray match for a name lots of artists share
  assert.equal(bestTrack([tr('A', 'Kanye West'), tr('B', 'Kanye West')], 'Ant Clemons', () => false), null)
  assert.equal(bestTrack([tr('A', 'Little Mix'), tr('B', 'Kong')], 'Kong', () => false, { minOwn: 2 }), null)
  assert.equal(bestTrack([tr('A', 'Kong'), tr('B', 'Kong')], 'Kong', () => false, { minOwn: 2 }).name, 'A')
  assert.equal(bestTrack([tr('A', 'Kong', { is_playable: false })], 'Kong', () => false), null)
})

test('bestTrack uses popularity when Spotify sends it', () => {
  const results = [tr('Less', 'Y', { popularity: 20 }), tr('More', 'Y', { popularity: 60 })]
  assert.equal(bestTrack(results, 'Y', () => false).name, 'More')
})

test('capBy keeps the first few per seed and pushes the rest back', () => {
  const list = ['a1', 'a2', 'a3', 'b1', 'a4', 'b2'].map((id) => ({ id, seed: id[0] }))
  assert.deepEqual(
    capBy(list, (x) => x.seed, 2).map((x) => x.id),
    ['a1', 'a2', 'b1', 'b2', 'a3', 'a4'],
  )
})

test('interleave spreads seeds and kinds out and opens on a new artist', () => {
  const mk = (kind, artist, seed) => ({ kind, artist, because: seed ? [{ name: seed }] : [] })
  const items = [
    mk('deep', 'Drake'),
    mk('new', 'A', 'Drake'),
    mk('new', 'B', 'Drake'),
    mk('new', 'C', 'Clairo'),
    mk('new', 'D', 'Clairo'),
    mk('deep', 'Clairo'),
    mk('rabbit', 'E', 'Laufey'),
    mk('new', 'F', 'Laufey'),
  ]
  const out = interleave(items)
  assert.equal(out.length, items.length)
  assert.equal(out[0].kind, 'new')
  for (let i = 1; i < out.length; i++) {
    const a = [out[i - 1].artist, ...out[i - 1].because.map((b) => b.name)]
    const b = [out[i].artist, ...out[i].because.map((x) => x.name)]
    assert.ok(!a.some((n) => b.includes(n)), `${out[i - 1].artist} then ${out[i].artist}`)
  }
})

test('weekId is the ISO week, Monday to Sunday', () => {
  assert.equal(weekId(new Date(2026, 11, 7)), '2026-W50') // a Monday
  assert.equal(weekId(new Date(2026, 11, 13)), '2026-W50') // that Sunday
  assert.equal(weekId(new Date(2026, 11, 14)), '2026-W51')
  assert.equal(weekId(new Date(2027, 0, 1)), '2026-W53')
})

test('why says it plainly', () => {
  assert.equal(why({ kind: 'new', artist: 'X', because: [{ name: 'Bill Evans', plays: 412 }] }), 'Because you’ve played Bill Evans 412 times')
  assert.equal(why({ kind: 'new', artist: 'X', because: [{ name: 'A' }, { name: 'B' }] }), 'Sounds like A and B')
  assert.equal(why({ kind: 'rabbit', artist: 'X', via: 'Death Grips', because: [{ name: 'MF DOOM' }] }), 'Two steps from MF DOOM, by way of Death Grips')
  assert.equal(why({ kind: 'deep', artist: 'Laufey', plays: 3128, because: [] }), 'You’ve played Laufey 3,128 times, never this one')
  assert.match(why({ kind: 'new', artist: 'X', because: [{ name: 'A' }], hn: { people: 17, quote: '' } }), /^17 people on Hacker News swear by them/)
})

test('searchName turns typographic hyphens and quotes plain', () => {
  assert.equal(searchName('S‐X'), 'S-X')
  assert.equal(searchName('Cam O’Bi'), "Cam O'Bi")
})

test('planWeek skips artists from recent weeks and plans every lane', () => {
  const c = (name, seed) => ({ name, mbid: name, score: 1, because: [{ name: seed }] })
  const res = {
    builtAt: 0,
    profile: { rows: 1, firstTs: 0, artists: 1 },
    newArtists: Array.from({ length: 30 }, (_, i) => c(`New ${i}`, `Seed ${i % 6}`)),
    rabbitHoles: [c('Hole', 'Seed 1')],
    eraPicks: [{ ...c('Old', 'Seed 2'), year: 2018 }],
    lovedArtists: Array.from({ length: 10 }, (_, i) => ({ name: `Loved ${i}`, plays: 100, full: 90, ms: 1, last: 0 })),
  }
  const plan = planWeek(res, { id: '2026-W50', roll: 0, usedNew: new Set(['new 0']), usedDeep: new Set(['loved 0']) })
  const [fresh, deep, hole, era] = plan.lanes
  assert.equal(plan.total, 30)
  assert.ok(!fresh.picks.some((p) => p.artist === 'New 0'))
  assert.ok(!deep.picks.some((p) => p.artist === 'Loved 0'))
  assert.equal(hole.picks[0].artist, 'Hole')
  assert.equal(era.picks[0].year, 2018)
  // same week and roll, same plan
  const again = planWeek(res, { id: '2026-W50', roll: 0, usedNew: new Set(['new 0']), usedDeep: new Set(['loved 0']) })
  assert.deepEqual(
    again.lanes[0].picks.map((p) => p.artist),
    fresh.picks.map((p) => p.artist),
  )
})

test('planWeek spreads new artists across popularity tiers and seeds', () => {
  const c = (name, seed, tier) => ({ name, mbid: name, score: 1, because: [{ name: seed }], tier })
  const tiers = ['known', 'mid', 'deep']
  const mix = {
    newArtists: Array.from({ length: 60 }, (_, i) => c(`N${i}`, `Seed ${i % 12}`, tiers[i % 3])),
    rabbitHoles: [],
    eraPicks: [],
    lovedArtists: [],
  }
  const plan = planWeek(mix, { id: '2026-W50:g:x', roll: 0, usedNew: new Set(), usedDeep: new Set() })
  const first20 = plan.lanes[0].picks.slice(0, 20)
  for (const t of tiers) assert.ok(first20.filter((p) => p.tier === t).length >= 4, t)
  const perSeed = new Map()
  for (const p of first20) perSeed.set(p.because[0].name, (perSeed.get(p.because[0].name) ?? 0) + 1)
  assert.ok(Math.max(...perSeed.values()) <= 2)
})

test('one artist under two names only shows up once', () => {
  assert.deepEqual(
    dropNearDuplicates(['Bill Evans', 'Bill Evans Trio', 'The Bill Evans Trio', 'Bill Withers'], (x) => x),
    ['Bill Evans', 'Bill Withers'],
  )
})

test('a guest on other people’s songs doesn’t pass for their own catalog', () => {
  // Adam Levine's search: mostly Kanye and friends with him featured
  const results = [tr('Heartless', 'Kanye West'), tr('Lost Stars', 'Adam Levine'), tr('Stereo Hearts', 'Gym Class Heroes'), tr('Locked Away', 'R. City'), tr('Yesterday', 'Adam Levine'), tr('Moves Like Jagger', 'Maroon 5'), tr('Gold', 'Kiiara'), tr('Wait', 'Maroon 5')]
  const minOwn = Math.max(2, Math.ceil(results.length * 0.4))
  assert.equal(bestTrack(results, 'Adam Levine', () => false, { minOwn }), null)
})

test('a long rate limit stops the whole build instead of failing every pick', async () => {
  const plan = { lanes: [{ want: 2, picks: [{ kind: 'new', artist: 'A', because: [] }, { kind: 'new', artist: 'B', because: [] }] }], extra: [], total: 2 }
  await assert.rejects(
    fillWeek(plan, async () => {
      throw new StopBuild('cooling off')
    }),
    /cooling off/,
  )
  const { found } = await fillWeek(plan, async (p) => {
    if (p.artist === 'A') throw new Error('just this one')
    return p
  })
  assert.deepEqual(
    found.map((p) => p.artist),
    ['B'],
  )
})
