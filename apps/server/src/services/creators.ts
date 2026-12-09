import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNull,
  sql,
  type SQL,
} from 'drizzle-orm'
import type {
  ArtistProfile,
  ArtistProviderSnapshot,
} from '@repo/schemas/artist-profiles'
import {
  ArtistDetailSchema,
  ArtistHistoryPageSchema,
  ArtistMetadataPageSchema,
  ArtistOutsideTrackPageSchema,
  ArtistPageSchema,
  ArtistPlaylistPageSchema,
  PersonPageSchema,
  PersonSummarySchema,
  type ArtistAlbumQuery,
  type ArtistDetailQuery,
  type ArtistHistoryQuery,
  type ArtistMetadataQuery,
  type ArtistMixQuery,
  type ArtistOutsideTrackQuery,
  type ArtistPlaylistQuery,
  type ArtistQuery,
  type ArtistTrackQuery,
  type PersonFilmQuery,
  type PersonQuery,
  type PersonRole,
} from '@repo/schemas/creators'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import { uniqueMusicTags } from '@repo/schemas/music-tags'
import { TrackPlaylistSchema, TrackQuerySchema } from '@repo/schemas/tracks'
import { memberScope, type CatalogScopeQuery } from '@repo/schemas/catalog'
import { z } from 'zod'
import { db } from '@/lib/db'
import {
  readBrowseSelectionRows,
  type BrowseSelectionPositions,
} from '@/lib/browse-selection'
import { ServerError } from '@/lib/error'
import {
  album,
  artist,
  catalogObservation,
  film,
  libraryTrack,
  mediaCredit,
  mediaItem,
} from '@/schemas/db'
import {
  countArtistProfileHistory,
  listArtistProfileHistory,
  listCurrentArtistProfiles,
} from './artist-profiles'
import { queryBrowseIds } from './browse'
import { catalogScopeCondition } from './catalog-scope'
import {
  artistPlaylistMembership,
  artistArtwork,
  artistPlaylistCount,
} from './artist-library'
import { listArtistBrowsePage, countArtistBrowse } from './artist-browse'
import { visiblePlaylists } from './playlist-members'
import { listAlbums, listFilms } from './media'
import { loadTracks } from './tracks'
import { listArtistIdentifiers } from './artist-provider-evidence'
import { visibleArtist } from './entity-relationships'
import {
  artistFamilyAdded,
  artistFamilyObserved,
  currentArtistId,
  listKeptArtistNames,
} from './artist-names'
import { loadArtistMetadata } from './artist-metadata'
import {
  countMixesNamingArtist,
  listMixesNamingArtist,
} from './subscription-library'

const identityColumns = {
  id: artist.id,
  name: artist.name,
  sortName: artist.sortName,
  createdAt: artist.createdAt,
}

const visible = sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`
const isAlbum = and(
  eq(mediaItem.mediaType, 'album'),
  eq(album.mediaItemId, mediaItem.id),
)
const isTrack = and(
  eq(mediaItem.mediaType, 'track'),
  eq(libraryTrack.mediaItemId, mediaItem.id),
)
const personRoles: PersonRole[] = ['director', 'actor']

function namePattern(value: string) {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`
}

/** A merged artist is a name another artist keeps, not a creator of its own. */
function creatorFilter(q: string | undefined, id: string | undefined) {
  const pattern = q ? namePattern(q) : undefined
  return and(
    isNull(artist.mergedIntoId),
    id === undefined ? undefined : eq(artist.id, id),
    pattern === undefined
      ? undefined
      : sql`(${artist.name} ilike ${pattern} or ${artist.sortName} ilike ${pattern})`,
  )
}

function page<T>(
  query: { page: number; size: number },
  totalCount: number,
  items: T[],
) {
  return {
    ...queryPage(query),
    totalCount,
    pageCount: Math.ceil(totalCount / query.size),
    items,
  }
}

function queryPage({ page, size }: { page: number; size: number }) {
  return { page, size }
}

function order(column: SQL, direction: 'asc' | 'desc') {
  return direction === 'asc' ? sql`${column} asc` : sql`${column} desc`
}

