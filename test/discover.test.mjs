// node --test test/  (node strips the types out of discoverMatch.ts itself)
import assert from 'node:assert/strict'
import test from 'node:test'
import { norm, pick, sameArtist, sameTitle } from '../src/lib/discoverMatch.ts'

test('norm ignores case, accents, punctuation, "the" and "&"', () => {
  assert.equal(norm('The Cinematic Orchestra'), 'cinematic orchestra')
  assert.equal(norm('Simon & Garfunkel'), norm('simon and garfunkel'))
  assert.equal(norm('Sigur Rós'), 'sigur ros')
  assert.equal(norm('Godspeed You! Black Emperor'), 'godspeed you black emperor')
  assert.equal(norm("Mother Earth's Plantasia"), 'mother earths plantasia')
})

test('sameArtist lets a trio match its leader, whole words only', () => {
  assert.ok(sameArtist('Bill Evans Trio', 'Bill Evans'))
  assert.ok(sameArtist('the xx', 'The XX'))
  assert.ok(!sameArtist('Bill Evansson', 'Bill Evans'))
  assert.ok(!sameArtist('Air', 'Air Supply'))
  assert.ok(!sameArtist('', 'Tycho'))
})

test('sameTitle shrugs off editions and remasters', () => {
  assert.ok(sameTitle('Kind of Blue (Legacy Edition)', 'Kind of Blue'))
  assert.ok(sameTitle('In Rainbows - 2016 Remaster', 'In Rainbows'))
  assert.ok(sameTitle('Ambient 1/Music For Airports', 'Ambient 1: Music for Airports'))
  assert.ok(!sameTitle('Geogaddi', 'Music Has the Right to Children'))
})

test('pick takes the first result by the right artist with a matching title', () => {
  const albums = [
    { name: 'Music Has the Right to Children', artists: [{ name: 'Some Cover Band' }] },
    { name: 'Geogaddi', artists: [{ name: 'Boards of Canada' }] },
    { name: 'Music Has The Right To Children', artists: [{ name: 'Boards of Canada' }] },
  ]
  assert.equal(pick(albums, 'Boards of Canada', 'Music Has the Right to Children'), albums[2])
  assert.equal(pick(albums, 'Boards of Canada', 'Tomorrow’s Harvest'), null)
  assert.equal(pick(albums, 'Aphex Twin', 'Geogaddi'), null)
})

test('pick on artist results matches the name itself', () => {
  const artists = [{ name: 'Nils Frahm & Ólafur Arnalds' }, { name: 'Nils Frahm' }]
  assert.equal(pick(artists, 'nils frahm', null), artists[1])
  assert.equal(pick([], 'Nils Frahm', null), null)
})

test('pick accepts a Japanese title from the right artist, never a wrong latin one', () => {
  const albums = [{ name: 'シーナリィ', artists: [{ name: 'Ryo Fukui' }] }, { name: 'Mellow Dream', artists: [{ name: 'Ryo Fukui' }] }]
  assert.equal(pick(albums, 'Ryo Fukui', 'Scenery'), albums[0])
  assert.equal(pick(albums.slice(1), 'Ryo Fukui', 'Scenery'), null)
  assert.equal(pick(albums, 'Somebody Else', 'Scenery'), null)
})
