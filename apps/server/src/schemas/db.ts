import { spotifyAlbumIdSql } from '../lib/spotify-album-id-sql'
import { relations, sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSequence,
  pgTable,
  pgView,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import type {
  AlbumCollectionProviderPage,
  JsonValue,
} from '@repo/media-plugin-sdk'
import type { ProviderResponseBody } from '@repo/schemas/provider-response'
import type {
  ArtistProfile,
  ArtistProviderId,
} from '@repo/schemas/artist-profiles'
import type { LibraryChangeDetails } from '@repo/schemas/library-changes'
import type {
  MatchDecisionCandidate,
  MatchDecisionDetails,
  MatchDecisionIdentity,
} from '@repo/schemas/match-decisions'
import type {
  SimilarMatchReview,
  SpotifyCodeLookupSource,
} from '@repo/schemas/tidal'
export * from './auth'
import { user } from './auth'
import { normalizedTagSql } from '../lib/tag-sql'
import { albumSeriesCreditKey } from '../lib/album-series-candidate-keys'

const mediaTypeEnum = pgEnum('media_type', ['album', 'film', 'track'])

/** Dump reference data, independent of imported collections and library items. */
export const musicBrainzSeries = pgTable(
  'musicbrainz_series',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    typeId: text('type_id').notNull(),
    entityType: text('entity_type').notNull(),
    ordering: text('ordering').notNull(),
    disambiguation: text('disambiguation').notNull(),
    aliases: text('aliases').array().notNull(),
    revision: text('revision').notNull(),
    snapshotDate: text('snapshot_date').notNull(),
    // The local MusicBrainz export the series pass last read the row from.
    exportName: text('export_name'),
  },
  (t) => [
    index('musicbrainz_series_type_name_idx').on(t.type, t.name, t.id),
    index('musicbrainz_series_name_idx').on(t.name, t.id),
  ],
)

export const musicBrainzSeriesRelationship = pgTable(
  'musicbrainz_series_relationship',
  {
    id: integer('id').primaryKey(),
    source: text('source')
      .notNull()
      .references(() => musicBrainzSeries.id, { onDelete: 'cascade' }),
    target: text('target')
      .notNull()
      .references(() => musicBrainzSeries.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    typeId: text('type_id').notNull(),
    forward: text('forward').notNull(),
    reverse: text('reverse').notNull(),
    ended: boolean('ended').notNull(),
    linkOrder: integer('link_order').notNull(),
    number: text('number'),
  },
  (t) => [
    index('musicbrainz_series_relationship_source_idx').on(t.source),
    index('musicbrainz_series_relationship_target_idx').on(t.target),
  ],
)

/**
 * Parent and child series. MusicBrainz nests series with two relationship
 * types that run in opposite directions: `subseries` from the parent and
 * `part of` from the child.
 */
export const musicBrainzSeriesParent = pgView('musicbrainz_series_parent', {
  childId: text('child_id').notNull(),
  parentId: text('parent_id').notNull(),
  relationshipId: integer('relationship_id').notNull(),
  linkOrder: integer('link_order').notNull(),
  number: text('number'),
}).as(
  sql`select r.target as child_id, r.source as parent_id, r.id as relationship_id, r.link_order, r.number
    from musicbrainz_series_relationship r
    where r.type_id = 'a3af4c16-de83-4d63-b9b8-77e074c9babe'
    union all
    select r.source, r.target, r.id, r.link_order, r.number
    from musicbrainz_series_relationship r
    where r.type_id = '8fe04b66-fe39-40ce-a28f-76b816d3f55a'`,
)

/** Only explicit undos are stored. Keep them when the source dump is replaced. */
export const musicBrainzSeriesMatchVeto = pgTable(
  'musicbrainz_series_match_veto',
  {
    seriesId: text('series_id').notNull(),
    relationId: integer('relation_id').notNull(),
    groupId: text('group_id').notNull(),
    albumId: text('album_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.seriesId, table.relationId, table.groupId, table.albumId],
    }),
  ],
)
const playlistKindEnum = pgEnum('playlist_kind', ['playlist', 'collection'])
const jobStatusEnum = pgEnum('job_status', [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
])

const timestampColumns = {
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}

export const mediaItem = pgTable(
  'media_item',
  {
    id: text('id').primaryKey(),
    mediaType: mediaTypeEnum('media_type').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    originalTitle: text('original_title'),
    summary: text('summary'),
    artworkUrl: text('artwork_url'),
    releaseDate: timestamp('release_date', {
      mode: 'date',
      withTimezone: false,
    }),
    sourceLabel: text('source_label'),
    inLibrary: boolean('in_library').default(true).notNull(),
    metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('media_item_slug_uidx').on(table.slug),
    index('media_item_type_idx').on(table.mediaType),
    index('media_item_outside_library_idx')
      .on(table.mediaType, table.id)
      .where(sql`not ${table.inLibrary}`),
    index('media_item_title_idx').on(table.title),
    index('media_item_recording_title_idx').on(
      table.mediaType,
      sql`lower(trim(regexp_replace(${table.title}, '[[:space:]]+', ' ', 'g')))`,
    ),
    index('media_item_title_search_idx').using(
      'gin',
      table.title.op('gin_trgm_ops'),
    ),
    index('media_item_summary_search_idx').using(
      'gin',
      table.summary.op('gin_trgm_ops'),
    ),
    index('media_item_type_release_id_idx').on(
      table.mediaType,
      table.releaseDate.desc().nullsLast(),
      table.id,
    ),
    index('media_item_type_title_id_idx').on(
      table.mediaType,
      sql`lower(${table.title})`,
      table.id,
    ),
    index('media_item_library_title_idx')
      .on(table.mediaType, sql`lower(${table.title})`, table.id)
      .where(sql`${table.inLibrary}`),
  ],
)

export const album = pgTable(
  'album',
  {
    mediaItemId: text('media_item_id')
      .primaryKey()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    dateAdded: timestamp('date_added', {
      mode: 'date',
      withTimezone: false,
    }),
    durationSec: integer('duration_sec'),
    trackCount: integer('track_count').default(0).notNull(),
    spotifyUrl: text('spotify_url'),
    metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
    // The album this one is an edition of: the first album of the record,
    // never an edition itself. Null for a first album.
    editionOfId: text('edition_of_id').references(
      (): AnyPgColumn => album.mediaItemId,
      { onDelete: 'set null' },
    ),
    ...timestampColumns,
  },
  (table) => [
    index('album_edition_of_idx').on(table.editionOfId),
    index('album_spotify_url_typed_idx')
      .on(spotifyAlbumIdSql(table.spotifyUrl))
      .where(sql`${table.spotifyUrl} is not null`),
  ],
)

export const film = pgTable('film', {
  mediaItemId: text('media_item_id')
    .primaryKey()
    .references(() => mediaItem.id, { onDelete: 'cascade' }),
  dateAdded: timestamp('date_added'),
  dateAddedSource: text('date_added_source'),
  runtimeMinutes: integer('runtime_minutes'),
  watched: boolean('watched').default(false).notNull(),
  sourceKind: text('source_kind'),
  budget: integer('budget'),
  boxOffice: integer('box_office'),
  metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
  ...timestampColumns,
})

// An ordered membership with the original track-list fields supplied by the provider.
export const track = pgTable(
  'track',
  {
    id: text('id').primaryKey(),
    albumMediaItemId: text('album_media_item_id')
      .notNull()
      .references(() => album.mediaItemId, { onDelete: 'cascade' }),
    trackMediaItemId: text('track_media_item_id')
      .notNull()
      .references(() => libraryTrack.mediaItemId),
    externalId: text('external_id'),
    title: text('title').notNull(),
    position: integer('position').notNull(),
    durationSec: integer('duration_sec'),
    metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
    ...timestampColumns,
  },
  (table) => [
    index('track_library_track_idx').on(table.trackMediaItemId),
    index('track_album_title_idx').on(
      table.albumMediaItemId,
      sql`lower(regexp_replace(trim(${table.title}), '[[:space:]]+', ' ', 'g'))`,
    ),
    uniqueIndex('track_album_position_uidx').on(
      table.albumMediaItemId,
      table.position,
    ),
  ],
)

// The recording shared by album track lists, playlists and stored Last.fm history.
export const libraryTrack = pgTable(
  'library_track',
  {
    mediaItemId: text('media_item_id')
      .primaryKey()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    spotifyTrackId: text('spotify_track_id'),
    isrc: text('isrc'),
    durationSec: integer('duration_sec'),
    // The earliest library addition across tracks, albums, playlists and scrobbles.
    dateAdded: timestamp('date_added', {
      mode: 'date',
      withTimezone: false,
    }),
    spotifyUrl: text('spotify_url'),
    albumName: text('album_name'),
    spotifyAlbumId: text('spotify_album_id'),
    albumMediaItemId: text('album_media_item_id').references(
      () => album.mediaItemId,
      { onDelete: 'set null' },
    ),
    // How the library album was found: spotify-album, spotify-track, album-title or artist-title.
    albumLinkStrategy: text('album_link_strategy'),
    scrobbleCount: integer('scrobble_count').default(0).notNull(),
    lastListenedAt: timestamp('last_listened_at', {
      mode: 'date',
      withTimezone: false,
    }),
    // Tracks joined as versions of one record share a group. A group of one
    // keeps a track apart from the versions worked out for it.
    versionGroupId: text('version_group_id'),
    // The version a record's row is shown as. At most one in a group.
    versionShown: boolean('version_shown').default(false).notNull(),
    // A `track_tag` row in Browse whose tag is visible (TTAG-03). Kept by the
    // triggers on `track_tag`, `tag` and `tag_alias`.
    hasOwnTags: boolean('has_own_tags').default(false).notNull(),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('library_track_spotify_track_uidx').on(table.spotifyTrackId),
    index('library_track_version_group_idx')
      .on(table.versionGroupId)
      .where(sql`${table.versionGroupId} is not null`),
    uniqueIndex('library_track_version_shown_uidx')
      .on(table.versionGroupId)
      .where(sql`${table.versionShown}`),
    index('library_track_album_idx').on(table.albumMediaItemId),
    index('library_track_spotify_album_idx').on(table.spotifyAlbumId),
    index('library_track_album_name_search_idx').using(
      'gin',
      table.albumName.op('gin_trgm_ops'),
    ),
    index('library_track_added_id_idx').on(
      table.dateAdded.desc().nullsLast(),
      table.mediaItemId,
    ),
  ],
)

export const recordingBrowseOrderDirty = pgTable(
  'recording_browse_order_dirty',
  {
    transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
  },
)

export const recordingBrowseOrderState = pgTable(
  'recording_browse_order_state',
  {
    singleton: boolean('singleton').primaryKey(),
    builder: text('builder').notNull(),
    totalCount: integer('total_count'),
    maintenanceOnly: boolean('maintenance_only').default(false).notNull(),
    retryAfter: timestamp('retry_after', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
)

export const recordingBrowseOrder = pgTable(
  'recording_browse_order',
  {
    id: text('id').primaryKey(),
    versionCount: integer('version_count').notNull(),
    scrobbles: integer('scrobbles').notNull(),
    lastListenedAt: timestamp('last_listened_at', { mode: 'date' }),
    dateAdded: timestamp('date_added', { mode: 'date' }),
    ascendingRank: integer('ascending_rank').notNull(),
    descendingRank: integer('descending_rank').notNull(),
  },
  (table) => [
    uniqueIndex('recording_browse_order_ascending_idx').on(table.ascendingRank),
    uniqueIndex('recording_browse_order_descending_idx').on(
      table.descendingRank,
    ),
  ],
)

// Published with the matching recording order. Singleton ranks need no rows.
export const recordingBrowseOrderMember = pgTable(
  'recording_browse_order_member',
  {
    trackId: text('track_id').primaryKey(),
    recordingId: text('recording_id').notNull(),
  },
  (table) => [
    index('recording_browse_order_member_recording_idx').on(table.recordingId),
  ],
)

// The keys two tracks are compared on when looking for possible duplicates:
// the first artist and the title, as the scrobble matcher normalises them.
export const trackMatchKey = pgTable(
  'track_match_key',
  {
    trackId: text('track_id')
      .primaryKey()
      .references(() => libraryTrack.mediaItemId, { onDelete: 'cascade' }),
    artistKey: text('artist_key').notNull(),
    // The title without credits, remaster and edition notes.
    versionKey: text('version_key').notNull(),
    // The title with only case, accents and punctuation removed.
    plainKey: text('plain_key').notNull(),
  },
  (table) => [
    index('track_match_key_artist_version_idx').on(
      table.artistKey,
      table.versionKey,
    ),
  ],
)

// Tracks that look like the same track twice, published by the duplicates
// refresh. A group the owner kept separate is not published.
export const trackDuplicateGroup = pgTable(
  'track_duplicate_group',
  {
    id: text('id').primaryKey(),
    rule: text('rule').notNull(),
    evidence: jsonb('evidence').$type<JsonValue>().notNull(),
    cautions: jsonb('cautions').$type<JsonValue>().notNull(),
    memberCount: integer('member_count').notNull(),
    scrobbles: integer('scrobbles').default(0).notNull(),
    // Most scrobbles first.
    rank: integer('rank').notNull(),
  },
  (table) => [index('track_duplicate_group_rank_idx').on(table.rank)],
)

export const trackDuplicateMember = pgTable(
  'track_duplicate_member',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => trackDuplicateGroup.id, { onDelete: 'cascade' }),
    trackId: text('track_id').notNull(),
    position: integer('position').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.trackId] }),
    uniqueIndex('track_duplicate_member_track_uidx').on(table.trackId),
  ],
)

export const trackDuplicateDirty = pgTable('track_duplicate_dirty', {
  transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
})

export const trackDuplicateState = pgTable('track_duplicate_state', {
  singleton: boolean('singleton').primaryKey(),
  builder: text('builder').notNull(),
  groupCount: integer('group_count'),
  maintenanceOnly: boolean('maintenance_only').default(false).notNull(),
  retryAfter: timestamp('retry_after', { withTimezone: true })
    .defaultNow()
    .notNull(),
})

export const trackFacetDirty = pgTable('track_facet_dirty', {
  transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
  titleOnly: boolean('title_only').default(false).notNull(),
})

export const trackFacetBlockingDirty = pgTable('track_facet_blocking_dirty', {
  transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
})

export const trackFacetTitleDelta = pgTable(
  'track_facet_title_delta',
  {
    marker: bigint('marker', { mode: 'bigint' })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    mediaItemId: text('media_item_id').notNull(),
    value: text('value').notNull(),
    shift: smallint('shift').notNull(),
  },
  (table) => [
    check(
      'track_facet_title_delta_shift_check',
      sql`${table.shift} in (-1, 1)`,
    ),
  ],
)

export const trackFacetState = pgTable('track_facet_state', {
  singleton: boolean('singleton').primaryKey(),
  builder: text('builder').notNull(),
  ready: boolean('ready').default(false).notNull(),
  maintenanceOnly: boolean('maintenance_only').default(false).notNull(),
  retryAfter: timestamp('retry_after', { withTimezone: true })
    .defaultNow()
    .notNull(),
})

