// merges link lookups and extracted recs into public/discover.json, ranked by distinct recommenders
// usage: node build.mjs OUT_DIR path/to/public/discover.json
import fs from 'node:fs'
const [OUT = '/tmp/afterglow-discover', DEST = 'public/discover.json'] = process.argv.slice(2)
const comments = new Map(fs.readFileSync(`${OUT}/comments.jsonl`, 'utf8').trim().split('\n').map((l) => { const c = JSON.parse(l); return [c.id, c] }))
const recs = fs.readFileSync(`${OUT}/recs.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
const links = fs.existsSync(`${OUT}/links.json`) ? JSON.parse(fs.readFileSync(`${OUT}/links.json`, 'utf8')) : {}
const extracted = new Map()
for (const f of fs.existsSync(`${OUT}/extract`) ? fs.readdirSync(`${OUT}/extract`) : []) for (const l of fs.readFileSync(`${OUT}/extract/${f}`, 'utf8').split('\n')) { if (!l.trim()) continue; try { const x = JSON.parse(l); extracted.set(String(x.id), x.recs || []) } catch {} }
const TAGS = { jazz: 'Jazz', classical: 'Classical', electronic: 'Electronic', ambient: 'Ambient', rock: 'Rock', metal: 'Metal', 'hip-hop': 'Hip-hop', pop: 'Pop', folk: 'Folk', soundtrack: 'Soundtracks', 'soul-rnb': 'Soul & R&B', blues: 'Blues', country: 'Country', world: 'World', experimental: 'Experimental', punk: 'Punk', chiptune: 'Chiptune' }
const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/^the\s+/, '').replace(/\s*[\(\[].*?(remaster|edition|deluxe|live|version|feat).*?[\)\]]/g, '').replace(/\s+-\s+(remaster|remastered).*$/, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim()
const slug = (s) => norm(s).replace(/ /g, '-').slice(0, 80)
function linkRec(u) {
  const s = u.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?(album|track|artist)\/([A-Za-z0-9]{22})/)
  if (s) return links[`spotify:${s[1]}:${s[2]}`] || null
  const b = u.match(/https?:\/\/([a-z0-9-]+)\.bandcamp\.com(\/(album|track)\/[a-z0-9-]+)?/i)
  if (b) { const r = links[`bandcamp:${b[1]}${b[2] || ''}`.toLowerCase()]; return r ? { ...r, tags: r.tags } : null }
  return null
}
const items = new Map()
function bump(key, base, c, tags, nrecs = 1) {
  let it = items.get(key)
  if (!it) items.set(key, (it = { ...base, users: new Set(), mentions: 0, tagCount: {}, quotes: [], firstSeen: Infinity, lastSeen: 0 }))
  if (base.spotify && !it.spotify) it.spotify = base.spotify
  it.mentions++
  for (const t of tags || []) if (TAGS[t]) it.tagCount[t] = (it.tagCount[t] || 0) + 1
  it.firstSeen = Math.min(it.firstSeen, c.created); it.lastSeen = Math.max(it.lastSeen, c.created)
  if (!it.users.has(c.author)) {
    it.users.add(c.author)
    it.quotes.push({ has: c.text.toLowerCase().includes(core(base.title || base.artist)), nrecs, user: c.author, text: quote(c.text, base.title || base.artist), url: `https://news.ycombinator.com/item?id=${c.id}`, date: c.created, thread: c.story || null })
  }
}
const core = (n) => { const w = (n || "").replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((x) => x.length >= 4); return (w.sort((a, b) => b.length - a.length)[0] || n || "").toLowerCase() }
function quote(text, needle) {
  const t = text.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim()
  if (t.length <= 300) return t
  const i = t.toLowerCase().indexOf(core(needle))
  let start = i < 0 ? 0 : Math.max(0, i - 100)
  if (start > 0) { const b = t.slice(0, start).search(/[.!?]\s[^.!?]*$/); start = b >= 0 && start - b < 140 ? b + 2 : t.indexOf(" ", start) + 1 }
  let end = Math.min(t.length, start + 300)
  if (end < t.length) end = t.lastIndexOf(" ", end)
  return (start > 0 ? "…" : "") + t.slice(start, end).trim() + (end < t.length ? "…" : "")
}
for (const c0 of recs) {
  const c = comments.get(c0.id) || c0
  const list = [...(extracted.get(c.id) || [])]
  for (const u of c.links || []) { const r = linkRec(u); if (r && r.artist) list.push(r) }
  const seenHere = new Set()
  for (const r of list) {
    if (!r.artist || norm(r.artist).length < 2 || /^(various artists?|traditional|unknown|va)$/.test(norm(r.artist))) continue
    const a = norm(r.artist)
    // every mention counts toward the artist, albums and tracks also get their own row
    const ak = `artist:${a}`
    if (!seenHere.has(ak)) { seenHere.add(ak); bump(ak, { kind: 'artist', artist: r.artist, title: null, spotify: r.kind === 'artist' ? r.spotify || null : null }, c, r.tags, list.length) }
    if (r.kind !== 'artist' && r.title) {
      const k = `${r.kind}:${a}:${norm(r.title)}`
      if (!seenHere.has(k)) { seenHere.add(k); bump(k, { kind: r.kind, artist: r.artist, title: r.title, spotify: r.spotify || null }, c, r.tags, list.length) }
    }
  }
}
// artists inherit tags from their releases when they had none of their own
const out = []
for (const [key, it] of items) {
  const people = it.users.size
  if (people < 2) continue
  const tags = Object.entries(it.tagCount).sort((a, b) => b[1] - a[1]).filter(([, n], i, arr) => i === 0 || n >= arr[0][1] / 2).slice(0, 2).map(([t]) => t)
  out.push({ id: `${it.kind}--${slug(it.artist)}${it.title ? '--' + slug(it.title) : ''}`, kind: it.kind, artist: it.artist, title: it.title, spotify: it.spotify || null, people, mentions: it.mentions, tags, firstSeen: it.firstSeen, lastSeen: it.lastSeen, quotes: it.quotes.sort((a, b) => b.has - a.has || (a.nrecs > 6) - (b.nrecs > 6) || (b.text.length >= 60) - (a.text.length >= 60) || a.nrecs - b.nrecs || b.date - a.date).slice(0, 5).map(({ nrecs, has, ...q }) => q) })
}
out.sort((a, b) => b.people - a.people || b.mentions - a.mentions || b.lastSeen - a.lastSeen)
const tagCounts = {}
for (const it of out) for (const t of it.tags) tagCounts[t] = (tagCounts[t] || 0) + 1
const threads = fs.existsSync(`${OUT}/threads.json`) ? JSON.parse(fs.readFileSync(`${OUT}/threads.json`, 'utf8')).length : 0
const json = { generatedAt: new Date().toISOString(), sources: [{ name: 'Hacker News', comments: comments.size, threads }], tags: Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, label: TAGS[id], count })), items: out }
fs.writeFileSync(DEST, JSON.stringify(json))
console.log('items', out.length, 'size', (fs.statSync(DEST).size / 1024).toFixed(0) + 'KB')
console.log(out.slice(0, 25).map((x) => `${x.people}  ${x.kind.padEnd(6)} ${x.artist}${x.title ? ' — ' + x.title : ''}  [${x.tags.join(',')}]${x.spotify ? ' ♪' : ''}`).join('\n'))
