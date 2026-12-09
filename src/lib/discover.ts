// Discover: music people on Hacker News keep recommending. The list itself is a
// static file (public/discover.json) built offline, this loads it once and finds
// each item on Spotify, but only for rows you can actually see, two at a time,
// and remembers the answer (found or not) so it never searches for it twice.

import { create } from 'zustand'
import { ApiError, api, rateLimited } from './api'
import { pick } from './discoverMatch'
import { useLibrary } from './library'
import * as N from './normalize'
import type { Images, Track } from './types'

export type Kind = 'album' | 'artist' | 'track'

export type Quote = { user: string; text: string; url: string; date: number; thread: string }

export type DiscoverItem = {
  id: string
  kind: Kind
  artist: string
  title: string | null
  spotify: { type: Kind; id: string } | null
  people: number
  mentions: number
  tags: string[]
  firstSeen: number
  lastSeen: number
  quotes: Quote[]
}

export type DiscoverData = {
  generatedAt: string
  sources: { name: string; comments: number; threads: number }[]
  tags: { id: string; label: string; count: number }[]
  items: DiscoverItem[]
}

// ---- the list ----

type State = { data: DiscoverData | null; error: boolean }
export const useDiscover = create<State>(() => ({ data: null, error: false }))

let loading: Promise<void> | null = null
/** relative to the app's base so it works from the dev server and from dist in the packaged app */
export function loadDiscover() {
  loading ??= fetch(`${import.meta.env.BASE_URL}discover.json`, { cache: 'no-cache' })
    .then((r) => {
      if (!r.ok) throw new Error(String(r.status))
      return r.json()
    })
    .then((data: DiscoverData) => {
      if (!Array.isArray(data?.items)) throw new Error('not a discover list')
      useDiscover.setState({ data, error: false })
    })
    .catch((e) => {
      console.error('discover.json', e)
      loading = null
      useDiscover.setState({ error: true })
    })
  return loading
}

// what you had picked stays picked when you come back to the page
export type Sort = 'people' | 'recent'
type View = { tag: string | null; sort: Sort; q: string; open: Set<string> }
export const useDiscoverView = create<View>(() => ({ tag: null, sort: 'people', q: '', open: new Set() }))

// ---- finding things on Spotify ----

/** a hit, or `miss` when the search came back without anything by that artist */
export type Resolved =
  | { miss: true }
  | { miss?: false; kind: Kind; id: string; uri: string; images: Images; albumId?: string; track?: Track }

const CACHE_KEY = 'afterglow.discover.resolved'

function loadCache(): Record<string, Resolved> {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}')
  } catch {
    return {}
  }
}

export const useResolved = create<Record<string, Resolved>>(loadCache)

let saveTimer: number | undefined
function remember(id: string, r: Resolved) {
  useResolved.setState({ [id]: r })
  clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(useResolved.getState()))
    } catch {}
  }, 800)
}

const MAX_INFLIGHT = 2
const inflight = new Set<string>()
/** failed for some other reason (offline, 5xx), skipped until the app restarts */
const failed = new Set<string>()
let wanted: DiscoverItem[] = []
let retryTimer: number | undefined

/** the rows on screen right now, in order. Replaces whatever was asked for before. */
export function want(items: DiscoverItem[]) {
  wanted = items
  pump()
}

function pump() {
  if (rateLimited()) {
    clearTimeout(retryTimer)
    retryTimer = window.setTimeout(pump, 3000)
    return
  }
  const cache = useResolved.getState()
  while (inflight.size < MAX_INFLIGHT) {
    const next = wanted.find((it) => !cache[it.id] && !inflight.has(it.id) && !failed.has(it.id))
    if (!next) return
    inflight.add(next.id)
    resolve(next)
      .then((r) => remember(next.id, r))
      .catch((e) => {
        // a rate limit isn't this item's fault, it gets another go once things cool off
        if (!(e instanceof ApiError && e.status === 429)) failed.add(next.id)
      })
      .finally(() => {
        inflight.delete(next.id)
        pump()
      })
  }
}

async function resolve(it: DiscoverItem): Promise<Resolved> {
  if (it.spotify) return byId(it.spotify.type, it.spotify.id)
  const type = it.kind
  const q = it.kind === 'artist' ? it.artist : `${it.title} ${it.artist}`
  const r = await api<any>('/search', { query: { q, type, limit: 5 } })
  const results: any[] = r?.[`${type}s`]?.items?.filter(Boolean) ?? []
  const hit = pick(results, it.artist, it.kind === 'artist' ? null : it.title)
  return hit ? fromRaw(type, hit) : { miss: true }
}

async function byId(type: Kind, id: string): Promise<Resolved> {
  // already in the library from an earlier visit, no request needed
  const lib = useLibrary.getState()
  const known = type === 'album' ? lib.albums[id] : type === 'artist' ? lib.artists[id] : null
  if (known) return { kind: type, id, uri: known.uri, images: known.images }
  const raw = await api<any>(`/${type}s/${id}`)
  return fromRaw(type, raw)
}

function fromRaw(type: Kind, raw: any): Resolved {
  if (type === 'track') {
    const t = N.track(raw)
    if (!t) return { miss: true }
    return { kind: 'track', id: t.id, uri: t.uri, images: t.images, albumId: t.albumId, track: t }
  }
  return { kind: type, id: raw.id, uri: raw.uri, images: N.images(raw.images) }
}
