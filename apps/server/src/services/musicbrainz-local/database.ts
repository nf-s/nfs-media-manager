import pg from 'pg'
import { MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS } from '@repo/schemas/musicbrainz-local'

/** One session or pool on the local MusicBrainz database. */
export type MusicBrainzLocalDatabase = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>
}

/**
 * MusicBrainz entity types that carry URL relationships, in the spelling the
 * app and MusicBrainz addresses use. The table name replaces `-` with `_`.
 */
export const musicBrainzLinkedEntityTypes = [
  'area',
  'artist',
  'event',
  'genre',
  'instrument',
  'label',
  'place',
  'recording',
  'release',
  'release-group',
  'series',
  'work',
] as const

export type MusicBrainzLinkedEntityType =
  (typeof musicBrainzLinkedEntityTypes)[number]

export function musicBrainzEntityTable(type: MusicBrainzLinkedEntityType) {
  return type.replace('-', '_')
}

/**
 * The relationship table between an entity type and `url`, and which side holds
 * the entity. MusicBrainz orders the two type names alphabetically.
 */
export function musicBrainzUrlRelationship(type: MusicBrainzLinkedEntityType) {
  const table = musicBrainzEntityTable(type)
  return table < 'url'
    ? { table: `l_${table}_url`, entity: 'entity0', url: 'entity1' }
    : { table: `l_url_${table}`, entity: 'entity1', url: 'entity0' }
}

/** A read-only pool for the resolver. The database is public data on loopback. */
export function musicBrainzLocalPool(connectionString: string, max = 4) {
  return new pg.Pool({
    connectionString,
    max,
    application_name: 'media-manager-musicbrainz-local',
    options: '-c default_transaction_read_only=on -c timezone=UTC',
  })
}

/**
 * A pool of ordinary sessions for recording lookups, which load their inputs
 * into temporary tables and so cannot use the read-only pool. Idle sessions do
 * not keep the process running, and a request for a session gives up after the
 * longest deadline a lookup can have, so none waits on a server that never
 * answers.
 */
export function musicBrainzLocalLookupPool(connectionString: string, max = 4) {
  const pool = new pg.Pool({
    connectionString,
    max,
    allowExitOnIdle: true,
    connectionTimeoutMillis: MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS,
    application_name: 'media-manager-musicbrainz-lookup',
    options: '-c timezone=UTC',
  })
  // The pool drops an idle session the server closed, as when the copy is
  // rebuilt; without a listener that error would end the process.
  pool.on('error', () => undefined)
  return pool
}
