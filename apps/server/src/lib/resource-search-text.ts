import { plainWords } from './lastfm-album-matching'

/**
 * The fold of the resource search, used for both stored rows and typed
 * queries: case, accents, apostrophes and punctuation do not count, `&`
 * reads as `and`, and words are separated by one space. Empty when the value
 * has no letter or digit.
 */
export function foldSearchText(value: string): string {
  return plainWords(value)
}

/**
 * The distinct folded words of a query, in typed order. Every one must
 * match; the query's length limit bounds how many there are.
 */
export function searchTokens(query: string): string[] {
  return [
    ...new Set(
      foldSearchText(query)
        .split(' ')
        .filter((token) => token.length > 0),
    ),
  ]
}

export interface SearchTextInput {
  title: string
  /** Creator names in billing order. */
  creators: readonly string[]
  /** Other names the resource is known by, in display form. */
  altNames: readonly string[]
}

export interface SearchTextColumns {
  titleKey: string
  /** The folded title without its spaces, for the exact and starts-with ranks. */
  titleSquash: string
  /** The first four bytes of the folded title's UTF-8, as an unsigned number: its order in byte order. */
  titleOrder: number
  creatorKey: string
  altNames: string[]
  altKeys: string[]
  searchText: string
}

const TITLE_ORDER_BYTES = 4

/**
 * The first TITLE_ORDER_BYTES bytes of `key` in UTF-8, padded with zeros:
 * keys in this order are in byte order ("C" collation) as far as these bytes go.
 */
function titleOrder(key: string) {
  const bytes = new TextEncoder().encode(key).subarray(0, TITLE_ORDER_BYTES)
  let order = 0
  for (let index = 0; index < TITLE_ORDER_BYTES; index++)
    order = order * 256 + (bytes[index] ?? 0)
  return order
}

/**
 * Each whitespace-delimited chunk of `value` whose letters are split by
 * punctuation (AC/DC, R.E.M., Jay-Z), folded with the punctuation removed,
 * so the name typed without it also matches.
 */
function squashedChunks(value: string) {
  return value.split(/\s+/).flatMap((chunk) => {
    const folded = foldSearchText(chunk)
    return folded.includes(' ') ? [folded.replaceAll(' ', '')] : []
  })
}

/**
 * The stored search columns of one resource: the folded title, also without
 * its spaces and as the number its first bytes order by, the folded
 * creator names joined by one space, the alternate names whose fold differs
 * from the title's and from each other (display and folded form, in parallel),
 * and the text every query word is matched against: every key, then the
 * squashed chunks, each once, after a leading space.
 */
export function searchText(input: SearchTextInput): SearchTextColumns {
  const titleKey = foldSearchText(input.title)
  const creatorKey = input.creators
    .map(foldSearchText)
    .filter((key) => key.length > 0)
    .join(' ')
  const seen = new Set([titleKey])
  const altNames: string[] = []
  const altKeys: string[] = []
  for (const name of input.altNames) {
    const key = foldSearchText(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    altNames.push(name.trim())
    altKeys.push(key)
  }
  const squashed = [
    ...new Set(
      [input.title, ...input.creators, ...altNames].flatMap(squashedChunks),
    ),
  ]
  const words = [titleKey, creatorKey, ...altKeys, ...squashed].filter(
    (key) => key.length > 0,
  )
  return {
    titleKey,
    titleSquash: titleKey.replaceAll(' ', ''),
    titleOrder: titleOrder(titleKey),
    creatorKey,
    altNames,
    altKeys,
    searchText: ` ${words.join(' ')}`,
  }
}
