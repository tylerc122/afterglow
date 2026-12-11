// The artist the way Spotify shows one: monthly listeners up top, their popular
// songs with how many times each has been played (both from Spotify's web
// player, since the API took top tracks away), then what's yours: their songs
// in your playlists, ranked by how many playlists they're in. Then the discography.

import { useEffect, useMemo, useState } from 'react'
import { artistFresh, loadArtist } from '../lib/actions'
import { year } from '../lib/format'
import { prefetch } from '../lib/images'
import { useLibrary } from '../lib/library'
import { playContext, playUris } from '../lib/player'
import { fmtPlays, hasPlays, loadAlbumPlays, loadArtistStats, usePlays } from '../lib/plays'
import { link } from '../lib/router'
import type { Track } from '../lib/types'
import { Cover } from '../components/Cover'
import { Hero, useScroller } from '../components/Hero'
import { Icon } from '../components/Icon'
import { TrackList } from '../components/TrackList'
import { Missing, Skeleton } from './Collection'

export function ArtistView({ id }: { id: string }) {
  const artist = useLibrary((s) => s.artists[id])
  const items = useLibrary((s) => s.items)
  const tracks = useLibrary((s) => s.tracks)
  const scroller = useScroller()
  const [err, setErr] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [moreTop, setMoreTop] = useState(false)
  const stats = usePlays((s) => s.artists[id])
  const plays = usePlays((s) => s.plays)

  useEffect(() => {
    if (!artistFresh(id)) loadArtist(id).catch(() => !artist && setErr(true))
  }, [id, artist])
  useEffect(() => {
    loadArtistStats(id)
    setMoreTop(false)
    setShowAll(false)
  }, [id])

  const yours = useMemo(() => {
    const count = new Map<string, number>()
    for (const list of Object.values(items))
      for (const tid of new Set(list.ids)) {
        const t = tracks.get(tid)
        if (t?.artists.some((a) => a.id === id)) count.set(tid, (count.get(tid) ?? 0) + 1)
      }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([tid]) => tracks.get(tid)!)
      .filter(Boolean)
  }, [items, tracks, id])

  const shown = showAll ? yours : yours.slice(0, 8)
  // plays for the library songs come from their albums, one small ask per album
  const shownAlbums = [...new Set(shown.map((t) => t.albumId).filter(Boolean))].join(',')
  useEffect(() => {
    if (!hasPlays || !shownAlbums) return
    for (const a of shownAlbums.split(',')) loadAlbumPlays(a)
  }, [shownAlbums])

  if (err) return <Missing what="artist" />
  if (!artist) return <Skeleton />

  const top = typeof stats === 'object' ? stats.top : []
  const topShown = moreTop ? top : top.slice(0, 5)
  const listeners = typeof stats === 'object' ? stats.monthlyListeners : null
  const play = (t: Track, i: number) => playUris(shown.map((x) => x.uri), i)
  const playTop = (t: Track, i: number) => playUris(topShown.map((x) => x.uri), i)

  return (
    <div className="page">
      <Hero kicker="Artist" title={artist.name} images={artist.images} round>
        <div className="hero-stats">
          {listeners != null && <span>{fmtPlays(listeners)} monthly listeners</span>}
          {artist.genres.slice(0, 3).map((g) => (
            <span key={g}>{g}</span>
          ))}
          {yours.length > 0 && <span>{yours.length} of their songs in your library</span>}
        </div>
      </Hero>

      <div className="actions">
        <button className="play-xl" onClick={() => playContext(artist.uri)} aria-label={`Play ${artist.name}`}>
          <Icon name="play" size={24} />
        </button>
      </div>

      {hasPlays && stats === 'loading' && (
        <section className="section">
          <h2 className="section-title">Popular</h2>
          <div className="pop-loading" aria-hidden>
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="sk sk-row" />
            ))}
          </div>
        </section>
      )}

      {top.length > 0 && (
        <section className="section">
          <h2 className="section-title">Popular</h2>
          <TrackList tracks={topShown} variant="compact" onPlay={playTop} scroller={scroller} plays={plays} />
          {top.length > 5 && (
            <button className="text-btn" onClick={() => setMoreTop(!moreTop)}>
              {moreTop ? 'Show less' : 'See more'}
            </button>
          )}
        </section>
      )}

      {yours.length > 0 && (
        <section className="section">
          <h2 className="section-title">In your library</h2>
          <TrackList tracks={shown} variant="compact" onPlay={play} scroller={scroller} plays={hasPlays ? plays : undefined} />
          {yours.length > 8 && (
            <button className="text-btn" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show less' : `Show all ${yours.length}`}
            </button>
          )}
        </section>
      )}

      {!!artist.albums?.length && (
        <section className="section">
          <h2 className="section-title">Discography</h2>
          <div className="tiles">
            {artist.albums.map((a) => (
              <a key={a.id} className="tile" href={`/album/${a.id}`} onClick={link(`/album/${a.id}`)} onMouseEnter={() => prefetch(a.images.lg)}>
                <Cover images={a.images} size="md" className="tile-art" />
                <div className="tile-name">{a.name}</div>
                <div className="tile-sub">
                  {year(a.releaseDate)} · {a.type}
                </div>
              </a>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