function artistDirectory(id?: string) {
  return db
    .select({
      ...identityColumns,
      inLibrary:
        sql<boolean>`(${artistFamilyAdded(sql`${artist.id}`)} or coalesce(bool_or(${mediaItem.inLibrary} and (${isAlbum} or ${isTrack}) and ${visible}),false))`.as(
          'in_library',
        ),
      albumCount:
        sql<number>`count(*) filter (where ${isAlbum} and ${mediaItem.inLibrary})::int`.as(
          'album_count',
        ),
      trackCount:
        sql<number>`count(*) filter (where ${isTrack} and ${mediaItem.inLibrary})::int`.as(
          'track_count',
        ),
      outsideTrackCount:
        sql<number>`count(*) filter (where ${isTrack} and not ${mediaItem.inLibrary})::int`.as(
          'outside_track_count',
        ),
    })
    .from(artist)
    .leftJoin(
      mediaCredit,
      and(eq(mediaCredit.artistId, artist.id), eq(mediaCredit.role, 'artist')),
    )
    .leftJoin(
      mediaItem,
      and(eq(mediaItem.id, mediaCredit.mediaItemId), visible),
    )
    .leftJoin(album, eq(album.mediaItemId, mediaItem.id))
    .leftJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(
      and(
        creatorFilter(undefined, id),
        sql`((${isAlbum} or ${isTrack}) or ${artistFamilyObserved(sql`${artist.id}`)})`,
        id === undefined
          ? sql`(${artistFamilyAdded(sql`${artist.id}`)} or ${mediaItem.inLibrary})`
          : undefined,
      ),
    )
    .groupBy(artist.id)
}

export async function listArtists(query: ArtistQuery | ArtistMetadataQuery) {
  const [result, total] = await Promise.all([
    listArtistBrowsePage(query),
    countArtistBrowse(query),
  ])
  return ArtistPageSchema.parse(page(query, total.totalCount, result.items))
}

export async function listArtistMetadata(query: ArtistMetadataQuery) {
  const result = await listArtists(query)
  const metadata = await loadArtistMetadata(result.items.map((item) => item.id))
  return ArtistMetadataPageSchema.parse({
    ...result,
    items: result.items.map((item) => ({
      ...item,
      providers: metadata.filter((row) => row.artistId === item.id),
    })),
  })
}

function combineProfiles(providers: ArtistProviderSnapshot[]): ArtistProfile {
  const profile: ArtistProfile = { tags: [] }
  for (const { profile: source } of providers) {
    profile.name ??= source.name
    profile.summary ??= source.summary
    profile.artworkUrl ??= source.artworkUrl
    profile.country ??= source.country
    profile.type ??= source.type
  }
  profile.tags = uniqueMusicTags(
    providers.flatMap(({ profile }) => profile.tags),
  )
  return profile
}

/** A merged artist's ID reads as the artist it was merged into. */
export async function getArtist(
  requestedId: string,
  query: ArtistDetailQuery = {},
) {
  const id = await currentArtistId(db, requestedId)
  const directory = artistDirectory(id).as('directory')
  const artistId = sql`${id}`
  const [summary] = await db
    .select({
      id: directory.id,
      name: directory.name,
      sortName: directory.sortName,
      createdAt: directory.createdAt,
      inLibrary: directory.inLibrary,
      albumCount: directory.albumCount,
      trackCount: directory.trackCount,
      outsideTrackCount: directory.outsideTrackCount,
      playlistCount: artistPlaylistCount(artistId),
      artworkUrl: artistArtwork(artistId),
    })
    .from(directory)
  if (!summary)
    throw new ServerError({ statusCode: 404, message: 'Artist not found' })
  const kept = listKeptArtistNames(db, id)
  const [providers, history, mixCount, keptNames] = await Promise.all([
    listCurrentArtistProfiles(id),
    query.includeHistory === 'false' ? [] : listArtistProfileHistory(id, 20),
    kept.then((names) =>
      countMixesNamingArtist(
        summary.name,
        names.map(({ name }) => name),
      ),
    ),
    kept,
  ])
  return ArtistDetailSchema.parse({
    ...summary,
    mixCount,
    identifiers: await listArtistIdentifiers(id, summary.name, providers),
    createdAt: summary.createdAt.toISOString(),
    profile: combineProfiles(providers),
    providers,
    history,
    keptNames,
  })
}

/** The person `id` was added to the library explicitly. */
export function personExplicitlyAdded(id: SQL) {
  return sql`exists (select 1 from catalog_native_addition addition
    where addition.target_kind = 'person' and addition.target_id = ${id})`
}

/** People at the In library scope: added, or credited on a library film. */
export function personMember(id: SQL) {
  return sql`(${personExplicitlyAdded(id)} or exists (
    select 1 from media_credit c join media_item i on i.id = c.media_item_id
    where c.artist_id = ${id} and c.role in ('director', 'actor')
    and i.media_type = 'film' and i.in_library
    and i.metadata->>'legacyHidden' is distinct from 'true'))`
}

