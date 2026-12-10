// "Your week": a Discover Weekly of my own, rebuilt every Monday (or on reroll).
// The main process (electron/weekly-engine.cjs) knows my history and the music
// graph and hands back new artists with the reasons they were picked. This turns
// them into ~30 songs: Spotify search for each, the most popular song by exactly
// that artist I haven't heard, two searches at a time, cached so a rebuild
// barely touches the API. The week's saved so it stays put all week, and what I
// love or turn down feeds next week's picks.

import { create } from 'zustand'
import { setLiked } from './actions'
import { api, rateLimited } from './api'
import { db } from './db'
import * as N from './normalize'
import { next as nextSong, playUris, usePlayer } from './player'
import { toast } from './toast'
import type { Track } from './types'
import { bestTrack, fillWeek, interleave, norm, planWeek, searchName, searchPages, weekId, weekStart, why, type Candidates, type Kind, type Pick } from './weeklyPick'

export type WeekTrack = Pick & { key: string; track: Track; popularity?: number; why: string; loved?: boolean }

export type Week = {
  id: string
  start: number
  builtAt: number
  roll: number
  tracks: WeekTrack[]
  /** artists already used this week, so a reroll brings new ones */
  used: string[]
  /** how the engine saw things, for the page's small print */
  about: { rows: number; artists: number; since: number }
}

export type Feedback = { type: 'love' | 'no' | 'soft'; artist: string; mbid?: string; seeds: string[]; uri: string; kind: Kind; at: number }

export type Progress = { step: string; done: number; total: number; text: string }

type Bridge = {
  weeklyCandidates?: (opts: { feedback: Feedback[] }) => Promise<Candidates | { error: string }>
  weeklyCheck?: (tracks: { uri: string; name: string; artists: string[] }[]) => Promise<{ heard: boolean; knownArtist: boolean }[]>
  onWeeklyProgress?: (fn: (p: Progress) => void) => void
}
const bridge = (window as any).afterglow as Bridge | undefined
/** the desktop app can build a week, a plain browser can only show one that's already saved */
export const canBuild = !!bridge?.weeklyCandidates

type State = {
  status: 'idle' | 'loading' | 'building' | 'ready' | 'none' | 'error'
  week: Week | null
  progress: Progress | null
  error?: string
  /** the suggestion on show */
  focus: number
}
export const useWeekly = create<State>(() => ({ status: 'idle', week: null, progress: null, focus: 0 }))
const set = useWeekly.setState
const get = useWeekly.getState

bridge?.onWeeklyProgress?.((p) => get().status === 'building' && set({ progress: p }))

// ---- saved bits (Dexie's meta table) ----

const K = { week: 'weekly.week', feedback: 'weekly.feedback', past: 'weekly.past', search: 'weekly.search' }
const metaGet = async <T>(key: string, fallback: T): Promise<T> => ((await db.meta.get(key))?.value as T) ?? fallback
const metaPut = (key: string, value: unknown) => db.meta.put({ key, value })

type Past = { id: string; artists: string[]; deep: string[] }[]

function saveWeek(w: Week) {
  set({ week: w })
  metaPut(K.week, w)
}

// ---- loading / deciding when to build ----

let starting: Promise<void> | null = null
/** Show this week's list, building it first if it's a new week. Safe to call from anywhere, any number of times. */
export function ensureWeek() {
  starting ??= (async () => {
    if (get().status !== 'idle') return
    set({ status: 'loading' })
    const saved = await metaGet<Week | null>(K.week, null)
    if (saved?.tracks?.length) set({ week: saved, status: 'ready' })
    if (saved?.id === weekId()) return
    if (!canBuild) return set({ status: saved ? 'ready' : 'none' })
    await build(false)
  })()
  return starting
}

/** a new week has started while the app was open */
export function weekIsStale() {
  const w = get().week
  return !!w && w.id !== weekId()
}

let building: Promise<void> | null = null
export function reroll() {
  return build(true)
}

function build(again: boolean) {
  if (!canBuild) return Promise.resolve()
  building ??= run(again)
    .catch((e) => {
      console.error('your week', e)
      set({ status: get().week ? 'ready' : 'error', error: String(e?.message ?? e), progress: null })
      if (get().week) toast('Couldn’t build a new week, keeping this one')
    })
    .finally(() => (building = null))
  return building
}

