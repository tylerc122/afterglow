// Runs the "Your week" engine on the real history, outside the app:
//   node scripts/weekly/run.mjs [out.json] [--cache dir] [--history dir]
// Uses the app's own cache folder by default, so the app's first build after
// this is quick.

import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { createEngine } = require('../../electron/weekly-engine.cjs')

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args.splice(i, 2)[1] : null
}
const support = path.join(os.homedir(), 'Library', 'Application Support', 'Afterglow')
const cacheDir = flag('--cache') ?? support
let dir = flag('--history')
if (!dir) {
  try {
    dir = JSON.parse(fs.readFileSync(path.join(support, 'config.json'), 'utf8')).historyDir?.replace(/^~(?=$|\/)/, os.homedir())
  } catch {}
}
dir ??= path.join(os.homedir(), 'Spotify Data')
const out = args[0] ?? 'candidates.json'
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..')

const engine = createEngine({ dir, cacheDir, hnPath: path.join(root, 'public', 'discover.json') })
const started = Date.now()
let stepStart = Date.now()
let lastStep = ''
const bar = ({ step, done, total, text }) => {
  if (step !== lastStep) {
    if (lastStep) process.stderr.write('\n')
    lastStep = step
    stepStart = Date.now()
  }
  const frac = total ? done / total : 0
  const n = Math.round(frac * 20)
  const el = (Date.now() - stepStart) / 1000
  const left = frac > 0 && frac < 1 ? Math.round((el / frac) * (1 - frac)) : 0
  process.stderr.write(`\r[${'#'.repeat(n)}${'-'.repeat(20 - n)}] ${String(Math.round(frac * 100)).padStart(3)}%  ${text}${left ? `, ~${left}s left` : ''}      `)
}

const result = await engine.build({ onProgress: bar })
process.stderr.write(`\ndone in ${Math.round((Date.now() - started) / 1000)}s\n`)
fs.writeFileSync(out, JSON.stringify(result, null, 2))
console.log(`${result.mixes.length} mixes → ${out}`)
for (const m of result.mixes)
  console.log(
    `  ${m.name}${m.subtitle ? ` (${m.subtitle})` : ''}: ${Math.round(m.now * 100)}% of listening now, ${Math.round(m.all * 100)}% all-time, ${m.size} artists, ${m.newArtists.length} new, ${m.rabbitHoles.length} rabbit holes, ${m.eraPicks.length} throwbacks`,
  )