/**
 * People at the All known scope, as one test on `id`: the rows
 * `personDirectory` keeps for an unmerged artist when it reads every known
 * film, a visible film credited to them as director or actor, a film
 * observation naming them, or an explicit addition.
 */
export function knownPerson(id: SQL) {
  return sql`(${personExplicitlyAdded(id)} or exists (
    select 1 from media_credit c join media_item i on i.id = c.media_item_id
    where c.artist_id = ${id} and c.role in ('director', 'actor')
    and i.media_type = 'film' and i.metadata->>'legacyHidden' is distinct from 'true')
  or exists (
    select 1 from catalog_observation o join media_item i on i.id = o.subject_id
    where o.target_kind = 'person' and o.subject_kind = 'film' and o.target_id = ${id}
    and i.media_type = 'film' and i.metadata->>'legacyHidden' is distinct from 'true'))`
}

/**
 * The film credits `personDirectory` counts for the person `id` in a scope,
 * as `film_id` and `role`: director and actor credits on visible films, on
 * library films at the In library scope, and film observations naming them
 * at the All known scope.
 */
export function personFilmCredits(id: SQL, scope: CatalogScopeQuery) {
  const known = !memberScope(scope)
  return sql`select film.id as film_id, credit.role from (
      select c.media_item_id as film_id, c.role from media_credit c
      where c.artist_id = ${id} and c.role in ('director', 'actor')
      ${
        known
          ? sql`union select o.subject_id, o.relationship_role from catalog_observation o
      where o.target_kind = 'person' and o.subject_kind = 'film' and o.target_id = ${id}`
          : sql``
      }
    ) credit
    join media_item film on film.id = credit.film_id and film.media_type = 'film'
      and film.metadata->>'legacyHidden' is distinct from 'true'
      ${known ? sql`` : sql`and film.in_library`}`
}

function personDirectory(
  q?: string,
  role?: PersonRole,
  id?: string,
  scope: CatalogScopeQuery = {},
) {
  const known = id !== undefined || !memberScope(scope)
  const normalized = db
    .select({
      artistId: mediaCredit.artistId,
      filmId: mediaCredit.mediaItemId,
      role: mediaCredit.role,
    })
    .from(mediaCredit)
    .where(
      and(
        inArray(mediaCredit.role, personRoles),
        id ? eq(mediaCredit.artistId, id) : undefined,
      ),
    )
  const observations = db
    .select({
      artistId: catalogObservation.targetId,
      filmId: sql<string>`${catalogObservation.subjectId}`.as('film_id'),
      role: sql<string>`${catalogObservation.relationshipRole}`.as(
        'credit_role',
      ),
    })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.targetKind, 'person'),
        eq(catalogObservation.subjectKind, 'film'),
        id ? eq(catalogObservation.targetId, id) : undefined,
      ),
    )
  const credits = (known ? normalized.union(observations) : normalized).as(
    'person_credit',
  )
  const explicitlyAdded = personExplicitlyAdded(sql`${artist.id}`)
  const member = personMember(sql`${artist.id}`)
  const countRole = (role: PersonRole) =>
    sql<number>`count(distinct ${mediaItem.id}) filter (where ${credits.role} = ${role})::int`
  return db
    .select({
      ...identityColumns,
      inLibrary: sql<boolean>`${member}`.as('in_library'),
      filmCount: sql<number>`count(distinct ${mediaItem.id})::int`.as(
        'film_count',
      ),
      directorCount: countRole('director').as('director_count'),
      actorCount: countRole('actor').as('actor_count'),
    })
    .from(artist)
    .leftJoin(credits, eq(credits.artistId, artist.id))
    .leftJoin(
      mediaItem,
      and(
        eq(mediaItem.id, credits.filmId),
        eq(mediaItem.mediaType, 'film'),
        visible,
        known ? undefined : eq(mediaItem.inLibrary, true),
      ),
    )
    .where(
      and(
        creatorFilter(q, id),
        id === undefined
          ? catalogScopeCondition(sql`${artist.id}`, member, scope, 'person')
          : undefined,
      ),
    )
    .groupBy(artist.id)
    .having(
      role
        ? sql`${countRole(role)} > 0`
        : sql`count(${mediaItem.id}) > 0 or ${explicitlyAdded}`,
    )
}

