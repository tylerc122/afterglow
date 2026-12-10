// "Your week": a Discover Weekly of my own, plus one mix per taste group (my
// indie pop corner, my rap corner...), rebuilt every Monday or on reroll.
// The main process (electron/weekly-engine.cjs) knows my history and the music
// graph and hands back, once a week, every mix's new artists with the reasons
// they were picked. Each mix only becomes ~30 songs the first time it's opened
// that week: Spotify search for each pick, the most popular song by exactly that
// artist I haven't heard, two searches at a time, cached so a rebuild barely
// touches the API. Weeks are saved so they stay put all week, and what I love
// or turn down in any mix feeds next week's picks in all of them.

import { create } from 'zustand'
import { setLiked } from './actions'
import { ApiError, api } from './api'
import { db } from './db'
import * as N from './normalize'
import { next as nextSong, playUris, usePlayer } from './player'
import { toast } from './toast'
import type { Track } from './types'
import {
  StopBuild,
  bestTrack,
  fillWeek,
  interleave,
  norm,
  planWeek,
  searchName,
  searchPages,
  weekId,
  weekStart,
  why,
  type Candidates,
  type Kind,
  type Mix,
  type Pick,
} from './weeklyPick'

export type WeekTrack = Pick & { key: string; track: Track; popularity?: number; why: string; loved?: boolean }

export type Week = {
  id: string
  mix: string
  start: number
  builtAt: number
  roll: number
  tracks: WeekTrack[]
  /** artists already used this week, so a reroll brings new ones */
  used: string[]
  /** how the engine saw things, for the page's small print */
  about: { rows: number; artists: number; since: number }
}

/** a mix as the switcher shows it */
export type MixInfo = { id: string; name: string; subtitle: string | null; names: string[]; artists: string[]; now: number; all: number; size: number }

export type Feedback = { type: 'love' | 'no' | 'soft'; artist: string; mbid?: string; seeds: string[]; uri: string; kind: Kind; mix?: string; at: number }

export type Progress = { step: string; done: number; total: number; text: string }

type Bridge = {
  weeklyCandidates?: (opts: { feedback: Feedback[] }) => Promise<Candidates | { error: string }>
  weeklySeed?: () => Promise<Omit<Week, 'mix'> | null>
  weeklyCheck?: (tracks: { uri: string; name: string; artists: string[] }[]) => Promise<{ heard: boolean; knownArtist: boolean }[]>
  onWeeklyProgress?: (fn: (p: Progress) => void) => void
}
const bridge = (window as any).afterglow as Bridge | undefined
/** the desktop app can build a week, a plain browser can only show one that's already saved */
export const canBuild = !!bridge?.weeklyCandidates

type State = {
  /** the mixes themselves (this week's candidates) */
  status: 'idle' | 'loading' | 'building' | 'ready' | 'none' | 'error'
  mixes: MixInfo[]
  /** the mix on show, and the one that opens first */
  current: string | null
  defaultMix: string | null
  weeks: Record<string, Week>
  /** mixes being turned into songs right now */
  filling: Record<string, Progress>
  /** the current mix's week, kept in step with weeks[current] for anything that only wants "the" week */
  week: Week | null
  progress: Progress | null
  error?: string
  /** the suggestion on show */
  focus: number
}
export const useWeekly = create<State>(() => ({
  status: 'idle',
  mixes: [],
  current: null,
  defaultMix: null,
  weeks: {},
  filling: {},
  week: null,
  progress: null,
  focus: 0,
}))
const set = useWeekly.setState
const get = useWeekly.getState

bridge?.onWeeklyProgress?.((p) => get().status === 'building' && set({ progress: p }))

// ---- saved bits (Dexie's meta table) ----

const K = {
  weeks: 'weekly.weeks',
  candidates: 'weekly.candidates',
  defaultMix: 'weekly.defaultMix',
  feedback: 'weekly.feedback',
  past: 'weekly.past',
  search: 'weekly.search',
}
const metaGet = async <T>(key: string, fallback: T): Promise<T> => ((await db.meta.get(key))?.value as T) ?? fallback
const metaPut = (key: string, value: unknown) => db.meta.put({ key, value })

type Past = { id: string; mix?: string; artists: string[]; deep: string[] }[]
type SavedCandidates = { week: string; data: Candidates }
/** the default is kept with its top artists, since a group's id can shift when my taste does */
type SavedDefault = { id: string; names: string[] }

let candidates: Candidates | null = null