export const trackFacetValue = pgTable(
  'track_facet_value',
  {
    field: text('field').notNull(),
    rank: bigint('rank', { mode: 'bigint' }).notNull(),
    value: text('value').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.field, table.rank] }),
    index('track_facet_value_title_hash_idx')
      .on(sql`md5(${table.value})`)
      .where(sql`${table.field} = 'title'`),
    index('track_facet_value_lower_title_hash_idx')
      .on(sql`md5(lower(${table.value}))`)
      .where(sql`${table.field} = 'title'`),
  ],
)

export const albumFacetDirty = pgTable('album_facet_dirty', {
  transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
})

export const albumFacetState = pgTable('album_facet_state', {
  singleton: boolean('singleton').primaryKey(),
  builder: text('builder').notNull(),
  ready: boolean('ready').default(false).notNull(),
  maintenanceOnly: boolean('maintenance_only').default(false).notNull(),
  retryAfter: timestamp('retry_after', { withTimezone: true })
    .defaultNow()
    .notNull(),
})

export const albumFacetValue = pgTable(
  'album_facet_value',
  {
    field: text('field').notNull(),
    rank: bigint('rank', { mode: 'bigint' }).notNull(),
    value: text('value').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ columns: [table.field, table.rank] })],
)

export const filmFacetDirty = pgTable('film_facet_dirty', {
  transactionId: bigint('transaction_id', { mode: 'bigint' }).primaryKey(),
})

export const filmFacetState = pgTable('film_facet_state', {
  singleton: boolean('singleton').primaryKey(),
  builder: text('builder').notNull(),
  ready: boolean('ready').default(false).notNull(),
  maintenanceOnly: boolean('maintenance_only').default(false).notNull(),
  retryAfter: timestamp('retry_after', { withTimezone: true })
    .defaultNow()
    .notNull(),
})

export const filmFacetValue = pgTable(
  'film_facet_value',
  {
    field: text('field').notNull(),
    rank: bigint('rank', { mode: 'bigint' }).notNull(),
    value: text('value').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ columns: [table.field, table.rank] })],
)

/** Numbers the device feed; every write takes the next value under one lock. */
export const deviceRowSeq = pgSequence('device_row_seq')

/**
 * One published row of the device feed (docs/requirements/device-store.md).
 * `id` has the database's default collation, the order the renderer lists
 * IDs in, so the sweep's ID ranges compare in that order on the key.
 */
export const deviceRow = pgTable(
  'device_row',
  {
    entity: text('entity').notNull(),
    id: text('id').notNull(),
    payload: jsonb('payload').$type<JsonValue>(),
    hash: text('hash'),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    deleted: boolean('deleted').default(false).notNull(),
    size: integer('size').default(0).notNull(),
    renderedAt: timestamp('rendered_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.entity, table.id] }),
    uniqueIndex('device_row_seq_uidx').on(table.seq),
    index('device_row_live_entity_seq_idx')
      .on(table.entity, table.seq)
      .where(sql`not ${table.deleted}`),
    index('device_row_tombstone_rendered_idx')
      .on(table.renderedAt)
      .where(sql`${table.deleted}`),
    // The tracks published in one recording group, found from a member's
    // stored row when its group changes.
    index('device_row_track_recording_key_idx')
      .on(sql`(${table.payload}->'extra'->'recording'->>'key')`)
      .where(
        sql`${table.entity} = 'track' and (${table.payload}->'extra'->'recording'->>'key') is not null`,
      ),
  ],
)

/**
 * Rows to render again. Triggers append marks without a uniqueness check, so
 * writers never wait on each other; the render task removes the marks it read.
 */
export const deviceDirty = pgTable('device_dirty', {
  key: bigserial('key', { mode: 'number' }).primaryKey(),
  entity: text('entity').notNull(),
  id: text('id').notNull(),
})

export const deviceFeedState = pgTable(
  'device_feed_state',
  {
    singleton: boolean('singleton').default(true).primaryKey(),
    epoch: text('epoch').notNull(),
    rowVersion: integer('row_version').notNull(),
    minSeq: bigint('min_seq', { mode: 'number' }).default(0).notNull(),
    ready: boolean('ready').default(false).notNull(),
    sweepEntity: text('sweep_entity'),
    sweepAfter: text('sweep_after'),
    sweptAt: timestamp('swept_at', { withTimezone: true }),
    rebuiltAt: timestamp('rebuilt_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    // How many entities, in DeviceEntitySchema order, the last completed
    // sweep covered; an entity added since is built before `ready`.
    builtEntities: integer('built_entities').default(12).notNull(),
  },
  (table) => [check('device_feed_state_singleton', sql`${table.singleton}`)],
)

/**
 * One searchable resource of the start page's search (docs/requirements/search.md):
 * folded keys for matching and ranking only. What a result displays is read
 * from the source tables. `source` names the table that renders the row and
 * the unit of a mark in `resource_search_dirty`.
 */
export const resourceSearch = pgTable(
  'resource_search',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    grp: text('grp').notNull(),
    source: text('source').notNull(),
    title: text('title').notNull(),
    titleKey: text('title_key').notNull(),
    // The folded title without spaces, and its first four bytes as a number.
    titleSquash: text('title_squash').default('').notNull(),
    titleOrder: bigint('title_order', { mode: 'number' }).default(0).notNull(),
    creatorKey: text('creator_key').default('').notNull(),
    altNames: text('alt_names')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    altKeys: text('alt_keys')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // Every key with a leading space, so `like '% tok%'` tests a word start.
    searchText: text('search_text').notNull(),
    inLibrary: boolean('in_library').notNull(),
    plays: integer('plays').default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.id] }),
    index('resource_search_text_idx').using(
      'gin',
      table.searchText.op('gin_trgm_ops'),
    ),
    // The default scope reads library rows only.
    index('resource_search_library_text_idx')
      .using('gin', table.searchText.op('gin_trgm_ops'))
      .where(sql`${table.inLibrary}`),
    index('resource_search_source_id_idx').on(table.source, table.id),
  ],
)

/**
 * Source rows of `resource_search` to render again. Marks are appended
 * without a uniqueness check; the render removes the marks it read.
 */
export const resourceSearchDirty = pgTable('resource_search_dirty', {
  key: bigserial('key', { mode: 'number' }).primaryKey(),
  source: text('source').notNull(),
  id: text('id').notNull(),
})

export const resourceSearchState = pgTable(
  'resource_search_state',
  {
    id: boolean('id').default(true).primaryKey(),
    // Null until the first complete sweep.
    builtAt: timestamp('built_at', { withTimezone: true }),
    sweepSource: text('sweep_source'),
    sweepAfter: text('sweep_after'),
    sweptAt: timestamp('swept_at', { withTimezone: true }),
  },
  (table) => [check('resource_search_state_singleton', sql`${table.id}`)],
)

/**
 * The searchable text of library items of a covered media type, one row per
 * distinct (item, field, value). Every item either has rows equal to its
 * derivation or a mark in `browse_search_dirty`.
 */
export const browseSearchValue = pgTable(
  'browse_search_value',
  {
    mediaItemId: text('media_item_id').notNull(),
    mediaType: text('media_type').notNull(),
    field: text('field').notNull(),
    value: text('value').notNull(),
  },
  (table) => [
    index('browse_search_value_media_item_idx').on(table.mediaItemId),
    index('browse_search_value_album_value_idx')
      .using('gin', table.value.op('gin_trgm_ops'))
      .where(sql`${table.mediaType} = 'album'`),
    index('browse_search_value_track_value_idx')
      .using('gin', table.value.op('gin_trgm_ops'))
      .where(sql`${table.mediaType} = 'track'`),
  ],
)

/**
 * Items whose `browse_search_value` rows may be out of date. Marks are
 * appended without a uniqueness check; the render removes the marks it read.
 */
export const browseSearchDirty = pgTable(
  'browse_search_dirty',
  {
    key: bigserial('key', { mode: 'number' }).primaryKey(),
    mediaItemId: text('media_item_id').notNull(),
  },
  (table) => [
    index('browse_search_dirty_media_item_idx').on(table.mediaItemId),
  ],
)

export const browseSearchState = pgTable(
  'browse_search_state',
  {
    id: boolean('id').default(true).primaryKey(),
    sweepAfter: text('sweep_after'),
    sweptAt: timestamp('swept_at', { withTimezone: true }),
  },
  (table) => [check('browse_search_state_singleton', sql`${table.id}`)],
)

export const artist = pgTable(
  'artist',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    sortName: text('sort_name'),
    catalogProvider: text('catalog_provider'),
    catalogExternalId: text('catalog_external_id'),
    // Scrobbles linked to the artist's library albums and tracks, counted
    addedToLibrary: boolean('added_to_library').default(false).notNull(),
    // once. Recomputed whenever scrobble links are.
    scrobbleCount: integer('scrobble_count').default(0).notNull(),
    // The artist this name was merged into. The row stays as a name that
    // artist keeps, and every import credits the artist it points at.
    mergedIntoId: text('merged_into_id').references(
      (): AnyPgColumn => artist.id,
      { onDelete: 'set null' },
    ),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('artist_name_uidx')
      .on(table.name)
      .where(sql`${table.catalogProvider} is null`),
    uniqueIndex('artist_catalog_native_uidx').on(
      table.catalogProvider,
      table.catalogExternalId,
    ),
    index('artist_merged_into_idx').on(table.mergedIntoId),
    index('artist_name_search_idx').using('gin', table.name.op('gin_trgm_ops')),
    index('artist_name_key_idx').on(albumSeriesCreditKey(table.name)),
    index('artist_browse_name_idx').on(
      sql`lower(coalesce(${table.sortName}, ${table.name}))`,
      table.id,
    ),
    index('artist_browse_scrobbles_idx').on(
      table.scrobbleCount.desc().nullsLast(),
      table.id,
    ),
  ],
)

export const mediaCredit = pgTable(
  'media_credit',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    artistId: text('artist_id')
      .notNull()
      .references(() => artist.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    billingOrder: integer('billing_order').default(0).notNull(),
    // The name the source gave, when the credit went to the artist that name
    // was merged into. Null when it is the artist's own name.
    creditedAs: text('credited_as'),
  },
  (table) => [
    primaryKey({
      columns: [table.mediaItemId, table.artistId, table.role],
    }),
    index('media_credit_artist_role_media_idx').on(
      table.artistId,
      table.role,
      table.mediaItemId,
    ),
    index('media_credit_credited_as_key_idx')
      .on(albumSeriesCreditKey(table.creditedAs), table.mediaItemId)
      .where(sql`${table.role} = 'artist' and ${table.creditedAs} is not null`),
  ],
)

export const spotifyArtistAlbumListing = pgTable(
  'spotify_artist_album_listing',
  {
    artistId: text('artist_id')
      .notNull()
      .references(() => artist.id, { onDelete: 'cascade' }),
    spotifyArtistId: text('spotify_artist_id').notNull(),
    market: text('market').notNull(),
    pagesSaved: integer('pages_saved').default(0).notNull(),
    nextOffset: integer('next_offset').default(0).notNull(),
    releasesSeen: integer('releases_seen').default(0).notNull(),
    expectedTotal: integer('expected_total'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.artistId, table.spotifyArtistId, table.market],
    }),
  ],
)

export const tag = pgTable(
  'tag',
  {
    id: text('id').primaryKey(),
    mediaType: mediaTypeEnum('media_type').notNull(),
    name: text('name').notNull(),
    kind: text('kind').default('general').notNull(),
    hidden: boolean('hidden').default(false).notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('tag_name_search_idx').using('gin', table.name.op('gin_trgm_ops')),
    index('tag_normalized_name_search_idx').using(
      'gin',
      sql`(${normalizedTagSql(sql`${table.name}`).inlineParams()}) gin_trgm_ops`,
    ),
    uniqueIndex('tag_media_type_name_kind_uidx').on(
      table.mediaType,
      table.name,
      table.kind,
    ),
    // Hierarchy keys and filters look tags up by their normalized name.
    index('tag_media_type_name_key_idx').on(
      table.mediaType,
      sql`(${normalizedTagSql(sql`${table.name}`).inlineParams()})`,
    ),
  ],
)

export const mediaItemTag = pgTable(
  'media_item_tag',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => tag.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.mediaItemId, table.tagId] }),
    index('media_item_tag_tag_media_idx').on(table.tagId, table.mediaItemId),
  ],
)

export const tagIdentity = pgTable(
  'tag_identity',
  {
    mediaType: mediaTypeEnum('media_type').notNull(),
    normalizedName: text('normalized_name').notNull(),
    kind: text('kind').notNull(),
    tagId: text('tag_id')
      .notNull()
      .references(() => tag.id),
  },
  (table) => [
    primaryKey({
      columns: [table.mediaType, table.normalizedName, table.kind],
    }),
    index('tag_identity_tag_idx').on(table.tagId),
    index('tag_identity_name_search_idx').using(
      'gin',
      table.normalizedName.op('gin_trgm_ops'),
    ),
  ],
)

export const tagAlias = pgTable(
  'tag_alias',
  {
    sourceTagId: text('source_tag_id')
      .primaryKey()
      .references(() => tag.id),
    targetTagId: text('target_tag_id')
      .notNull()
      .references(() => tag.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('tag_alias_target_idx').on(table.targetTagId),
    check(
      'tag_alias_not_self',
      sql`${table.sourceTagId} <> ${table.targetTagId}`,
    ),
  ],
)

export const tagOccurrence = pgTable(
  'tag_occurrence',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => tag.id),
    provider: text('provider'),
    source: text('source'),
    sourceId: text('source_id'),
    rawName: text('raw_name').notNull(),
    kind: text('kind').notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('tag_occurrence_tag_idx').on(table.tagId),
    index('tag_occurrence_raw_name_search_idx').using(
      'gin',
      table.rawName.op('gin_trgm_ops'),
    ),
    index('tag_occurrence_media_idx').on(table.mediaItemId),
    index('tag_occurrence_tag_media_kind_idx').on(
      table.tagId,
      table.mediaItemId,
      table.kind,
    ),
  ],
)

export const tagMerge = pgTable('tag_merge', {
  id: text('id').primaryKey(),
  sourceTagId: text('source_tag_id')
    .notNull()
    .references(() => tag.id),
  targetTagId: text('target_tag_id')
    .notNull()
    .references(() => tag.id),
  requestedByUserId: text('requested_by_user_id').references(() => user.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

// A tag group is every tag row of one library sharing a normalized name, so
// hierarchy edges are keyed by that name, not by one row's id.
export const tagParent = pgTable(
  'tag_parent',
  {
    mediaType: mediaTypeEnum('media_type').notNull(),
    childKey: text('child_key').notNull(),
    parentKey: text('parent_key').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.mediaType, table.childKey, table.parentKey],
    }),
    index('tag_parent_parent_idx').on(table.mediaType, table.parentKey),
    check('tag_parent_not_self', sql`${table.childKey} <> ${table.parentKey}`),
  ],
)

