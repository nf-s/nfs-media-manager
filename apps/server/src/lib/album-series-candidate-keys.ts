import { sql, type SQLWrapper } from 'drizzle-orm'

/**
 * `artistNameKey` from `lastfm-album-matching.ts` as SQL, for indexed name
 * lookups: the same folding of accents, letters, apostrophes, `&`,
 * punctuation and case, a raw lowercase form for names made only of symbols,
 * and no leading `the `. Change it together with the JS key; a test compares
 * the two. PostgreSQL classifies letters by the database's character type
 * locale, and it removes only the combining diacritical mark blocks and the
 * kana voicing marks, not the marks of other scripts.
 */
export function albumSeriesCreditKey(name: SQLWrapper) {
  const words = sql`trim(regexp_replace(replace(regexp_replace(lower(translate(
    replace(replace(replace(replace(replace(replace(replace(replace(
      regexp_replace(normalize(${name}, NFKD), '[\\u0300-\\u036f\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff\\ufe20-\\ufe2f\\u3099-\\u309a]+', '', 'g'),
    'æ', 'ae'), 'Æ', 'ae'), 'œ', 'oe'), 'Œ', 'oe'), 'ß', 'ss'), 'ẞ', 'ss'), 'þ', 'th'), 'Þ', 'th'),
    'øđðłØĐÐŁ', 'oddlODDL')),
    ${sql.raw("'[''’‘`´]'")}, '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g'))`
  return sql<string>`regexp_replace(coalesce(nullif(${words}, ''),
    lower(regexp_replace(trim(${name}), '\\s+', ' ', 'g'))), '^the ', '')`
}