function personSummary(
  row: Awaited<ReturnType<typeof personDirectory>>[number],
) {
  return PersonSummarySchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    roles: personRoles.filter((role) =>
      role === 'director' ? row.directorCount > 0 : row.actorCount > 0,
    ),
  })
}

function peopleBrowse(query: PersonQuery) {
  const directory = personDirectory(query.q, query.role, undefined, query).as(
    'directory',
  )
  const sortColumns = {
    name: sql`lower(coalesce(${directory.sortName}, ${directory.name}))`,
    createdAt: sql`${directory.createdAt}`,
    filmCount: sql`${directory.filmCount}`,
    directorCount: sql`${directory.directorCount}`,
    actorCount: sql`${directory.actorCount}`,
  }
  const ordering = [
    order(sortColumns[query.sortBy], query.direction),
    sql`lower(${directory.name})`,
    asc(directory.id),
  ]
  return { directory, ordering }
}

export function queryPeopleBrowseSelectionRows(
  query: PersonQuery,
  selection: BrowseSelectionPositions,
) {
  const { directory, ordering } = peopleBrowse(query)
  return readBrowseSelectionRows(
    db
      .select({
        id: directory.id,
        rank: sql`row_number() over (order by ${sql.join(ordering, sql`, `)})`.as(
          'rank',
        ),
      })
      .from(directory),
    selection,
  )
}

export async function listPeople(query: PersonQuery) {
  const { directory, ordering } = peopleBrowse(query)
  const [[total], rows] = await Promise.all([
    db.select({ value: count() }).from(directory),
    db
      .select()
      .from(directory)
      .orderBy(...ordering)
      .limit(query.size)
      .offset((query.page - 1) * query.size),
  ])
  return PersonPageSchema.parse(
    page(query, total?.value ?? 0, rows.map(personSummary)),
  )
}

export async function getPerson(id: string) {
  const currentId = await currentArtistId(db, id)
  const [summary] = await personDirectory(undefined, undefined, currentId)
  if (!summary)
    throw new ServerError({ statusCode: 404, message: 'Person not found' })
  return personSummary(summary)
}

/**
 * An artist must have at least one visible, current library credit. A merged
 * artist's ID reads as the artist it was merged into.
 */
async function requireLibraryArtist(requestedId: string) {
  const [row] = await db
    .select({ id: artist.id, name: artist.name })
    .from(artist)
    .where(
      and(
        eq(artist.id, await currentArtistId(db, requestedId)),
        sql`(${visibleArtist} or ${artistFamilyObserved(sql`${artist.id}`)} or exists (
        select 1 from media_credit credit join media_item item on item.id = credit.media_item_id
        where credit.artist_id = ${artist.id} and credit.role = 'artist'
          and item.media_type in ('album', 'track') and item.metadata->>'legacyHidden' is distinct from 'true'
      ))`,
      ),
    )
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Artist not found' })
  return row
}

/**
 * Use the same library visibility for directory membership and related pages.
 * Returns the ID to read, which for a merged artist is the artist it was
 * merged into.
 */
export async function requireCreator(id: string, kind: 'artist' | 'person') {
  if (kind === 'artist') return (await requireLibraryArtist(id)).id
  const currentId = await currentArtistId(db, id)
  const directory = personDirectory(undefined, undefined, currentId).as(
    'directory',
  )
  const [row] = await db.select({ id: directory.id }).from(directory)
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Person not found' })
  return row.id
}

export async function listArtistAlbums(
  requestedId: string,
  query: ArtistAlbumQuery,
) {
  const id = await requireCreator(requestedId, 'artist')
  const data = await listAlbums(
    AlbumQuerySchema.parse({ ...query, creatorId: id }),
    {
      conditions: [sql`${album.mediaItemId} is not null`],
    },
  )
  return { ...queryPage(query), ...data }
}

export async function getArtistHistory(
  requestedId: string,
  query: ArtistHistoryQuery,
) {
  const id = await requireCreator(requestedId, 'artist')
  const [totalCount, items] = await Promise.all([
    countArtistProfileHistory(id, query.provider),
    listArtistProfileHistory(
      id,
      query.size,
      (query.page - 1) * query.size,
      query.provider,
    ),
  ])
  return ArtistHistoryPageSchema.parse(page(query, totalCount, items))
}

export async function listArtistTracks(
  requestedId: string,
  query: ArtistTrackQuery,
) {
  const id = await requireCreator(requestedId, 'artist')
  const { ids, totalCount, pageCount } = await queryBrowseIds(
    'track',
    TrackQuerySchema.parse({ ...query, creatorId: id }),
  )
  return {
    ...queryPage(query),
    totalCount,
    pageCount,
    items: await loadTracks(ids),
  }
}

