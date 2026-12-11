// Play counts and monthly listeners, which only Spotify's own web player knows.
// The desktop app's main process asks it (electron/spotify-web.cjs); a plain
// browser just goes without. Counts land in one map by track id, so a song
// whose plays came in on its artist's page still has them on its album page.

import { create } from 'zustand'
import * as N from './normalize'
import type { Track } from './types'

type WebTrack = {
  id: string
  uri: string
  name: string
  playcount: number | null
  durationMs: number
  explicit: boolean
  artists: { id: string; name: string }[]
  albumId: string
  albumName: string
  images: { url: string; width: number | null }[]
}
type WebArtist = { monthlyListeners: number | null; followers: number | null; worldRank: number | null; top: WebTrack[] }
type Err = { error: string }

type Bridge = {
  webArtist?: (id: string) => Promise<WebArtist | Err>
  webAlbum?: (id: string) => Promise<Record<string, number | null> | Err>
}
const bridge = (window as any).afterglow as Bridge | undefined
export const hasPlays = !!bridge?.webArtist

export type ArtistStats = { monthlyListeners: number | null; followers: number | null; worldRank: number | null; top: Track[] }

type State = {
  plays: Record<string, number>
  artists: Record<string, ArtistStats | 'loading' | 'error'>
  albums: Record<string, 'loading' | 'done' | 'error'>
}
export const usePlays = create<State>(() => ({ plays: {}, artists: {}, albums: {} }))
const set = usePlays.setState
const get = usePlays.getState

const addPlays = (pairs: [string, number | null | undefined][]) => {
  const next = { ...get().plays }
  for (const [id, n] of pairs) if (typeof n === 'number' && Number.isFinite(n)) next[id] = n
  set({ plays: next })
}

export async function loadArtistStats(id: string) {
  if (!bridge?.webArtist) return
  const cur = get().artists[id]
  if (cur && cur !== 'error') return
  set({ artists: { ...get().artists, [id]: 'loading' } })
  const r = await bridge.webArtist(id).catch((e) => ({ error: String(e) }))
  if ('error' in r) {
    console.warn('artist stats', r.error)
    set({ artists: { ...get().artists, [id]: 'error' } })
    return
  }
  const top = r.top
    .map((t) =>
      N.track({
        id: t.id,
        uri: t.uri,
        name: t.name,
        duration_ms: t.durationMs,
        explicit: t.explicit,
        artists: t.artists,
        album: { id: t.albumId, name: t.albumName ?? '', images: t.images.map((i) => ({ url: i.url, width: i.width, height: i.width })) },
      }),
    )
    .filter(Boolean) as Track[]
  addPlays(r.top.map((t) => [t.id, t.playcount]))
  set({ artists: { ...get().artists, [id]: { monthlyListeners: r.monthlyListeners, followers: r.followers, worldRank: r.worldRank, top } } })
}

export async function loadAlbumPlays(id: string) {
  if (!bridge?.webAlbum) return
  const cur = get().albums[id]
  if (cur === 'loading' || cur === 'done') return
  set({ albums: { ...get().albums, [id]: 'loading' } })
  const r = await bridge.webAlbum(id).catch((e) => ({ error: String(e) }))
  if ('error' in r) {
    console.warn('album plays', r.error)
    set({ albums: { ...get().albums, [id]: 'error' } })
    return
  }
  addPlays(Object.entries(r as Record<string, number | null>))
  set({ albums: { ...get().albums, [id]: 'done' } })
}

/** 682,767,527, the way Spotify writes them */
export const fmtPlays = (n: number) => n.toLocaleString('en-US')
