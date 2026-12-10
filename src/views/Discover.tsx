// Discover, the second tab of Your week. What people on Hacker News keep recommending, ranked by how many
// different people brought it up. The list is a static file, rows find
// themselves on Spotify as they scroll into view (lib/discover.ts).

import { useVirtualizer } from '@tanstack/react-virtual'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { setLiked } from '../lib/actions'
import { useAmbient } from '../lib/ambient'
import {
  loadDiscover,
  useDiscover,
  useDiscoverView,
  useResolved,
  want,
  type DiscoverItem,
  type Resolved,
  type Sort,
} from '../lib/discover'
import { useLibrary } from '../lib/library'
import { playContext, playUris } from '../lib/player'
import { link } from '../lib/router'
import { useUI } from '../lib/ui'
import { Cover } from '../components/Cover'
import { useScroller } from '../components/Hero'
import { Icon } from '../components/Icon'

const ROW = 68
const KIND: Record<DiscoverItem['kind'], string> = { album: 'Album', artist: 'Artist', track: 'Song' }

const monthYear = (unix: number) => new Date(unix * 1000).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
const yearOf = (unix: number) => new Date(unix * 1000).getFullYear()
const people = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'person' : 'people'}`
const firstLine = (s: string) => s.split('\n').find((l) => l.trim()) ?? ''

export function Discover() {
  const scroller = useScroller()
  const data = useDiscover((s) => s.data)
  const error = useDiscover((s) => s.error)
  const { tag, sort, q, open } = useDiscoverView()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(false)
  const [margin, setMargin] = useState(0)
  const [moving, setMoving] = useState(false)

  useEffect(() => {
    loadDiscover()
    useAmbient.setState({ page: null })
  }, [])

  // the title slides into the top bar once the page header scrolls away
  useEffect(() => {
    useUI.setState({ topTitle: 'Discover', showTopTitle: false })
    const t = titleRef.current
    const s = sentinel.current
    if (!t || !s || !scroller) return
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.target === t) useUI.setState({ showTopTitle: !e.isIntersecting })
          else setStuck(!e.isIntersecting && e.boundingClientRect.top < 120)
        }
      },
      { root: scroller, rootMargin: '-64px 0px 0px 0px' },
    )
    io.observe(t)
    io.observe(s)
    return () => {
      io.disconnect()
      useUI.setState({ showTopTitle: false })
    }
  }, [scroller, !!data])

  const rows = useMemo(() => {
    if (!data) return []
    const needle = q.trim().toLowerCase()
    let r = data.items
    if (tag) r = r.filter((it) => it.tags.includes(tag))
    if (needle) r = r.filter((it) => it.artist.toLowerCase().includes(needle) || !!it.title?.toLowerCase().includes(needle))
    if (sort === 'recent') r = [...r].sort((a, b) => b.lastSeen - a.lastSeen)
    return r
  }, [data, tag, sort, q])

  // where the list starts inside the scroller, redone when the header above it changes size
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el || !scroller) return
    const measure = () =>
      setMargin(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el.parentElement!.querySelector('.disc-head')!)
    return () => ro.disconnect()
  }, [scroller, !!data])

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: (i) => (open.has(rows[i].id) ? 300 : ROW),
    getItemKey: (i) => rows[i].id,
    overscan: 8,
    scrollMargin: margin,
  })

  // look up what's actually on screen (range, not the overscan), once scrolling settles for a moment.
  // range is only filled in by getVirtualItems, so ask for those first
  const virtual = v.getVirtualItems()
  const start = v.range?.startIndex ?? 0
  const end = v.range?.endIndex ?? -1
  useEffect(() => {
    if (end < 0) return
    const t = setTimeout(() => want(rows.slice(start, end + 1)), 140)
    return () => clearTimeout(t)
  }, [rows, start, end])
  useEffect(() => () => want([]), [])

  const toggle = (id: string) => {
    const next = new Set(useDiscoverView.getState().open)
    next.has(id) ? next.delete(id) : next.add(id)
    useDiscoverView.setState({ open: next })
    // rows below slide to their new spot, only for this one change, never while scrolling
    setMoving(true)
  }
  useEffect(() => {
    if (!moving) return
    const t = setTimeout(() => setMoving(false), 320)
    return () => clearTimeout(t)
  }, [moving, open])

  // rank is always the place in the full list, filters and sorting don't renumber it
  const rank = useMemo(() => new Map(data?.items.map((it, i) => [it.id, i + 1])), [data])
  const max = data?.items[0]?.people ?? 1
  const src = data?.sources[0]
  const setSort = (s: Sort) => useDiscoverView.setState({ sort: s })

  return (
    <div className="page disc">
      <header className="disc-head">
        <div className="kicker">
          {src ? `${src.comments.toLocaleString()} comments · ${src.threads.toLocaleString()} threads on ${src.name}` : 'From Hacker News'}
        </div>
        <h1 className="display display-md" ref={titleRef}>
          Discover
        </h1>
        <nav className="wk-tabs">
          <a href="/week" onClick={link('/week')}>
            Picked for you
          </a>
          <a href="/discover" className="on" onClick={link('/discover')}>
            What Hacker News recommends
          </a>
        </nav>
        <p className="disc-line">What people on Hacker News keep recommending, ranked by how many different people brought it up.</p>
      </header>

      <div className="tl-sentinel" ref={sentinel} />
      <div className={`disc-bar ${stuck ? 'stuck' : ''}`}>
        <div className="disc-tags">
          <button className={`chip ${!tag ? 'on' : ''}`} onClick={() => useDiscoverView.setState({ tag: null })}>
            Everything
          </button>
          {data?.tags.slice(0, 12).map((t) => (
            <button
              key={t.id}
              className={`chip ${tag === t.id ? 'on' : ''}`}
              onClick={() => useDiscoverView.setState({ tag: tag === t.id ? null : t.id })}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="disc-tools">
          <div className="seg" role="tablist">
            <button role="tab" aria-selected={sort === 'people'} className={sort === 'people' ? 'on' : ''} onClick={() => setSort('people')}>
              Most recommended
            </button>
            <button role="tab" aria-selected={sort === 'recent'} className={sort === 'recent' ? 'on' : ''} onClick={() => setSort('recent')}>
              Recent
            </button>
          </div>
          <label className="find">
            <Icon name="search" size={16} />
            <input placeholder="Artist or album" value={q} onChange={(e) => useDiscoverView.setState({ q: e.target.value })} spellCheck={false} />
            {q && (
              <button onClick={() => useDiscoverView.setState({ q: '' })} aria-label="Clear">
                <Icon name="close" size={14} />
              </button>
            )}
          </label>
        </div>
      </div>

      <div className={`disc-list ${moving ? 'moving' : ''}`} ref={listRef} style={{ height: v.getTotalSize() }}>
        {virtual.map((vi) => {
          const it = rows[vi.index]
          return (
            <div key={vi.key} className="drow-slot" data-index={vi.index} ref={v.measureElement} style={{ transform: `translateY(${vi.start - margin}px)` }}>
              <Row it={it} rank={rank.get(it.id) ?? 0} max={max} open={open.has(it.id)} onToggle={toggle} />
            </div>
          )
        })}
      </div>
      {error && !data && <div className="tl-empty">Couldn’t load the list. It lives in discover.json next to the app.</div>}
      {data && !rows.length && <div className="tl-empty">Nothing matches{q ? ` “${q}”` : ''}{tag ? ` in ${data.tags.find((t) => t.id === tag)?.label}` : ''}</div>}
    </div>
  )
}

function play(r: Resolved) {
  if (r.miss) return
  if (r.kind === 'track') playUris([r.uri])
  else playContext(r.uri)
}

function pathOf(r: Resolved | undefined) {
  if (!r || r.miss) return null
  if (r.kind === 'artist') return `/artist/${r.id}`
  if (r.kind === 'album') return `/album/${r.id}`
  return r.albumId ? `/album/${r.albumId}` : null
}

const Row = memo(function Row({ it, rank, max, open, onToggle }: { it: DiscoverItem; rank: number; max: number; open: boolean; onToggle: (id: string) => void }) {
  const r = useResolved((s) => s[it.id])
  const liked = useLibrary((s) => (r && !r.miss && r.kind === 'track' ? s.liked.has(r.id) : false))
  const hit = r && !r.miss ? r : null
  const path = pathOf(r)
  const name = it.title ?? it.artist
  const best = it.quotes[0]
  const stop = (e: React.MouseEvent) => e.stopPropagation()

  return (
    <div className={`drow ${open ? 'open' : ''}`}>
      <div
        className="drow-main"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => onToggle(it.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            onToggle(it.id)
          }
        }}
      >
        <div className="d-idx">
          <span className="row-n">{rank}</span>
          {hit && (
            <button
              className="row-play"
              onClick={(e) => {
                stop(e)
                play(hit)
              }}
              aria-label={`Play ${name}`}
            >
              <Icon name="play" size={16} />
            </button>
          )}
        </div>
        <Cover
          images={hit?.images ?? {}}
          size="sm"
          round={it.kind === 'artist'}
          className="d-art"
          fallback={<Icon name={it.kind === 'artist' ? 'user' : 'album'} size={16} />}
        />
        <div className="d-text">
          <div className="d-name">
            {path ? (
              <a href={path} onClick={(e) => (stop(e), link(path)(e))}>
                {name}
              </a>
            ) : (
              name
            )}
          </div>
          <div className="d-sub">
            {KIND[it.kind]}
            {it.title ? ` · ${it.artist}` : ''}
          </div>
        </div>
        <div className="d-quote">{best && `“${firstLine(best.text)}”`}</div>
        <div className="d-people" title={`${people(it.people)}, ${it.mentions.toLocaleString()} mentions`}>
          <span className="d-count">{people(it.people)}</span>
          <span className="d-meter">
            <i style={{ transform: `scaleX(${Math.max(0.04, it.people / max)})` }} />
          </span>
        </div>
        <div className="d-acts">
          {hit?.kind === 'track' && (
            <button
              className={`row-heart ${liked ? 'on' : ''}`}
              onClick={(e) => {
                stop(e)
                setLiked(hit.track ?? { id: hit.id, uri: hit.uri }, !liked)
              }}
              aria-label={liked ? 'Remove from Liked songs' : 'Save to Liked songs'}
            >
              <Icon name={liked ? 'heartFill' : 'heart'} size={16} />
            </button>
          )}
          <span className="d-chev">
            <Icon name="forward" size={15} />
          </span>
        </div>
      </div>

      {open && (
        <div className="d-more">
          {it.quotes.slice(0, 5).map((qt) => (
            <figure className="dq" key={qt.url}>
              <blockquote>{qt.text}</blockquote>
              <figcaption>
                <span>{qt.user}</span>
                <span>{monthYear(qt.date)}</span>
                {qt.url.startsWith('https://') ? (
                  <a href={qt.url} target="_blank" rel="noreferrer" onClick={stop}>
                    {qt.thread}
                    <Icon name="link" size={12} />
                  </a>
                ) : (
                  <span>{qt.thread}</span>
                )}
              </figcaption>
            </figure>
          ))}
          <div className="d-foot">
            {hit && (
              <button className="d-btn" onClick={() => play(hit)}>
                <Icon name="play" size={13} />
                Play
              </button>
            )}
            {path && (
              <a className="d-btn" href={path} onClick={link(path)}>
                Open {hit?.kind === 'artist' ? 'artist' : 'album'}
              </a>
            )}
            <span className="d-said">
              {people(it.people)} brought it up {it.mentions.toLocaleString()} {it.mentions === 1 ? 'time' : 'times'}
              {yearOf(it.firstSeen) === yearOf(it.lastSeen) ? `, in ${yearOf(it.lastSeen)}` : `, from ${yearOf(it.firstSeen)} to ${yearOf(it.lastSeen)}`}
            </span>
            {r?.miss && <span className="d-said">Couldn’t find it on Spotify</span>}
          </div>
        </div>
      )}
    </div>
  )
})
