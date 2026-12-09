// Picking the right Spotify search result for something people named on HN.
// No imports so the tests can load it straight from node.

/** lowercase, no accents or punctuation, "&" reads as "and", no leading "the" */
export function norm(s: string) {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^the /, '')
    .replace(/\s+/g, ' ')
}

/** same artist, also letting "Bill Evans Trio" match "Bill Evans" (whole words only) */
export function sameArtist(a: string, b: string) {
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  if (x === y) return true
  const [short, long] = x.length < y.length ? [x, y] : [y, x]
  return short.length >= 4 && long.startsWith(short + ' ')
}

/** titles match loosely, editions and remasters tacked on the end don't count */
export function sameTitle(a: string, b: string) {
  const strip = (s: string) => norm(s.replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, ''))
  const x = strip(a)
  const y = strip(b)
  return !!x && !!y && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' '))
}

type Result = { name: string; artists?: { name: string }[] }

/**
 * The first result by the right artist, preferring one whose title matches too.
 * Artist searches have no `artists` on the result, the name is the artist.
 */
export function pick<T extends Result>(results: T[], artist: string, title: string | null): T | null {
  const names = (r: T) => (r.artists ? r.artists.map((a) => a.name) : [r.name])
  const want = norm(artist)
  // an exact artist match goes ahead of a loose one ("Nils Frahm" before "Nils Frahm & Ólafur Arnalds")
  const byArtist = [
    ...results.filter((r) => names(r).some((n) => norm(n) === want)),
    ...results.filter((r) => names(r).some((n) => sameArtist(n, artist) && norm(n) !== want)),
  ]
  if (!title) return byArtist[0] ?? null
  return (
    byArtist.find((r) => sameTitle(r.name, title)) ??
    // Spotify often has Japanese records under their Japanese title ("シーナリィ" for Scenery),
    // so when the right artist's top result has no latin letters at all, that's probably it
    (byArtist[0] && !/\p{Script=Latin}/u.test(byArtist[0].name) && /\p{Script=Latin}/u.test(title) ? byArtist[0] : null)
  )
}
