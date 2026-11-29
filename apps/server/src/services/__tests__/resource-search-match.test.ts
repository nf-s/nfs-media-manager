import { describe, expect, it } from 'vitest'
import { ResourceSearchGroupKindSchema } from '@repo/schemas/resource-search'
import {
  compareResourceSearchGroups,
  oneEditPatterns,
  ResourceSearchIndexKindSchema,
  resourceSearchGroupOf,
  tokenPattern,
  type ResourceSearchGroupRank,
} from '../resource-search-match'

/** What `like` would answer for one pattern, with `%` and `_` only. */
function like(text: string, pattern: string) {
  const expression = [...pattern]
    .map((character) =>
      character === '%'
        ? '.*'
        : character === '_'
          ? '.'
          : character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('')
  return new RegExp(`^${expression}$`, 'su').test(text)
}
const matches = (text: string, token: string) =>
  oneEditPatterns(token).some((pattern) => like(text, pattern))

describe('token patterns', () => {
  it('matches three or more characters anywhere and fewer at a word start', () => {
    expect(tokenPattern('cre')).toBe('%cre%')
    expect(tokenPattern('cr')).toBe('% cr%')
    expect(tokenPattern('c')).toBe('% c%')
    expect(like(' the creep', tokenPattern('ree'))).toBe(true)
    expect(like(' the creep', tokenPattern('re'))).toBe(false)
    expect(like(' the creep', tokenPattern('cr'))).toBe(true)
  })

  it('counts letters, not code units', () => {
    expect(tokenPattern('日本')).toBe('% 日本%')
    expect(tokenPattern('日本語')).toBe('%日本語%')
  })
})

describe('one-edit patterns', () => {
  it('finds a wrong, missing, extra or swapped letter', () => {
    const text = ' radiohead creep'
    expect(matches(text, 'craep')).toBe(true)
    expect(matches(text, 'crep')).toBe(true)
    expect(matches(' road', 'raod')).toBe(true)
    expect(matches(' road', 'rosd')).toBe(true)
    expect(matches(' road', 'rad')).toBe(false)
    expect(matches(text, 'radiohed')).toBe(true)
    expect(matches(text, 'radiohaed')).toBe(true)
    expect(matches(text, 'radiohhead')).toBe(true)
    expect(matches(text, 'raidohead')).toBe(true)
    expect(matches(text, 'xadiohead')).toBe(true)
    expect(matches(text, 'ardiohead')).toBe(true)
    expect(matches(text, 'rdiohead')).toBe(true)
  })

  it('rejects two edits', () => {
    expect(matches(' radiohead', 'radxoheax')).toBe(false)
    expect(matches(' radiohead', 'raidoheda')).toBe(false)
  })

  it('anchors edits after the first two letters at a word start', () => {
    const patterns = oneEditPatterns('creep')
    expect(patterns).toContain('% cr_ep%')
    expect(patterns).toContain('% crep%')
    expect(patterns).toContain('% crepe%')
    expect(matches(' screep', 'craep')).toBe(false)
  })

  it('finds a typo in a four-letter word with index-usable patterns only', () => {
    const patterns = oneEditPatterns('road')
    expect(patterns).toContain('%orad%')
    expect(patterns).toContain('% ro_d%')
    for (const pattern of patterns)
      expect(
        pattern.startsWith('% ') || pattern.replaceAll('%', '').length >= 3,
        pattern,
      ).toBe(true)
  })

  it('keeps at least three fixed letters after an edit in the first two', () => {
    const patterns = oneEditPatterns('creep')
    expect(patterns).toContain('%reep%')
    expect(patterns).toContain('%eep%')
    for (const pattern of patterns.filter((value) => !value.startsWith('% ')))
      expect(pattern.replaceAll('%', '').length).toBeGreaterThanOrEqual(3)
  })

  it('has no pattern for short tokens or one equal to the exact match', () => {
    expect(oneEditPatterns('cre')).toEqual([])
    expect(oneEditPatterns('creep')).not.toContain('%creep%')
    expect(new Set(oneEditPatterns('creep')).size).toBe(
      oneEditPatterns('creep').length,
    )
  })
})

describe('result groups', () => {
  it('maps every index kind to a response group', () => {
    const groups = ResourceSearchIndexKindSchema.options.map(
      resourceSearchGroupOf,
    )
    expect(new Set(groups)).toEqual(
      new Set(ResourceSearchGroupKindSchema.options),
    )
    expect(resourceSearchGroupOf('smart-playlist')).toBe('playlist')
    expect(resourceSearchGroupOf('library-playlist')).toBe('playlist')
    expect(resourceSearchGroupOf('film-collection')).toBe('collection')
  })

  it('orders groups by their first result, then by the fixed kind order', () => {
    const rank = (
      kind: ResourceSearchGroupRank['kind'],
      change: Partial<ResourceSearchGroupRank> = {},
    ): ResourceSearchGroupRank => ({
      kind,
      rankClass: 2,
      alternate: false,
      inLibrary: true,
      plays: 0,
      ...change,
    })
    const order = (ranks: ResourceSearchGroupRank[]) =>
      [...ranks].sort(compareResourceSearchGroups).map((entry) => entry.kind)
    expect(order([rank('film'), rank('track', { rankClass: 3 })])).toEqual([
      'film',
      'track',
    ])
    expect(order([rank('film', { alternate: true }), rank('show')])).toEqual([
      'show',
      'film',
    ])
    expect(order([rank('album', { inLibrary: false }), rank('mix')])).toEqual([
      'mix',
      'album',
    ])
    expect(order([rank('album'), rank('track', { plays: 3 })])).toEqual([
      'track',
      'album',
    ])
    // The library counts as 250 plays.
    expect(
      order([rank('album', { inLibrary: false, plays: 249 }), rank('mix')]),
    ).toEqual(['mix', 'album'])
    expect(
      order([
        rank('album', { plays: 10 }),
        rank('mix', { inLibrary: false, plays: 300 }),
      ]),
    ).toEqual(['mix', 'album'])
    expect(order([rank('show'), rank('person'), rank('album')])).toEqual([
      'album',
      'person',
      'show',
    ])
  })
})
