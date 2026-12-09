// keeps only comments that actually recommend specific music, using blob's bulk decision model
// in: OUT/comments.jsonl  out: OUT/recs.jsonl (comments with p >= 0.5, plus p)
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
const OUT = process.argv[2] || '/tmp/afterglow-discover'
const all = fs.readFileSync(`${OUT}/comments.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
const done = new Map()
if (fs.existsSync(`${OUT}/filter-cache.jsonl`)) for (const l of fs.readFileSync(`${OUT}/filter-cache.jsonl`, 'utf8').split('\n')) if (l) { const x = JSON.parse(l); done.set(x.id, x.p) }
const todo = all.filter((c) => !done.has(c.id))
const q = { rec: { type: 'noul', instructions: 'Does this Hacker News comment recommend, praise, or share specific music for others to listen to, naming at least one artist, band, composer, album, song, or soundtrack (or linking to one)?', criteria: { true: 'Names or links specific music the commenter suggests or loves.', false: 'Talks about music in general, technology, theory, business, or gear without pointing to specific music to listen to.' } } }
const B = 400
for (let i = 0; i < todo.length; i += B) {
  const batch = todo.slice(i, i + B)
  const items = Object.fromEntries(batch.map((c) => [c.id, (c.story ? `[thread: ${c.story}]\n` : '') + c.text.slice(0, 2000)]))
  let res
  for (let t = 0; t < 3 && !res; t++) { try { res = JSON.parse(execFileSync('blob', ['platform', 'decide', '--json', '@-'], { input: JSON.stringify({ items, questions: q }), maxBuffer: 64 << 20 }).toString()) } catch (e) { console.error('retry', e.message.slice(0, 200)) } }
  if (!res) continue
  const lines = batch.map((c) => JSON.stringify({ id: c.id, p: res.answers?.[c.id]?.rec?.noul ?? null })).join('\n') + '\n'
  fs.appendFileSync(`${OUT}/filter-cache.jsonl`, lines)
  for (const c of batch) done.set(c.id, res.answers?.[c.id]?.rec?.noul ?? null)
  const n = Math.min(i + B, todo.length), pct = Math.round((n / todo.length) * 100)
  console.log(`[${'#'.repeat(pct / 5).padEnd(20)}] ${pct}% ${n}/${todo.length}`)
}
const keep = all.filter((c) => (done.get(c.id) ?? 0) >= 0.5 || c.links.length)
fs.writeFileSync(`${OUT}/recs.jsonl`, keep.map((c) => JSON.stringify({ ...c, p: done.get(c.id) })).join('\n') + '\n')
console.log('kept', keep.length, 'of', all.length)
