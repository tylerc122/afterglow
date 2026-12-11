// Your week. A row of mixes up top (one per taste group, the one I live in
// first, plus Everything), then one suggestion from the mix, big, with why it's
// there and the three things you'd do with it (play, love, not for me). The
// whole week sits under it as a list you can play straight through.
// Keys: space plays, → next, L love, X not for me.

import { memo, useEffect, useRef } from 'react'
import { useAmbient } from '../lib/ambient'
import { getPalette } from '../lib/colors'
import { time } from '../lib/format'
import { toggle, usePlayer } from '../lib/player'
import { link } from '../lib/router'
import { useUI } from '../lib/ui'
import { canBuild, ensureWeek, love, notForMe, openMix, playWeek, reroll, setDefaultMix, useWeekly, weekIsStale, type MixInfo, type WeekTrack } from '../lib/weekly'
import { KIND_LABEL } from '../lib/weeklyPick'
import { Cover } from '../components/Cover'
import { Icon } from '../components/Icon'

const weekOf = (start: number) => new Date(start).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })

export function YourWeek() {
  const week = useWeekly((s) => s.week)
  const status = useWeekly((s) => s.status)
  const current = useWeekly((s) => s.current)
  const filling = useWeekly((s) => (s.current ? s.filling[s.current] : undefined))
  const mixes = useWeekly((s) => s.mixes)
  const focus = useWeekly((s) => s.focus)
  const playingUri = usePlayer((s) => s.track?.uri)
  const titleRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    // (a new Monday gets new candidates and fresh mixes on its own, see ensureWeek)
    ensureWeek()
    const c = useWeekly.getState().current
    if (weekIsStale() && c) openMix(c)
  }, [])

  // the title slides into the top bar once it scrolls away
  useEffect(() => {
    useUI.setState({ topTitle: 'Your week', showTopTitle: false })
    const t = titleRef.current
    const scroller = document.querySelector('.main')
    if (!t || !scroller) return
    const io = new IntersectionObserver(([e]) => useUI.setState({ showTopTitle: !e.isIntersecting }), { root: scroller, rootMargin: '-64px 0px 0px 0px' })
    io.observe(t)
    return () => {
      io.disconnect()
      useUI.setState({ showTopTitle: false })
    }
  }, [])

  const tracks = week?.tracks ?? []
  const shown = week && week.mix === current ? tracks[Math.min(focus, tracks.length - 1)] : undefined

  // the suggestion on show follows the music while the week's playing
  useEffect(() => {
    const i = tracks.findIndex((t) => t.track.uri === playingUri)
    if (i >= 0 && i !== useWeekly.getState().focus) useWeekly.setState({ focus: i })
  }, [playingUri, week])

  // with nothing playing, the suggestion's cover lights the room
  useEffect(() => {
    let alive = true
    const art = shown?.track.images.sm
    if (art) getPalette(art).then((p) => alive && useAmbient.setState({ page: p }))
    return () => {
      alive = false
    }
  }, [shown?.track.images.sm])
  useEffect(() => () => useAmbient.setState({ page: null }), [])

  useWeekKeys()

  const counts = { new: 0, deep: 0, odd: 0 }
  for (const t of tracks) t.kind === 'new' ? counts.new++ : t.kind === 'deep' ? counts.deep++ : counts.odd++

  return (
    <div className="page wk">
      <header className="wk-head">
        <div className="kicker">{week ? `Week of ${weekOf(week.start)} · ${mixes.length} mixes` : 'Every Monday'}</div>
        <h1 className="display display-md" ref={titleRef}>
          Your week
        </h1>
        <nav className="wk-tabs">
          <a href="/week" className="on" onClick={link('/week')}>
            Picked for you
          </a>
          <a href="/discover" onClick={link('/discover')}>
            What Hacker News recommends
          </a>
        </nav>
      </header>

      {mixes.length > 0 && <Mixes mixes={mixes} />}

      {shown && !filling ? (
        <Focus t={shown} n={tracks.indexOf(shown)} total={tracks.length} />
      ) : (
        <Empty />
      )}

      {shown && !filling && (
        <section className="section wk-list-sec" key={current ?? ''}>
          <div className="wk-list-head">
            <div>
              <h2 className="section-title">The whole week</h2>
              <p className="section-sub">
                {counts.new} from artists you’ve never played, {counts.deep} you haven’t heard from artists you love
                {counts.odd ? `, ${counts.odd} a bit further out` : ''}
              </p>
            </div>
            <div className="wk-list-acts">
              {status === 'building' ? (
                <BuildLine compact />
              ) : (
                canBuild && (
                  <button className="d-btn" onClick={() => reroll(current)} title="Thirty different songs for this mix, this week’s feedback counts">
                    <Icon name="shuffle" size={13} />
                    Reroll
                  </button>
                )
              )}
              <button className="d-btn strong" onClick={() => playWeek(0)}>
                <Icon name="play" size={13} />
                Play the week
              </button>
            </div>
          </div>
          <div className="wk-list">
            {tracks.map((t, i) => (
              <Row key={t.key} t={t} i={i} on={i === focus} playing={t.track.uri === playingUri} />
            ))}
          </div>
          {week && (
            <p className="wk-small">
              Picked from {week.about.rows.toLocaleString()} plays since {new Date(week.about.since).getFullYear()}, using who sounds like who on ListenBrainz.
              Nobody here is someone you’ve played before, and every song is one you haven’t heard. Love and Not for me shape next week, and so does
              skipping one in its first 30 seconds.
            </p>
          )}
        </section>
      )}
    </div>
  )
}