const OutsideTrackPageRow = z.object({
  totalCount: z.number().int().nonnegative(),
  items: z.array(
    z.object({ id: z.string(), foundIn: z.array(TrackPlaylistSchema) }),
  ),
})

/**
 * Outside-library tracks credited to the artist, by title, with the
 * playlists whose stored contents listed each one. The artist detail's
 * `outsideTrackCount` counts the same tracks. A merged artist's credits are
 * the kept artist's, so its tracks are listed there.
 */
export async function listArtistOutsideTracks(
  requestedId: string,
  query: ArtistOutsideTrackQuery,
) {
  const id = await requireCreator(requestedId, 'artist')
  const { rows } = await db.execute(sql`
    with credited as materialized (
      select item.id, item.title from media_credit credit
      join media_item item on item.id = credit.media_item_id
      join library_track recording on recording.media_item_id = item.id
      where credit.artist_id = ${id} and credit.role = 'artist'
        and item.media_type = 'track' and not item.in_library
        and item.metadata->>'legacyHidden' is distinct from 'true'
    ), shown as (
      select id, title from credited
      order by lower(title), id
      limit ${query.size} offset ${(query.page - 1) * query.size}
    )
    select (select count(*)::int from credited) as "totalCount",
      coalesce((
        select jsonb_agg(jsonb_build_object('id', shown.id, 'foundIn', found.playlists)
          order by lower(shown.title), shown.id)
        from shown
        cross join lateral (
          select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name)
            order by lower(p.name), p.id), '[]'::jsonb) as playlists
          from playlist p
          where p.id in (
            select o.subject_id from catalog_observation o
            where o.media_item_id = shown.id and o.operation = 'playlist-contents'
              and o.subject_kind = 'playlist'
            union
            select pi.playlist_id from playlist_item pi
            where pi.media_item_id = shown.id
          ) and ${visiblePlaylists}
        ) found
      ), '[]'::jsonb) as items
  `)
  const { totalCount, items } = OutsideTrackPageRow.parse(rows[0])
  const tracks = await loadTracks(items.map((item) => item.id))
  const foundIn = new Map(items.map((item) => [item.id, item.foundIn]))
  return ArtistOutsideTrackPageSchema.parse(
    page(
      query,
      totalCount,
      tracks.map((track) => ({
        ...track,
        foundIn: foundIn.get(track.id) ?? [],
      })),
    ),
  )
}

/** Stored station mixes naming the artist; station names are matched, not linked. */
export async function listArtistMixes(id: string, query: ArtistMixQuery) {
  const { id: artistId, name } = await requireLibraryArtist(id)
  const kept = await listKeptArtistNames(db, artistId)
  return listMixesNamingArtist(
    name,
    query,
    kept.map((keptName) => keptName.name),
  )
}

export async function listArtistPlaylists(
  requestedId: string,
  query: ArtistPlaylistQuery,
) {
  const id = await requireCreator(requestedId, 'artist')
  const memberships = artistPlaylistMembership(id).as('memberships')
  const where = query.q
    ? sql`${memberships.name} ilike ${namePattern(query.q)}`
    : undefined
  const sortColumns = {
    name: sql`lower(${memberships.name})`,
    createdAt: sql`${memberships.createdAt}`,
    albumCount: sql`${memberships.albumCount}`,
    trackCount: sql`${memberships.trackCount}`,
  }
  const [[total], rows] = await Promise.all([
    db.select({ value: count() }).from(memberships).where(where),
    db
      .select()
      .from(memberships)
      .where(where)
      .orderBy(
        order(sortColumns[query.sortBy], query.direction),
        sql`lower(${memberships.name})`,
        asc(memberships.id),
      )
      .limit(query.size)
      .offset((query.page - 1) * query.size),
  ])
  return ArtistPlaylistPageSchema.parse(
    page(
      query,
      total?.value ?? 0,
      rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    ),
  )
}

export async function listPersonFilms(id: string, query: PersonFilmQuery) {
  const creatorId = await requireCreator(id, 'person')
  const data = await listFilms(
    FilmQuerySchema.parse({ ...query, creatorId, creatorRole: query.role }),
    {
      conditions: [sql`${film.mediaItemId} is not null`],
    },
  )
  return { ...queryPage(query), ...data }
}
