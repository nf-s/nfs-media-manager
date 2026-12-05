import { sql, type SQL } from 'drizzle-orm'

// Keep SQL eligibility aligned with JavaScript's trim and whitespace rules.
const whitespace =
  '\t\n\v\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF'
const space = `[${whitespace}]`

export function trimTrackSourceText(value: SQL) {
  return sql`regexp_replace(${value}, ${`^${space}+|${space}+$`}, '', 'g')`
}

/** The Last.fm number prefix is stripped before either name-based lookup. */
export function trackSourceTitle(title: SQL, source: SQL) {
  const prefix = `^[0-9]{1,3}${space}+[-–—]${space}+([^\r\n\u2028\u2029]+)$`
  return sql`case when ${source} = 'lastfm' then
    coalesce((regexp_match(${trimTrackSourceText(title)}, ${prefix}))[1], ${title})
    else ${title} end`
}

export function spotifySearchableTrackTitle(title: SQL, source: SQL) {
  return sql`regexp_replace(${trackSourceTitle(title, source)}, ${`[${whitespace}"\\\\:]`}, '', 'g') <> ''`
}