/** the mix switcher: one per taste group, the one I listen to most first, and Everything */
function Mixes({ mixes }: { mixes: MixInfo[] }) {
  const current = useWeekly((s) => s.current)
  const defaultMix = useWeekly((s) => s.defaultMix)
  const cur = mixes.find((m) => m.id === current)
  return (
    <div className="wk-mixes-wrap">
      <div className="wk-mixes" role="tablist" aria-label="Mixes">
        {mixes.map((m) => (
          <button
            key={m.id}
            role="tab"
            aria-selected={m.id === current}
            className={`wk-mix ${m.id === current ? 'on' : ''}`}
            onClick={() => m.id !== current && openMix(m.id)}
            title={m.artists.slice(0, 8).join(', ')}
          >
            <span className="wk-mix-name">{m.name}</span>
            <span className="wk-mix-sub">
              {m.id === 'all' ? 'a bit of all of it' : [m.subtitle, lately(m.now)].filter(Boolean).join(' · ')}
              {m.id === defaultMix && <span className="wk-mix-first"> · opens first</span>}
            </span>
          </button>
        ))}
      </div>
      {cur && cur.id !== defaultMix && (
        <button className="wk-first" onClick={() => setDefaultMix(cur.id)}>
          Open this one first
        </button>
      )}
    </div>
  )
}

/** "38% of what you play lately", rounded so tiny groups don't read as 0% */
const lately = (share: number) => (share >= 0.01 ? `${Math.round(share * 100)}% of your listening lately` : 'barely lately')

