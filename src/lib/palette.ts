// The color math behind the glow: album art pixels in, a small palette out.
// Pure, so it runs (and is tested) without a browser. colors.ts reads the
// pixels and caches the result.

import type { Palette, RGB } from './types'

export const DEFAULT_PALETTE: Palette = {
  colors: [
    [255, 122, 69],
    [232, 84, 140],
    [104, 76, 220],
    [40, 30, 70],
  ],
  accent: [255, 150, 110],
}

export function paletteFromPixels(data: ArrayLike<number>): Palette {
  // bucket by coarse hue/sat/light so similar pixels pile up together. Whites, greys
  // and blacks all go in grey buckets, judged by chroma (how far apart the channels
  // are): HSL saturation calls an off-white like paper (243,242,236) 19% saturated,
  // which used to turn white covers yellow.
  const buckets = new Map<string, { n: number; r: number; g: number; b: number; s: number; l: number }>()
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2]
    const [h, hs, l] = rgbToHsl(r, g, b)
    const neutral = chroma([r, g, b]) < NEUTRAL
    const s = neutral ? 0 : hs
    const key = neutral || s < 0.12 ? `g${Math.round(l * 4)}` : `${Math.round(h * 12) % 12}:${Math.round(s * 2)}:${Math.round(l * 3)}`
    const bk = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0, s: 0, l: 0 }
    bk.n++, (bk.r += r), (bk.g += g), (bk.b += b), (bk.s += s), (bk.l += l)
    buckets.set(key, bk)
  }

  const cands = [...buckets.values()].map((b) => {
    const rgb: RGB = [b.r / b.n, b.g / b.n, b.b / b.n]
    const s = b.s / b.n
    const l = b.l / b.n
    // favor colorful, mid-light clusters, but let big flat areas still count
    const score = b.n * (0.25 + s * 1.6) * (1 - Math.abs(l - 0.5) * 0.9)
    return { rgb, s, l, score }
  })
  cands.sort((a, b) => b.score - a.score)

  const picked: RGB[] = []
  for (const c of cands) {
    if (picked.every((p) => dist(p, c.rgb) > 55)) picked.push(c.rgb)
    if (picked.length === 4) break
  }
  while (picked.length < 4) picked.push(picked[picked.length - 1] ?? DEFAULT_PALETTE.colors[picked.length])

  // glow colors need to read as light on a near-black room: lift dark ones, keep their hue
  const colors = picked.map((c) => tune(c, 0.5, 0.42, 0.62))
  const most = [...cands].sort((a, b) => b.s * b.score - a.s * a.score)[0]
  const accent = tune(most?.rgb ?? picked[0], 0.55, 0.66, 0.78)
  return { colors, accent }
}

/** below this chroma a color is a white, grey or black with at most a faint cast */
const NEUTRAL = 0.1
const chroma = (c: RGB) => (Math.max(...c) - Math.min(...c)) / 255

function tune(rgb: RGB, minS: number, minL: number, maxL: number): RGB {
  let [h, s, l] = rgbToHsl(...rgb)
  // real colors get pushed so they read as light; neutrals stay neutral, keeping
  // just a hint of their warmth or coolness instead of becoming a color they aren't
  if (chroma(rgb) >= NEUTRAL) s = Math.max(s, minS)
  else s = Math.min(s, 0.12)
  l = Math.min(Math.max(l, minL), maxL)
  return hslToRgb(h, s, l)
}

const dist = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255, g /= 255, b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h / 6, s, l]
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  if (s === 0) return [l * 255, l * 255, l * 255]
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const f = (t: number) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255]
}

export const css = (c: RGB, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`
export const hueOf = (c: RGB) => rgbToHsl(...c)[0]
