import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  AppearanceEntitySchema,
  AppearanceTypeSchema,
  ItemAppearancePageSchema,
  type AppearanceSubject,
  type ItemAppearance,
  type ItemAppearancePage,
  type ItemAppearanceQuery,
} from '@repo/schemas/appearances'
import { LibraryPlaylistLibrarySchema } from '@repo/schemas/browse'
import {
  PlaylistSummarySchema,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { collectionInLibrary } from './collections'
import { requireCreator } from './creators'
import { albumSeriesEntityTypes } from './musicbrainz-series-members'
import {
  DirectoryRowsSchema,
  isoTimestamp,
  librarySummary,
  loadPlaylistSummaries,
  loadPlaylistSummariesWithSnapshots,
  playlistMember,
  visiblePlaylists,
} from './playlist-directory'
import {
  latestPublicPlaylistSnapshot,
  playlistTrackAlbums,
  publicPlaylistOnly,
} from './playlist-members'
import { activeSimilarMatchDecision } from './similar-match-decisions'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { importedPlaylistsOfTracks } from './track-appearances'

const legacyVisible = (item: SQL) =>
  sql`${item}.metadata->>'legacyHidden' is distinct from 'true'`

/**
 * The item as two relations every membership is read from:
 * `item_tracks (address, track_id, album_id, counted)` holds each address a
 * membership can name for one of the item's tracks (the track, its recording
 * versions and aliases), the track it counts as, the item album it belongs
 * to and whether it is one of the item's own tracks; `item_direct (address,
 * album_id)` holds the item's albums, or the film, held directly.
 */
function subjectRelations(kind: AppearanceSubject, id: string) {
  const withAliases = (tracks: string) => sql`
    item_tracks as materialized (
      select media_item_id as address, track_id, album_id, counted from ${sql.raw(tracks)}
      union all
      select a.alias_id, t.track_id, t.album_id, t.counted
      from catalog_media_alias a join ${sql.raw(tracks)} t on t.media_item_id = a.media_item_id
    )`
  switch (kind) {
    case 'track':
      // Track memberships follow the track's own Appears in (DETAIL-5):
      // a merge keeps playlist entries on the original recording versions.
      return sql`
        subject as materialized (
          select lt.media_item_id as id, lt.version_group_id from library_track lt
          where lt.media_item_id = ${id}
        ), playlist_tracks as materialized (
          select id as media_item_id from subject
          union
          select v.media_item_id from subject s
          join library_track v on v.version_group_id = s.version_group_id
        ), own_tracks as materialized (
          select t.media_item_id, s.id as track_id, null::text as album_id, true as counted
          from playlist_tracks t cross join subject s
        ), ${withAliases('own_tracks')},
        item_direct as materialized (
          select links.album_id as address, links.album_id
          from subject s cross join lateral (${playlistTrackAlbums(sql`s.id`)}) links
        )`
    case 'album':
      return sql`
        own_tracks as materialized (
          select lt.media_item_id, lt.media_item_id as track_id, ${id}::text as album_id, true as counted
          from library_track lt where lt.album_media_item_id = ${id}
          union
          select t.track_media_item_id, t.track_media_item_id, ${id}::text, true
          from track t where t.album_media_item_id = ${id} and t.track_media_item_id is not null
        ), ${withAliases('own_tracks')},
        item_direct as materialized (select ${id}::text as address, ${id}::text as album_id)`
    case 'artist':
      // The credits `artistPlaylistCredits` reads: tracks credited to the
      // artist, and albums credited to it with their tracks.
      return sql`
        credited_tracks as materialized (
          select recording.media_item_id
          from media_credit credit
          join library_track recording on recording.media_item_id = credit.media_item_id
          join media_item item on item.id = recording.media_item_id
          where credit.role = 'artist' and credit.artist_id = ${id}
            and item.media_type = 'track' and ${legacyVisible(sql`item`)}
        ), credited_albums as materialized (
          select release.media_item_id as album_id
          from media_credit credit
          join album release on release.media_item_id = credit.media_item_id
          join media_item item on item.id = release.media_item_id
          where credit.role = 'artist' and credit.artist_id = ${id}
            and item.media_type = 'album' and ${legacyVisible(sql`item`)}
        ), album_tracks as materialized (
          select related.media_item_id, related.album_id
          from (
            select lt.media_item_id, lt.album_media_item_id as album_id
            from library_track lt join credited_albums a on a.album_id = lt.album_media_item_id
            union
            select t.track_media_item_id, t.album_media_item_id
            from track t join credited_albums a on a.album_id = t.album_media_item_id
            where t.track_media_item_id is not null
          ) related
          join media_item linked_item on linked_item.id = related.media_item_id
          where ${legacyVisible(sql`linked_item`)}
        ), own_tracks as materialized (
          select media_item_id, media_item_id as track_id, null::text as album_id, true as counted
          from credited_tracks
          union
          select t.media_item_id, t.media_item_id, t.album_id,
            exists (select 1 from credited_tracks c where c.media_item_id = t.media_item_id)
          from album_tracks t
        ), ${withAliases('own_tracks')},
        item_direct as materialized (select album_id as address, album_id from credited_albums)`
    case 'film':
      return sql`
        item_tracks as materialized (
          select null::text as address, null::text as track_id, null::text as album_id, false as counted
          where false
        ), item_direct as materialized (select ${id}::text as address, ${id}::text as album_id)`
  }
}

const trackOf = sql`case when t.counted then t.track_id end`

/** Library rows and their item counts. `p` is a playlist or collection. */
function libraryMemberships(kind: AppearanceSubject) {
  const directLibrary = kind === 'film' ? 'films' : 'albums'
  const playlistOrCollection = sql`(p.kind = 'collection' or ${visiblePlaylists})`
  const entity = sql`case when p.kind = 'collection' then 'collection' else 'playlist' end`
  return sql`
    -- Imported playlists and collections holding one of the item's tracks.
    select ${entity} as entity, p.id, ${trackOf} as track_id, t.album_id
    from item_tracks t
    join playlist_item pi on pi.media_item_id = t.address
    join playlist p on p.id = pi.playlist_id
    where ${kind === 'track' ? sql`p.kind = 'collection'` : playlistOrCollection}
    ${
      kind === 'track'
        ? sql`union all
    select 'playlist', imported.id, (select id from subject), null
    from (${importedPlaylistsOfTracks(sql`playlist_tracks`)}) imported`
        : sql``
    }
    union all
    -- Imported playlists and collections holding one of the item's albums, or the film.
    select ${entity}, p.id, null, d.album_id
    from item_direct d
    join playlist_item pi on pi.media_item_id = d.address
    join playlist p on p.id = pi.playlist_id
    where ${playlistOrCollection}
    union all
    -- Playlists made in the app; a smart playlist stores no membership.
    select 'library-playlist', e.playlist_id, ${trackOf}, t.album_id
    from item_tracks t
    join library_playlist_entry e on e.media_item_id = t.address and e.removed_batch_id is null
    join library_playlist lp on lp.id = e.playlist_id and lp.library = 'tracks'
      and lp.type = 'playlist' and lp.deleted_at is null
    union all
    select 'library-playlist', e.playlist_id, null, d.album_id
    from item_direct d
    join library_playlist_entry e on e.media_item_id = d.address and e.removed_batch_id is null
    join library_playlist lp on lp.id = e.playlist_id and lp.library = ${directLibrary}
      and lp.type = 'playlist' and lp.deleted_at is null
    ${
      kind === 'film'
        ? sql``
        : sql`union all
    -- MusicBrainz series of the item's albums and recordings: their collection, or the series.
    select case when c.id is null then 'musicbrainz-series' else 'collection' end,
      coalesce(c.id, s.series_id), null, d.album_id
    from item_direct d
    join typed_series_member s on s.album_id = d.address
      and s.entity_type = any(${sql.param(albumSeriesEntityTypes)}::text[])
    left join playlist c on c.kind = 'collection' and c.catalog_provider = 'musicbrainz'
      and c.catalog_external_id = s.series_id
    union all
    select case when c.id is null then 'musicbrainz-series' else 'collection' end,
      coalesce(c.id, s.series_id), ${trackOf}, t.album_id
    from item_tracks t
    join typed_series_member s on s.local_track_id = t.address
    left join playlist c on c.kind = 'collection' and c.catalog_provider = 'musicbrainz'
      and c.catalog_external_id = s.series_id`
    }`
}

const publicProviders = sql`('soundcharts', 'social-fetch', 'groundsocial')`

/**
 * Outside-library playlists from stored data only: the latest complete
 * public snapshot of each playlist, read as `publicPlaylistEntries` reads it
 * but from the item's tracks, and the stored Soundcharts placements of the
 * item's tracks. Nothing here asks a provider.
 */
const outsideRelations = sql`
  matched_sources as materialized (
    -- Soundcharts recordings an owner matched to a library track by Spotify ID.
    select source.id, source.metadata->'soundchartsSpotifyMatch'->>'targetId' as target_id
    from media_item source
    where not source.in_library and source.media_type = 'track'
      and source.metadata ? 'soundchartsSpotifyMatch'
  ), accepted as materialized (
    select similar_match_decision.seed_track_id, similar_match_decision.suggestion_key,
      similar_match_decision.target_id
    from similar_match_decision
    left join library_change on library_change.id = similar_match_decision.merge_change_id
    where similar_match_decision.source = 'soundcharts' and ${activeSimilarMatchDecision()}
  ), public_addresses as materialized (
    select address from item_tracks
    union
    select m.id from matched_sources m join item_tracks t on t.address = m.target_id
  ), entry_candidates as materialized (
    select o.subject_id as playlist_id, o.details->>'version' as version, o.position
    from public_addresses a
    join catalog_observation o on o.media_item_id = a.address and o.operation = 'playlist-contents'
    where o.provider in ${publicProviders} and o.target_kind = 'track'
      and o.subject_kind = 'playlist' and o.relationship_role = 'playlist_entry'
      and o.position is not null
    union
    select accepted.seed_track_id, entry.details->>'version', entry.position
    from accepted
    join item_tracks t on t.address = accepted.target_id
    join catalog_observation entry on entry.target_kind = 'playlist-entry'
      and entry.target_id = accepted.suggestion_key and entry.operation = 'playlist-contents'
    where entry.provider in ${publicProviders} and entry.subject_id = accepted.seed_track_id
  ), public_entries as materialized (
    -- Resolve each entry once, then join the item's tracks by hash.
    select candidate.playlist_id,
      ${soundchartsPlaylistTrackId(sql`coalesce(accepted.target_id, entry.details->>'trackId')`)} as track_address
    from entry_candidates candidate
    join playlist p on p.id = candidate.playlist_id
    cross join lateral (${latestPublicPlaylistSnapshot(sql`p.id`, publicPlaylistOnly)}) snapshot
    join catalog_observation entry on entry.subject_kind = 'playlist'
      and entry.subject_id = candidate.playlist_id and entry.operation = 'playlist-contents'
      and entry.target_kind = 'playlist-entry' and entry.relationship_role = 'playlist_entry'
      and entry.position = candidate.position and entry.details->>'version' = candidate.version
    left join accepted on accepted.seed_track_id = candidate.playlist_id
      and accepted.suggestion_key = entry.target_id
    where candidate.version = snapshot.version and entry.provider in ${publicProviders}
  )`

const outsideMemberships = sql`
  select 'playlist', e.playlist_id, ${trackOf}, t.album_id
  from public_entries e join item_tracks t on t.address = e.track_address
  union all
  select 'playlist', p.id, ${trackOf}, t.album_id
  from item_tracks t
  join catalog_observation o on o.subject_kind = 'track' and o.subject_id = t.address
    and o.operation = 'soundcharts-placement'
  join playlist p on p.id = o.target_id
  where o.provider = 'soundcharts' and o.relationship_role = 'playlist_placement'
    and o.target_kind = 'playlist' and ${publicPlaylistOnly}`

const typeOrder = sql`array_position(array['playlist', 'smart', 'collection', 'series'], appearance_type)`
const sortColumns = {
  name: sql`lower(name)`,
  type: typeOrder,
  trackCount: sql`item_track_count`,
  albumCount: sql`item_album_count`,
}

const AppearanceRowsSchema = z.array(
  z.object({
    entity: AppearanceEntitySchema,
    id: z.string(),
    appearance_type: AppearanceTypeSchema,
    series_id: z.string().nullable(),
    in_library: z.boolean(),
    item_track_count: z.number().int(),
    item_album_count: z.number().int(),
    total: z.coerce.number().int(),
    library_count: z.coerce.number().int(),
    outside_count: z.coerce.number().int(),
  }),
)

async function readAppearanceRows(
  kind: AppearanceSubject,
  id: string,
  query: ItemAppearanceQuery,
) {
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const outside = kind !== 'film'
  const qualifyingMember = sql`exists (
    select 1 from playlist_item member
    join media_item member_item on member_item.id = member.media_item_id
    where member.playlist_id = playlist.id and member_item.in_library
      and member_item.media_type in ('album', 'film') and ${legacyVisible(sql`member_item`)}
  )`
  const { rows } = await db.execute(sql`
    with ${subjectRelations(kind, id)},
    ${outside ? sql`${outsideRelations},` : sql``}
    memberships (entity, id, track_id, album_id) as (
      ${libraryMemberships(kind)}
      ${outside ? sql`union all ${outsideMemberships}` : sql``}
    ), grouped as (
      select entity, id, count(distinct track_id)::int as item_track_count,
        count(distinct album_id)::int as item_album_count
      from memberships group by entity, id
    ), described as (
      select g.*,
        coalesce(p.name, lp.name, series.name) as name,
        case
          when g.entity = 'library-playlist' then lp.type
          when g.entity = 'musicbrainz-series' or series.id is not null then 'series'
          when g.entity = 'collection' then 'collection'
          else 'playlist'
        end as appearance_type,
        coalesce(series.id, case when g.entity = 'musicbrainz-series' then g.id end) as series_id,
        case g.entity
          when 'playlist' then ${playlistMember}
          when 'library-playlist' then true
          when 'collection' then ${collectionInLibrary(qualifyingMember)}
          else false
        end as in_library
      from grouped g
      left join playlist p on g.entity in ('playlist', 'collection') and p.id = g.id
      left join playlist on g.entity = 'collection' and playlist.id = g.id
      left join library_playlist lp on g.entity = 'library-playlist' and lp.id = g.id
      left join musicbrainz_series series on series.id = case
        when g.entity = 'musicbrainz-series' then g.id
        when p.kind = 'collection' and p.catalog_provider = 'musicbrainz' then p.catalog_external_id
      end
      where coalesce(p.name, lp.name, series.name) is not null
        and (g.entity <> 'playlist' or ${visiblePlaylists})
        ${query.q ? sql`and coalesce(p.name, lp.name, series.name) ilike ${`%${query.q.replace(/[\\%_]/g, '\\$&')}%`}` : sql``}
    ), counted as (
      select *, count(*) filter (where in_library) over () as library_count,
        count(*) filter (where not in_library) over () as outside_count
      from described
    ), scoped as (
      select *, count(*) over () as total from counted
      ${query.scope ? sql`where in_library = ${query.scope === 'library'}` : sql``}
    )
    select entity, id, appearance_type, series_id, in_library, item_track_count,
      item_album_count, total, library_count, outside_count
    from scoped
    order by ${sortColumns[query.sortBy]} ${direction} nulls last, lower(name), entity, id
    limit ${query.size} offset ${(query.page - 1) * query.size}
  `)
  return AppearanceRowsSchema.parse(rows)
}

const LibraryRowsSchema = DirectoryRowsSchema.element.extend({
  library: LibraryPlaylistLibrarySchema,
})
const CollectionRowsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    artwork_url: z.string().nullable(),
    created_at: z.string().nullable(),
    member_count: z.number().int(),
  }),
)
const SeriesRowsSchema = z.array(z.object({ id: z.string(), name: z.string() }))