// Every ancestor of every tag group, rebuilt from tag_parent on each change so
// filters and facet counts read parents with one join.
export const tagAncestor = pgTable(
  'tag_ancestor',
  {
    mediaType: mediaTypeEnum('media_type').notNull(),
    descendantKey: text('descendant_key').notNull(),
    ancestorKey: text('ancestor_key').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.mediaType, table.descendantKey, table.ancestorKey],
    }),
    index('tag_ancestor_ancestor_idx').on(table.mediaType, table.ancestorKey),
  ],
)

export const playlist = pgTable(
  'playlist',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: playlistKindEnum('kind').notNull(),
    catalogProvider: text('catalog_provider'),
    catalogExternalId: text('catalog_external_id'),
    addedToLibrary: boolean('added_to_library').default(false).notNull(),
    // spotify or spotify-liked for an imported playlist; null otherwise.
    source: text('source'),
    spotifyId: text('spotify_id'),
    ownerName: text('owner_name'),
    description: text('description'),
    artworkUrl: text('artwork_url'),
    spotifyUrl: text('spotify_url'),
    presentationOverride: text('presentation_override', {
      enum: ['albums', 'tracks'],
    }),
    // Spotify's version of the playlist contents at the last import.
    snapshotId: text('snapshot_id'),
    // When the contents were last read and stored.
    importedAt: timestamp('imported_at'),
    // When an import last completed, including one that found no change.
    checkedAt: timestamp('checked_at'),
    // off, 1h, 3h, 6h, daily or weekly, measured from checked_at.
    syncSchedule: text('sync_schedule').notNull().default('off'),
    // The owner who set the schedule; scheduled imports use their account.
    syncUserId: text('sync_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    // skip, again or ask: what adding to this Spotify playlist does with a
    // track its stored copy already holds.
    duplicatePolicy: text('duplicate_policy').notNull().default('skip'),
    // Whether the account owns or collaborates on the Spotify playlist, as
    // last seen by a listing, import or album addition.
    spotifyEditable: boolean('spotify_editable').notNull().default(true),
    // Set on a collection the MusicBrainz series pass created.
    musicBrainzSeriesRunId: text('musicbrainz_series_run_id'),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('playlist_name_kind_uidx')
      .on(table.name, table.kind)
      .where(sql`${table.catalogProvider} is null`),
    uniqueIndex('playlist_catalog_native_uidx').on(
      table.kind,
      table.catalogProvider,
      table.catalogExternalId,
    ),
    uniqueIndex('playlist_spotify_id_uidx').on(table.spotifyId),
    index('playlist_name_search_idx').using(
      'gin',
      table.name.op('gin_trgm_ops'),
    ),
    check(
      'playlist_presentation_override_check',
      sql`${table.presentationOverride} in ('albums', 'tracks')`,
    ),
  ],
)

export const playlistItem = pgTable(
  'playlist_item',
  {
    playlistId: text('playlist_id')
      .notNull()
      .references(() => playlist.id, { onDelete: 'cascade' }),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    position: integer('position').default(0).notNull(),
    admitsToLibrary: boolean('admits_to_library').default(true).notNull(),
    // Only set while an accepted Core snapshot is the sole evidence for this membership.
    musicBrainzCoreSnapshotId: text('musicbrainz_core_snapshot_id').references(
      (): AnyPgColumn => providerSnapshot.id,
      { onDelete: 'cascade' },
    ),
    // Set on a membership the MusicBrainz series pass added.
    musicBrainzSeriesRunId: text('musicbrainz_series_run_id'),
    addedAt: timestamp('added_at', { mode: 'date', withTimezone: false }),
  },
  (table) => [
    primaryKey({ columns: [table.playlistId, table.mediaItemId] }),
    index('playlist_item_media_item_idx').on(table.mediaItemId),
    index('playlist_item_musicbrainz_series_run_idx')
      .on(table.musicBrainzSeriesRunId)
      .where(sql`${table.musicBrainzSeriesRunId} is not null`),
    index('playlist_item_musicbrainz_core_snapshot_idx')
      .on(table.musicBrainzCoreSnapshotId)
      .where(sql`${table.musicBrainzCoreSnapshotId} is not null`),
  ],
)

// A track or album added in the app to an imported Spotify playlist, waiting
// for the playlist's sync to send it. Rows that were sent, skipped or not sent
// stay as the record of the addition.
export const playlistPendingAddition = pgTable(
  'playlist_pending_addition',
  {
    id: text('id').primaryKey(),
    playlistId: text('playlist_id')
      .notNull()
      .references(() => playlist.id, { onDelete: 'cascade' }),
    // Order added, across every playlist.
    sequence: bigint('sequence', { mode: 'number' })
      .notNull()
      .generatedAlwaysAsIdentity(),
    // Expanded tracks share the unlisted album's place in the queue.
    albumPosition: integer('album_position').notNull().default(0),
    // Revalidate the original player or playlist selection before writing.
    trackSelection: jsonb('track_selection'),
    // The library recording, where one exists.
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'set null',
    }),
    // Null only for an album whose tracks the sync has not listed yet.
    spotifyTrackId: text('spotify_track_id'),
    // The album the addition came from.
    albumMediaItemId: text('album_media_item_id').references(
      () => mediaItem.id,
      { onDelete: 'set null' },
    ),
    spotifyAlbumId: text('spotify_album_id'),
    // The addition that created the row; Undo removes a batch.
    batchId: text('batch_id').notNull(),
    // skip or again: the Duplicates choice in force when it was added.
    duplicates: text('duplicates').notNull(),
    // pending, sent, skipped or not-sent.
    state: text('state').notNull().default('pending'),
    // The addition created the playlist_item membership row.
    membershipCreated: boolean('membership_created').notNull().default(false),
    addedByUserId: text('added_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    addedAt: timestamp('added_at').defaultNow().notNull(),
    // The job whose request may have sent the row, and the copies of the
    // track the playlist held just before that request.
    attemptJobId: text('attempt_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    attemptedAt: timestamp('attempted_at'),
    heldBefore: integer('held_before'),
    sentJobId: text('sent_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    sentAt: timestamp('sent_at'),
    // Why a row was skipped or not sent, or the error of a failed attempt.
    error: text('error'),
  },
  (table) => [
    index('playlist_pending_addition_playlist_state_idx').on(
      table.playlistId,
      table.state,
      table.sequence,
      table.albumPosition,
    ),
    index('playlist_pending_addition_batch_idx').on(
      table.batchId,
      table.playlistId,
    ),
    index('playlist_pending_addition_media_item_idx')
      .on(table.mediaItemId, table.playlistId)
      .where(sql`${table.mediaItemId} is not null`),
    index('playlist_pending_addition_album_idx')
      .on(table.albumMediaItemId)
      .where(sql`${table.albumMediaItemId} is not null`),
    index('playlist_pending_addition_spotify_track_idx')
      .on(table.playlistId, table.spotifyTrackId)
      .where(sql`${table.spotifyTrackId} is not null`),
    index('playlist_pending_addition_attempt_job_idx')
      .on(table.attemptJobId)
      .where(sql`${table.attemptJobId} is not null`),
    index('playlist_pending_addition_sent_job_idx')
      .on(table.sentJobId)
      .where(sql`${table.sentJobId} is not null`),
    check(
      'playlist_pending_addition_state_check',
      sql`${table.state} in ('pending', 'sent', 'skipped', 'not-sent')`,
    ),
    check(
      'playlist_pending_addition_duplicates_check',
      sql`${table.duplicates} in ('skip', 'again')`,
    ),
    check(
      'playlist_pending_addition_spotify_check',
      sql`${table.spotifyTrackId} is not null or ${table.spotifyAlbumId} is not null`,
    ),
  ],
)

// A playlist or smart playlist made in the app for one library. Imported
// playlists stay in `playlist`.
export const libraryPlaylist = pgTable(
  'library_playlist',
  {
    id: text('id').primaryKey(),
    library: text('library', {
      enum: ['albums', 'tracks', 'films', 'subscriptions', 'mixes'],
    }).notNull(),
    type: text('type', { enum: ['playlist', 'smart'] }).notNull(),
    name: text('name').notNull(),
    // A smart playlist's Browse URL parameters; validated when written.
    view: jsonb('view').$type<Record<string, string>>(),
    // The legacy saved view a smart playlist was made from.
    legacyKey: text('legacy_key'),
    createdByUserId: text('created_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    deletedAt: timestamp('deleted_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    // Moves when the name, the view or the entries change.
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('library_playlist_name_uidx')
      .on(table.library, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} is null`),
    uniqueIndex('library_playlist_legacy_key_uidx').on(table.legacyKey),
    index('library_playlist_deleted_idx')
      .on(table.deletedAt)
      .where(sql`${table.deletedAt} is not null`),
    check(
      'library_playlist_library_check',
      sql`${table.library} in ('albums', 'tracks', 'films', 'subscriptions', 'mixes')`,
    ),
    check(
      'library_playlist_type_check',
      sql`${table.type} in ('playlist', 'smart')`,
    ),
    check(
      'library_playlist_name_check',
      sql`char_length(${table.name}) between 1 and 200 and ${table.name} = btrim(${table.name})`,
    ),
    check(
      'library_playlist_view_check',
      sql`(${table.type} = 'smart') = (${table.view} is not null) and (${table.view} is null or jsonb_typeof(${table.view}) = 'object')`,
    ),
    check(
      'library_playlist_legacy_key_check',
      sql`${table.legacyKey} is null or ${table.type} = 'smart'`,
    ),
  ],
)

export const playlistFolder = pgTable(
  'playlist_folder',
  {
    id: text('id').primaryKey(),
    library: text('library', {
      enum: ['albums', 'tracks', 'films', 'subscriptions', 'mixes'],
    }).notNull(),
    name: text('name').notNull(),
    parentId: text('parent_id').references(
      (): AnyPgColumn => playlistFolder.id,
    ),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('playlist_folder_name_uidx').on(
      table.library,
      sql`lower(${table.name})`,
    ),
    index('playlist_folder_parent_idx').on(table.parentId),
    check(
      'playlist_folder_library_check',
      sql`${table.library} in ('albums','tracks','films','subscriptions','mixes')`,
    ),
    check(
      'playlist_folder_name_check',
      sql`char_length(btrim(${table.name})) between 1 and 200`,
    ),
    check(
      'playlist_folder_parent_check',
      sql`${table.id} <> ${table.parentId}`,
    ),
  ],
)

// A Spotify import can have a different location in Albums and Tracks.
export const playlistFolderMember = pgTable(
  'playlist_folder_member',
  {
    library: text('library', {
      enum: ['albums', 'tracks', 'films', 'subscriptions', 'mixes'],
    }).notNull(),
    folderId: text('folder_id')
      .notNull()
      .references(() => playlistFolder.id),
    playlistId: text('playlist_id').notNull(),
    origin: text('origin', { enum: ['library', 'imported'] }).notNull(),
    localId: text('local_id')
      .generatedAlwaysAs(sql`case when origin = 'library' then playlist_id end`)
      .references(() => libraryPlaylist.id, { onDelete: 'cascade' }),
    importedId: text('imported_id')
      .generatedAlwaysAs(
        sql`case when origin = 'imported' then playlist_id end`,
      )
      .references(() => playlist.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.library, table.origin, table.playlistId] }),
    index('playlist_folder_member_folder_idx').on(table.folderId),
    index('playlist_folder_member_local_idx').on(table.localId),
    index('playlist_folder_member_imported_idx').on(table.importedId),
    check(
      'playlist_folder_member_origin_check',
      sql`${table.origin} in ('library','imported')`,
    ),
  ],
)

// Only the most recent folder edit in a library can be undone.
export const playlistFolderUndo = pgTable('playlist_folder_undo', {
  library: text('library').primaryKey(),
  token: text('token').notNull(),
  previous: jsonb('previous').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

// An item in a library playlist. The same item can appear more than once.
export const libraryPlaylistEntry = pgTable(
  'library_playlist_entry',
  {
    id: text('id').primaryKey(),
    playlistId: text('playlist_id')
      .notNull()
      .references(() => libraryPlaylist.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    // Albums, Tracks and Films.
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'cascade',
    }),
    // Subscriptions and Mixes.
    subscriptionItemId: text('subscription_item_id').references(
      () => subscriptionItem.id,
      { onDelete: 'cascade' },
    ),
    addedAt: timestamp('added_at').defaultNow().notNull(),
    // The addition that created the entry.
    batchId: text('batch_id').notNull(),
    // Set while a removal can be undone; such an entry is not listed.
    removedBatchId: text('removed_batch_id'),
    removedAt: timestamp('removed_at'),
  },
  (table) => [
    uniqueIndex('library_playlist_entry_position_uidx').on(
      table.playlistId,
      table.position,
    ),
    index('library_playlist_entry_batch_idx').on(
      table.playlistId,
      table.batchId,
    ),
    index('library_playlist_entry_removed_idx')
      .on(table.removedAt)
      .where(sql`${table.removedAt} is not null`),
    index('library_playlist_entry_media_item_idx')
      .on(table.mediaItemId, table.playlistId)
      .where(sql`${table.mediaItemId} is not null`),
    index('library_playlist_entry_subscription_item_idx')
      .on(table.subscriptionItemId, table.playlistId)
      .where(sql`${table.subscriptionItemId} is not null`),
    check(
      'library_playlist_entry_item_check',
      sql`num_nonnulls(${table.mediaItemId}, ${table.subscriptionItemId}) = 1`,
    ),
    check(
      'library_playlist_entry_removed_check',
      sql`(${table.removedBatchId} is null) = (${table.removedAt} is null)`,
    ),
  ],
)

// The connected account's playlist list as the last listing job read it.
export const spotifyPlaylistListing = pgTable('spotify_playlist_listing', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  // The listed playlists in Spotify's order; validated when read.
  playlists: jsonb('playlists').$type<JsonValue[]>().notNull(),
  listedAt: timestamp('listed_at').notNull(),
  ...timestampColumns,
})

// Each account keeps the releases it has discovered, including their saved dates.
export const spotifySavedAlbum = pgTable(
  'spotify_saved_album',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    spotifyId: text('spotify_id').notNull(),
    // Original catalog address. Merged albums resolve through catalog_media_alias.
    mediaItemId: text('media_item_id').notNull(),
    dateAdded: timestamp('date_added', { withTimezone: true }).notNull(),
    artists: text('artists').array().notNull(),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
    autoImportedSavedAt: timestamp('auto_imported_saved_at', {
      withTimezone: true,
    }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.spotifyId] })],
)

export const spotifySavedAlbumSchedule = pgTable(
  'spotify_saved_album_schedule',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    schedule: text('schedule').notNull(),
    enabledAt: timestamp('enabled_at', { withTimezone: true }).notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
  },
)

export const libraryImport = pgTable('library_import', {
  id: text('id').primaryKey(),
  status: jobStatusEnum('status').notNull(),
  stage: text('stage').notNull(),
  processed: integer('processed').notNull().default(0),
  total: integer('total').notNull().default(0),
  errorMessage: text('error_message'),
  result: jsonb('result').$type<{
    albums: number
    films: number
    mediaType?: 'album' | 'film' | null
    skipped?: number
    failed?: number
    warnings?: string[]
    jobBatchId?: string
    queuedJobs?: number
    skippedJobs?: number
  }>(),
  requestedByUserId: text('requested_by_user_id').references(() => user.id, {
    onDelete: 'set null',
  }),
  finishedAt: timestamp('finished_at'),
  ...timestampColumns,
})

export const filmImportPreview = pgTable('film_import_preview', {
  id: text('id').primaryKey(),
  requestedByUserId: text('requested_by_user_id').references(() => user.id, {
    onDelete: 'cascade',
  }),
  kind: text('kind').notNull(),
  source: text('source').notNull(),
  records: jsonb('records').$type<JsonValue>().notNull(),
  claimed: boolean('claimed').notNull().default(false),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export const artistSelectionSnapshot = pgTable(
  'artist_selection_snapshot',
  {
    id: text('id').primaryKey(),
    requestedByUserId: text('requested_by_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    totalCount: integer('total_count').notNull().default(0),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('artist_selection_snapshot_expiry_idx').on(table.expiresAt),
  ],
)

export const artistSelectionMember = pgTable(
  'artist_selection_member',
  {
    selectionId: text('selection_id')
      .notNull()
      .references(() => artistSelectionSnapshot.id, { onDelete: 'cascade' }),
    // Retain the reviewed set if an artist is removed before dispatch.
    artistId: text('artist_id').notNull(),
  },
  (table) => [primaryKey({ columns: [table.selectionId, table.artistId] })],
)

export const providerRequestState = pgTable('provider_request_state', {
  requestBudgetOverride: jsonb('request_budget_override').$type<JsonValue>(),
  budgetUpdatedByUserId: text('budget_updated_by_user_id').references(
    () => user.id,
    { onDelete: 'set null' },
  ),
  historyStartedAt: timestamp('history_started_at').defaultNow().notNull(),
  halted: boolean('halted').notNull().default(false),
  provider: text('provider').primaryKey(),
  requests: jsonb('requests').$type<number[]>().notNull().default([]),
  nextAllowedAt: timestamp('next_allowed_at'),
  cooldownUntil: timestamp('cooldown_until'),
  failureCount: integer('failure_count').notNull().default(0),
  leaseId: text('lease_id'),
  leaseUntil: timestamp('lease_until'),
  requestLeases: jsonb('request_leases')
    .$type<Array<{ id: string; expiresAt: number }>>()
    .notNull()
    .default([]),
  lastError: text('last_error'),
  ...timestampColumns,
})

export const providerRequestEvent = pgTable(
  'provider_request_event',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    requestedAt: timestamp('requested_at').notNull(),
    requestClass: text('request_class').notNull().default('read'),
  },
  (table) => [
    index('provider_request_event_provider_time_idx').on(
      table.provider,
      table.requestedAt,
    ),
    index('provider_request_event_class_time_idx').on(
      table.provider,
      table.requestClass,
      table.requestedAt,
    ),
  ],
)

export const providerCooldownReset = pgTable(
  'provider_cooldown_reset',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    previousCooldownUntil: timestamp('previous_cooldown_until').notNull(),
    clearedAt: timestamp('cleared_at').defaultNow().notNull(),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
  },
  (table) => [
    index('provider_cooldown_reset_provider_time_idx').on(
      table.provider,
      table.clearedAt,
    ),
  ],
)

export const externalLink = pgTable(
  'external_link',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    url: text('url').notNull(),
    ...timestampColumns,
  },
  (table) => [index('external_link_media_item_idx').on(table.mediaItemId)],
)

export const providerReference = pgTable(
  'provider_reference',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    referenceType: text('reference_type').notNull(),
    externalId: text('external_id').notNull(),
    isPrimary: boolean('is_primary').default(false).notNull(),
    metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('provider_reference_media_item_provider_external_uidx').on(
      table.mediaItemId,
      table.provider,
      table.referenceType,
      table.externalId,
    ),
    index('provider_reference_media_item_idx').on(table.mediaItemId),
    index('provider_reference_identity_idx').on(
      table.referenceType,
      table.externalId,
    ),
    index('provider_reference_spotify_album_idx')
      .on(spotifyAlbumIdSql(table.externalId))
      .where(
        sql`${table.provider} = 'spotify' and ${table.referenceType} in ('spotify', 'album', 'spotify_album')`,
      ),
    index('provider_reference_mbid_idx')
      .on(table.referenceType, sql`lower(btrim(${table.externalId}))`)
      .where(
        sql`${table.referenceType} in ('recording', 'recording-mbid', 'musicbrainz-recording', 'release', 'release-group', 'musicbrainz-release', 'musicbrainz-release-group')`,
      ),
  ],
)

export const catalogObservation = pgTable(
  'catalog_observation',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'cascade',
    }),
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    provider: text('provider').notNull(),
    operation: text('operation').notNull(),
    subjectKind: text('subject_kind'),
    subjectId: text('subject_id'),
    relationshipRole: text('relationship_role'),
    details: jsonb('details').$type<Record<string, JsonValue>>(),
    snapshotId: text('snapshot_id'),
    importId: text('import_id'),
    page: integer('page'),
    position: integer('position'),
    jobId: text('job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    observedAt: timestamp('observed_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('catalog_observation_target_operation_idx').on(
      table.mediaItemId,
      table.operation,
    ),
    index('catalog_observation_native_idx').on(
      table.targetKind,
      table.targetId,
      table.operation,
    ),
    index('catalog_observation_subject_idx').on(
      table.subjectKind,
      table.subjectId,
      table.operation,
      table.mediaItemId,
    ),
  ],
)

export const catalogMediaAlias = pgTable(
  'catalog_media_alias',
  {
    aliasId: text('alias_id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
  },
  (table) => [
    index('catalog_media_alias_target_idx').on(table.mediaItemId),
    check(
      'catalog_media_alias_distinct',
      sql`${table.aliasId} <> ${table.mediaItemId}`,
    ),
  ],
)

export const catalogAddition = pgTable('catalog_addition', {
  mediaItemId: text('media_item_id')
    .primaryKey()
    .references(() => mediaItem.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').references(() => user.id, { onDelete: 'set null' }),
  addedAt: timestamp('added_at', { withTimezone: true }).defaultNow().notNull(),
})

export const catalogNativeAddition = pgTable(
  'catalog_native_addition',
  {
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    ownerId: text('owner_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    addedAt: timestamp('added_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.targetKind, table.targetId] })],
)

export const scrapeJob = pgTable(
  'scrape_job',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    status: jobStatusEnum('status').default('queued').notNull(),
    scope: jsonb('scope').$type<Record<string, JsonValue>>().notNull(),
    options: jsonb('options').$type<Record<string, JsonValue>>().notNull(),
    confirmBroadRun: boolean('confirm_broad_run').default(false).notNull(),
    errorMessage: text('error_message'),
    requestedByUserId: text('requested_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    startedAt: timestamp('started_at', {
      mode: 'date',
      withTimezone: false,
    }),
    finishedAt: timestamp('finished_at', {
      mode: 'date',
      withTimezone: false,
    }),
    ...timestampColumns,
  },
  (table) => [
    index('scrape_job_created_id_idx').on(
      table.createdAt.desc().nullsLast(),
      table.id.desc(),
    ),
    index('scrape_job_batch_idx').on(sql`(${table.options}->>'batchId')`),
    index('scrape_job_collection_activity_idx')
      .on(
        sql`(${table.options}->>'collectionId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.options}->>'collectionId' is not null`),
    index('scrape_job_album_admission_idx')
      .on(
        sql`(${table.options}->>'albumId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.options}->>'task' = 'album-admission-metadata'`),
    index('scrape_job_saved_album_owner_idx')
      .on(table.requestedByUserId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.options}->>'task' = 'spotify-saved-album-scan'`),
    index('scrape_job_spotify_track_search_idx')
      .on(
        sql`(${table.options}->>'trackId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.options}->>'task' = 'spotify-track-search'`),
    index('scrape_job_spotify_track_search_retained_idx')
      .on(
        sql`(coalesce(${table.options}->>'acceptedTrackId', ${table.options}->>'trackId'))`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.options}->>'task' = 'spotify-track-search'`),
    index('scrape_job_tidal_track_match_idx')
      .on(
        sql`(${table.options}->>'trackId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.provider} = 'tidal' and ${table.options}->>'task' = 'tidal-track-match'`,
      ),
    index('scrape_job_similar_item_idx')
      .on(
        sql`(${table.options}->>'task')`,
        sql`(${table.options}->>'itemId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.options}->>'task' in ('tidal-similar', 'spotify-similar-lookup', 'sonovault-similar-lookup')`,
      ),
    index('scrape_job_artist_created_idx')
      .on(
        table.provider,
        sql`(${table.options}->>'artistId')`,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.options}->>'task' = 'artist-enrichment'`),
    index('scrape_job_artist_attempt_idx')
      .on(
        table.provider,
        sql`(${table.options}->>'artistId')`,
        table.startedAt.desc(),
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.options}->>'task' = 'artist-enrichment' and ${table.startedAt} is not null and ${table.status} <> 'queued'`,
      ),
    index('scrape_job_status_idx').on(table.status),
    index('scrape_job_provider_idx').on(table.provider),
    index('scrape_job_dispatch_idx').on(
      table.provider,
      table.status,
      table.createdAt,
      table.id,
    ),
    index('scrape_job_queued_provider_idx').on(table.status, table.provider),
  ],
)

// A validated playlist download and the cursor for its next Spotify request.
export const spotifyPlaylistCapture = pgTable('spotify_playlist_capture', {
  jobId: text('job_id')
    .primaryKey()
    .references(() => scrapeJob.id, { onDelete: 'cascade' }),
  target: jsonb('target').$type<JsonValue>().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  nextOffset: integer('next_offset').default(0).notNull(),
  total: integer('total'),
  pagesRead: integer('pages_read').default(0).notNull(),
  complete: boolean('complete').default(false).notNull(),
  legacyResponseIds: text('legacy_response_ids').array(),
})

export const spotifyPlaylistCapturePage = pgTable(
  'spotify_playlist_capture_page',
  {
    jobId: text('job_id')
      .notNull()
      .references(() => spotifyPlaylistCapture.jobId, { onDelete: 'cascade' }),
    page: integer('page').notNull(),
    data: jsonb('data').$type<JsonValue>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.page] })],
)