function saveWeek(w: Week) {
  const weeks = { ...get().weeks, [w.mix]: w }
  set({ weeks, ...(get().current === w.mix ? { week: w } : {}) })
  metaPut(K.weeks, weeks)
}

const info = ({ id, name, subtitle, names, artists, now, all, size }: Mix): MixInfo => ({ id, name, subtitle, names, artists, now, all, size })

/** the saved default, or the mix sharing most of its artists, or the one I listen to most */
function resolveDefault(mixes: MixInfo[], saved: SavedDefault | null) {
  if (!mixes.length) return null
  if (saved && mixes.some((m) => m.id === saved.id)) return saved.id
  if (saved) {
    let best: MixInfo | null = null
    let bv = 0
    for (const m of mixes) {
      const v = m.names.filter((n) => saved.names.includes(n)).length + m.artists.filter((n) => saved.names.includes(n)).length * 0.5
      if (v > bv) {
        bv = v
        best = m
      }
    }
    if (best) return best.id
  }
  return mixes[0].id
}

// ---- loading / deciding when to build ----

let starting: Promise<void> | null = null
/**
 * Show this week's mixes, getting this week's candidates first if it's a new
 * week, then the default mix's songs. Safe to call from anywhere, any number of times.
 */
export function ensureWeek() {
  starting ??= (async () => {
    if (get().status !== 'idle') return
    set({ status: 'loading' })
    const [weeks, saved, def] = await Promise.all([
      metaGet<Record<string, Week>>(K.weeks, {}),
      metaGet<SavedCandidates | null>(K.candidates, null),
      metaGet<SavedDefault | null>(K.defaultMix, null),
    ])
    if (saved?.data?.mixes?.length) candidates = saved.data
    const seeded = await bridge?.weeklySeed?.().catch(() => null)
    if (seeded && !weeks.all) {
      weeks.all = { ...seeded, mix: 'all', id: weekId() }
      metaPut(K.weeks, weeks)
    }
    const mixes = candidates?.mixes.map(info) ?? []
    const id = resolveDefault(mixes, def) ?? Object.keys(weeks)[0] ?? null
    set({ weeks, mixes, defaultMix: id, current: get().current ?? id, week: weeks[get().current ?? id ?? ''] ?? null })
    if (saved?.week === weekId() && mixes.length) {
      set({ status: 'ready' })
      await openMix(get().current!)
      return
    }
    if (!canBuild) return set({ status: mixes.length || Object.keys(weeks).length ? 'ready' : 'none' })
    await refreshCandidates()
    if (get().current) await openMix(get().current!)
  })()
  return starting
}

/** a new week has started while the app was open */
export function weekIsStale() {
  const w = get().week
  return !!w && w.id !== weekId()
}

let fetching: Promise<void> | null = null
/** this week's candidates for every mix, from the main process */
function refreshCandidates() {
  if (!canBuild) return Promise.resolve()
  fetching ??= (async () => {
    set({ status: 'building', progress: { step: 'reading', done: 0, total: 1, text: 'Reading ten years of listening' }, error: undefined })
    try {
      const feedback = await metaGet<Feedback[]>(K.feedback, [])
      const res = await bridge!.weeklyCandidates!({ feedback })
      if ('error' in res) throw new Error(res.error)
      if (!res.mixes?.length) throw new Error('No mixes came back')
      candidates = res
      metaPut(K.candidates, { week: weekId(), data: res } satisfies SavedCandidates)
      const mixes = res.mixes.map(info)
      const def = await metaGet<SavedDefault | null>(K.defaultMix, null)
      const defaultMix = resolveDefault(mixes, def)
      const current = get().current && mixes.some((m) => m.id === get().current) ? get().current : defaultMix
      set({ mixes, defaultMix, current, week: get().weeks[current ?? ''] ?? null, status: 'ready', progress: null })
    } catch (e: any) {
      console.error('your week', e)
      set({ status: get().mixes.length ? 'ready' : 'error', error: String(e?.message ?? e), progress: null })
    }
  })().finally(() => (fetching = null))
  return fetching
}

/** switch the page to a mix, turning it into songs if this week's hasn't been yet */
export async function openMix(id: string) {
  const weeks = get().weeks
  set({ current: id, week: weeks[id] ?? null, focus: 0, error: undefined })
  await prepareMix(id)
}

/** make sure a mix has this week's songs, without switching the page to it (Home's card uses this) */
export async function prepareMix(id: string | null) {
  if (!id || get().weeks[id]?.id === weekId() || !canBuild) return
  if (!candidates) await refreshCandidates()
  await fill(id, false)
}

