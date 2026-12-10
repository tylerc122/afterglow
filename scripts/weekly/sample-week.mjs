// Builds a week outside the app, the same way the app does (src/lib/weeklyPick.ts),
// from a candidates file and a Spotify access token, to check the picks hold up
// on real search results:
//   SPOTIFY_TOKEN_FILE=/path/to/token node scripts/weekly/sample-week.mjs candidates.json week.json
// Only searches, never plays or changes anything.

import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bestTrack, fillWeek, interleave, planWeek, searchName, searchPages, weekId, weekStart, why } from '../../src/lib/weeklyPick.ts'
import * as N from '../../src/lib/normalize.ts'

const require = createRequire(import.meta.url)
const { createEngine } = require('../../electron/weekly-engine.cjs')

const [candFile, out = 'week.json'] = process.argv.slice(2)
const token = fs.readFileSync(process.env.SPOTIFY_TOKEN_FILE, 'utf8').trim()
const res = JSON.parse(fs.readFileSync(candFile, 'utf8'))
const support = path.join(os.homedir(), 'Library', 'Application Support', 'Afterglow')
let dir = path.join(os.homedir(), 'Spotify Data')
try {
  dir = JSON.parse(fs.readFileSync(path.join(support, 'config.json'), 'utf8')).historyDir.replace(/^~(?=$|\/)/, os.homedir())
} catch {}
const engine = createEngine({ dir, cacheDir: support, hnPath: 'public/discover.json' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let searches = 0
async function search(artist, offset = 0) {
  const q = `artist:"${searchName(artist)}"`
  const url = `https://api.spotify.com/v1/search?${new URLSearchParams({ q, type: 'track', limit: '10', ...(offset ? { offset: String(offset) } : {}) })}`
  for (let attempt = 0; attempt < 4; attempt++) {
    searches++
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (r.status === 429) {
      const wait = (Number(r.headers.get('retry-after')) || 2 ** attempt) * 1000 + 250
      process.stderr.write(`\nrate limited, waiting ${Math.round(wait / 1000)}s\n`)
      await sleep(wait)
      continue
    }
    if (!r.ok) throw new Error(`search ${r.status}`)
    const j = await r.json()
    return (j.tracks?.items ?? []).filter(Boolean)
  }
  return []
}

const misses = []
const seen = new Set()
async function find(p) {
  let items = []
  for (const offset of searchPages(p.kind)) {
    items = await search(p.artist, offset)
    if (!items.length) break
    const hit = pickFrom(items, p)
    if (hit) return hit
  }
  misses.push({ kind: p.kind, artist: p.artist, results: items.length, firstArtists: items.slice(0, 3).map((t) => t.artists[0]?.name) })
  return null
}

function pickFrom(items, p) {
  const checks = engine.check(items.map((t) => ({ uri: t.uri, name: t.name, artists: t.artists.map((a) => a.name) })))
  const fresh = p.kind !== 'deep'
  const best = bestTrack(items, p.artist, (i) => checks[i].heard || (fresh && checks[i].knownArtist) || seen.has(items[i].uri), {
    // a name a few artists share needs Spotify to clearly know the one I mean
    minOwn: p.ambiguous ? 3 : fresh ? 2 : 1,
  })
  if (!best) return null
  seen.add(best.uri)
  const track = N.track(best)
  return { ...p, key: `${p.kind}:${track.id}`, track, popularity: best.popularity, why: why(p) }
}

const id = weekId()
const plan = planWeek(res, { id, roll: 0, usedNew: new Set(), usedDeep: new Set() })
const started = Date.now()
const { found, tried } = await fillWeek(plan, find, (n) => {
  const frac = n / plan.total
  const k = Math.round(frac * 20)
  const el = (Date.now() - started) / 1000
  process.stderr.write(`\r[${'#'.repeat(k)}${'-'.repeat(20 - k)}] ${n}/${plan.total} found, ${searches} searches, ~${Math.round((el / Math.max(frac, 0.01)) * (1 - frac))}s left   `)
})
process.stderr.write('\n')
const tracks = interleave(found)
const week = {
  id,
  start: weekStart().getTime(),
  builtAt: Date.now(),
  roll: 0,
  tracks,
  used: tracks.filter((t) => t.kind !== 'deep').map((t) => t.artist.toLowerCase()),
  about: { rows: res.profile.rows, artists: res.profile.artists, since: res.profile.firstTs },
}
fs.writeFileSync(out, JSON.stringify(week, null, 2))
console.log(`${tracks.length} songs from ${tried} picks tried (${searches} searches), ${misses.length} skipped → ${out}`)
for (const t of tracks) console.log(`${t.kind.padEnd(6)} ${t.track.artists[0].name} – ${t.track.name}  (pop ${t.popularity})  ${t.why}`)
console.log('\nskipped:')
for (const m of misses) console.log(`  ${m.kind} ${m.artist}: ${m.results} results, first by ${m.firstArtists.join(' / ')}`)