// Publication is recorded here so a job can resume after the final commit.
// One committed writer transaction ID validates speculative playlist checkpoints.
export const libraryWriteRevision = pgTable('library_write_revision', {
  singleton: boolean('singleton').primaryKey().default(true),
  revision: bigint('revision', { mode: 'bigint' })
    .notNull()
    .default(sql`0`),
})

export const spotifyPlaylistImportWrite = pgTable(
  'spotify_playlist_import_write',
  {
    jobId: text('job_id')
      .primaryKey()
      .references(() => spotifyPlaylistCapture.jobId, { onDelete: 'cascade' }),
    playlistId: text('playlist_id').notNull(),
    phase: text('phase', {
      enum: [
        'collect',
        'reference',
        'core',
        'album',
        'details',
        'publish',
        'published',
      ],
    })
      .default('collect')
      .notNull(),
    cursor: integer('cursor').default(0).notNull(),
    detailOffset: integer('detail_offset').default(0).notNull(),
    invalid: integer('invalid').default(0).notNull(),
    skipped: integer('skipped').default(0).notNull(),
    trackCount: integer('track_count').default(0).notNull(),
    removed: integer('removed').default(0).notNull(),
    priorTracks: jsonb('prior_tracks').$type<{ id: string; title: string }[]>(),
    links: jsonb('links').$type<JsonValue>(),
  },
)

// First occurrence, earliest date, and recording decision for each native ID.
export const spotifyPlaylistImportTrack = pgTable(
  'spotify_playlist_import_track',
  {
    jobId: text('job_id')
      .notNull()
      .references(() => spotifyPlaylistImportWrite.jobId, {
        onDelete: 'cascade',
      }),
    spotifyId: text('spotify_id').notNull(),
    firstPage: integer('first_page').notNull(),
    firstPosition: integer('first_position').notNull(),
    addedAt: timestamp('added_at'),
    data: jsonb('data').$type<JsonValue>().notNull(),
    candidateId: text('candidate_id'),
    match: text('match', {
      enum: ['exact', 'reference', 'core', 'album', 'blocked'],
    }),
    priorTrack: jsonb('prior_track').$type<{ id: string; title: string }>(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.spotifyId] }),
    uniqueIndex('spotify_playlist_import_track_position_idx').on(
      table.jobId,
      table.firstPosition,
    ),
    index('spotify_playlist_import_track_page_idx').on(
      table.jobId,
      table.firstPage,
    ),
  ],
)

export const spotifyPlaylistLinkPage = pgTable(
  'spotify_playlist_link_page',
  {
    captureJobId: text('capture_job_id')
      .notNull()
      .references(() => spotifyPlaylistCapture.jobId, { onDelete: 'cascade' }),
    page: integer('page').notNull(),
    names: jsonb('names')
      .$type<{ artistKey: string; trackKey: string }[]>()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.captureJobId, table.page] })],
)