const inList = (ids: string[]) => sql`any(${sql.param(ids)}::text[])`

async function librarySummaries(ids: string[]) {
  if (!ids.length) return []
  const { rows } = await db.execute(sql`
    select 'library' as origin, lp.id, lp.name, lp.library, lp.type, lp.view,
      ${isoTimestamp(sql`lp.created_at`)} as created_at,
      ${isoTimestamp(sql`lp.updated_at`)} as updated_at,
      (select count(*)::int from library_playlist_entry e
        where e.playlist_id = lp.id and e.removed_batch_id is null) as entry_count
    from library_playlist lp where lp.id = ${inList(ids)}`)
  return z
    .array(LibraryRowsSchema)
    .parse(rows)
    .map((row) => librarySummary(row, row.library))
}

function emptySummary(
  fields: Pick<PlaylistSummary, 'id' | 'name' | 'createdAt' | 'artworkUrl'> & {
    itemCount: number | null
  },
) {
  return PlaylistSummarySchema.parse({
    ...fields,
    source: null,
    ownerName: null,
    description: null,
    spotifyUrl: null,
    importedAt: null,
    trackCount: 0,
    linkedTrackCount: 0,
    albumCount: 0,
    durationSec: 0,
  })
}

async function collectionSummaries(ids: string[]) {
  if (!ids.length) return []
  const { rows } = await db.execute(sql`
    select p.id, p.name, p.artwork_url, ${isoTimestamp(sql`p.created_at`)} as created_at,
      (select count(*)::int from playlist_item member where member.playlist_id = p.id) as member_count
    from playlist p where p.id = ${inList(ids)} and p.kind = 'collection'`)
  return CollectionRowsSchema.parse(rows).map((row) =>
    emptySummary({
      id: row.id,
      name: row.name,
      artworkUrl: row.artwork_url,
      createdAt: row.created_at,
      itemCount: row.member_count,
    }),
  )
}