/** pick the mix that opens first, kept for good */
export function setDefaultMix(id: string) {
  const m = get().mixes.find((x) => x.id === id)
  if (!m) return
  set({ defaultMix: id })
  metaPut(K.defaultMix, { id, names: m.names } satisfies SavedDefault)
  toast(`${m.name} opens first now`)
}

export async function reroll(id = get().current) {
  if (!id || !canBuild) return
  // a new Monday since the candidates came in: get fresh ones first
  if (!candidates || (await metaGet<SavedCandidates | null>(K.candidates, null))?.week !== weekId()) await refreshCandidates()
  await fill(id, true)
}

const fills = new Map<string, Promise<void>>()
function fill(id: string, again: boolean) {
  let p = fills.get(id)
  if (!p) {
    p = run(id, again)
      .catch((e) => {
        console.error('your week', id, e)
        toast(get().weeks[id] ? 'Couldn’t build a new week, keeping this one' : 'Couldn’t put this mix together')
        set({ error: String(e?.message ?? e) })
      })
      .finally(() => {
        fills.delete(id)
        const { [id]: _, ...rest } = get().filling
        set({ filling: rest })
      })
    fills.set(id, p)
  }
  return p
}

async function run(mixId: string, again: boolean) {
  const mix = candidates?.mixes.find((m) => m.id === mixId)
  if (!mix || !candidates) throw new Error('That mix isn’t around this week')
  const old = get().weeks[mixId]
  const id = weekId()
  const sameWeek = again && old?.id === id
  const roll = sameWeek ? old!.roll + 1 : 0
  const progress = (n: number, total: number) =>
    set({ filling: { ...get().filling, [mixId]: { step: 'spotify', done: Math.min(n, total), total, text: `Finding them on Spotify (${Math.min(n, total)} of ${total})` } } })

  const feedback = await metaGet<Feedback[]>(K.feedback, [])
  // keep weeks fresh: nobody from this mix's last 4 weeks comes back, a reroll skips
  // this week's too, and an artist already in another mix this week stays there
  const past = await metaGet<Past>(K.past, [])
  const mine = past.filter((p) => (p.mix ?? 'all') === mixId && p.id !== id).slice(-4)
  const others = Object.values(get().weeks).filter((w) => w.mix !== mixId && w.id === id)
  const usedNew = new Set([...mine.flatMap((p) => p.artists), ...(sameWeek ? old!.used : []), ...others.flatMap((w) => w.used)])
  const usedDeep = new Set([
    ...mine.slice(-2).flatMap((p) => p.deep),
    ...(sameWeek ? old!.tracks.filter((t) => t.kind === 'deep').map((t) => norm(t.artist)) : []),
  ])
  const banned = new Set(feedback.filter((f) => f.type === 'no').map((f) => f.uri))
  const otherUris = new Set(others.flatMap((w) => w.tracks.map((t) => t.track.uri)))

  const plan = planWeek(mix, { id: `${id}:${mixId}`, roll, usedNew, usedDeep })
  const seenUris = new Set<string>(otherUris)
  progress(0, plan.total)
  const { found, tried } = await fillWeek(
    plan,
    async (p) => {
      const wt = await find(p, banned, seenUris)
      if (wt) seenUris.add(wt.track.uri)
      return wt
    },
    (n) => progress(n, plan.total),
  )
  if (!found.length) throw new Error('Spotify didn’t have any of this week’s picks')

  const tracks = interleave(found)
  const week: Week = {
    id,
    mix: mixId,
    start: weekStart().getTime(),
    builtAt: Date.now(),
    roll,
    tracks,
    used: [...new Set([...(sameWeek ? old!.used : []), ...tracks.filter((t) => t.kind !== 'deep').map((t) => norm(t.artist))])],
    about: { rows: candidates.profile.rows, artists: candidates.profile.artists, since: candidates.profile.firstTs },
  }
  saveWeek(week)
  if (get().current === mixId) set({ focus: 0 })
  const entry = { id, mix: mixId, artists: week.used, deep: tracks.filter((t) => t.kind === 'deep').map((t) => norm(t.artist)) }
  metaPut(K.past, [...past.filter((p) => !(p.id === id && (p.mix ?? 'all') === mixId)), entry].slice(-60))
  console.info(`your week (${mix.name}): ${tracks.length} songs from ${tried} searches`)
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
  // api() waits out short rate limits itself and gives up on long ones; a long one
  // (Spotify can bench search for hours) ends the whole build instead of every pick failing slowly
  const r = await api<any>('/search', { query: { q, type: 'track', limit: 10, offset: offset || undefined } }).catch((e) => {
    if (e instanceof ApiError && e.status === 429) {
      const min = Number(e.message.match(/(\d+) min/)?.[1] ?? 0)
      // the browser often can't read Retry-After, then api() only knows its own short backoff, so a
      // tiny number here means "spotify didn't say", not "one minute"
      const when = min > 90 ? `about ${Math.round(min / 60)} hours` : min > 5 ? `${min} minutes` : 'a few hours (Spotify didn’t say exactly)'
      throw new StopBuild(`Spotify’s search is taking a break from Afterglow (too many searches), try again in ${when}.`)
    }
    throw e
  })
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
    // a name a few artists share needs Spotify to clearly know the one I mean, and someone new has to
    // own a good part of their own search (a guest on other people's songs doesn't)
    minOwn: p.ambiguous ? 3 : fresh ? Math.max(2, Math.ceil(items.length * 0.4)) : 1,
  })
  if (!best) return null
  const track = N.track(best)
  if (!track) return null
  return { ...p, key: `${p.kind}:${track.id}`, track, popularity: best.popularity, why: why(p) }
}

