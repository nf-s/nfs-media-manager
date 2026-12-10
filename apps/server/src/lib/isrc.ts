import { type SQL, sql } from 'drizzle-orm'

export { isrcPattern, normalizedIsrc, validIsrc } from '@repo/schemas/isrc'

/** The SQL equivalent of validIsrc: the stored form, or null when invalid. */
export const validIsrcSql = (value: SQL) =>
  sql`substring(upper(regexp_replace(${value}, '[-[:space:]]', '', 'g')) from '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$')`