export const scrapeJobItem = pgTable(
  'scrape_job_item',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id')
      .notNull()
      .references(() => scrapeJob.id, { onDelete: 'cascade' }),
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'set null',
    }),
    provider: text('provider').notNull(),
    status: jobStatusEnum('status').default('queued').notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    message: text('message'),
    payload: jsonb('payload').$type<JsonValue>(),
    startedAt: timestamp('started_at', {
      mode: 'date',
      withTimezone: false,
    }),
    finishedAt: timestamp('finished_at', {
      mode: 'date',
      withTimezone: false,
    }),
    ...timestampColumns,
  },
  (table) => [
    index('scrape_job_item_job_idx').on(table.jobId),
    index('scrape_job_item_latest_idx').on(
      table.provider,
      table.mediaItemId,
      table.startedAt.desc(),
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('scrape_job_item_media_history_idx').on(
      table.mediaItemId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
)

export const scrapeJobLog = pgTable(
  'scrape_job_log',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id')
      .notNull()
      .references(() => scrapeJob.id, { onDelete: 'cascade' }),
    level: text('level').notNull(),
    message: text('message').notNull(),
    metadata: jsonb('metadata').$type<Record<string, JsonValue>>(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('scrape_job_log_job_idx').on(table.jobId)],
)

// A scan publishes only after the final page passes its identity and size checks.
export const albumCollectionScanPage = pgTable(
  'album_collection_scan_page',
  {
    scanId: text('scan_id')
      .notNull()
      .references(() => scrapeJob.id, { onDelete: 'cascade' }),
    page: integer('page').notNull(),
    responseId: text('response_id')
      .notNull()
      .references(() => providerResponse.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').$type<AlbumCollectionProviderPage>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scanId, table.page] })],
)

export const providerResponse = pgTable(
  'provider_response',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id')
      .notNull()
      .references(() => scrapeJob.id, { onDelete: 'cascade' }),
    jobItemId: text('job_item_id').references(() => scrapeJobItem.id, {
      onDelete: 'cascade',
    }),
    artistId: text('artist_id').references(() => artist.id, {
      onDelete: 'set null',
    }),
    provider: text('provider').notNull(),
    attempt: integer('attempt').notNull(),
    ordinal: integer('ordinal').notNull(),
    phase: text('phase', { enum: ['media', 'artist', 'task'] }).notNull(),
    method: text('method').notNull(),
    requestUrl: text('request_url'),
    requestKey: text('request_key'),
    status: integer('status'),
    receivedAt: timestamp('received_at'),
    contentType: text('content_type'),
    retry: integer('retry'),
    notFound: boolean('not_found').default(false).notNull(),
    bodyState: text('body_state', {
      enum: ['captured', 'local', 'unavailable'],
    }).notNull(),
    retainedBytes: integer('retained_bytes').notNull(),
    body: jsonb('body').$type<ProviderResponseBody>().notNull(),
  },
  (table) => [
    index('provider_response_job_order_idx').on(
      table.jobId,
      table.attempt,
      table.ordinal,
      table.id,
    ),
    uniqueIndex('provider_response_item_attempt_uidx')
      .on(table.jobId, table.jobItemId, table.attempt, table.ordinal)
      .where(sql`${table.jobItemId} is not null`),
    uniqueIndex('provider_response_task_attempt_uidx')
      .on(table.jobId, table.attempt, table.ordinal)
      .where(sql`${table.jobItemId} is null`),
    check(
      'provider_response_sequence_check',
      sql`${table.attempt} > 0 and ${table.ordinal} > 0`,
    ),
    check(
      'provider_response_body_state_check',
      sql`${table.bodyState} = ${table.body}->>'state'`,
    ),
    check(
      'provider_response_size_check',
      sql`${table.retainedBytes} between 0 and 16777216`,
    ),
  ],
)

export const providerSnapshot = pgTable(
  'provider_snapshot',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'set null',
    }),
    provider: text('provider').notNull(),
    checksum: text('checksum').notNull(),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
    normalizedData: jsonb('normalized_data').$type<Record<string, JsonValue>>(),
    source: text('source').notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('provider_snapshot_media_item_idx').on(table.mediaItemId),
    index('provider_snapshot_provider_idx').on(table.provider),
    index('provider_snapshot_job_time_idx').on(
      table.scrapeJobId,
      table.createdAt,
      table.id,
    ),
    index('provider_snapshot_media_time_idx').on(
      table.mediaItemId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
)

export const providerCurrentState = pgTable(
  'provider_current_state',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    latestSnapshotId: text('latest_snapshot_id').references(
      () => providerSnapshot.id,
      { onDelete: 'set null' },
    ),
    checksum: text('checksum').notNull(),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
    normalizedData: jsonb('normalized_data').$type<Record<string, JsonValue>>(),
    status: text('status').notNull(),
    lastSuccessfulAt: timestamp('last_successful_at', {
      mode: 'date',
      withTimezone: false,
    }),
    lastScrapedAt: timestamp('last_scraped_at'),
    ...timestampColumns,
  },
  (table) => [
    index('provider_current_state_freshness_idx').on(
      table.provider,
      table.lastScrapedAt,
    ),
    uniqueIndex('provider_current_state_media_item_provider_uidx').on(
      table.mediaItemId,
      table.provider,
    ),
  ],
)

/**
 * The similar albums or tracks one provider last returned for one library
 * album or track, in the provider's order, one row per item and provider:
 * `tidal` (albums and tracks) or `lastfm` (tracks). The raw response is the
 * job's stored response.
 */
export const tidalSimilar = pgTable(
  'tidal_similar',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    provider: text('provider').default('tidal').notNull(),
    kind: text('kind').notNull(),
    items: jsonb('items').$type<JsonValue>().notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    readAt: timestamp('read_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [primaryKey({ columns: [table.mediaItemId, table.provider] })],
)

/**
 * The similar tracks one provider returned for a first-hop track that Two
 * hops read (SIMILAR-23), keyed by the provider's own identity of that track:
 * a TIDAL track ID (`tidal`, its first page) or a Last.fm path (`lastfm`).
 * Links only: rows keep what the provider returned and what is free (the
 * local MusicBrainz lookup of a Last.fm row), never a paid lookup. Kept for
 * every seed that names the same track; a Similar source never shows it as a
 * track's own list. An unknown track is an empty list (`known` false).
 */
export const similarBranchList = pgTable(
  'similar_branch_list',
  {
    provider: text('provider').notNull(),
    branchKey: text('branch_key').notNull(),
    items: jsonb('items').$type<JsonValue>().notNull(),
    known: boolean('known').default(true).notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    readAt: timestamp('read_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [primaryKey({ columns: [table.provider, table.branchKey] })],
)

/**
 * One album collection as the similar-albums ranking weighs it (SIMILAR-11):
 * its album members, the largest share one artist credit holds, its family
 * of near-duplicate lists (the family's first collection ID) and the
 * family's weight. `excluded` says why a list does not count. Written by the
 * collection similarity list pass; `run_at` moves only when a row changes.
 */
export const collectionSimilarityList = pgTable(
  'collection_similarity_list',
  {
    playlistId: text('playlist_id')
      .primaryKey()
      .references(() => playlist.id, { onDelete: 'cascade' }),
    memberCount: integer('member_count').notNull(),
    topCreditShare: doublePrecision('top_credit_share').notNull(),
    familyId: text('family_id').notNull(),
    weight: doublePrecision('weight').notNull(),
    excluded: text('excluded', {
      enum: ['release-series', 'one-artist', 'one-member'],
    }),
    runId: text('run_id').notNull(),
    runAt: timestamp('run_at', { mode: 'date', withTimezone: false }).notNull(),
  },
  (table) => [
    index('collection_similarity_list_family_idx')
      .on(table.familyId, table.playlistId)
      .where(sql`${table.excluded} is null`),
    index('collection_similarity_list_run_at_idx').on(table.runAt),
  ],
)

/**
 * One album's similar albums by shared lists (SIMILAR-11): up to 50
 * suggestions with their scores and shared lists, the list pass they were
 * ranked with, and the job that ranked them.
 */
export const collectionSimilar = pgTable('collection_similar', {
  mediaItemId: text('media_item_id')
    .primaryKey()
    .references(() => mediaItem.id, { onDelete: 'cascade' }),
  items: jsonb('items').$type<JsonValue>().notNull(),
  listRunAt: timestamp('list_run_at', {
    mode: 'date',
    withTimezone: false,
  }),
  scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
    onDelete: 'set null',
  }),
  computedAt: timestamp('computed_at', {
    mode: 'date',
    withTimezone: false,
  }).notNull(),
})

/**
 * The latest Sonovault lookup of one library track: what was sent, whether it
 * matched, and the primary ISRC it gave the track (SONO-07, still Sonovault's
 * while it equals `library_track.isrc`). A miss is not repeated for 30 days.
 */
export const sonovaultTrackLookup = pgTable(
  'sonovault_track_lookup',
  {
    mediaItemId: text('media_item_id')
      .primaryKey()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    inputType: text('input_type').notNull(),
    input: text('input').notNull(),
    status: text('status').notNull(),
    sonovaultTrackId: text('sonovault_track_id'),
    verified: boolean('verified'),
    primaryIsrc: text('primary_isrc'),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    /**
     * The track's own record as Sonovault returned it (`SonovaultStoredRecord`),
     * kept here so it outlives its job and response and is never requested
     * again before a refresh. Null for a miss.
     */
    record: jsonb('record').$type<JsonValue>(),
    lookedUpAt: timestamp('looked_up_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('sonovault_track_lookup_looked_up_idx').on(
      table.status,
      table.lookedUpAt,
    ),
  ],
)

/**
 * Tempo and key a provider reported for a library track, one row per track
 * and provider. Unverified rows may describe another version of the
 * recording: they are shown only in track details.
 */
export const trackFact = pgTable(
  'track_fact',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => libraryTrack.mediaItemId, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    bpm: doublePrecision('bpm'),
    keyCamelot: text('key_camelot'),
    keyMusical: text('key_musical'),
    keyOpen: text('key_open'),
    // The tool the provider names as having measured the key.
    keySource: text('key_source'),
    // Last.fm: people who scrobbled the track, and its scrobbles from everyone.
    listeners: bigint('listeners', { mode: 'number' }),
    playcount: bigint('playcount', { mode: 'number' }),
    verified: boolean('verified').notNull(),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    fetchedAt: timestamp('fetched_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [
    primaryKey({ columns: [table.mediaItemId, table.provider] }),
    index('track_fact_verified_bpm_idx')
      .on(table.provider, table.bpm)
      .where(sql`${table.verified} and ${table.bpm} is not null`),
    index('track_fact_verified_key_idx')
      .on(table.provider, table.keyCamelot)
      .where(sql`${table.verified} and ${table.keyCamelot} is not null`),
    index('track_fact_verified_listeners_idx')
      .on(table.provider, table.listeners)
      .where(sql`${table.verified} and ${table.listeners} is not null`),
    index('track_fact_verified_playcount_idx')
      .on(table.provider, table.playcount)
      .where(sql`${table.verified} and ${table.playcount} is not null`),
    // Deleting a job's responses clears their IDs here.
    index('track_fact_response_idx')
      .on(table.responseId)
      .where(sql`${table.responseId} is not null`),
    check(
      'track_fact_bpm_range',
      sql`${table.bpm} is null or (${table.bpm} > 0 and ${table.bpm} <= 1000)`,
    ),
    check(
      'track_fact_key_camelot',
      sql`${table.keyCamelot} is null or ${table.keyCamelot} ~ '^(1[0-2]|[1-9])[AB]$'`,
    ),
    check(
      'track_fact_counts',
      sql`(${table.listeners} is null or ${table.listeners} >= 0) and (${table.playcount} is null or ${table.playcount} >= 0)`,
    ),
  ],
)

/**
 * A library track's own tags (TTAG-01): album-library tags Sonovault reported
 * for it and the owner's edits. A Sonovault write changes only `sonovault`,
 * `verified`, `responseId` and `fetchedAt`; the owner's mark outlives it.
 */
export const trackTag = pgTable(
  'track_tag',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => libraryTrack.mediaItemId, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => tag.id, { onDelete: 'cascade' }),
    sonovault: boolean('sonovault').default(false).notNull(),
    // The Sonovault record agreed with the library track (SONO-08).
    verified: boolean('verified').default(false).notNull(),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    fetchedAt: timestamp('fetched_at', { mode: 'date', withTimezone: false }),
    owner: text('owner').$type<'added' | 'removed'>(),
    ownerChangedAt: timestamp('owner_changed_at', {
      mode: 'date',
      withTimezone: false,
    }),
    inBrowse: boolean('in_browse').generatedAlwaysAs(
      sql`coalesce(owner = 'added', false) or (sonovault and verified and owner is null)`,
    ),
    ...timestampColumns,
  },
  (table) => [
    primaryKey({ columns: [table.mediaItemId, table.tagId] }),
    index('track_tag_tag_media_browse_idx')
      .on(table.tagId, table.mediaItemId)
      .where(sql`${table.inBrowse}`),
    // The migration adds `include (tag_id)`, which Drizzle cannot express.
    index('track_tag_media_browse_idx')
      .on(table.mediaItemId)
      .where(sql`${table.inBrowse}`),
    // Deleting a job's responses clears their IDs here.
    index('track_tag_response_idx')
      .on(table.responseId)
      .where(sql`${table.responseId} is not null`),
    check(
      'track_tag_owner',
      sql`${table.owner} is null or ${table.owner} in ('added', 'removed')`,
    ),
    // A row with neither Sonovault nor the owner behind it is deleted.
    check(
      'track_tag_has_source',
      sql`${table.sonovault} or ${table.owner} is not null`,
    ),
  ],
)

/**
 * A track Sonovault found for a library track by artist and title (SONO-23).
 * It is a candidate until it is accepted, automatically or by the owner, or
 * rejected; a rejected candidate is not offered again. `result` is the
 * response line it was read from, so acceptance needs no new request.
 */