// ---- playing ----

const allTracks = () => Object.values(get().weeks).flatMap((w) => w.tracks)

export function playWeek(from = 0, mixId = get().current) {
  const w = mixId ? get().weeks[mixId] : null
  if (!w?.tracks.length) return
  if (mixId === get().current) set({ focus: from })
  return playUris(
    w.tracks.map((t) => t.track.uri),
    from,
  )
}

export const isWeekTrack = (uri?: string | null) => !!uri && allTracks().some((t) => t.track.uri === uri)

// ---- feedback (one pool for every mix) ----

async function remember(f: Omit<Feedback, 'at'>) {
  const list = await metaGet<Feedback[]>(K.feedback, [])
  // a few hundred is years of weeks, older than that stops mattering
  metaPut(K.feedback, [...list, { ...f, at: Date.now() }].slice(-400))
}

const seedsOf = (t: WeekTrack) => [...t.because.map((b) => b.name), ...(t.via ? [t.via] : [])]
const weekWith = (t: WeekTrack) => Object.values(get().weeks).find((w) => w.tracks.some((x) => x.key === t.key))

export function love(t: WeekTrack) {
  const on = !t.loved
  setLiked(t.track, on)
  // the same song can sit in two mixes, it's loved in both
  for (const w of Object.values(get().weeks))
    if (w.tracks.some((x) => x.track.uri === t.track.uri)) saveWeek({ ...w, tracks: w.tracks.map((x) => (x.track.uri === t.track.uri ? { ...x, loved: on } : x)) })
  if (on) remember({ type: 'love', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind, mix: weekWith(t)?.mix })
}

export function notForMe(t: WeekTrack) {
  const w = weekWith(t)
  if (!w) return
  const i = w.tracks.findIndex((x) => x.key === t.key)
  const tracks = w.tracks.filter((x) => x.key !== t.key)
  saveWeek({ ...w, tracks })
  if (get().current === w.mix) set({ focus: Math.min(i, Math.max(0, tracks.length - 1)) })
  noed.add(t.track.uri)
  remember({ type: 'no', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind, mix: w.mix })
  // it's playing right now, so it goes now too
  if (usePlayer.getState().track?.uri === t.track.uri) nextSong()
  toast(t.kind === 'deep' ? `Got it, not that one` : `Got it, less like ${t.artist}`, {
    ms: 5000,
    action: {
      label: 'Undo',
      run: async () => {
        const cur = get().weeks[w.mix]
        if (!cur) return
        const back = [...cur.tracks]
        back.splice(i, 0, t)
        saveWeek({ ...cur, tracks: back })
        if (get().current === w.mix) set({ focus: i })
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
  const t = allTracks().find((x) => x.track.uri === was.uri)
  if (!t || t.loved || noed.has(was.uri) || softed.has(was.uri)) return
  const heard = prev.paused ? prev.position : prev.position + (performance.now() - prev.stamp)
  if (heard > 1500 && heard < 30_000) {
    softed.add(was.uri)
    remember({ type: 'soft', artist: t.artist, mbid: t.mbid, seeds: seedsOf(t), uri: t.track.uri, kind: t.kind, mix: weekWith(t)?.mix })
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