async function run(again: boolean) {
  const old = get().week
  const id = weekId()
  const sameWeek = again && old?.id === id
  const roll = sameWeek ? old!.roll + 1 : 0
  set({ status: 'building', progress: { step: 'reading', done: 0, total: 1, text: 'Reading ten years of listening' }, error: undefined })

  const feedback = await metaGet<Feedback[]>(K.feedback, [])
  const res = await bridge!.weeklyCandidates!({ feedback })
  if ('error' in res) throw new Error(res.error)

  // keep weeks fresh: nobody from the last 4 weeks comes back, and a reroll skips this week's too
  const past = await metaGet<Past>(K.past, [])
  const recent = past.filter((p) => p.id !== id).slice(-4)
  const usedNew = new Set([...recent.flatMap((p) => p.artists), ...(sameWeek ? old!.used : [])])
  const usedDeep = new Set([...recent.slice(-2).flatMap((p) => p.deep), ...(sameWeek ? old!.tracks.filter((t) => t.kind === 'deep').map((t) => norm(t.artist)) : [])])
  const banned = new Set(feedback.filter((f) => f.type === 'no').map((f) => f.uri))

  const plan = planWeek(res, { id, roll, usedNew, usedDeep })
  const total = plan.total
  const seenUris = new Set<string>()
  const say = (n: number) => set({ progress: { step: 'spotify', done: Math.min(n, total), total, text: `Finding them on Spotify (${Math.min(n, total)} of ${total})` } })
  say(0)
  const { found, tried } = await fillWeek(
    plan,
    async (p) => {
      const wt = await find(p, banned, seenUris)
      if (wt) seenUris.add(wt.track.uri)
      return wt
    },
    say,
  )
  if (!found.length) throw new Error('Spotify didn’t have any of this week’s picks')

  const tracks = interleave(found)
  const week: Week = {
    id,
    start: weekStart().getTime(),
    builtAt: Date.now(),
    roll,
    tracks,
    used: [...new Set([...(sameWeek ? old!.used : []), ...tracks.filter((t) => t.kind !== 'deep').map((t) => norm(t.artist))])],
    about: { rows: res.profile.rows, artists: res.profile.artists, since: res.profile.firstTs },
  }
  saveWeek(week)
  metaPut(K.past, [...past.filter((p) => p.id !== id), { id, artists: week.used, deep: tracks.filter((t) => t.kind === 'deep').map((t) => norm(t.artist)) }].slice(-8))
  set({ status: 'ready', progress: null, focus: 0 })
  console.info(`your week: ${tracks.length} songs from ${tried} searches`)
}

// ---- finding a pick on Spotify ----

type Raw = { id: string; uri: string; name: string; popularity?: number; is_playable?: boolean; duration_ms: number; artists: { id: string; name: string }[]; album: any }
type SearchCache = Record<string, { at: number; items: Raw[] }>
let searchCache: SearchCache | null = null
let saveTimer: number | undefined
const MONTH = 30 * 86_400_000

async function search(artist: string, offset = 0): Promise<Raw[]> {
  searchCache ??= await metaGet<SearchCache>(K.search, {})
  const q = `artist:"${searchName(artist)}"`
  const ck = offset ? `${q}@${offset}` : q
  const hit = searchCache[ck]
  if (hit && Date.now() - hit.at < MONTH) return hit.items
  while (rateLimited()) await new Promise((r) => setTimeout(r, 2000))
  const r = await api<any>('/search', { query: { q, type: 'track', limit: 10, offset: offset || undefined } })
  // just what's needed to play and draw it, the raw results are big
  const items: Raw[] = (r?.tracks?.items ?? []).filter(Boolean).map((t: any) => ({
    id: t.id,
    uri: t.uri,
    name: t.name,
    popularity: t.popularity,
    is_playable: t.is_playable,
    duration_ms: t.duration_ms ?? 0,
    explicit: !!t.explicit,
    track_number: t.track_number,
    artists: (t.artists ?? []).map((a: any) => ({ id: a.id, name: a.name })),
    album: { id: t.album?.id, name: t.album?.name, images: t.album?.images ?? [], release_date: t.album?.release_date },
  }))
  searchCache[ck] = { at: Date.now(), items }
  clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => searchCache && metaPut(K.search, searchCache), 1500)
  return items
}

async function find(p: Pick, banned: Set<string>, taken: Set<string>): Promise<WeekTrack | null> {
  for (const offset of searchPages(p.kind)) {
    const items = await search(p.artist, offset)
    if (!items.length) return null
    const hit = await pickFrom(items, p, banned, taken)
    if (hit) return hit
  }
  return null
}

