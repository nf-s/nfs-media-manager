import { sql, type SQLWrapper } from 'drizzle-orm'

export function albumSeriesCreditKey(name: SQLWrapper) {
  return sql<string>`regexp_replace(trim(regexp_replace(replace(regexp_replace(
    lower(regexp_replace(normalize(${name}, NFKD), '[\u0300-\u036f]+', '', 'g')),
    ${sql.raw("'[''’‘´`]'")}, '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), '^the ', '')`
}
