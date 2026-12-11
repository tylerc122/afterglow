// node --test test/  the glow's colors from album art (src/lib/palette.ts)
import assert from 'node:assert/strict'
import test from 'node:test'
import { paletteFromPixels, rgbToHsl } from '../src/lib/palette.ts'

/** a 24x24 cover, every pixel from fill(i) */
const cover = (fill) => {
  const d = new Uint8ClampedArray(24 * 24 * 4)
  for (let i = 0; i < 24 * 24; i++) d.set([...fill(i), 255], i * 4)
  return d
}
const chroma = (c) => (Math.max(...c) - Math.min(...c)) / 255

test('an off-white cover with a grey sketch stays neutral, no yellow', () => {
  // Big Thief's Dragon New Warm Mountain: paper (243,242,236) with pencil in the middle
  const p = paletteFromPixels(cover((i) => (i % 7 === 0 ? [168, 168, 165] : [243, 242, 236])))
  for (const c of [...p.colors, p.accent]) assert.ok(chroma(c) < 0.1, `got a color: ${c.map(Math.round)}`)
})

test('a real color on white still wins and gets lifted', () => {
  const p = paletteFromPixels(cover((i) => (i % 3 === 0 ? [200, 30, 40] : [245, 245, 240])))
  const [h, s] = rgbToHsl(...p.accent)
  assert.ok(h < 0.05 || h > 0.95, 'accent is red')
  assert.ok(s >= 0.55)
})

test('a pure grey cover gives greys', () => {
  const p = paletteFromPixels(cover(() => [120, 120, 120]))
  for (const c of p.colors) assert.ok(chroma(c) < 0.02)
})
