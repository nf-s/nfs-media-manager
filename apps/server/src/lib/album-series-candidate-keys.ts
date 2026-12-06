import { sql, type SQLWrapper } from 'drizzle-orm'
import {
  CASED_LETTERS,
  CASE_IGNORABLE,
  COMBINING_MARKS,
  LETTERS_AND_NUMBERS,
  LOWERCASE,
  NEWER_DECOMPOSITIONS,
  WHITE_SPACE,
  codePointRanges,
  decompositions,
  lowercasePairs,
} from './name-key-unicode'

/**
 * `artistNameKey` from `lastfm-album-matching.ts` as SQL, for indexed name
 * lookups: the database function `name_key`, which migration
 * `0111_name_key_indexes` creates from `nameKeyFunction` and which the
 * `artist_name_key_idx` and `media_credit_credited_as_key_idx` indexes use.
 */
export function albumSeriesCreditKey(name: SQLWrapper) {
  return sql<string>`name_key(${name})`
}

/** A string constant. */
function text(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function escape(point: number) {
  const digits = point.toString(16)
  return point > 0xffff
    ? `\\U${digits.padStart(8, '0')}`
    : `\\u${digits.padStart(4, '0')}`
}

/** A regular expression bracket expression's ranges, by code point. */
function members(list: string) {
  return codePointRanges(list)
    .map(([first, last]) =>
      first === last ? escape(first) : `${escape(first)}-${escape(last)}`,
    )
    .join('')
}

const characters = (points: readonly number[]) =>
  String.fromCodePoint(...points)

/**
 * The statement that creates `name_key(text)`, equal to `artistNameKey` for
 * every name. Each step reads the Unicode lists in `name-key-unicode.ts`, so
 * the key does not depend on the database's locale or Unicode version:
 *
 * 1. Decompositions newer than PostgreSQL 17's, then NFKD.
 * 2. Remove every combining mark.
 * 3. A capital sigma that ends a word becomes `ς`, as JavaScript's
 *    `toLowerCase` decides it; then lowercase each character.
 * 4. Fold `æ œ ø ß đ ð ł þ`, remove apostrophes and spell `&` as ` and `.
 * 5. Each run of characters other than letters and numbers becomes one
 *    space, and spaces at the ends are removed.
 * 6. If nothing is left, the name with white space trimmed and collapsed to
 *    one space. JavaScript also lowercases it, but every character whose
 *    lowercase differs leaves a letter in step 5, so none is left here.
 * 7. Remove a leading `the `.
 *
 * The SQL-standard body is bound when the function is created, so the
 * caller's `search_path` cannot change it. The function is not strict, so
 * PostgreSQL can inline it; a null name gives a null key either way. A test
 * compares this statement with the migration: a change to the key needs a
 * new migration that replaces the function and rebuilds both indexes.
 */
export function nameKeyFunction() {
  const cased = `[${members(CASED_LETTERS)}]`
  const ignorable = `[${members(CASE_IGNORABLE)}]*`
  const lowercase = lowercasePairs(LOWERCASE)
  const decomposed = decompositions(NEWER_DECOMPOSITIONS).reduce(
    (value, [point, decomposition]) =>
      `replace(${value}, ${text(characters([point]))}, ${text(characters(decomposition))})`,
    '$1',
  )
  const unmarked = `regexp_replace(normalize(${decomposed}, NFKD),
    ${text(`[${members(COMBINING_MARKS)}]+`)}, '', 'g')`
  const sigma = `regexp_replace(${unmarked},
    ${text(`(?<=${cased}${ignorable})\\u03a3(?!${ignorable}${cased})`)}, 'ς', 'g')`
  const lowered = `translate(${sigma},
    ${text(characters(lowercase.map(([upper]) => upper)))},
    ${text(characters(lowercase.map(([, lower]) => lower)))})`
  const folded = `translate(replace(replace(replace(replace(${lowered},
    'æ', 'ae'), 'œ', 'oe'), 'ß', 'ss'), 'þ', 'th'), 'øđðł', 'oddl')`
  const words = `btrim(regexp_replace(replace(regexp_replace(${folded},
    ${text("['\\u2019\\u2018`\\u00b4]")}, '', 'g'), '&', ' and '),
    ${text(`[^${members(LETTERS_AND_NUMBERS)}]+`)}, ' ', 'g'), ' ')`
  const raw = `btrim(regexp_replace($1, ${text(`[${members(WHITE_SPACE)}]+`)}, ' ', 'g'), ' ')`
  return `CREATE OR REPLACE FUNCTION name_key(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN regexp_replace(coalesce(nullif(${words}, ''), ${raw}), '^the ', '')`
}