export const sonovaultTrackCandidate = pgTable(
  'sonovault_track_candidate',
  {
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    sonovaultTrackId: text('sonovault_track_id').notNull(),
    // pending, accepted or rejected.
    status: text('status').notNull(),
    // automatic or owner, once accepted.
    acceptedBy: text('accepted_by'),
    input: text('input').notNull(),
    result: jsonb('result').$type<Record<string, JsonValue>>().notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    // The Spotify job that takes the candidate's Spotify ID on acceptance.
    spotifyJobId: text('spotify_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    foundAt: timestamp('found_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    decidedAt: timestamp('decided_at', { mode: 'date', withTimezone: false }),
    ...timestampColumns,
  },
  (table) => [
    primaryKey({ columns: [table.mediaItemId, table.sonovaultTrackId] }),
    index('sonovault_track_candidate_status_idx').on(
      table.status,
      table.foundAt,
    ),
  ],
)

/**
 * One library album's latest Sonovault album lookup (SONO-18 to SONO-20):
 * the release that an identifier confirmed, or why none was found.
 */
export const sonovaultAlbumLookup = pgTable(
  'sonovault_album_lookup',
  {
    mediaItemId: text('media_item_id')
      .primaryKey()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    status: text('status').notNull(),
    miss: text('miss'),
    releaseId: text('release_id'),
    editionId: text('edition_id'),
    confirmedBy: jsonb('confirmed_by').$type<string[]>().default([]).notNull(),
    seedTrackId: text('seed_track_id').references(() => mediaItem.id, {
      onDelete: 'set null',
    }),
    aligned: integer('aligned').default(0).notNull(),
    unaligned: integer('unaligned').default(0).notNull(),
    isrcs: integer('isrcs').default(0).notNull(),
    creditsUsed: integer('credits_used').default(0).notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    responseId: text('response_id').references(() => providerResponse.id, {
      onDelete: 'set null',
    }),
    lookedUpAt: timestamp('looked_up_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('sonovault_album_lookup_looked_up_idx').on(
      table.status,
      table.lookedUpAt,
    ),
  ],
)

/**
 * What a Spotify `isrc:` or `upc:` search found for one code, or a miss.
 * UPCs are stored without leading zeros.
 */
export const spotifyCodeLookup = pgTable(
  'spotify_code_lookup',
  {
    codeType: text('code_type').notNull(),
    code: text('code').notNull(),
    spotifyId: text('spotify_id'),
    result: jsonb('result').$type<Record<string, JsonValue>>(),
    /**
     * Who answered: a Spotify search, or Sonovault's bulk resolve (SONO-26),
     * whose rows follow its terms and are removed with its data.
     */
    source: text('source')
      .$type<SpotifyCodeLookupSource>()
      .notNull()
      .default('spotify'),
    /** The stored Sonovault response a `sonovault` row was read from. */
    responseId: text('response_id'),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    searchedAt: timestamp('searched_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    ...timestampColumns,
  },
  (table) => [primaryKey({ columns: [table.codeType, table.code] })],
)

export const artistProviderSnapshot = pgTable(
  'artist_provider_snapshot',
  {
    id: text('id').primaryKey(),
    artistId: text('artist_id')
      .notNull()
      .references(() => artist.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<ArtistProviderId>().notNull(),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
    normalizedData: jsonb('normalized_data').$type<ArtistProfile>().notNull(),
    scrapeJobId: text('scrape_job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('artist_provider_snapshot_tag_keys_idx').using(
      'gin',
      sql`artist_profile_tag_keys(${table.normalizedData}->'tags')`,
    ),
    index('artist_provider_snapshot_artist_time_idx').on(
      table.artistId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
)

export const artistProviderCurrentState = pgTable(
  'artist_provider_current_state',
  {
    artistId: text('artist_id')
      .notNull()
      .references(() => artist.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<ArtistProviderId>().notNull(),
    latestSnapshotId: text('latest_snapshot_id')
      .notNull()
      .references(() => artistProviderSnapshot.id, { onDelete: 'cascade' }),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.artistId, table.provider] })],
)

export const mediaOverride = pgTable(
  'media_override',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    value: jsonb('value').$type<JsonValue>().notNull(),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    ...timestampColumns,
  },
  (table) => [index('media_override_media_item_idx').on(table.mediaItemId)],
)

export const providerReferenceOverride = pgTable(
  'provider_reference_override',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id')
      .notNull()
      .references(() => mediaItem.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    referenceType: text('reference_type').notNull(),
    externalId: text('external_id').notNull(),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    ...timestampColumns,
  },
  (table) => [
    index('provider_reference_override_media_item_idx').on(table.mediaItemId),
    index('provider_reference_override_musicbrainz_group_idx')
      .on(sql`lower(btrim(${table.externalId}))`)
      .where(
        sql`${table.provider} = 'musicbrainz' and ${table.referenceType} = 'release-group'`,
      ),
  ],
)

/**
 * One row per manual matching decision, written in the transaction of the
 * action that made it. The per-feature tables stay the state lookups read;
 * this is the history, with its own copy of what the matcher saw. Rows are
 * only inserted, apart from `superseded_by_id`.
 */
export const matchDecision = pgTable(
  'match_decision',
  {
    id: text('id').primaryKey(),
    subjectKind: text('subject_kind').notNull(),
    // No foreign key: the decision outlives the item it was made about.
    subjectId: text('subject_id').notNull(),
    // The library's title, credits and year when the decision was made.
    subjectIdentity: jsonb('subject_identity')
      .$type<MatchDecisionIdentity>()
      .notNull(),
    provider: text('provider').notNull(),
    step: text('step').notNull(),
    action: text('action').notNull(),
    chosenReferenceType: text('chosen_reference_type'),
    chosenExternalId: text('chosen_external_id'),
    chosenIdentity: jsonb('chosen_identity').$type<MatchDecisionIdentity>(),
    origin: text('origin').notNull(),
    // Jobs and their diagnostics are pruned; the IDs and the copy stay.
    jobId: text('job_id'),
    jobItemId: text('job_item_id'),
    classification: text('classification'),
    reasonCode: text('reason_code'),
    candidates: jsonb('candidates').$type<MatchDecisionCandidate[]>(),
    details: jsonb('details').$type<MatchDecisionDetails>(),
    note: text('note'),
    decidedByUserId: text('decided_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    decidedAt: timestamp('decided_at').defaultNow().notNull(),
    supersededById: text('superseded_by_id').references(
      (): AnyPgColumn => matchDecision.id,
      { onDelete: 'set null' },
    ),
  },
  (table) => [
    index('match_decision_decided_idx').on(
      table.decidedAt.desc(),
      table.id.desc(),
    ),
    index('match_decision_subject_idx').on(
      table.subjectKind,
      table.subjectId,
      table.decidedAt.desc(),
    ),
    index('match_decision_provider_step_idx').on(
      table.provider,
      table.step,
      table.decidedAt.desc(),
    ),
  ],
)

/** Current evidence for matches without a job failure. History lives in match_decision. */
export const matchReviewItem = pgTable(
  'match_review_item',
  {
    id: text('id').primaryKey(),
    library: text('library').notNull(),
    provider: text('provider').notNull(),
    step: text('step').notNull(),
    sourceId: text('source_id').notNull(),
    sourceKey: text('source_key').notNull(),
    identity: jsonb('identity').$type<MatchDecisionIdentity>().notNull(),
    reason: text('reason').notNull(),
    candidates: jsonb('candidates').$type<MatchDecisionCandidate[]>().notNull(),
    jobId: text('job_id'),
    position: integer('position'),
    previousId: text('previous_id'),
    targetId: text('target_id'),
    revision: text('revision').notNull(),
    observedAt: timestamp('observed_at').defaultNow().notNull(),
  },
  (table) => [
    index('match_review_item_pending_idx')
      .on(table.library, table.observedAt)
      .where(sql`${table.targetId} is null`),
    index('match_review_item_source_idx').on(table.step, table.sourceId),
    index('match_review_item_target_idx').on(table.step, table.targetId),
  ],
)

export const musicBrainzCoreMatch = pgTable(
  'musicbrainz_core_match',
  {
    id: text('id').primaryKey(),
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'cascade',
    }),
    artistId: text('artist_id').references(() => artist.id, {
      onDelete: 'cascade',
    }),
    status: text('status').notNull(),
    evidence: jsonb('evidence').$type<JsonValue>().notNull(),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('musicbrainz_core_match_media_item_uidx').on(table.mediaItemId),
    uniqueIndex('musicbrainz_core_match_artist_uidx').on(table.artistId),
    index('musicbrainz_core_match_evidence_idx')
      .using('gin', table.evidence.op('jsonb_path_ops'))
      .where(sql`${table.status} <> 'dismissed'`),
    index('musicbrainz_core_match_dismissed_evidence_idx')
      .using('gin', table.evidence.op('jsonb_path_ops'))
      .where(sql`${table.status} = 'dismissed'`),
    check(
      'musicbrainz_core_match_one_target',
      sql`num_nonnulls(${table.mediaItemId}, ${table.artistId}) = 1`,
    ),
    check(
      'musicbrainz_core_match_status',
      sql`${table.status} in ('automatic', 'manual', 'dismissed')`,
    ),
  ],
)

// The local MusicBrainz ID pass's evidence: one row per library item and
// external ID of the MusicBrainz entity the item was identified with.
export const musicBrainzLocalIdentity = pgTable(
  'musicbrainz_local_identity',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    jobId: text('job_id').references(() => scrapeJob.id, {
      onDelete: 'set null',
    }),
    itemKind: text('item_kind').notNull(),
    mediaItemId: text('media_item_id').references(() => mediaItem.id, {
      onDelete: 'cascade',
    }),
    artistId: text('artist_id').references(() => artist.id, {
      onDelete: 'cascade',
    }),
    exportName: text('export_name').notNull(),
    basis: text('basis').notNull(),
    matchMethod: text('match_method').notNull(),
    // The item's identity that matched; null for a match by artist and title.
    matchInput: jsonb('match_input').$type<Record<string, JsonValue>>(),
    entityType: text('entity_type').notNull(),
    entityMbid: text('entity_mbid').notNull(),
    service: text('service').notNull(),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    sourceType: text('source_type').notNull(),
    sourceMbid: text('source_mbid').notNull(),
    linkType: text('link_type'),
    ended: boolean('ended').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('musicbrainz_local_identity_media_uidx')
      .on(
        table.mediaItemId,
        table.service,
        table.kind,
        table.value,
        table.sourceMbid,
      )
      .where(sql`${table.mediaItemId} is not null`),
    uniqueIndex('musicbrainz_local_identity_artist_uidx')
      .on(
        table.artistId,
        table.service,
        table.kind,
        table.value,
        table.sourceMbid,
      )
      .where(sql`${table.artistId} is not null`),
    index('musicbrainz_local_identity_run_idx').on(table.runId),
    index('musicbrainz_local_identity_value_idx').on(
      table.service,
      table.kind,
      table.value,
    ),
    check(
      'musicbrainz_local_identity_one_item',
      sql`num_nonnulls(${table.mediaItemId}, ${table.artistId}) = 1`,
    ),
    check(
      'musicbrainz_local_identity_item_kind',
      sql`${table.itemKind} in ('album', 'artist', 'track')`,
    ),
  ],
)

/**
 * Items the ID pass should look at again: added, or given an identifier. As
 * `device_dirty`, triggers append marks without a uniqueness check, and the
 * job that looks the items up removes the marks it read.
 */
export const musicBrainzIdPassDirty = pgTable('musicbrainz_id_pass_dirty', {
  key: bigserial('key', { mode: 'number' }).primaryKey(),
  // `album`, `track` or `artist`.
  kind: text('kind').notNull(),
  // A media item ID for albums and tracks, an artist ID for artists.
  id: text('id').notNull(),
})

export const providerSecret = pgTable(
  'provider_secret',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    key: text('key').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    lastVerifiedAt: timestamp('last_verified_at', {
      mode: 'date',
      withTimezone: false,
    }),
    lastVerifiedStatus: text('last_verified_status'),
    lastUpdatedByUserId: text('last_updated_by_user_id').references(
      () => user.id,
      { onDelete: 'set null' },
    ),
    ...timestampColumns,
  },
  (table) => [
    uniqueIndex('provider_secret_provider_key_uidx').on(
      table.provider,
      table.key,
    ),
  ],
)

export const lastfmScrobble = pgTable(
  'lastfm_scrobble',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    // UTC, as reported by Last.fm.
    listenedAt: timestamp('listened_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    artistName: text('artist_name').notNull(),
    albumName: text('album_name'),
    trackName: text('track_name').notNull(),
    artistKey: text('artist_key').notNull(),
    albumKey: text('album_key'),
    trackKey: text('track_key').notNull(),
    artistMbid: text('artist_mbid'),
    albumMbid: text('album_mbid'),
    trackMbid: text('track_mbid'),
    albumMediaItemId: text('album_media_item_id').references(
      () => album.mediaItemId,
      { onDelete: 'set null' },
    ),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('lastfm_scrobble_album_time_idx').on(
      table.albumMediaItemId,
      table.listenedAt,
    ),
    index('lastfm_scrobble_name_idx').on(table.albumKey, table.artistKey),
    index('lastfm_scrobble_user_time_idx').on(table.username, table.listenedAt),
    index('lastfm_scrobble_track_idx').on(table.trackKey, table.artistKey),
    index('lastfm_scrobble_recording_mbid_idx')
      .on(sql`lower(btrim(${table.trackMbid}))`)
      .where(sql`${table.trackMbid} is not null`),
    index('lastfm_scrobble_track_time_user_idx').on(
      table.trackKey,
      table.artistKey,
      table.listenedAt,
      table.username,
    ),
    index('lastfm_scrobble_time_album_idx')
      .on(table.listenedAt, table.albumMediaItemId)
      .where(sql`${table.albumMediaItemId} is not null`),
  ],
)

// How one scrobbled artist and album name links to a library album. An
// automatic row is recomputed on every relink; a manual row is kept, and a
// manual row without an album keeps the name unlinked.
export const lastfmAlbumLink = pgTable(
  'lastfm_album_link',
  {
    username: text('username').notNull(),
    artistKey: text('artist_key').notNull(),
    albumKey: text('album_key').notNull(),
    albumMediaItemId: text('album_media_item_id').references(
      () => album.mediaItemId,
      { onDelete: 'cascade' },
    ),
    // auto or manual.
    source: text('source').notNull(),
    strategy: text('strategy'),
    // Equally fitting albums when automatic matching could not choose.
    candidateIds: jsonb('candidate_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    ...timestampColumns,
  },
  (table) => [
    primaryKey({
      columns: [table.username, table.artistKey, table.albumKey],
    }),
    index('lastfm_album_link_album_idx').on(table.albumMediaItemId),
  ],
)

// A scrobbled artist and track name counted towards a library track. One name
// can count towards several tracks when Spotify lists the recording twice.
// Rows are recomputed on every relink.
export const lastfmTrackLink = pgTable(
  'lastfm_track_link',
  {
    username: text('username').notNull(),
    artistKey: text('artist_key').notNull(),
    trackKey: text('track_key').notNull(),
    trackMediaItemId: text('track_media_item_id')
      .notNull()
      .references(() => libraryTrack.mediaItemId, { onDelete: 'cascade' }),
    strategy: text('strategy').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.username,
        table.artistKey,
        table.trackKey,
        table.trackMediaItemId,
      ],
    }),
    index('lastfm_track_link_track_idx').on(table.trackMediaItemId),
    // The device feed sweeps scrobbled names in the order of their ID
    // (`device_scrobble_name_id`, migration 0079).
    index('lastfm_track_link_device_name_idx').on(
      sql`device_scrobble_name_id(${table.username}, ${table.artistKey}, ${table.trackKey})`,
    ),
  ],
)

// Library membership is stricter than listening attribution: one scrobbled
// name has one library identity, even when several Spotify editions match.
export const lastfmTrackSource = pgTable(
  'lastfm_track_source',
  {
    candidateIds: text('candidate_ids').array(),
    username: text('username').notNull(),
    artistKey: text('artist_key').notNull(),
    trackKey: text('track_key').notNull(),
    // Explicit identity choices survive automatic Last.fm refreshes.
    manuallyMatched: boolean('manually_matched').notNull().default(false),
    trackMediaItemId: text('track_media_item_id')
      .notNull()
      .references(() => libraryTrack.mediaItemId, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.username, table.artistKey, table.trackKey] }),
    index('lastfm_track_source_track_idx').on(table.trackMediaItemId),
  ],
)

/** A record as it was named when a library change was made. */
export type LibraryChangeRecordSnapshot = {
  id: string
  title: string
  by: string
}

// One run that made automatic changes: a Last.fm sync, an album refresh, a
// playlist import. History lists a run as one row.
export const libraryChangeBatch = pgTable(
  'library_change_batch',
  {
    id: text('id').primaryKey(),
    // lastfm-sync, relink, album-refresh, playlist-import, spotify-search or
    // backfill.
    trigger: text('trigger').notNull(),
    changeCount: integer('change_count').default(0).notNull(),
    nameCount: integer('name_count').default(0).notNull(),
    scrobbles: integer('scrobbles').default(0).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('library_change_batch_created_idx').on(table.createdAt)],
)