/** the one suggestion, big */
function Focus({ t, n, total }: { t: WeekTrack; n: number; total: number }) {
  const playing = usePlayer((s) => s.track?.uri === t.track.uri)
  const paused = usePlayer((s) => s.paused)
  const live = playing && !paused
  const artist = t.track.artists[0]
  const play = () => (playing ? toggle() : playWeek(n))
  const step = (d: number) => stepFocus(d)

  return (
    <section className="wk-focus" aria-live="polite">
      <button className={`wk-cover ${live ? 'live' : ''}`} onClick={play} aria-label={live ? 'Pause' : `Play ${t.track.name}`}>
        <Cover key={t.key} images={t.track.images} size="lg" className="wk-art" />
        <span className="wk-cover-play">
          <Icon name={live ? 'pause' : 'play'} size={30} />
        </span>
      </button>

      <div className="wk-info" key={t.key}>
        <div className="kicker">
          {KIND_LABEL[t.kind]} · {n + 1} of {total}
        </div>
        <h2 className="wk-title">{t.track.name}</h2>
        <div className="wk-artist">
          {artist?.id ? (
            <a href={`/artist/${artist.id}`} onClick={link(`/artist/${artist.id}`)}>
              {artist.name}
            </a>
          ) : (
            t.artist
          )}
          {t.track.albumName && (
            <>
              <span className="wk-dot">·</span>
              <a href={`/album/${t.track.albumId}`} onClick={link(`/album/${t.track.albumId}`)}>
                {t.track.albumName}
              </a>
            </>
          )}
        </div>
        <p className="wk-why">{t.why}</p>
        {t.hn?.quote && t.hn.people >= 2 && (
          <figure className="dq wk-quote">
            <blockquote>{t.hn.quote}</blockquote>
            <figcaption>
              <span>{t.hn.user ?? 'someone'} on Hacker News</span>
              <span>{t.hn.people} people brought them up</span>
            </figcaption>
          </figure>
        )}

        <div className="wk-acts">
          <button className="play-xl" onClick={play} aria-label={live ? 'Pause' : 'Play'}>
            <Icon name={live ? 'pause' : 'play'} size={24} />
          </button>
          <button className={`wk-btn ${t.loved ? 'on' : ''}`} onClick={() => love(t)} aria-pressed={!!t.loved}>
            <Icon name={t.loved ? 'heartFill' : 'heart'} size={17} />
            {t.loved ? 'Loved' : 'Love'}
          </button>
          <button className="wk-btn" onClick={() => notForMe(t)}>
            <Icon name="close" size={17} />
            Not for me
          </button>
          <button className="wk-btn ghost" onClick={() => step(1)} disabled={n >= total - 1}>
            Next
            <Icon name="forward" size={17} />
          </button>
        </div>
        <div className="wk-keys">
          <span>
            <kbd>space</kbd> play
          </span>
          <span>
            <kbd>→</kbd> next
          </span>
          <span>
            <kbd>L</kbd> love
          </span>
          <span>
            <kbd>X</kbd> not for me
          </span>
        </div>
      </div>
    </section>
  )
}

const Row = memo(function Row({ t, i, on, playing }: { t: WeekTrack; i: number; on: boolean; playing: boolean }) {
  const paused = usePlayer((s) => s.paused)
  return (
    <div
      className={`wk-row ${on ? 'on' : ''} ${playing ? 'playing' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => (playing ? toggle() : playWeek(i))}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          playWeek(i)
        }
      }}
    >
      <div className="d-idx">
        {playing ? (
          <span className={`eq ${paused ? 'paused' : ''}`}>
            <i />
            <i />
            <i />
          </span>
        ) : (
          <span className="row-n">{i + 1}</span>
        )}
        <span className="row-play">
          <Icon name={playing && !paused ? 'pause' : 'play'} size={16} />
        </span>
      </div>
      <Cover images={t.track.images} size="sm" className="d-art" />
      <div className="d-text">
        <div className="d-name">{t.track.name}</div>
        <div className="d-sub">
          {t.track.artists.map((a, j) => (
            <span key={a.id + j}>
              {j > 0 && ', '}
              {a.id ? (
                <a
                  href={`/artist/${a.id}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    link(`/artist/${a.id}`)(e)
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  {a.name}
                </a>
              ) : (
                a.name
              )}
            </span>
          ))}
        </div>
      </div>
      <div className="wk-row-why">{t.why}</div>
      <div className="wk-row-kind">{t.kind === 'new' ? 'new' : t.kind === 'deep' ? 'deep cut' : t.kind === 'rabbit' ? 'rabbit hole' : 'throwback'}</div>
      <div className="wk-row-end">
        {t.loved && <Icon name="heartFill" size={14} />}
        <span className="row-time">{time(t.track.durationMs)}</span>
      </div>
    </div>
  )
})

function BuildLine({ compact, progress }: { compact?: boolean; progress?: { done: number; total: number; text: string } }) {
  const mine = useWeekly((s) => s.progress)
  const p = progress ?? mine
  const frac = p?.total ? p.done / p.total : 0
  return (
    <div className={`wk-build ${compact ? 'compact' : ''}`} role="status">
      <span>{p?.text ?? 'Getting started'}</span>
      <span className="wk-bar">
        <i style={{ transform: `scaleX(${Math.max(0.03, frac)})` }} />
      </span>
    </div>
  )
}

