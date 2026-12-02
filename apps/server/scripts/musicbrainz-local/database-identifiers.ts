import type pg from 'pg'
import { z } from 'zod'

const identifierLimit = z.object({
  max_identifier_length: z.coerce.number().int().positive(),
})

export function databaseUrl(base: URL, database: string) {
  // A hash is ordinary data in a libpq URI. Include the entire query when
  // looking for database overrides, including options after a literal hash.
  const url = new URL(base.href.replaceAll('#', '%23'))
  url.pathname = `/${database}`
  // libpq gives the last dbname option precedence over the URI path. Keep
  // the original encoding of the remaining options, including literal pluses.
  if (url.searchParams.has('dbname'))
    url.search += `&dbname=${encodeURIComponent(database)}`
  return url.toString()
}

export async function assertDatabaseIdentifiersFit(
  admin: Pick<pg.Client, 'query'>,
  identifiers: readonly string[],
) {
  const { max_identifier_length: maxIdentifierBytes } = identifierLimit.parse(
    (await admin.query('show max_identifier_length')).rows[0],
  )
  if (
    identifiers.some((name) => Buffer.byteLength(name) > maxIdentifierBytes)
  ) {
    throw new Error(
      `The MusicBrainz database name and its _build and _previous variants must fit PostgreSQL's ${String(maxIdentifierBytes)}-byte identifier limit`,
    )
  }
}