// Every merge, move and separation, by the owner or by an automatic rule. A
// change keeps its moves, its other effects and the tracks it removed, so it
// can be undone and made again.
export const libraryChange = pgTable(
  'library_change',
  {
    id: text('id').primaryKey(),
    // track, album or artist.
    kind: text('kind').notNull(),
    // merge, move, separate, rematch, show or keep-separate.
    action: text('action').notNull(),
    // owner or automatic.
    actor: text('actor').notNull(),
    rule: text('rule'),
    batchId: text('batch_id').references(() => libraryChangeBatch.id, {
      onDelete: 'set null',
    }),
    target: jsonb('target').$type<LibraryChangeRecordSnapshot>(),
    sources: jsonb('sources')
      .$type<LibraryChangeRecordSnapshot[]>()
      .notNull()
      .default([]),
    scrobbles: integer('scrobbles').notNull().default(0),
    // What the change moved besides scrobbled track names, for History.
    details: jsonb('details').$type<LibraryChangeDetails>(),
    // False for a change made before its other effects were recorded.
    reversible: boolean('reversible').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    undoneAt: timestamp('undone_at'),
  },
  (table) => [
    index('library_change_kind_created_idx').on(table.kind, table.createdAt),
    index('library_change_kind_actor_created_idx').on(
      table.kind,
      table.actor,
      table.createdAt,
      table.id,
    ),
    index('library_change_batch_idx').on(table.batchId, table.createdAt),
  ],
)

/** Only the competing claims actually reviewed are displaced by this choice. */
export const spotifyReleaseDecision = pgTable('spotify_release_decision', {
  spotifyAlbumId: text('spotify_album_id').primaryKey(),
  targetId: text('target_id')
    .notNull()
    .references(() => album.mediaItemId, { onDelete: 'cascade' }),
  otherIds: text('other_ids').array().notNull(),
  changeId: text('change_id')
    .notNull()
    .references(() => libraryChange.id, { onDelete: 'cascade' }),
})

/** The latest review of one stored recommendation in one track's Similar tab. */
export const similarMatchDecision = pgTable(
  'similar_match_decision',
  {
    source: text('source', {
      enum: ['tidal', 'lastfm', 'soundcharts'],
    }).notNull(),
    seedTrackId: text('seed_track_id').notNull(),
    suggestionKey: text('suggestion_key').notNull(),
    targetId: text('target_id').notNull(),
    trackIds: text('track_ids').array().notNull(),
    basis: text('basis').$type<SimilarMatchReview['basis']>().notNull(),
    value: text('value').notNull(),
    revision: text('revision').notNull(),
    mergeChangeId: text('merge_change_id').references(() => libraryChange.id, {
      onDelete: 'cascade',
    }),
  },
  (table) => [
    primaryKey({
      columns: [table.source, table.seedTrackId, table.suggestionKey],
    }),
    uniqueIndex('similar_match_decision_merge_uidx').on(table.mergeChangeId),
  ],
)

export const duplicateReviewRun = pgTable(
  'duplicate_review_run',
  {
    id: text('id').primaryKey(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('duplicate_review_run_recent_idx').on(table.reviewedAt, table.id),
  ],
)

/** Historical labels and IDs outlive the records changed by a review. */
export const duplicateReviewPair = pgTable(
  'duplicate_review_pair',
  {
    runId: text('run_id')
      .notNull()
      .references(() => duplicateReviewRun.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['track', 'album', 'artist'] }).notNull(),
    leftId: text('left_id').notNull(),
    rightId: text('right_id').notNull(),
    leftTitle: text('left_title').notNull(),
    rightTitle: text('right_title').notNull(),
    confidence: text('confidence', {
      enum: ['high', 'medium', 'low', 'excluded'],
    }).notNull(),
    decision: text('decision', {
      enum: ['applied', 'held', 'grouped'],
    }).notNull(),
    evidence: jsonb('evidence').$type<string[]>().notNull(),
    details: jsonb('details')
      .$type<Record<string, JsonValue>>()
      .default({})
      .notNull(),
    reason: text('reason'),
    targetId: text('target_id'),
    changeId: text('change_id').references(() => libraryChange.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    primaryKey({
      columns: [table.runId, table.kind, table.leftId, table.rightId],
    }),
    index('duplicate_review_pair_change_idx').on(table.changeId),
    check(
      'duplicate_review_pair_distinct_ids',
      sql`${table.leftId} <> ${table.rightId}`,
    ),
    check(
      'duplicate_review_pair_kind',
      sql`${table.kind} in ('track', 'album', 'artist')`,
    ),
    check(
      'duplicate_review_pair_confidence',
      sql`${table.confidence} in ('high', 'medium', 'low', 'excluded')`,
    ),
    check(
      'duplicate_review_pair_decision',
      sql`${table.decision} in ('applied', 'held', 'grouped')`,
    ),
    check(
      'duplicate_review_pair_evidence',
      sql`jsonb_typeof(${table.evidence}) = 'array'`,
    ),
    check(
      'duplicate_review_pair_details',
      sql`jsonb_typeof(${table.details}) = 'object'`,
    ),
  ],
)

// Something a change did besides moving scrobbled track names: joining
// versions, moving an album position, a playlist entry, an album name or a
// credit, or storing a decision. `type` names the handler that can undo and
// redo it from `payload`.
export const libraryChangeEffect = pgTable(
  'library_change_effect',
  {
    changeId: text('change_id')
      .notNull()
      .references(() => libraryChange.id, { onDelete: 'cascade' }),
    // The order the change made its effects in. Undo runs them backwards.
    position: integer('position').notNull(),
    type: text('type').notNull(),
    // The records the effect touched, for the changes of one record.
    recordIds: text('record_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.changeId, table.position] }),
    index('library_change_effect_records_idx').using('gin', table.recordIds),
  ],
)

// Two records the owner said are different. They are not suggested as
// duplicates and no automatic rule merges them. Removed when the change that
// stored the decision is undone.
export const libraryKeepSeparate = pgTable(
  'library_keep_separate',
  {
    // track, album or artist.
    kind: text('kind').notNull(),
    lowId: text('low_id').notNull(),
    highId: text('high_id').notNull(),
    changeId: text('change_id').references(() => libraryChange.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.lowId, table.highId] }),
    index('library_keep_separate_high_idx').on(table.kind, table.highId),
  ],
)

// A match of a scrobbled name to a track that was undone or separated. No
// automatic rule makes it again. Removed when the change is made again or the
// name is returned to automatic matching.
export const libraryMatchRejection = pgTable(
  'library_match_rejection',
  {
    username: text('username').notNull(),
    artistKey: text('artist_key').notNull(),
    trackKey: text('track_key').notNull(),
    recordId: text('record_id').notNull(),
    rule: text('rule'),
    // undo or separate.
    reason: text('reason').notNull(),
    changeId: text('change_id').references(() => libraryChange.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.username,
        table.artistKey,
        table.trackKey,
        table.recordId,
      ],
    }),
    index('library_match_rejection_change_idx').on(table.changeId),
    index('library_match_rejection_record_idx').on(table.recordId),
  ],
)

// One scrobbled name a change moved, with its owner and manual flag on both
// sides. A removed track keeps its ID here and is restored from
// `library_change_removal`.
export const libraryChangeMove = pgTable(
  'library_change_move',
  {
    changeId: text('change_id')
      .notNull()
      .references(() => libraryChange.id, { onDelete: 'cascade' }),
    username: text('username').notNull(),
    artistKey: text('artist_key').notNull(),
    trackKey: text('track_key').notNull(),
    // The names as scrobbled, for the list of changes.
    artistName: text('artist_name').notNull(),
    trackName: text('track_name').notNull(),
    scrobbles: integer('scrobbles').notNull().default(0),
    fromId: text('from_id').notNull(),
    fromManual: boolean('from_manual').notNull(),
    toId: text('to_id').notNull(),
    toManual: boolean('to_manual').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.changeId,
        table.username,
        table.artistKey,
        table.trackKey,
      ],
    }),
    index('library_change_move_from_idx').on(table.fromId),
    index('library_change_move_to_idx').on(table.toId),
  ],
)

// A Last.fm-only track that a change left without names and removed. The
// snapshot holds its media item, library track, artist credits and tag IDs.
export const libraryChangeRemoval = pgTable(
  'library_change_removal',
  {
    changeId: text('change_id')
      .notNull()
      .references(() => libraryChange.id, { onDelete: 'cascade' }),
    recordId: text('record_id').notNull(),
    snapshot: jsonb('snapshot').$type<Record<string, JsonValue>>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.changeId, table.recordId] })],
)

export const lastfmSync = pgTable('lastfm_sync', {
  username: text('username').primaryKey(),
  // running, failed, complete, or idle before the first run.
  status: text('status').notNull(),
  schedule: text('schedule').notNull().default('daily'),
  // Unix seconds. The window is fixed for a run so page numbers stay stable.
  windowFrom: bigint('window_from', { mode: 'number' }),
  windowTo: bigint('window_to', { mode: 'number' }).notNull(),
  nextPage: integer('next_page').notNull().default(1),
  totalPages: integer('total_pages'),
  newScrobbles: integer('new_scrobbles').notNull().default(0),
  syncedThrough: bigint('synced_through', { mode: 'number' }),
  // Set after album linking, until the last track and artist totals commit.
  linkBatchId: text('link_batch_id'),
  errorMessage: text('error_message'),
  leaseToken: text('lease_token'),
  leaseUntil: timestamp('lease_until'),
  startedAt: timestamp('started_at').notNull(),
  completedAt: timestamp('completed_at'),
  requestedByUserId: text('requested_by_user_id').references(() => user.id, {
    onDelete: 'set null',
  }),
  ...timestampColumns,
})

// A sync removes each affected name in the transaction that links it.
export const lastfmSyncTrack = pgTable(
  'lastfm_sync_track',
  {
    username: text('username')
      .notNull()
      .references(() => lastfmSync.username, { onDelete: 'cascade' }),
    artistKey: text('artist_key').notNull(),
    trackKey: text('track_key').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.username, table.artistKey, table.trackKey] }),
  ],
)

// Tracks the player played on Sonos rooms, kept to scrobble them to the
// user's Last.fm account. Rows only de-duplicate reports and hold plays until
// Last.fm takes them; they are deleted once Last.fm would refuse them as too
// old. The history sync reads the scrobbles back into lastfm_scrobble.
export const lastfmPlay = pgTable(
  'lastfm_play',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    trackUri: text('track_uri').notNull(),
    artist: text('artist').notNull(),
    track: text('track').notNull(),
    // Empty when the album is not known.
    album: text('album').notNull().default(''),
    durationMs: integer('duration_ms'),
    // UTC, when the track began.
    startedAt: timestamp('started_at').notNull(),
    // waiting, sent, or ignored.
    status: text('status').notNull().default('waiting'),
    // Last.fm's ignoredMessage code; null for a play skipped locally.
    ignoredCode: integer('ignored_code'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    // On a local history match, the matched scrobble's timestamp. An expired
    // play has no timestamp. For a submission, the time Last.fm answered.
    sentAt: timestamp('sent_at'),
  },
  (table) => [
    index('lastfm_play_user_track_time_idx').on(
      table.userId,
      table.trackUri,
      table.startedAt,
    ),
    index('lastfm_play_waiting_idx')
      .on(table.userId, table.startedAt)
      .where(sql`${table.status} = 'waiting'`),
    check(
      'lastfm_play_status_check',
      sql`${table.status} in ('waiting', 'sent', 'ignored')`,
    ),
  ],
)

const tsvector = customType<{ data: string }>({
  dataType: () => 'tsvector',
})

// Channels and podcasts one account follows: YouTube channels and Spotify
// shows, keyed by the provider's own ID. The type is fixed by the provider.
export const subscriptionSource = pgTable(
  'subscription_source',
  {
    id: text('id').primaryKey(),
    // youtube or spotify (Subscriptions), or a station: rinse, nts, lotradio (Mixes).
    type: text('type').notNull(),
    title: text('title').notNull(),
    // A YouTube handle, or a station show's slug on the station's site.
    handle: text('handle'),
    description: text('description'),
    thumbnailUrl: text('thumbnail_url'),
    // A station show's page; YouTube and Spotify addresses derive from the ID.
    url: text('url'),
    uploadsPlaylistId: text('uploads_playlist_id'),
    subscriberCount: bigint('subscriber_count', { mode: 'number' }),
    // The provider's total when the source was last listed: Spotify's episode
    // total or YouTube's public video count.
    itemTotal: integer('item_total'),
    // YouTube only: the listed total when the channel's uploads were last read.
    readItemTotal: integer('read_item_total'),
    // Cleared when a sync no longer lists the subscription; items are kept.
    subscribed: boolean('subscribed').notNull().default(true),
    addedToLibrary: boolean('added_to_library').default(false).notNull(),
    // The sync run that last listed the subscription.
    seenRunId: text('seen_run_id'),
    // Every page of the source's items has been read at least once.
    historyComplete: boolean('history_complete').notNull().default(false),
    // The sync run that last recorded a YouTube channel's Shorts.
    shortsRunId: text('shorts_run_id'),
    ...timestampColumns,
  },
  (table) => [
    index('subscription_source_title_search_idx').using(
      'gin',
      table.title.op('gin_trgm_ops'),
    ),
    index('subscription_source_exact_title_idx')
      .on(sql`lower(btrim(${table.title}))`)
      .where(sql`${table.subscribed}`),
    index('subscription_source_type_subscribed_idx').on(
      table.type,
      table.subscribed,
      table.id,
    ),
    check(
      'subscription_source_type_check',
      sql`${table.type} in ('youtube', 'spotify', 'rinse', 'nts', 'lotradio')`,
    ),
  ],
)

// YouTube videos, Spotify episodes and station mixes; the type matches the source's.
export const subscriptionItem = pgTable(
  'subscription_item',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id')
      .notNull()
      .references(() => subscriptionSource.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    title: text('title').notNull(),
    addedToLibrary: boolean('added_to_library').default(false).notNull(),
    description: text('description').notNull().default(''),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    // Station mixes: the billed performers as the station names them.
    artists: jsonb('artists').$type<string[]>().notNull().default([]),
    // Station mixes: the episode's page, and its recording (a file, a stream
    // or its SoundCloud or Mixcloud page) when the station gives one.
    url: text('url'),
    audioUrl: text('audio_url'),
    // UTC, as reported by the provider.
    publishedAt: timestamp('published_at', {
      mode: 'date',
      withTimezone: false,
    }).notNull(),
    // time, day, month or year: how much of publishedAt the provider reported.
    publishedPrecision: text('published_precision').notNull().default('time'),
    durationSec: integer('duration_sec').notNull().default(0),
    viewCount: bigint('view_count', { mode: 'number' }),
    likeCount: bigint('like_count', { mode: 'number' }),
    commentCount: bigint('comment_count', { mode: 'number' }),
    // none, live or upcoming.
    live: text('live').notNull().default('none'),
    // Spotify episode artwork; YouTube thumbnails derive from the video ID.
    artworkUrl: text('artwork_url'),
    // UTC. Set by the owner, never by a sync; null when not watched.
    watchedAt: timestamp('watched_at', { mode: 'date', withTimezone: false }),
    // Title (A), source title, tags and artists (B), description (D).
    search: tsvector('search').notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('subscription_item_added_source_idx')
      .on(table.sourceId, table.id)
      .where(sql`${table.addedToLibrary}`),
    index('subscription_item_search_idx').using('gin', table.search),
    index('subscription_item_artist_name_keys_idx').using(
      'gin',
      sql`subscription_artist_name_keys(${table.artists})`,
    ),
    index('subscription_item_title_search_idx').using(
      'gin',
      table.title.op('gin_trgm_ops'),
    ),
    index('subscription_item_source_published_idx').on(
      table.sourceId,
      table.publishedAt,
    ),
    index('subscription_item_published_idx').on(table.publishedAt, table.id),
    index('subscription_item_views_idx').on(table.viewCount),
    index('subscription_item_duration_value_idx').on(
      sql`nullif(${table.durationSec}, 0)`,
    ),
  ],
)

