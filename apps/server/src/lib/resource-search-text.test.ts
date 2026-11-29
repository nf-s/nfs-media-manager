import { describe, expect, it } from 'vitest'
import { plainKey } from './lastfm-album-matching'
import {
  foldSearchText,
  searchText,
  searchTokens,
} from './resource-search-text'

describe('foldSearchText', () => {
  it('folds case, accents, letters, apostrophes, ampersands and punctuation', () => {
    expect(foldSearchText('  Björk & The Sugarcubes!  ')).toBe(
      'bjork and the sugarcubes',
    )
    expect(foldSearchText('Don’t Stop — Ærø/Łódź')).toBe('dont stop aero lodz')
    expect(foldSearchText('Straße')).toBe('strasse')
  })

  it('is plainKey without its fallback for symbols', () => {
    expect(foldSearchText('Sigur Rós')).toBe(plainKey('Sigur Rós'))
    expect(foldSearchText('!!!')).toBe('')
    expect(plainKey('!!!')).toBe('!!!')
  })
})

describe('searchTokens', () => {
  it('splits the folded query into words', () => {
    expect(searchTokens('  Mötley   Crüe ')).toEqual(['motley', 'crue'])
    expect(searchTokens('AC/DC')).toEqual(['ac', 'dc'])
    expect(searchTokens('...')).toEqual([])
  })

  it('keeps every word once, in typed order', () => {
    const twenty = Array.from({ length: 20 }, (_, n) => `word${n}`)
    expect(searchTokens(twenty.join(' '))).toEqual(twenty)
    expect(searchTokens('Love me, LOVE me do')).toEqual(['love', 'me', 'do'])
  })
})

describe('searchText', () => {
  it('stores the title, creators and alternates after a leading space', () => {
    expect(
      searchText({
        title: 'Le Fabuleux Destin',
        creators: ['Jean-Pierre Jeunet', 'Ünder Score'],
        altNames: ['Amélie'],
      }),
    ).toEqual({
      titleKey: 'le fabuleux destin',
      titleSquash: 'lefabuleuxdestin',
      titleOrder: 0x6c652066,
      creatorKey: 'jean pierre jeunet under score',
      altNames: ['Amélie'],
      altKeys: ['amelie'],
      searchText:
        ' le fabuleux destin jean pierre jeunet under score amelie jeanpierre',
    })
  })

  it('adds each chunk with inner punctuation once, squashed', () => {
    const columns = searchText({
      title: 'Live at R.E.M. and AC/DC',
      creators: ['AC/DC', 'blink-182', 'Jay-Z'],
      altNames: [],
    })
    expect(columns.searchText).toBe(
      ' live at r e m and ac dc ac dc blink 182 jay z rem acdc blink182 jayz',
    )
  })

  it('drops alternates equal to the title or to each other, and empty ones', () => {
    const columns = searchText({
      title: 'Abbey Road',
      creators: [],
      altNames: [
        'ABBEY ROAD',
        ' Abbey Road (Remaster) ',
        'abbey road remaster',
        '***',
        '',
      ],
    })
    expect(columns.altNames).toEqual(['Abbey Road (Remaster)'])
    expect(columns.altKeys).toEqual(['abbey road remaster'])
    expect(columns.creatorKey).toBe('')
    expect(columns.searchText).toBe(' abbey road abbey road remaster')
  })

  it('orders titles by their first bytes as the "C" collation does', () => {
    const order = (title: string) =>
      searchText({ title, creators: [], altNames: [] }).titleOrder
    expect(order('A')).toBe(0x61000000)
    expect(order('ab')).toBeLessThan(order('abc'))
    expect(order('abc')).toBeLessThan(order('abd'))
    expect(order('zzzz')).toBeLessThan(order('ωμέγα'))
    expect(order('abcdef')).toBe(order('abcdxyz'))
    expect(order('***')).toBe(0)
  })
})
