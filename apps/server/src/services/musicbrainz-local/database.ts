import pg from 'pg'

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