async function seriesSummaries(ids: string[]) {
  if (!ids.length) return []
  const { rows } = await db.execute(
    sql`select id, name from musicbrainz_series where id = ${inList(ids)}`,
  )
  return SeriesRowsSchema.parse(rows).map((row) =>
    emptySummary({
      id: row.id,
      name: row.name,
      artworkUrl: null,
      createdAt: null,
      itemCount: null,
    }),
  )
}

const notFound = {
  track: 'Track not found',
  album: 'Album not found',
  film: 'Film not found',
}
/** Only an outside-library playlist is counted from its public snapshot. */
async function loadPlaylists(rows: z.infer<typeof AppearanceRowsSchema>) {
  const ids = (inLibrary: boolean) =>
    rows.flatMap((row) =>
      row.entity === 'playlist' && row.in_library === inLibrary ? [row.id] : [],
    )
  const [library, outside] = await Promise.all([
    loadPlaylistSummaries(ids(true)),
    loadPlaylistSummariesWithSnapshots(ids(false)),
  ])
  return [...library, ...outside]
}

const SubjectRowsSchema = z.array(z.object({ id: z.string() }))

/** The item's current ID, or 404 when it is not an item of that kind. */
async function resolveSubject(kind: AppearanceSubject, requestedId: string) {
  if (kind === 'artist') return requireCreator(requestedId, 'artist')
  const known =
    kind === 'track'
      ? sql`join library_track lt on lt.media_item_id = m.id`
      : sql``
  const { rows } = await db.execute(sql`
    select m.id from media_item m ${known}
    where m.media_type = ${kind} and m.id = coalesce(
      (select media_item_id from catalog_media_alias where alias_id = ${requestedId}),
      ${requestedId}::text
    )`)
  const [subject] = SubjectRowsSchema.parse(rows)
  if (!subject)
    throw new ServerError({ statusCode: 404, message: notFound[kind] })
  return subject.id
}