function Empty() {
  const status = useWeekly((s) => s.status)
  const error = useWeekly((s) => s.error)
  const filling = useWeekly((s) => (s.current ? s.filling[s.current] : undefined))
  const mix = useWeekly((s) => s.mixes.find((m) => m.id === s.current))
  if (filling)
    return (
      <section className="wk-focus wk-empty">
        <div className="wk-empty-text">
          <h2 className="wk-title">Putting {mix ? mix.name : 'this mix'} together</h2>
          <p className="wk-why">Finding a song you haven’t heard for each pick, it takes about half a minute the first time a mix opens each week.</p>
          <BuildLine progress={filling} />
        </div>
      </section>
    )
  if (status === 'idle' || status === 'loading') return <section className="wk-focus wk-empty" />
  if (status === 'building')
    return (
      <section className="wk-focus wk-empty">
        <div className="wk-empty-text">
          <h2 className="wk-title">Putting your week together</h2>
          <p className="wk-why">
            Going through everything you’ve played for the artists you love, then finding people who sound like them that you’ve never played. The first
            one takes a minute or two, after that it’s quick.
          </p>
          <BuildLine />
        </div>
      </section>
    )
  if (mix && canBuild && status === 'ready' && !error) return <section className="wk-focus wk-empty" />
  if (mix && !canBuild)
    return (
      <section className="wk-focus wk-empty">
        <div className="wk-empty-text">
          <h2 className="wk-title">{mix.name}</h2>
          <p className="wk-why">This mix gets its songs in the Mac app, open it there and it’ll be waiting.</p>
        </div>
      </section>
    )
  if (status === 'none')
    return (
      <section className="wk-focus wk-empty">
        <div className="wk-empty-text">
          <h2 className="wk-title">Your week lives in the Mac app</h2>
          <p className="wk-why">It’s built from your listening history on your Mac, so open Afterglow there and it’ll be waiting.</p>
        </div>
      </section>
    )
  const noHistory = error?.startsWith('no streaming history')
  return (
    <section className="wk-focus wk-empty">
      <div className="wk-empty-text">
        <h2 className="wk-title">{noHistory ? 'Your week needs your listening history' : 'Couldn’t put your week together'}</h2>
        <p className="wk-why">
          {noHistory
            ? `Request your Extended Streaming History on Spotify’s privacy page and drop the zips in ${error!.replace('no streaming history in ', '')}.`
            : (error ?? 'Something went wrong.')}
        </p>
        {!noHistory && (
          <button className="d-btn" onClick={() => reroll()}>
            Try again
          </button>
        )}
      </div>
    </section>
  )
}

/** move the suggestion on show; while the week's playing, the music moves with it */
function stepFocus(d: number) {
  const { week, focus } = useWeekly.getState()
  const n = week?.tracks.length ?? 0
  const to = Math.max(0, Math.min(n - 1, focus + d))
  if (to === focus) return
  const p = usePlayer.getState()
  const weekPlaying = !p.paused && !!week?.tracks.some((t) => t.track.uri === p.track?.uri)
  if (weekPlaying) playWeek(to)
  else useWeekly.setState({ focus: to })
}

function useWeekKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
      const ui = useUI.getState()
      if (ui.palette || ui.menu || ui.nowPlaying) return
      const { week, focus } = useWeekly.getState()
      const t = week?.tracks[focus]
      if (!t) return
      const k = e.key.toLowerCase()
      let handled = true
      if (e.key === ' ') {
        // a focused button would also "click" on space, so this wins
        if (usePlayer.getState().track?.uri === t.track.uri) toggle()
        else playWeek(focus)
      } else if (e.key === 'ArrowRight') stepFocus(1)
      else if (e.key === 'ArrowLeft') stepFocus(-1)
      else if (k === 'l') love(t)
      else if (k === 'x') notForMe(t)
      else handled = false
      if (handled) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    }
    // capture, so these beat the app-wide keys (→ seeks, L likes whatever's playing)
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}
