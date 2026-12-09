// turns spotify and bandcamp links in the kept comments into {artist, title, kind}, no api keys needed:
// spotify's embed page carries the name and artist, bandcamp's og:title says "Album, by Artist"
// in: OUT/recs.jsonl  out: OUT/links.json (url -> {kind, artist, title, spotify?})
import fs from 'node:fs'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
import { execFile } from 'node:child_process'
const curl = (url) => new Promise((res) => execFile('curl', ['-sL', '--max-time', '20', '-A', UA, url], { maxBuffer: 16 << 20 }, (e, out) => res(e ? '' : out)))
const OUT = process.argv[2] || '/tmp/afterglow-discover'
const cachePath = `${OUT}/links.json`
const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {}
const recs = fs.readFileSync(`${OUT}/recs.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
const dec = (s) => s.replace(/\\u0026/g, '&').replace(/\\u0027/g, "'").replace(/\\"/g, '"').replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"')
function key(u) {
  const s = u.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?(album|track|artist)\/([A-Za-z0-9]{22})/)
  if (s) return { k: `spotify:${s[1]}:${s[2]}`, type: s[1], id: s[2], src: 'spotify' }
  const b = u.match(/https?:\/\/([a-z0-9-]+)\.bandcamp\.com(\/(album|track)\/[a-z0-9-]+)?/i)
  if (b && !/^(www|daily|blog|bandcamp)$/i.test(b[1])) return { k: `bandcamp:${b[1]}${b[2] || ''}`.toLowerCase(), url: `https://${b[1]}.bandcamp.com${b[2] || ''}`, type: b[3] || 'artist', src: 'bandcamp' }
  return null
}
const todo = new Map()
for (const c of recs) for (const u of c.links) { const k = key(u); if (k && !cache[k.k]) todo.set(k.k, k) }
console.log('links to resolve', todo.size)
async function one(k) {
  try {
    if (k.src === 'spotify') {
      const h = await curl(`https://open.spotify.com/embed/${k.type}/${k.id}`)
      const name = (h.match(/"(?:name|title)":"([^"]{1,200})"/) || [])[1], sub = (h.match(/"subtitle":"([^"]{1,200})"/) || [])[1]
      if (!name) return null
      return k.type === 'artist' ? { kind: 'artist', artist: dec(name), title: null, spotify: { type: 'artist', id: k.id } }
        : { kind: k.type, artist: dec((sub || '').split(',')[0].trim()), title: dec(name), spotify: { type: k.type, id: k.id } }
    }
    const h = await curl(k.url)
    const og = dec((h.match(/<meta property="og:title" content="([^"]+)"/) || [])[1] || '')
    if (!og) return null
    if (k.type === 'artist') return { kind: 'artist', artist: og.replace(/\s*\|.*$/, '').trim(), title: null }
    const m = og.match(/^(.*), by (.*)$/)
    return m ? { kind: k.type, artist: m[2].trim(), title: m[1].trim() } : null
  } catch { return null }
}
const list = [...todo.values()]; let i = 0, done = 0
await Promise.all(Array.from({ length: 6 }, async () => {
  while (i < list.length) { const k = list[i++]; cache[k.k] = await one(k); if (++done % 200 === 0) { fs.writeFileSync(cachePath, JSON.stringify(cache)); const p = Math.round(done / list.length * 100); console.log(`[${'#'.repeat(p / 5).padEnd(20)}] ${p}% ${done}/${list.length}`) } await new Promise((r) => setTimeout(r, 120)) }
}))
fs.writeFileSync(cachePath, JSON.stringify(cache))
console.log('resolved', Object.values(cache).filter(Boolean).length, 'of', Object.keys(cache).length)
