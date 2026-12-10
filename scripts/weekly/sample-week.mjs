// Builds a week outside the app, the same way the app does (src/lib/weeklyPick.ts),
// from a candidates file and a Spotify access token, to check the picks hold up
// on real search results:
//   SPOTIFY_TOKEN_FILE=/path/to/token node scripts/weekly/sample-week.mjs candidates.json week.json
// Only searches, never plays or changes anything.

import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bestTrack, fillWeek, interleave, norm, planWeek, searchName, searchPages, weekId, weekStart, why } from '../../src/lib/weeklyPick.ts'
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
    // a name a few artists share needs Spotify to clearly know the one I mean, and someone new has to
    // own a good part of their own search (a guest on other people's songs doesn't)
    minOwn: p.ambiguous ? 3 : fresh ? Math.max(2, Math.ceil(items.length * 0.4)) : 1,
  })
  if (!best) return null
  seen.add(best.uri)
  const track = N.track(best)
  return { ...p, key: `${p.kind}:${track.id}`, track, popularity: best.popularity, why: why(p) }
}

// which mixes: the ones named on the command line (by id), else the top two and Everything
const want = process.argv.slice(4)
const mixes = want.length ? res.mixes.filter((m) => want.includes(m.id)) : [...res.mixes.filter((m) => m.id !== 'all').slice(0, 2), ...res.mixes.filter((m) => m.id === 'all')]
const id = weekId()
const weeks = {}
const usedThisWeek = new Set()
for (const mix of mixes) {
  const plan = planWeek(mix, { id: `${id}:${mix.id}`, roll: 0, usedNew: new Set(usedThisWeek), usedDeep: new Set() })
  const started = Date.now()
  misses.length = 0
  process.stderr.write(`\n${mix.name}\n`)
  const { found, tried } = await fillWeek(plan, find, (n) => {
    const frac = n / plan.total
    const k = Math.round(frac * 20)
    const el = (Date.now() - started) / 1000
    process.stderr.write(`\r[${'#'.repeat(k)}${'-'.repeat(20 - k)}] ${n}/${plan.total} found, ${searches} searches, ~${Math.round((el / Math.max(frac, 0.01)) * (1 - frac))}s left   `)
  })
  process.stderr.write('\n')
  const tracks = interleave(found)
  const used = tracks.filter((t) => t.kind !== 'deep').map((t) => norm(t.artist))
  for (const u of used) usedThisWeek.add(u)
  weeks[mix.id] = { id, mix: mix.id, start: weekStart().getTime(), builtAt: Date.now(), roll: 0, tracks, used, about: { rows: res.profile.rows, artists: res.profile.artists, since: res.profile.firstTs } }
  console.log(`\n## ${mix.name}${mix.subtitle ? ` (${mix.subtitle})` : ''}: ${tracks.length} songs from ${tried} picks tried, ${misses.length} skipped`)
  for (const t of tracks) console.log(`${t.kind.padEnd(6)} ${t.track.artists[0].name} – ${t.track.name}  [${t.tier ?? ''}]  ${t.why}`)
}
fs.writeFileSync(out, JSON.stringify({ candidates: res, weeks }, null, 2))
console.log(`\n${searches} searches → ${out}`)
