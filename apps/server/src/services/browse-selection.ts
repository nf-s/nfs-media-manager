import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { AlbumCollectionBrowseQuerySchema } from '@repo/schemas/album-collections'
import { LibraryPlaylistLibrarySchema } from '@repo/schemas/browse'
import {
  BROWSE_SELECTION_MAX,
  type BrowseSelectionIdentitiesRequest,
  type BrowseSelectionMatchRequest,
  type BrowseSelectionRequest,
  type BrowseSelectionTable,
} from '@repo/schemas/browse-selection'
import { ArtistQuerySchema, PersonQuerySchema } from '@repo/schemas/creators'
import { FilmCollectionBrowseQuerySchema } from '@repo/schemas/film-collections'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import {
  SubscriptionItemQuerySchema,
  SubscriptionSourceBrowseQuerySchema,
} from '@repo/schemas/subscriptions'
import { TagListQuerySchema } from '@repo/schemas/tags'
import {
  PlaylistBrowseQuerySchema,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import {
  expandSelectionPositions,
  selectionPositions,
  type BrowseSelectionPositions,
  type BrowseSelectionRow,
} from '@/lib/browse-selection'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { artist, libraryPlaylist, mediaItem, playlist } from '@/schemas/db'
import { queryArtistBrowseSelectionRows } from './artist-browse'
import {
  queryBrowsePositions,
  queryBrowseShownItems,
  ratingsRequest,
} from './browse'
import {
  queryAlbumCollectionSelectionRows,
  queryFilmCollectionSelectionRows,
} from './collections'
import { queryPeopleBrowseSelectionRows } from './creators'
import { listsImportedPlaylists } from './library-playlist-names'
import { seriesCollectionTitles } from './musicbrainz-series-directory'
import { queryPlaylistBrowseSelectionRows } from './playlist-directory'
import { readRatingsBrowseShown } from './ratings-explorer'
import {
  inSubscriptionLibrary,
  querySubscriptionBrowseSelectionRows,
  querySubscriptionSourceSelectionRows,
} from './subscription-library'
import { normalizedTagSql } from './tag-state'
import { queryTagBrowseSelectionRows } from './tags'

function parseQuery<Schema extends z.ZodType>(
  schema: Schema,
  query: BrowseSelectionRequest['query'],
): z.output<Schema> {
  const parsed = schema.safeParse(query)
  if (!parsed.success)
    throw new ServerError({
      statusCode: 422,
      message: 'Invalid Browse query.',
      data: { issues: parsed.error.issues },
    })
  return parsed.data
}

function playlistLibrary(table: BrowseSelectionTable) {
  return LibraryPlaylistLibrarySchema.parse(
    table.slice(0, -'/playlists'.length),
  )
}

async function readSelection(
  table: BrowseSelectionTable,
  query: BrowseSelectionRequest['query'],
  selection: BrowseSelectionPositions,
  userId: string | null,
): Promise<BrowseSelectionRow[]> {
  switch (table) {
    case 'tracks':
      return queryBrowsePositions(
        'track',
        parseQuery(TrackQuerySchema, query),
        expandSelectionPositions(selection),
      )
    case 'albums':
      return queryBrowsePositions(
        'album',
        parseQuery(AlbumQuerySchema, query),
        expandSelectionPositions(selection),
      )
    case 'films':
      return queryBrowsePositions(
        'film',
        parseQuery(FilmQuerySchema, query),
        expandSelectionPositions(selection),
      )
    case 'artists':
      return queryArtistBrowseSelectionRows(
        parseQuery(ArtistQuerySchema, query),
        selection,
      )
    case 'films/people':
      return queryPeopleBrowseSelectionRows(
        parseQuery(PersonQuerySchema, query),
        selection,
      )
    case 'subscriptions':
    case 'mixes':
      return querySubscriptionBrowseSelectionRows(
        parseQuery(SubscriptionItemQuerySchema, { ...query, library: table }),
        selection,
      )
    case 'subscriptions/channels':
    case 'mixes/shows':
      return querySubscriptionSourceSelectionRows(
        parseQuery(SubscriptionSourceBrowseQuerySchema, {
          ...query,
          library: table === 'mixes/shows' ? 'mixes' : 'subscriptions',
        }),
        selection,
      )
    case 'tracks/playlists':
    case 'albums/playlists':
    case 'films/playlists':
    case 'subscriptions/playlists':
    case 'mixes/playlists': {
      const library = playlistLibrary(table)
      const playlistQuery = parseQuery(PlaylistBrowseQuerySchema, {
        ...query,
        library,
      })
      return queryPlaylistBrowseSelectionRows(
        playlistQuery,
        library,
        selection,
        userId,
      )
    }
    case 'albums/collections':
      return queryAlbumCollectionSelectionRows(
        parseQuery(AlbumCollectionBrowseQuerySchema, query),
        selection,
      )
    case 'films/collections':
      return queryFilmCollectionSelectionRows(
        parseQuery(FilmCollectionBrowseQuerySchema, query),
        selection,
      )
    case 'albums/tags':
    case 'films/tags':
      return queryTagBrowseSelectionRows(
        parseQuery(TagListQuerySchema, {
          ...query,
          mediaType: table === 'albums/tags' ? 'album' : 'film',
        }),
        selection,
      )
  }
}

export async function resolveBrowseSelection(
  { table, query, ranges, witnesses = [] }: BrowseSelectionRequest,
  userId: string | null = null,
) {
  const selected = selectionPositions(ranges)
  const positions = witnesses.length
    ? selectionPositions(
        [
          ...ranges,
          ...witnesses.map(({ position }): [number, number] => [
            position,
            position,
          ]),
        ],
        BROWSE_SELECTION_MAX + witnesses.length,
      )
    : selected
  const rows = await readSelection(table, query, positions, userId)
  const byPosition = new Map(rows.map(({ position, id }) => [position, id]))
  const ids = expandSelectionPositions(selected).flatMap((position) => {
    const id = byPosition.get(position)
    return id === undefined ? [] : [id]
  })
  if (
    ids.length !== selected.count ||
    new Set(ids).size !== selected.count ||
    witnesses.some(({ position, id }) => byPosition.get(position) !== id)
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'The Browse results changed. Reload the table and select the rows again.',
    })
  return { ids }
}

