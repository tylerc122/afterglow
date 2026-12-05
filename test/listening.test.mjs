// node --test test/  (node strips the types out of siteListening.ts itself)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { HEARTBEAT_MS, watchForSite } from '../src/lib/siteListening.ts'

const require = createRequire(import.meta.url)
const { createReporter, readConfig } = require('../electron/listening.cjs')

const song = (id, name = `Song ${id}`) => ({
  id,
  uri: `spotify:track:${id}`,
  name,
  artists: [{ id: 'a', name: 'Artist A' }, { id: 'b', name: 'Artist B' }],
  albumId: 'al',
  albumName: 'Album',
  images: { sm: 'https://i.scdn.co/image/sm', md: 'https://i.scdn.co/image/md', lg: 'https://i.scdn.co/image/lg' },
  durationMs: 200_000,
})

function harness(initial = { local: false, track: null, paused: true }) {
  let clock = 1_000_000
  let state = { ...initial, position: 0, stamp: clock }
  const subs = new Set()
  const store = {
    getState: () => state,
    subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
  }
  let beat = null
  const sent = []
  const stop = watchForSite({
    store,
    positionNow: () => (state.paused ? state.position : state.position + (clock - state.stamp)),
    send: (s) => sent.push(s),
    now: () => clock,
    every: (fn) => (beat = fn),
    stopEvery: () => (beat = null),
  })
  return {
    sent,
    stop,
    set(p) {
      state = { ...state, ...p, stamp: clock }
      for (const fn of subs) fn()
    },
    tick(ms) {
      clock += ms
    },
    beat: () => beat?.(),
  }
}

test('nothing goes out while another device plays or the session sits paused', () => {
  const h = harness()
  h.set({ local: false, track: song('1'), paused: false })
  // launching quietly claims yesterday's paused session, that's not listening
  h.set({ local: true, track: song('1'), paused: true, position: 5000 })
  h.beat()
  assert.equal(h.sent.length, 0)
})

test('play, heartbeat, seek, skip, pause each tell the site once', () => {
  const h = harness()
  h.set({ local: true, track: song('1'), paused: false, position: 0 })
  assert.equal(h.sent.length, 1)
  assert.deepEqual(h.sent[0], {
    title: 'Song 1',
    artist: 'Artist A, Artist B',
    album: 'Album',
    albumImageUrl: 'https://i.scdn.co/image/md',
    songUrl: 'https://open.spotify.com/track/1',
    durationMs: 200_000,
    progressMs: 0,
    itemType: 'track',
    isPlaying: true,
    at: 1_000_000,
  })

  // the SDK fires state changes for volume etc, same song on schedule: no push
  h.tick(4000)
  h.set({ position: 4000 })
  assert.equal(h.sent.length, 1)

  h.tick(HEARTBEAT_MS)
  h.beat()
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].progressMs, 4000 + HEARTBEAT_MS)

  // a beat right after a push has nothing new to say
  h.tick(1000)
  h.beat()
  assert.equal(h.sent.length, 2)

  h.set({ position: 150_000 }) // seek
  assert.equal(h.sent.length, 3)
  assert.equal(h.sent[2].progressMs, 150_000)

  h.set({ track: song('2'), position: 0 }) // skip
  assert.equal(h.sent.length, 4)
  assert.equal(h.sent[3].title, 'Song 2')

  h.tick(10_000)
  h.set({ paused: true, position: 10_000 })
  assert.equal(h.sent.length, 5)
  assert.equal(h.sent[4].isPlaying, false)
  assert.equal(h.sent[4].progressMs, 10_000)

  // paused heartbeats and paused fiddling don't go out
  h.beat()
  h.set({ position: 50_000 })
  assert.equal(h.sent.length, 5)

  h.stop()
  h.set({ paused: false })
  h.beat()
  assert.equal(h.sent.length, 5)
})