async function pickFrom(items: Raw[], p: Pick, banned: Set<string>, taken: Set<string>): Promise<WeekTrack | null> {
  const checks = (await bridge?.weeklyCheck?.(items.map((t) => ({ uri: t.uri, name: t.name, artists: t.artists.map((a) => a.name) })))) ?? []
  // a "new" artist whose songs come back under a name I already play means MusicBrainz and Spotify disagree, skip it
  const fresh = p.kind !== 'deep'
  const best = bestTrack(items, p.artist, (i) => !!checks[i]?.heard || (fresh && !!checks[i]?.knownArtist) || banned.has(items[i].uri) || taken.has(items[i].uri), {
    // a name a few artists share needs Spotify to clearly know the one I mean
    minOwn: p.ambiguous ? 3 : fresh ? 2 : 1,
  })
  if (!best) return null
  const track = N.track(best)
  if (!track) return null
  return { ...p, key: `${p.kind}:${track.id}`, track, popularity: best.popularity, why: why(p) }
}

// ---- playing ----

export function playWeek(from = 0) {
  const w = get().week
  if (!w?.tracks.length) return
  set({ focus: from })
  return playUris(
    w.tracks.map((t) => t.track.uri),
    from,
  )
}

export const isWeekTrack = (uri?: string | null) => !!uri && !!get().week?.tracks.some((t) => t.track.uri === uri)

// ---- feedback ----

async function remember(f: Omit<Feedback, 'at'>) {
  const list = await metaGet<Feedback[]>(K.feedback, [])
  // a few hundred is years of weeks, older than that stops mattering
  metaPut(K.feedback, [...list, { ...f, at: Date.now() }].slice(-400))
}

const seedsOf = (t: WeekTrack) => [...t.because.map((b) => b.name), ...(t.via ? [t.via] : [])]

export function love(t: WeekTrack) {
  const w = get().week
  if (!w) return
  const on = !t.loved
  setLiked(t.track, on)
  saveWeek({ ...w, tracks: w.tracks.map((x) => (x.key === t.key ? { ...x, loved: on } : x)) })
  if (on) remember({ type: 'love', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind })
}

export function notForMe(t: WeekTrack) {
  const w = get().week
  if (!w) return
  const i = w.tracks.findIndex((x) => x.key === t.key)
  if (i < 0) return
  const tracks = w.tracks.filter((x) => x.key !== t.key)
  saveWeek({ ...w, tracks })
  set({ focus: Math.min(i, Math.max(0, tracks.length - 1)) })
  noed.add(t.track.uri)
  remember({ type: 'no', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind })
  // it's playing right now, so it goes now too
  if (usePlayer.getState().track?.uri === t.track.uri) nextSong()
  toast(t.kind === 'deep' ? `Got it, not that one` : `Got it, less like ${t.artist}`, {
    ms: 5000,
    action: {
      label: 'Undo',
      run: async () => {
        const cur = get().week
        if (!cur) return
        const back = [...cur.tracks]
        back.splice(i, 0, t)
        saveWeek({ ...cur, tracks: back })
        set({ focus: i })
        const list = await metaGet<Feedback[]>(K.feedback, [])
        const j = list.map((f) => f.uri === t.track.uri && f.type === 'no').lastIndexOf(true)
        if (j >= 0) metaPut(K.feedback, list.filter((_, k) => k !== j))
        noed.delete(t.track.uri)
      },
    },
  })
}

// skipping one of the week's songs in its first 30 seconds is a quiet "not really"
const noed = new Set<string>()
const softed = new Set<string>()
usePlayer.subscribe((s, prev) => {
  const was = prev.track
  if (!was || s.track?.uri === was.uri) return
  const w = get().week
  const t = w?.tracks.find((x) => x.track.uri === was.uri)
  if (!t || t.loved || noed.has(was.uri) || softed.has(was.uri)) return
  const heard = prev.paused ? prev.position : prev.position + (performance.now() - prev.stamp)
  if (heard > 1500 && heard < 30_000) {
    softed.add(was.uri)
    remember({ type: 'soft', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind })
  }
})

// ---- opening on launch ----

const LAUNCH_KEY = 'afterglow.openWeek'
export const opensOnLaunch = () => {
  try {
    return localStorage.getItem(LAUNCH_KEY) === '1'
  } catch {
    return false
  }
}
export function setOpensOnLaunch(on: boolean) {
  try {
    localStorage.setItem(LAUNCH_KEY, on ? '1' : '0')
  } catch {}
  toast(on ? 'Afterglow opens on Your week now' : 'Afterglow opens on Home now')
}
