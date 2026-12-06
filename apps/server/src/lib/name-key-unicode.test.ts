import { describe, expect, it } from 'vitest'
import { plainWords } from './lastfm-album-matching'
import {
  CASED_LETTERS,
  CASE_IGNORABLE,
  COMBINING_MARKS,
  LETTERS_AND_NUMBERS,
  LOWERCASE,
  NEWER_DECOMPOSITIONS,
  WHITE_SPACE,
  decompositions,
} from './name-key-unicode'

/** Every code point a PostgreSQL text value can hold. */
const characters: string[] = []
for (let point = 1; point <= 0x10ffff; point++) {
  if (point < 0xd800 || point > 0xdfff) {
    characters.push(String.fromCodePoint(point))
  }
}

const hex = (point: number) => point.toString(16).toUpperCase().padStart(4, '0')

/** Tokens joined by spaces in lines of at most 80 characters, as in the source. */
function lines(tokens: readonly string[]) {
  const result: string[] = []
  for (const token of tokens) {
    const last = result.at(-1)
    if (last !== undefined && last.length + 1 + token.length <= 80) {
      result[result.length - 1] = `${last} ${token}`
    } else {
      result.push(token)
    }
  }
  return result.join('\n')
}

/** The list text for the code points a pattern matches. */
function ranges(pattern: RegExp) {
  const found: [number, number][] = []
  for (const character of characters) {
    if (!pattern.test(character)) continue
    const point = character.codePointAt(0) ?? 0
    const last = found.at(-1)
    if (last && last[1] === point - 1) last[1] = point
    else found.push([point, point])
  }
  return lines(
    found.map(([first, last]) =>
      first === last ? hex(first) : `${hex(first)}-${hex(last)}`,
    ),
  )
}

/**
 * Characters NFKD leaves unchanged, other than marks, that lowercase to
 * another character, as runs with one step and one offset. A run of one
 * character continues with the next one or two code points on.
 */
function lowercaseRuns() {
  const runs: { first: number; last: number; to: number; step: number }[] = []
  for (const character of characters) {
    const lower = character.toLowerCase()
    if (
      lower === character ||
      character.normalize('NFKD') !== character ||
      /\p{M}/u.test(character)
    ) {
      continue
    }
    expect(Array.from(lower)).toHaveLength(1)
    const point = character.codePointAt(0) ?? 0
    const to = lower.codePointAt(0) ?? 0
    const run = runs.at(-1)
    const gap = run ? point - run.last : 0
    if (
      run &&
      to - point === run.to - run.first &&
      (run.first === run.last ? gap <= 2 : gap === run.step)
    ) {
      run.step = gap
      run.last = point
    } else {
      runs.push({ first: point, last: point, to, step: 1 })
    }
  }
  return lines(
    runs.map(({ first, last, to, step }) => {
      const range =
        first === last
          ? hex(first)
          : `${hex(first)}-${hex(last)}${step === 1 ? '' : `/${step}`}`
      return `${range}>${hex(to)}`
    }),
  )
}

describe('the Unicode lists of the SQL name key', () => {
  it.each([
    ['COMBINING_MARKS', COMBINING_MARKS, /\p{M}/u],
    ['LETTERS_AND_NUMBERS', LETTERS_AND_NUMBERS, /[\p{L}\p{N}]/u],
    ['CASED_LETTERS', CASED_LETTERS, /(?!\p{Case_Ignorable})\p{Cased}/u],
    ['CASE_IGNORABLE', CASE_IGNORABLE, /(?!\p{M})\p{Case_Ignorable}/u],
    ['WHITE_SPACE', WHITE_SPACE, /\s/],
  ])('%s matches what Node matches', (_name, list, pattern) => {
    expect(list.trim()).toBe(ranges(pattern))
  })

  it('LOWERCASE matches toLowerCase', () => {
    expect(LOWERCASE.trim()).toBe(lowercaseRuns())
  })

  it('leaves no character that lowercasing changes to the symbols-only key', () => {
    expect(
      characters.filter(
        (character) =>
          character.toLowerCase() !== character && !plainWords(character),
      ),
    ).toEqual([])
  })

  it('lists each newer decomposition as Node applies it', () => {
    for (const [point, decomposition] of decompositions(NEWER_DECOMPOSITIONS)) {
      expect(String.fromCodePoint(point).normalize('NFKD')).toBe(
        String.fromCodePoint(...decomposition),
      )
    }
  })
})
