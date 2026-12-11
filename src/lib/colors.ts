// Pull a small palette out of album art. Runs on a 24px downscale so it's ~1ms,
// results are cached in memory + IndexedDB so each cover is only ever read once.

import { useEffect, useState } from 'react'
import { db } from './db'
import { DEFAULT_PALETTE, paletteFromPixels } from './palette'
import type { Palette } from './types'

export { DEFAULT_PALETTE, css, hslToRgb, hueOf, rgbToHsl } from './palette'

// palettes are cached by cover url forever, so a change to the math bumps this
// and every cover is read again once (v2: white covers stopped turning yellow)
const V = 'v2:'
const mem = new Map<string, Palette>()
const inflight = new Map<string, Promise<Palette>>()
let dbLoaded: Promise<void> | null = null

function loadDb() {
  dbLoaded ??= db.colors.toArray().then((rows) => {
    for (const r of rows) if (r.url.startsWith(V)) mem.set(r.url.slice(V.length), r.palette)
  })
  return dbLoaded
}
loadDb()

export const cachedPalette = (url?: string) => (url ? mem.get(url) : undefined)

export function getPalette(url?: string): Promise<Palette> {
  if (!url) return Promise.resolve(DEFAULT_PALETTE)
  const hit = mem.get(url)
  if (hit) return Promise.resolve(hit)
  let p = inflight.get(url)
  if (!p) {
    p = loadDb()
      .then(() => mem.get(url) ?? extract(url))
      .then((pal) => {
        if (!mem.has(url)) {
          mem.set(url, pal)
          db.colors.put({ url: V + url, palette: pal })
        }
        return pal
      })
      .catch(() => DEFAULT_PALETTE)
      .finally(() => inflight.delete(url))
    inflight.set(url, p)
  }
  return p
}

export function usePalette(url?: string): Palette {
  const [pal, setPal] = useState<Palette>(() => cachedPalette(url) ?? DEFAULT_PALETTE)
  useEffect(() => {
    let alive = true
    const hit = cachedPalette(url)
    if (hit) setPal(hit)
    else getPalette(url).then((p) => alive && setPal(p))
    return () => {
      alive = false
    }
  }, [url])
  return pal
}

// ---- extraction ----

const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null

function extract(url: string): Promise<Palette> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        resolve(fromImage(img))
      } catch (e) {
        reject(e)
      }
    }
    img.onerror = reject
    img.src = url
  })
}

function fromImage(img: HTMLImageElement): Palette {
  const S = 24
  canvas!.width = S
  canvas!.height = S
  const ctx = canvas!.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, S, S)
  return paletteFromPixels(ctx.getImageData(0, 0, S, S).data)
}