test('handing playback to another device says it stopped, once', () => {
  const h = harness()
  h.set({ local: true, track: song('1'), paused: false, position: 1000 })
  h.tick(3000)
  h.set({ local: false, track: song('9'), paused: false })
  h.set({ local: false, track: song('9'), paused: false })
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].title, 'Song 1')
  assert.equal(h.sent[1].isPlaying, false)
  assert.equal(h.sent[1].progressMs, 4000)
})

function fakeFetch() {
  const calls = []
  let release = []
  const fetch = (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return new Promise((resolve) => release.push(() => resolve(new Response('{}', { status: 200 }))))
  }
  return {
    fetch,
    calls,
    settle: () => {
      const r = release
      release = []
      r.forEach((f) => f())
      return new Promise((done) => setImmediate(done))
    },
  }
}

const state = (over = {}) => ({
  title: 'Song 1',
  artist: 'A',
  album: 'Al',
  albumImageUrl: 'https://i.scdn.co/image/md',
  songUrl: 'https://open.spotify.com/track/1',
  durationMs: 200_000,
  progressMs: 1000,
  itemType: 'track',
  isPlaying: true,
  at: 0,
  ...over,
})

test('the reporter posts with the secret, one at a time, latest state wins', async () => {
  let clock = 500
  const f = fakeFetch()
  const r = createReporter({ url: 'http://site.test', secret: 's3cret', fetch: f.fetch, now: () => clock, log() {} })
  r.update(state({ at: 0 }))
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, 'http://site.test/api/listening/push')
  assert.equal(f.calls[0].init.method, 'POST')
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer s3cret')
  // progress moved to when it went out, and `at` stays home
  assert.equal(f.calls[0].body.progressMs, 1500)
  assert.equal(f.calls[0].body.sentAt, 500)
  assert.equal('at' in f.calls[0].body, false)

  // three skips while the first is in flight: only the last one follows
  r.update(state({ title: 'Song 2', at: clock }))
  r.update(state({ title: 'Song 3', at: clock }))
  r.update(state({ title: 'Song 4', at: clock }))
  assert.equal(f.calls.length, 1)
  await f.settle()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].body.title, 'Song 4')
  await f.settle()

  // quitting while playing sends a stop, quitting while stopped sends nothing
  clock = 10_500
  const stopped = r.stop()
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].body.isPlaying, false)
  assert.equal(f.calls[2].body.progressMs, 11_000)
  await f.settle()
  await stopped
  r.stop()
  assert.equal(f.calls.length, 3)
})

test('no secret, no pushes; junk from the page is dropped', async () => {
  const f = fakeFetch()
  const off = createReporter({ url: 'http://x', secret: '', fetch: f.fetch })
  assert.equal(off.enabled, false)
  await off.update(state())
  const on = createReporter({ url: 'http://x', secret: 's', fetch: f.fetch, log() {} })
  on.update({ title: 5, isPlaying: true })
  on.update(null)
  assert.equal(f.calls.length, 0)
})

test('a failing site is logged once and never throws', async () => {
  const logs = []
  const r = createReporter({ url: 'http://x', secret: 's', fetch: async () => new Response('', { status: 503 }), log: (m) => logs.push(m) })
  await r.update(state())
  await r.update(state())
  assert.equal(logs.length, 1)
  assert.match(logs[0], /503/)
})

test('config: env beats config.json, url defaults to the live site', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterglow-cfg-'))
  const saved = { ...process.env }
  try {
    delete process.env.AFTERGLOW_SITE_SECRET
    delete process.env.AFTERGLOW_SITE_URL
    assert.deepEqual(readConfig(dir), { secret: '', url: 'https://tylercollo.com' })
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ historyDir: '~/x', site: { secret: 'from-file' } }))
    assert.deepEqual(readConfig(dir), { secret: 'from-file', url: 'https://tylercollo.com' })
    process.env.AFTERGLOW_SITE_SECRET = 'from-env'
    process.env.AFTERGLOW_SITE_URL = 'http://localhost:3112/'
    assert.deepEqual(readConfig(dir), { secret: 'from-env', url: 'http://localhost:3112' })
  } finally {
    process.env = saved
    fs.rmSync(dir, { recursive: true })
  }
})