/**
 * DETAIL-14: every playlist and collection that holds the item or its
 * tracks or albums, in the library and outside it, as Playlists table rows.
 */
export async function listItemAppearances(
  kind: AppearanceSubject,
  requestedId: string,
  query: ItemAppearanceQuery,
): Promise<ItemAppearancePage> {
  const id = await resolveSubject(kind, requestedId)
  const rows = await readAppearanceRows(kind, id, query)
  const idsOf = (entity: ItemAppearance['entity']) =>
    rows.flatMap((row) => (row.entity === entity ? [row.id] : []))
  const [playlists, libraryPlaylists, collections, series] = await Promise.all([
    loadPlaylists(rows),
    librarySummaries(idsOf('library-playlist')),
    collectionSummaries(idsOf('collection')),
    seriesSummaries(idsOf('musicbrainz-series')),
  ])
  const summaries = new Map<string, PlaylistSummary>()
  for (const summary of playlists)
    summaries.set(`playlist:${summary.id}`, {
      ...summary,
      origin: 'imported',
      type: 'playlist',
    })
  for (const summary of libraryPlaylists)
    summaries.set(`library-playlist:${summary.id}`, summary)
  for (const summary of collections)
    summaries.set(`collection:${summary.id}`, summary)
  for (const summary of series)
    summaries.set(`musicbrainz-series:${summary.id}`, summary)
  const film = kind === 'film'
  const items = rows.flatMap((row): ItemAppearance[] => {
    const summary = summaries.get(`${row.entity}:${row.id}`)
    if (!summary) return []
    return [
      {
        ...summary,
        inLibrary: row.in_library,
        entity: row.entity,
        appearanceType: row.appearance_type,
        seriesId: row.series_id,
        itemTrackCount: film ? null : row.item_track_count,
        itemAlbumCount: film ? null : row.item_album_count,
      },
    ]
  })
  const [first] = rows
  const totalCount = first?.total ?? 0
  return ItemAppearancePageSchema.parse({
    page: query.page,
    size: query.size,
    totalCount,
    pageCount: Math.ceil(totalCount / query.size),
    items,
    scopeCounts: first
      ? { library: first.library_count, outside: first.outside_count }
      : await countScopes(kind, id, query),
  })
}

/** A page past the end, or a scope with no rows, still reports both scopes. */
async function countScopes(
  kind: AppearanceSubject,
  id: string,
  query: ItemAppearanceQuery,
) {
  const [first] = await readAppearanceRows(kind, id, {
    ...query,
    scope: undefined,
    page: 1,
    size: 1,
  })
  return {
    library: first?.library_count ?? 0,
    outside: first?.outside_count ?? 0,
  }
}