/** The selected IDs that the arriving Browse or Ratings page still shows. */
export async function matchBrowseSelection({
  table,
  query,
  ids,
}: BrowseSelectionMatchRequest) {
  const library = table === 'albums' ? 'album' : 'film'
  const browse =
    table === 'albums'
      ? parseQuery(AlbumQuerySchema, query)
      : parseQuery(FilmQuerySchema, query)
  const ratings = ratingsRequest(library, browse)
  const rows = ratings
    ? await readRatingsBrowseShown(ratings, sql`select id from shown`, ids)
    : (
        await db.execute(
          sql`select id from (${await queryBrowseShownItems(library, browse)}) shown
            where id = any(${sql.param(ids)}::text[])`,
        )
      ).rows
  const found = new Set(rows.map((row) => row.id))
  return { ids: [...new Set(ids.filter((id) => found.has(id)))] }
}

function playlistIdentity(ids: string[], table: BrowseSelectionTable) {
  const library = playlistLibrary(table)
  // The raw union below takes its column names from this first projection.
  const saved = db
    .select({
      id: libraryPlaylist.id,
      title: sql<string>`${libraryPlaylist.name}`.as('title'),
    })
    .from(libraryPlaylist)
    .where(
      and(
        eq(libraryPlaylist.library, library),
        isNull(libraryPlaylist.deletedAt),
        inArray(libraryPlaylist.id, ids),
      ),
    )
  if (library === 'films' || library === 'albums') {
    return readIdentityRows(sql`${saved}
      union all select id, name as title from playlist
        where id = any(${sql.param(ids)}::text[])
          and ${library === 'albums' ? sql`kind in ('playlist', 'collection')` : sql`kind = 'collection'`}
      ${library === 'albums' ? sql`union all ${seriesCollectionTitles(ids)}` : sql``}`)
  }
  if (!listsImportedPlaylists(library)) return saved
  return saved.unionAll(
    db
      .select({ id: playlist.id, title: playlist.name })
      .from(playlist)
      .where(and(eq(playlist.kind, 'playlist'), inArray(playlist.id, ids))),
  )
}

const identityRowsSchema = z.array(
  z.object({ id: z.string(), title: z.string() }),
)

async function readIdentityRows(statement: SQL) {
  return identityRowsSchema.parse((await db.execute(statement)).rows)
}

function selectionIdentityRows(table: BrowseSelectionTable, ids: string[]) {
  const idsParam = sql`${sql.param(ids)}::text[]`
  switch (table) {
    case 'tracks':
    case 'albums':
    case 'films':
      return db
        .select({ id: mediaItem.id, title: mediaItem.title })
        .from(mediaItem)
        .where(
          and(
            eq(
              mediaItem.mediaType,
              table === 'tracks'
                ? 'track'
                : table === 'albums'
                  ? 'album'
                  : 'film',
            ),
            inArray(mediaItem.id, ids),
            sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
          ),
        )
    case 'artists':
    case 'films/people':
      return db
        .select({ id: artist.id, title: artist.name })
        .from(artist)
        .where(inArray(artist.id, ids))
    case 'subscriptions':
    case 'mixes':
      return readIdentityRows(sql`select id, title from subscription_item
        where id = any(${idsParam}) and ${inSubscriptionLibrary(sql`type`, table)}`)
    case 'subscriptions/channels':
    case 'mixes/shows':
      return readIdentityRows(sql`select id, title from subscription_source
        where id = any(${idsParam}) and ${inSubscriptionLibrary(sql`type`, table === 'mixes/shows' ? 'mixes' : 'subscriptions')}`)
    case 'tracks/playlists':
    case 'albums/playlists':
    case 'films/playlists':
    case 'subscriptions/playlists':
    case 'mixes/playlists':
      return playlistIdentity(ids, table)
    case 'albums/collections':
      return readIdentityRows(
        sql`select id, name as title from playlist where kind = 'collection' and id = any(${idsParam})
        union all ${seriesCollectionTitles(ids)}`,
      )
    case 'films/collections':
      return db
        .select({ id: playlist.id, title: playlist.name })
        .from(playlist)
        .where(and(eq(playlist.kind, 'collection'), inArray(playlist.id, ids)))
    case 'albums/tags':
    case 'films/tags':
      return readIdentityRows(sql`select requested.id, min(peer.name) as title from tag requested
        join tag peer on requested.media_type = peer.media_type
          and ${normalizedTagSql(sql`requested.name`)} = ${normalizedTagSql(sql`peer.name`)}
        where requested.id = any(${idsParam}) and requested.media_type = ${table === 'albums/tags' ? 'album' : 'film'}
          and not exists (select from tag_alias a where a.source_tag_id = peer.id)
        group by requested.id`)
  }
}

export async function listBrowseSelectionIdentities({
  table,
  ids,
}: BrowseSelectionIdentitiesRequest) {
  const items = new Map(
    (await selectionIdentityRows(table, ids)).map((row) => [row.id, row]),
  )
  return { items: ids.flatMap((id) => items.get(id) ?? []) }
}