// YouTube Shorts by video ID, recorded so that no sync stores them as items.
export const subscriptionShort = pgTable('subscription_short', {
  id: text('id').primaryKey(),
  sourceId: text('source_id')
    .notNull()
    .references(() => subscriptionSource.id, { onDelete: 'cascade' }),
  // The sync run that first recorded the Short.
  runId: text('run_id'),
})

// One checkpoint per account and provider.
export const subscriptionSync = pgTable(
  'subscription_sync',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // youtube, spotify or a station.
    provider: text('provider').notNull(),
    // Stations: a full read of the archive has completed, so later runs read
    // only the station's recent additions.
    historyComplete: boolean('history_complete').notNull().default(false),
    // Stations: a feed page of this run ended before reaching the last
    // completed run, so the run leaves the archive to be read in full again.
    feedTruncated: boolean('feed_truncated').notNull().default(false),
    // running, paused, failed, complete, or idle before the first run.
    status: text('status').notNull(),
    schedule: text('schedule').notNull().default('daily'),
    runId: text('run_id'),
    // sources, then items.
    phase: text('phase').notNull().default('sources'),
    // Next page of the source list, or of the current source's items.
    pageToken: text('page_token'),
    // Next page of the current YouTube channel's Shorts, read before its items.
    shortsPageToken: text('shorts_page_token'),
    // The last source whose items were read in this run.
    sourceCursor: text('source_cursor'),
    sourcesDone: integer('sources_done').notNull().default(0),
    sourcesTotal: integer('sources_total').notNull().default(0),
    newItems: integer('new_items').notNull().default(0),
    // When a run paused by the daily quota may continue.
    resumeAfter: timestamp('resume_after'),
    errorMessage: text('error_message'),
    leaseToken: text('lease_token'),
    startedAt: timestamp('started_at').notNull(),
    completedAt: timestamp('completed_at'),
    ...timestampColumns,
  },
  (table) => [primaryKey({ columns: [table.userId, table.provider] })],
)

export const mediaItemRelations = relations(mediaItem, ({ many, one }) => ({
  album: one(album, {
    fields: [mediaItem.id],
    references: [album.mediaItemId],
  }),
  film: one(film, {
    fields: [mediaItem.id],
    references: [film.mediaItemId],
  }),
  libraryTrack: one(libraryTrack, {
    fields: [mediaItem.id],
    references: [libraryTrack.mediaItemId],
  }),
  credits: many(mediaCredit),
  tags: many(mediaItemTag),
  playlistItems: many(playlistItem),
  links: many(externalLink),
  providerReferences: many(providerReference),
  snapshots: many(providerSnapshot),
  currentStates: many(providerCurrentState),
  overrides: many(mediaOverride),
  referenceOverrides: many(providerReferenceOverride),
  jobItems: many(scrapeJobItem),
}))

export const albumRelations = relations(album, ({ one, many }) => ({
  mediaItem: one(mediaItem, {
    fields: [album.mediaItemId],
    references: [mediaItem.id],
  }),
  tracks: many(track),
}))

export const filmRelations = relations(film, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [film.mediaItemId],
    references: [mediaItem.id],
  }),
}))

export const libraryTrackRelations = relations(libraryTrack, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [libraryTrack.mediaItemId],
    references: [mediaItem.id],
  }),
  album: one(album, {
    fields: [libraryTrack.albumMediaItemId],
    references: [album.mediaItemId],
  }),
}))

export const trackRelations = relations(track, ({ one }) => ({
  album: one(album, {
    fields: [track.albumMediaItemId],
    references: [album.mediaItemId],
  }),
  libraryTrack: one(libraryTrack, {
    fields: [track.trackMediaItemId],
    references: [libraryTrack.mediaItemId],
  }),
}))

export const artistRelations = relations(artist, ({ many }) => ({
  credits: many(mediaCredit),
}))

export const mediaCreditRelations = relations(mediaCredit, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [mediaCredit.mediaItemId],
    references: [mediaItem.id],
  }),
  artist: one(artist, {
    fields: [mediaCredit.artistId],
    references: [artist.id],
  }),
}))

export const tagRelations = relations(tag, ({ many }) => ({
  mediaItems: many(mediaItemTag),
}))

export const mediaItemTagRelations = relations(mediaItemTag, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [mediaItemTag.mediaItemId],
    references: [mediaItem.id],
  }),
  tag: one(tag, {
    fields: [mediaItemTag.tagId],
    references: [tag.id],
  }),
}))

export const playlistRelations = relations(playlist, ({ many }) => ({
  items: many(playlistItem),
}))

export const playlistItemRelations = relations(playlistItem, ({ one }) => ({
  playlist: one(playlist, {
    fields: [playlistItem.playlistId],
    references: [playlist.id],
  }),
  mediaItem: one(mediaItem, {
    fields: [playlistItem.mediaItemId],
    references: [mediaItem.id],
  }),
}))

export const libraryPlaylistRelations = relations(
  libraryPlaylist,
  ({ many, one }) => ({
    entries: many(libraryPlaylistEntry),
    createdBy: one(user, {
      fields: [libraryPlaylist.createdByUserId],
      references: [user.id],
    }),
  }),
)

export const libraryPlaylistEntryRelations = relations(
  libraryPlaylistEntry,
  ({ one }) => ({
    playlist: one(libraryPlaylist, {
      fields: [libraryPlaylistEntry.playlistId],
      references: [libraryPlaylist.id],
    }),
    mediaItem: one(mediaItem, {
      fields: [libraryPlaylistEntry.mediaItemId],
      references: [mediaItem.id],
    }),
    subscriptionItem: one(subscriptionItem, {
      fields: [libraryPlaylistEntry.subscriptionItemId],
      references: [subscriptionItem.id],
    }),
  }),
)

export const externalLinkRelations = relations(externalLink, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [externalLink.mediaItemId],
    references: [mediaItem.id],
  }),
}))

export const providerReferenceRelations = relations(
  providerReference,
  ({ one }) => ({
    mediaItem: one(mediaItem, {
      fields: [providerReference.mediaItemId],
      references: [mediaItem.id],
    }),
  }),
)

export const scrapeJobRelations = relations(scrapeJob, ({ many, one }) => ({
  requestedBy: one(user, {
    fields: [scrapeJob.requestedByUserId],
    references: [user.id],
  }),
  items: many(scrapeJobItem),
  logs: many(scrapeJobLog),
  snapshots: many(providerSnapshot),
}))

export const scrapeJobItemRelations = relations(scrapeJobItem, ({ one }) => ({
  job: one(scrapeJob, {
    fields: [scrapeJobItem.jobId],
    references: [scrapeJob.id],
  }),
  mediaItem: one(mediaItem, {
    fields: [scrapeJobItem.mediaItemId],
    references: [mediaItem.id],
  }),
}))

export const scrapeJobLogRelations = relations(scrapeJobLog, ({ one }) => ({
  job: one(scrapeJob, {
    fields: [scrapeJobLog.jobId],
    references: [scrapeJob.id],
  }),
}))

export const providerSnapshotRelations = relations(
  providerSnapshot,
  ({ one }) => ({
    mediaItem: one(mediaItem, {
      fields: [providerSnapshot.mediaItemId],
      references: [mediaItem.id],
    }),
    job: one(scrapeJob, {
      fields: [providerSnapshot.scrapeJobId],
      references: [scrapeJob.id],
    }),
  }),
)

export const providerCurrentStateRelations = relations(
  providerCurrentState,
  ({ one }) => ({
    mediaItem: one(mediaItem, {
      fields: [providerCurrentState.mediaItemId],
      references: [mediaItem.id],
    }),
    latestSnapshot: one(providerSnapshot, {
      fields: [providerCurrentState.latestSnapshotId],
      references: [providerSnapshot.id],
    }),
  }),
)

export const mediaOverrideRelations = relations(mediaOverride, ({ one }) => ({
  mediaItem: one(mediaItem, {
    fields: [mediaOverride.mediaItemId],
    references: [mediaItem.id],
  }),
  createdBy: one(user, {
    fields: [mediaOverride.createdByUserId],
    references: [user.id],
  }),
}))

export const providerReferenceOverrideRelations = relations(
  providerReferenceOverride,
  ({ one }) => ({
    mediaItem: one(mediaItem, {
      fields: [providerReferenceOverride.mediaItemId],
      references: [mediaItem.id],
    }),
    createdBy: one(user, {
      fields: [providerReferenceOverride.createdByUserId],
      references: [user.id],
    }),
  }),
)

export const providerSecretRelations = relations(providerSecret, ({ one }) => ({
  updatedBy: one(user, {
    fields: [providerSecret.lastUpdatedByUserId],
    references: [user.id],
  }),
}))

/** An explicitly selected series can be browsed while its member import is pending. */
export const seriesCollectionScope = pgTable('series_collection_scope', {
  seriesId: text('series_id').primaryKey(),
  entityType: text('entity_type').notNull(),
  eligible: boolean('eligible').notNull(),
  reason: text('reason').notNull(),
  mirrorCommit: text('mirror_commit').notNull(),
  sourceCount: integer('source_count').notNull(),
  registeredAt: timestamp('registered_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  importedRevision: text('imported_revision'),
  importedAt: timestamp('imported_at', { withTimezone: true }),
  occurrenceRevision: text('occurrence_revision'),
})

/** Compact matching evidence shared by every occurrence of a typed album. */
export const seriesAlbumIdentity = pgTable(
  'series_album_identity',
  {
    mirrorCommit: text('mirror_commit').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    groupId: text('group_id'),
    nativeAlbumId: text('native_album_id').notNull(),
    matchTitle: text('match_title'),
    matchArtist: text('match_artist'),
  },
  (t) => [
    primaryKey({ columns: [t.mirrorCommit, t.entityType, t.entityId] }),
    index('series_album_identity_native_idx').on(t.nativeAlbumId),
    index('series_album_identity_match_title_idx')
      .on(
        sql`lower(trim(regexp_replace(${t.matchTitle}, '[[:space:]]+', ' ', 'g')))`,
      )
      .where(sql`${t.matchTitle} is not null`),
  ],
)

/** The same album identity can appear at more than one source position. */
export const seriesAlbumOccurrence = pgTable(
  'series_album_occurrence',
  {
    seriesId: text('series_id')
      .notNull()
      .references(() => seriesCollectionScope.seriesId, {
        onDelete: 'cascade',
      }),
    relationId: integer('relation_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    entityId: text('entity_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.seriesId, t.relationId] }),
    index('series_album_occurrence_entity_idx').on(t.entityId, t.seriesId),
  ],
)

/** The columns a series member row and its history row share. */
const seriesMemberColumns = {
  relationId: integer('relation_id').notNull(),
  ordinal: integer('ordinal').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  title: text('title').notNull(),
  artistCredit: text('artist_credit'),
  number: text('number'),
  linkOrder: integer('link_order').notNull(),
  ended: boolean('ended').notNull(),
  // What decided the link: release, release-group, recording, artist or series.
  linkBasis: text('link_basis'),
  exportName: text('export_name'),
  // The series pass run that inserted the row or last changed its source columns.
  runId: text('run_id'),
  // The series pass run that set the link.
  linkRunId: text('link_run_id'),
}

/**
 * One row per MusicBrainz relationship that makes an entity a member of a
 * series, for every member type, in source order with the number as written.
 * A repeated member is a row per relationship. A member the library holds is
 * linked by MBID to its album, track, artist or series.
 */
export const typedSeriesMember = pgTable(
  'typed_series_member',
  {
    seriesId: text('series_id')
      .notNull()
      .references(() => musicBrainzSeries.id, { onDelete: 'cascade' }),
    ...seriesMemberColumns,
    localTrackId: text('local_track_id').references(
      () => libraryTrack.mediaItemId,
      { onDelete: 'set null' },
    ),
    localArtistId: text('local_artist_id').references(() => artist.id, {
      onDelete: 'set null',
    }),
    albumId: text('album_id').references(() => mediaItem.id, {
      onDelete: 'set null',
    }),
    memberSeriesId: text('member_series_id').references(
      () => musicBrainzSeries.id,
      { onDelete: 'set null' },
    ),
  },
  (t) => [
    primaryKey({ columns: [t.seriesId, t.relationId] }),
    uniqueIndex('typed_series_member_ordinal_idx').on(t.seriesId, t.ordinal),
    index('typed_series_member_album_idx').on(t.albumId),
    index('typed_series_member_local_track_idx').on(t.localTrackId),
    index('typed_series_member_local_artist_idx').on(t.localArtistId),
    index('typed_series_member_member_series_idx').on(t.memberSeriesId),
    index('typed_series_member_entity_idx').on(t.entityType, t.entityId),
    check(
      'typed_series_member_link_basis',
      sql`${t.linkBasis} in ('release', 'release-group', 'recording', 'artist', 'series')`,
    ),
  ],
)

/**
 * The row a series pass run changed or removed, as it was before. Reverting
 * the run puts it back. Links are plain text: the linked item may be gone.
 */
export const typedSeriesMemberHistory = pgTable(
  'typed_series_member_history',
  {
    // The run that changed or removed the row.
    changedRunId: text('changed_run_id').notNull(),
    change: text('change').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    seriesId: text('series_id').notNull(),
    ...seriesMemberColumns,
    localTrackId: text('local_track_id'),
    localArtistId: text('local_artist_id'),
    albumId: text('album_id'),
    memberSeriesId: text('member_series_id'),
  },
  (t) => [
    // A run keeps the first image of a row: the state before the run.
    primaryKey({ columns: [t.changedRunId, t.seriesId, t.relationId] }),
    check(
      'typed_series_member_history_change',
      sql`${t.change} in ('updated', 'deleted')`,
    ),
  ],
)

/**
 * What a series pass run did to a series, a series relationship or a
 * collection membership it had added earlier, with the row as it was before.
 * Reverting the run reads it.
 */
export const musicBrainzSeriesPassChange = pgTable(
  'musicbrainz_series_pass_change',
  {
    runId: text('run_id').notNull(),
    kind: text('kind').notNull(),
    rowId: text('row_id').notNull(),
    change: text('change').notNull(),
    before: jsonb('before').$type<Record<string, JsonValue>>(),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.kind, t.rowId] }),
    check(
      'musicbrainz_series_pass_change_kind',
      sql`${t.kind} in ('series', 'relationship', 'collection-item')`,
    ),
    check(
      'musicbrainz_series_pass_change_change',
      sql`${t.change} in ('inserted', 'updated', 'deleted')`,
    ),
  ],
)
