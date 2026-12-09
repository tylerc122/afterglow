// pulls music recommendations out of hacker news (algolia api): comments with spotify/bandcamp links,
// plus every comment in ask-hn style music threads. writes one comment per line to OUT/comments.jsonl
import fs from 'node:fs'
const OUT = process.argv[2] || '/tmp/afterglow-discover'
fs.mkdirSync(OUT, { recursive: true })
const A = 'https://hn.algolia.com/api/v1'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function get(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return r.json(); if (r.status === 429) await sleep(5000) } catch {}
    await sleep(1000 * (i + 1))
  }
  throw new Error('failed ' + url)
}
const strip = (h) => (h || '').replace(/<p>/g, '\n').replace(/<a [^>]*href="([^"]+)"[^>]*>[^<]*<\/a>/g, ' $1 ').replace(/<[^>]+>/g, '')
  .replace(/&#x2F;/g, '/').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').trim()
const LINK = /https?:\/\/(?:open\.spotify\.com\/[^\s)"\]]+|[a-z0-9-]+\.bandcamp\.com[^\s)"\]]*|(?:www\.)?youtube\.com\/watch[^\s)"\]]+|youtu\.be\/[^\s)"\]]+)/gi
const seen = new Map()
function add(c, via) {
  if (!c || !c.author || seen.has(String(c.id))) return
  const text = strip(c.text || c.comment_text)
  if (!text) return
  seen.set(String(c.id), { id: String(c.id), author: c.author, text, created: c.created_at_i || Math.floor(new Date(c.created_at).getTime() / 1000), story: c.story_title || c._story || null, storyId: c.story_id || c._storyId || null, links: [...new Set(text.match(LINK) || [])], via })
}
// 1) link comments, walked in time windows so each query stays under algolia's 1000-hit cap
async function linkComments(q) {
  const now = Math.floor(Date.now() / 1000)
  let start = 1167609600, step = 86400 * 120
  while (start < now) {
    const end = Math.min(start + step, now)
    const first = await get(`${A}/search_by_date?query=${encodeURIComponent(q)}&tags=comment&numericFilters=created_at_i>=${start},created_at_i<${end}&hitsPerPage=1000`)
    if (first.nbHits > 1000 && step > 86400 * 3) { step = Math.floor(step / 2); continue }
    for (const h of first.hits) add(h, 'link:' + q)
    start = end; if (first.nbHits < 300) step = Math.min(step * 2, 86400 * 365)
    await sleep(150)
  }
}
// 2) music threads: find stories, then pull every comment in them
async function threads() {
  const qs = ['music', 'albums', 'listening to', 'music recommendations', 'jazz', 'programming music', 'music while coding', 'favorite album', 'band', 'songs', 'playlist', 'what music']
  const stories = new Map()
  for (const q of qs) {
    for (let page = 0; page < 5; page++) {
      const r = await get(`${A}/search?query=${encodeURIComponent(q)}&tags=(ask_hn,story)&hitsPerPage=100&page=${page}`)
      for (const h of r.hits) {
        const t = h.title || ''
        if (/\b(music|album|albums|listen|listening|song|songs|band|bands|playlist|jazz|classical|ambient|soundtrack|record|vinyl|artist|musician)\b/i.test(t) && /\?|ask hn|recommend|favorite|what/i.test(t) && (h.num_comments || 0) >= 15) stories.set(h.objectID, { id: h.objectID, title: t, n: h.num_comments })
      }
      if (page >= r.nbPages - 1) break
      await sleep(150)
    }
  }
  console.log('music threads:', stories.size)
  fs.writeFileSync(`${OUT}/threads.json`, JSON.stringify([...stories.values()], null, 1))
  let i = 0
  for (const s of stories.values()) {
    try {
      const tree = await get(`${A}/items/${s.id}`)
      const walk = (n) => { for (const k of n.children || []) { if (k.type === 'comment') add({ ...k, _story: s.title, _storyId: s.id }, 'thread'); walk(k) } }
      walk(tree)
    } catch (e) { console.log('skip', s.id) }
    if (++i % 10 === 0) console.log(`threads ${i}/${stories.size}  comments=${seen.size}`)
    await sleep(200)
  }
}
await threads()
for (const q of ['open.spotify.com', 'bandcamp.com']) { await linkComments(q); console.log(q, 'done, comments=', seen.size) }
fs.writeFileSync(`${OUT}/comments.jsonl`, [...seen.values()].map((c) => JSON.stringify(c)).join('\n') + '\n')
console.log('wrote', seen.size, 'comments')
