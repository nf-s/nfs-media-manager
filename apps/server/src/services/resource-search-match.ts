import { z } from 'zod'
import {
  ResourceSearchGroupKindSchema,
  type ResourceSearchGroupKind,
} from '@repo/schemas/resource-search'

/** The kinds of `resource_search` rows. */
export const ResourceSearchIndexKindSchema = z.enum([
  'album',
  'track',
  'artist',
  'person',
  'film',
  'playlist',
  'library-playlist',
  'smart-playlist',
  'album-collection',
  'film-collection',
  'subscription',
  'mix',
  'channel',
  'show',
])
export type ResourceSearchIndexKind = z.infer<
  typeof ResourceSearchIndexKindSchema
>

/** The response group of each kind of row. */
const resourceSearchGroups: Record<
  ResourceSearchIndexKind,
  ResourceSearchGroupKind
> = {
  album: 'album',
  track: 'track',
  artist: 'artist',
  person: 'person',
  film: 'film',
  playlist: 'playlist',
  'library-playlist': 'playlist',
  'smart-playlist': 'playlist',
  'album-collection': 'collection',
  'film-collection': 'collection',
  subscription: 'subscription',
  mix: 'mix',
  channel: 'channel',
  show: 'show',
}

export function resourceSearchGroupOf(
  kind: ResourceSearchIndexKind,
): ResourceSearchGroupKind {
  return resourceSearchGroups[kind]
}

/** Shorter tokens match the start of a word only. */
export const SUBSTRING_TOKEN_LENGTH = 3
/** Shorter tokens are not matched with a typo. */
export const TYPO_TOKEN_LENGTH = 4

/**
 * The `like` pattern of one folded token on `search_text`, whose words each
 * follow a space: anywhere for three or more characters, else a word start,
 * which the trigram index can use through the space.
 */
export function tokenPattern(token: string) {
  return [...token].length >= SUBSTRING_TOKEN_LENGTH
    ? `%${token}%`
    : `% ${token}%`
}

/**
 * The `like` patterns that find a word one edit away from `token`: one
 * wrong, missing, extra or swapped letter. An edit after the first two
 * letters keeps them fixed at a word start. An edit within the first two
 * leaves the word start unknown, so the pattern is the fixed letters after
 * the edit, at least three of them, anywhere. Tokens shorter than
 * TYPO_TOKEN_LENGTH have none.
 */
export function oneEditPatterns(token: string): string[] {
  const letters = [...token]
  const length = letters.length
  if (length < TYPO_TOKEN_LENGTH) return []
  const edits: { at: number; letters: string[] }[] = []
  for (let at = 0; at < length; at++) {
    const before = letters.slice(0, at)
    // Wrong letter, then a typed letter too many.
    edits.push({ at, letters: [...before, '_', ...letters.slice(at + 1)] })
    edits.push({ at, letters: [...before, ...letters.slice(at + 1)] })
    // A letter missing before this one. One missing first or last leaves the
    // token in the word, which the exact match already finds.
    if (at > 0)
      edits.push({ at, letters: [...before, '_', ...letters.slice(at)] })
    const swapped = letters.slice(at, at + 2).reverse()
    if (swapped.length === 2)
      edits.push({
        at,
        letters: [...before, ...swapped, ...letters.slice(at + 2)],
      })
  }
  const exact = `%${token}%`
  const patterns = new Set<string>()
  for (const edit of edits) {
    if (edit.at >= 2) {
      patterns.add(`% ${edit.letters.join('')}%`)
      continue
    }
    const fixed = edit.letters.slice(edit.letters.lastIndexOf('_') + 1)
    if (fixed.length >= 3) patterns.add(`%${fixed.join('')}%`)
  }
  patterns.delete(exact)
  return [...patterns].sort()
}

/** In the order of matches, being in the library counts as this many plays. */
export const LIBRARY_PLAYS_BONUS = 250

/** Plays, and the library's bonus: higher comes first among equal matches. */
export function playScore(plays: number, inLibrary: boolean) {
  return plays + (inLibrary ? LIBRARY_PLAYS_BONUS : 0)
}

/** What orders a group among the others: its first result's rank. */
export interface ResourceSearchGroupRank {
  kind: ResourceSearchGroupKind
  /** 0 exact title to 5 typo. */
  rankClass: number
  alternate: boolean
  inLibrary: boolean
  plays: number
}

const groupOrder = ResourceSearchGroupKindSchema.options

/**
 * The group with the best first result first: by class, a title match before
 * an alternate name, the higher play score; then the fixed order of the kinds.
 */
export function compareResourceSearchGroups(
  left: ResourceSearchGroupRank,
  right: ResourceSearchGroupRank,
) {
  return (
    left.rankClass - right.rankClass ||
    Number(left.alternate) - Number(right.alternate) ||
    playScore(right.plays, right.inLibrary) -
      playScore(left.plays, left.inLibrary) ||
    groupOrder.indexOf(left.kind) - groupOrder.indexOf(right.kind)
  )
}
