// Tells tylercollo.com what's playing, but only when this app is the one
// playing. Spotify's API never reports the Web Playback SDK device, so the
// site can't see it otherwise; any other device (phone, the desktop app) the
// site already sees through Spotify. The main process holds the secret and
// does the posting (electron/listening.cjs), this just says what changed.
//
// No runtime imports on purpose, so node can run it in the tests as-is.

import type { NowTrack } from './player'

export type SiteState = {
  title: string
  artist: string
  album: string
  albumImageUrl?: string
  songUrl?: string
  durationMs: number
  progressMs: number
  itemType: 'track' | 'episode'
  isPlaying: boolean
  /** when progressMs was true, ms since epoch */
  at: number
}

type Store = {
  getState: () => { local: boolean; track: NowTrack | null; paused: boolean }
  subscribe: (fn: () => void) => () => void
}

type Deps = {
  store: Store
  positionNow: () => number
  send: (state: SiteState) => void
  now?: () => number
  every?: (fn: () => void, ms: number) => unknown
  stopEvery?: (handle: any) => void
}

/** the site's own check-in window is 45s, so this keeps a playing song fresh */
export const HEARTBEAT_MS = 20_000
/** a jump this far off the clock is a seek, worth telling the site about */
const SEEK_MS = 3_000

export function watchForSite({
  store,
  positionNow,
  send,
  now = Date.now,
  every = setInterval,
  stopEvery = clearInterval,
}: Deps) {
  let sent: SiteState | null = null
  let sentKey = ''

  const keyOf = (s: SiteState) => `${s.songUrl ?? s.title}|${s.isPlaying}`

  function current(): SiteState | null {
    const s = store.getState()
    if (!s.local || !s.track) return null
    const t = s.track
    const episode = t.uri.startsWith('spotify:episode:')
    return {
      title: t.name,
      artist: t.artists.map((a) => a.name).join(', '),
      album: t.albumName,
      albumImageUrl: t.images.md ?? t.images.sm ?? t.images.lg,
      songUrl: t.id ? `https://open.spotify.com/${episode ? 'episode' : 'track'}/${t.id}` : undefined,
      durationMs: t.durationMs,
      progressMs: Math.round(positionNow()),
      itemType: episode ? 'episode' : 'track',
      isPlaying: !s.paused,
      at: now(),
    }
  }

  /** where the last thing we sent should be by now */
  function expected(s: SiteState) {
    return s.isPlaying ? Math.min(s.progressMs + (now() - s.at), s.durationMs) : s.progressMs
  }

  function push(state: SiteState) {
    sent = state
    sentKey = keyOf(state)
    send(state)
  }

  function check() {
    const cur = current()
    if (!cur) {
      // another device took over, or the player went away: say it stopped, once
      if (sent?.isPlaying) push({ ...sent, isPlaying: false, progressMs: expected(sent), at: now() })
      return
    }
    // a paused song only matters as the end of something we said was playing,
    // not when launching quietly takes over a session paused yesterday
    if (!cur.isPlaying && !sent?.isPlaying) return
    if (keyOf(cur) !== sentKey || Math.abs(cur.progressMs - expected(sent!)) > SEEK_MS) push(cur)
  }

  const unsubscribe = store.subscribe(check)
  // skips a beat right after a real change, which still leaves under 30s between pushes
  const heartbeat = every(() => {
    const cur = current()
    if (cur?.isPlaying && (!sent || now() - sent.at >= HEARTBEAT_MS / 2)) push(cur)
  }, HEARTBEAT_MS)
  check()
  return () => {
    unsubscribe()
    stopEvery(heartbeat)
  }
}
