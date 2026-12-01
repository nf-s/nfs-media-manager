import {
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { SelectedFields } from 'drizzle-orm/pg-core'
import {
  AlbumCollectionBrowsePageSchema,
  AlbumCollectionDetailSchema,
  type AlbumCollectionBrowseQuery,
  type AlbumCollectionQuery,
  type AlbumCollectionSpotifyJobQuery,
  type QueueAlbumCollectionSpotifyJobs,
} from '@repo/schemas/album-collections'
import {
  collectionSourcesByMedia,
  type CollectionBrowseFilters,
  type CollectionQuery,
  type CollectionSource,
} from '@repo/schemas/collections'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import {
  FilmCollectionBrowsePageSchema,
  FilmCollectionDetailSchema,
  type FilmCollectionBrowseQuery,
  type FilmCollectionQuery,
} from '@repo/schemas/film-collections'
import type { SourceNavigationLink } from '@repo/schemas/tags'
import { albumAddedDateExpression } from './album-added-dates'
import {
  albumArtistRows,
  coreSeriesArtistCreditEvidence,
  firstAlbumArtist,
} from './album-artist-credits'
import { readCoreSeriesArtistCredits } from '@repo/schemas/album-artist-credits'
import { expandSourceTemplate, sourceLink } from '@/lib/source-navigation'
import { listLoadedScrapePlugins } from '@/plugins/registry'
import { catalogScopeCondition } from './catalog-scope'
import {
  getCollectionSourceLinksForItems,
  matchingCollectionNames,
  possibleCollectionSource,
} from './source-navigation'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { toIsoString } from '@/lib/media-utils'
import {
  album,
  albumCollectionScanPage,
  catalogObservation,
  film,
  mediaItem,
  musicBrainzSeries,
  playlist,
  playlistItem,
  providerCurrentState,
  providerReference,
  providerReferenceOverride,
  providerSnapshot,
} from '@/schemas/db'
import {
  confirmedSpotifyAlbumId,
  spotifyAlbumReferenceTypes,
} from '@/lib/album-match-identities'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { requireEnrichmentConfirmation } from './film-enrichment'
import { queueSpotifyAlbumLookupJobs } from './jobs'

type CollectionMediaType = 'album' | 'film'
type CollectionDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]

const collectionColumns = {
  id: playlist.id,
  name: playlist.name,
  createdAt: playlist.createdAt,
  catalogProvider: playlist.catalogProvider,
  catalogExternalId: playlist.catalogExternalId,
}

const memberColumns = {
  position: playlistItem.position,
  title: mediaItem.title,
  artworkUrl: mediaItem.artworkUrl,
  releaseDate: mediaItem.releaseDate,
  source: mediaItem.sourceLabel,
}

const memberSortColumns = {
  position: playlistItem.position,
  title: sql`lower(${mediaItem.title})`,
  releaseDate: mediaItem.releaseDate,
  source: sql`lower(${mediaItem.sourceLabel})`,
}

function containsPattern(value: string) {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`
}

function collectionMembers<T extends SelectedFields>(
  mediaType: CollectionMediaType,
  columns: T,
  database: CollectionDatabase = db,
) {
  const detail = mediaType === 'album' ? album : film
  return database
    .select({ ...columns, id: mediaItem.id })
    .from(playlistItem)
    .$dynamic()
    .innerJoin(mediaItem, eq(mediaItem.id, playlistItem.mediaItemId))
    .innerJoin(detail, eq(detail.mediaItemId, mediaItem.id))
}

function collectionMembership(
  mediaType: CollectionMediaType,
  id: string,
  query: CatalogScopeQuery,
) {
  return and(eq(playlistItem.playlistId, id), visibleMember(mediaType, query))
}

function importedAlbumCollection(mediaType: CollectionMediaType) {
  if (mediaType !== 'album') return undefined
  return and(
    inArray(playlist.catalogProvider, ['discogs', 'musicbrainz']),
    isNotNull(playlist.checkedAt),
  )
}

function collectionExists(
  mediaType: CollectionMediaType,
  id: string,
  database: CollectionDatabase = db,
) {
  return and(
    eq(playlist.id, id),
    eq(playlist.kind, 'collection'),
    or(
      importedAlbumCollection(mediaType),
      exists(
        collectionMembers(mediaType, {}, database).where(
          collectionMembership(mediaType, id, { libraryScope: 'all' }),
        ),
      ),
    ),
  )
}

function collectionMemberCount(
  mediaType: CollectionMediaType,
  where: SQL | undefined,
) {
  const detail = mediaType === 'album' ? album : film
  return db
    .select({ count: count() })
    .from(playlistItem)
    .innerJoin(mediaItem, eq(mediaItem.id, playlistItem.mediaItemId))
    .innerJoin(detail, eq(detail.mediaItemId, mediaItem.id))
    .where(where)
}

/** The visible members of the current `playlist` row in a scope: the count a collection row displays. */
export function collectionItemCount(
  mediaType: CollectionMediaType,
  scope: CatalogScopeQuery,
) {
  const members = collectionMemberCount(
    mediaType,
    and(
      eq(playlistItem.playlistId, playlist.id),
      visibleMember(mediaType, scope),
    ),
  )
  return sql<number>`(${members})`.mapWith(Number)
}

function visibleMember(
  mediaType: CollectionMediaType,
  scope: CatalogScopeQuery,
) {
  return and(
    eq(mediaItem.mediaType, mediaType),
    sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
    catalogScopeCondition(
      sql`${mediaItem.id}`,
      sql`${mediaItem.inLibrary}`,
      scope,
    ),
  )
}

const COLLECTION_LINK_BATCH = 100
const collectionSourceRoles = ['collection', 'published-scan']

async function collectionSourceOptions(mediaType: CollectionMediaType) {
  const sources = [...collectionSourcesByMedia[mediaType]]
  const plugins = await listLoadedScrapePlugins()
  for (const {
    manifest,
    readStoredCollections,
    fetchAlbumCollectionPage,
  } of plugins) {
    if (
      manifest.mediaTypes.includes(mediaType) &&
      (manifest.sourceNavigation?.collectionUrlTemplate ||
        readStoredCollections ||
        (mediaType === 'album' && fetchAlbumCollectionPage)) &&
      !sources.some(({ id }) => id === manifest.id)
    )
      sources.push({ id: manifest.id, label: manifest.displayName })
  }
  return sources
}

export async function getCollectionBrowseOptions(
  mediaType: CollectionMediaType,
) {
  const [sources, types] = await Promise.all([
    collectionSourceOptions(mediaType),
    mediaType === 'album'
      ? db
          .selectDistinct({ type: musicBrainzSeries.type })
          .from(musicBrainzSeries)
          .orderBy(asc(musicBrainzSeries.type))
      : [],
  ])
  return { sources, seriesTypes: types.map(({ type }) => type) }
}

function seriesIdentity(collection: {
  catalogProvider: SQLWrapper
  catalogExternalId: SQLWrapper
}) {
  return sql`${collection.catalogProvider} = 'musicbrainz'
    and ${collection.catalogExternalId} = ${musicBrainzSeries.id}`
}

function observedCollectionSource(provider: string) {
  return exists(
    db
      .select({ id: catalogObservation.id })
      .from(catalogObservation)
      .where(
        and(
          eq(catalogObservation.targetKind, 'collection'),
          eq(catalogObservation.targetId, playlist.id),
          eq(catalogObservation.provider, provider),
          provider === 'musicbrainz'
            ? and(
                eq(catalogObservation.operation, 'album-collection-scan'),
                eq(catalogObservation.relationshipRole, 'published-scan'),
              )
            : inArray(
                catalogObservation.relationshipRole,
                collectionSourceRoles,
              ),
        ),
      ),
  )
}

function coreSeriesSource() {
  const imports = exists(
    db
      .select({ id: catalogObservation.id })
      .from(catalogObservation)
      .where(
        and(
          inArray(catalogObservation.provider, [
            'musicbrainz',
            'musicbrainz-core',
          ]),
          inArray(catalogObservation.operation, [
            'musicbrainz-core-series-import',
            'musicbrainz-core-series-credit-recovery',
          ]),
          isNotNull(catalogObservation.importId),
          or(
            and(
              eq(catalogObservation.targetKind, 'collection'),
              eq(catalogObservation.targetId, playlist.id),
              eq(catalogObservation.relationshipRole, 'series-import'),
            ),
            and(
              eq(catalogObservation.subjectKind, 'collection'),
              eq(catalogObservation.subjectId, playlist.id),
              eq(catalogObservation.targetKind, 'album'),
              eq(catalogObservation.relationshipRole, 'collection-member'),
            ),
          ),
        ),
      ),
  )
  const discovered = exists(
    collectionMembers('album', {}).where(
      and(
        eq(playlistItem.playlistId, playlist.id),
        isNotNull(playlistItem.musicBrainzCoreSnapshotId),
        visibleMember('album', { libraryScope: 'all' }),
      ),
    ),
  )
  return and(
    eq(playlist.catalogProvider, 'musicbrainz'),
    or(imports, discovered),
  )
}

function memberCollectionSource(
  mediaType: CollectionMediaType,
  provider: string,
) {
  const detail = mediaType === 'album' ? album : film
  const key = `plugin.${provider}.details`
  const metadata = sql`coalesce(${mediaItem.metadata}->${key}, ${detail.metadata}->${key})->'collections'`
  const names = sql`exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(${metadata}) = 'array'
      then ${metadata} else '[]'::jsonb end) entry
    where lower(entry->>'name') = lower(${playlist.name})
      and (${playlist.catalogProvider} is distinct from ${provider}
        or ${playlist.catalogExternalId} is null
        or entry->>'id' = ${playlist.catalogExternalId})
  )`
  // Prior reads can establish membership without a native collection row or current metadata.
  const savedMemberships = [providerCurrentState, providerSnapshot].map(
    (table) =>
      exists(
        db
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              eq(table.mediaItemId, mediaItem.id),
              eq(table.provider, provider),
              sql`exists (
              select 1 from jsonb_array_elements(
                case when jsonb_typeof(${table.normalizedData}->'playlists') = 'array'
                  then ${table.normalizedData}->'playlists' else '[]'::jsonb end
              ) entry
              where entry->>'kind' = 'collection'
                and (lower(entry->>'name') = lower(${playlist.name})
                  or (entry->>'externalId' = ${playlist.catalogExternalId}
                    and ${playlist.catalogProvider} = ${provider}))
                and (${playlist.catalogProvider} is distinct from ${provider}
                  or ${playlist.catalogExternalId} is null
                  or entry->>'externalId' is null
                  or entry->>'externalId' = ${playlist.catalogExternalId})
            )`,
            ),
          ),
      ),
  )
  return exists(
    collectionMembers(mediaType, {}).where(
      and(
        eq(playlistItem.playlistId, playlist.id),
        visibleMember(mediaType, { libraryScope: 'all' }),
        or(names, ...savedMemberships),
      ),
    ),
  )
}

function collectionSourceCondition(
  mediaType: CollectionMediaType,
  provider: string,
) {
  if (provider === 'musicbrainz-core')
    return mediaType === 'album' ? coreSeriesSource() : sql`false`
  // A native MusicBrainz ID is shared by live and Core series. Live writes
  // admit members, while Core-only discoveries and imports do not.
  const native =
    provider === 'musicbrainz'
      ? and(
          eq(playlist.catalogProvider, provider),
          exists(
            collectionMembers(mediaType, {}).where(
              and(
                eq(playlistItem.playlistId, playlist.id),
                eq(playlistItem.admitsToLibrary, true),
                isNull(playlistItem.musicBrainzCoreSnapshotId),
                visibleMember(mediaType, { libraryScope: 'all' }),
              ),
            ),
          ),
        )
      : eq(playlist.catalogProvider, provider)
  return or(
    native,
    observedCollectionSource(provider),
    memberCollectionSource(mediaType, provider),
  )
}

async function collectionLinks(
  mediaType: CollectionMediaType,
  collections: readonly Pick<
    typeof playlist.$inferSelect,
    'id' | 'name' | 'catalogProvider' | 'catalogExternalId'
  >[],
  scope: CatalogScopeQuery,
) {
  const links = new Map<string, SourceNavigationLink[]>()
  if (!collections.length) return links
  const plugins = await listLoadedScrapePlugins()
  const native = collections.filter(
    (row) => row.catalogProvider && row.catalogExternalId,
  )
  if (native.length) {
    const discogsIds = native
      .filter((row) => row.catalogProvider === 'discogs')
      .map((row) => row.id)
    const discogsUrls = new Map(
      discogsIds.length
        ? (
            await db
              .select({
                id: playlist.id,
                url: sql<
                  string | null
                >`${albumCollectionScanPage.payload}->>'sourceUrl'`,
              })
              .from(playlist)
              .innerJoin(
                albumCollectionScanPage,
                and(
                  eq(albumCollectionScanPage.scanId, playlist.snapshotId),
                  eq(albumCollectionScanPage.page, 1),
                ),
              )
              .where(inArray(playlist.id, discogsIds))
          ).map((row) => [row.id, row.url])
        : [],
    )
    for (const row of native) {
      const manifest = plugins.find(
        (plugin) => plugin.manifest.id === row.catalogProvider,
      )?.manifest
      if (!manifest || !row.catalogExternalId) continue
      const url =
        discogsUrls.get(row.id) ??
        expandSourceTemplate(manifest.sourceNavigation?.collectionUrlTemplate, {
          id: row.catalogExternalId,
          name: row.name,
        })
      const link = sourceLink(manifest.id, manifest.displayName, row.name, url)
      if (link) links.set(row.id, [link])
    }
  }
  const names = new Map(
    collections.map((collection) => [
      collection.id,
      collection.name.toLowerCase(),
    ]),
  )
  const detail = mediaType === 'album' ? album : film
  const collectionIds = [...names.keys()]
  const collectionNames = [...new Set(names.values())]
  const possibleSource = possibleCollectionSource(
    mediaItem.id,
    mediaItem.metadata,
    detail.metadata,
    plugins.filter((plugin) => plugin.manifest.mediaTypes.includes(mediaType)),
  )
  let after: string | undefined
  do {
    const members = await collectionMembers(mediaType, {
      collectionIds: sql<string[]>`array_agg(${playlistItem.playlistId})`,
    })
      .where(
        and(
          inArray(playlistItem.playlistId, collectionIds),
          visibleMember(mediaType, scope),
          possibleSource,
          after ? gt(mediaItem.id, after) : undefined,
        ),
      )
      .groupBy(mediaItem.id)
      .orderBy(asc(mediaItem.id))
      .limit(COLLECTION_LINK_BATCH)
    if (!members.length) break

    const items = await db
      .select({
        id: mediaItem.id,
        // Match detail's merge precedence and project only relevant collection entries.
        metadata: sql<Record<string, unknown>>`coalesce((
          select jsonb_object_agg(entry.key, jsonb_build_object('collections', matched.entries))
          from jsonb_each(
            (case when jsonb_typeof(${detail.metadata}) = 'object' then ${detail.metadata} else '{}'::jsonb end)
            || (case when jsonb_typeof(${mediaItem.metadata}) = 'object'
                then ${mediaItem.metadata} else '{}'::jsonb end)
          ) entry
          cross join lateral (
            select jsonb_agg(value) as entries
            from jsonb_array_elements(case when jsonb_typeof(entry.value->'collections') = 'array'
              then entry.value->'collections' else '[]'::jsonb end) value
            where ${matchingCollectionNames(sql`value->>'name'`, collectionNames)}
          ) matched
          where entry.key like 'plugin.%.details' and matched.entries is not null
        ), '{}'::jsonb)`,
      })
      .from(mediaItem)
      .innerJoin(detail, eq(detail.mediaItemId, mediaItem.id))
      .where(
        inArray(
          mediaItem.id,
          members.map((member) => member.id),
        ),
      )
    const byItem = await getCollectionSourceLinksForItems(
      items,
      mediaType,
      collectionNames,
    )
    for (const member of members) {
      for (const collectionId of member.collectionIds) {
        const existing = links.get(collectionId) ?? []
        for (const link of byItem.get(member.id) ?? [])
          if (
            link.name.toLowerCase() === names.get(collectionId) &&
            !existing.some(
              (source) =>
                source.provider === link.provider && source.url === link.url,
            )
          )
            existing.push(link)
        links.set(collectionId, existing)
      }
    }

    after =
      members.length === COLLECTION_LINK_BATCH ? members.at(-1)?.id : undefined
  } while (after !== undefined)
  return links
}

export function collectionMemberStatus(mediaType: CollectionMediaType) {
  const qualifying = collectionMembers(mediaType, {}).where(
    and(eq(playlistItem.playlistId, playlist.id), visibleMember(mediaType, {})),
  )
  return sql<boolean>`(${playlist.addedToLibrary} or ((${playlist.catalogProvider} is null or ${playlist.catalogProvider} = 'musicbrainz') and exists (${qualifying})))`
}

export function matchingCollections(
  mediaType: CollectionMediaType,
  query: Pick<CollectionQuery, 'q'> &
    CatalogScopeQuery &
    CollectionBrowseFilters,
  searchedSources: CollectionSource[] = [],
) {
  const matchingMember = collectionMembers(mediaType, {}).where(
    and(
      eq(playlistItem.playlistId, playlist.id),
      visibleMember(mediaType, { libraryScope: 'all' }),
    ),
  )
  return and(
    eq(playlist.kind, 'collection'),
    query.q
      ? or(
          ilike(playlist.name, containsPattern(query.q)),
          ...searchedSources.map(({ id }) =>
            collectionSourceCondition(mediaType, id),
          ),
        )
      : undefined,
    query.sources
      ? or(
          ...[...new Set(query.sources.split(','))].map((id) =>
            collectionSourceCondition(mediaType, id),
          ),
        )
      : undefined,
    query.seriesType
      ? mediaType === 'album'
        ? exists(
            db
              .select({ id: musicBrainzSeries.id })
              .from(musicBrainzSeries)
              .where(
                and(
                  seriesIdentity(playlist),
                  eq(musicBrainzSeries.type, query.seriesType),
                ),
              ),
          )
        : sql`false`
      : undefined,
    or(exists(matchingMember), importedAlbumCollection(mediaType)),
    catalogScopeCondition(
      sql`${playlist.id}`,
      collectionMemberStatus(mediaType),
      query,
      'collection',
    ),
  )
}

async function searchCollectionSources(
  mediaType: CollectionMediaType,
  q: string | undefined,
) {
  if (!q) return []
  const search = q.toLowerCase()
  return (await collectionSourceOptions(mediaType)).filter(
    ({ id, label }) => label.toLowerCase().includes(search) || id === search,
  )
}

async function collectionSourceDetails(
  mediaType: CollectionMediaType,
  collections: Parameters<typeof collectionLinks>[1],
  scope: CatalogScopeQuery,
) {
  const result = new Map<
    string,
    { sources: CollectionSource[]; sourceLinks: SourceNavigationLink[] }
  >()
  if (!collections.length) return result
  const options = await collectionSourceOptions(mediaType)
  const sourceIds = sql<string[]>`array_remove(array[${sql.join(
    options.map(
      ({ id }) =>
        sql`case when ${collectionSourceCondition(mediaType, id)} then ${id}::text end`,
    ),
    sql`, `,
  )}], null)`
  const [matching, links] = await Promise.all([
    db
      .select({ id: playlist.id, sourceIds })
      .from(playlist)
      .where(
        inArray(
          playlist.id,
          collections.map(({ id }) => id),
        ),
      ),
    collectionLinks(mediaType, collections, scope),
  ])
  const nativeSeries = new Map(
    collections
      .filter(({ catalogProvider }) => catalogProvider === 'musicbrainz')
      .map(({ id, catalogExternalId }) => [id, catalogExternalId]),
  )
  for (const row of matching) {
    const sources = new Map(
      options
        .filter(({ id }) => row.sourceIds.includes(id))
        .map((source) => [source.id, source]),
    )
    const sourceLinks = (links.get(row.id) ?? []).flatMap((link) => {
      if (link.provider === 'musicbrainz') {
        const externalId = nativeSeries.get(row.id)
        if (
          externalId &&
          new URL(link.url).pathname !== `/series/${externalId}`
        )
          return []
        const variants = [...sources.values()].filter(
          ({ id }) => id === 'musicbrainz' || id === 'musicbrainz-core',
        )
        if (variants.length)
          return variants.map(({ id, label }) => ({
            ...link,
            provider: id,
            providerLabel: label,
          }))
      }
      if (!sources.has(link.provider))
        sources.set(link.provider, {
          id: link.provider,
          label: link.providerLabel,
        })
      return [link]
    })
    result.set(row.id, { sources: [...sources.values()], sourceLinks })
  }
  return result
}

function seriesDetails(row: {
  seriesId: string | null
  seriesType: string | null
  seriesEntityType: string | null
}) {
  return row.seriesId && row.seriesType
    ? {
        id: row.seriesId,
        type: row.seriesType,
        entityType: row.seriesEntityType ?? undefined,
      }
    : undefined
}

async function countCollections(
  mediaType: CollectionMediaType,
  query: CollectionQuery & CollectionBrowseFilters,
) {
  const searchedSources = await searchCollectionSources(mediaType, query.q)
  const [result] = await db
    .select({ totalCount: count() })
    .from(playlist)
    .where(matchingCollections(mediaType, query, searchedSources))
  return { totalCount: result?.totalCount ?? 0 }
}

export const countFilmCollections = (query: FilmCollectionBrowseQuery) =>
  countCollections('film', query)
export const countAlbumCollections = (query: AlbumCollectionBrowseQuery) =>
  countCollections('album', query)

async function listCollectionBrowsePage(
  mediaType: CollectionMediaType,
  query: FilmCollectionBrowseQuery | AlbumCollectionBrowseQuery,
) {
  const countSort =
    query.sortBy === 'albumCount' || query.sortBy === 'filmCount'
  const offset = (query.page - 1) * query.size
  const limit = query.size + 1
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const searchedSources = await searchCollectionSources(mediaType, query.q)
  function order(
    columns: { name: SQLWrapper; createdAt: SQLWrapper; id: SQLWrapper },
    sortCount?: SQL,
  ) {
    const name = sql`lower(${columns.name})`
    const primary =
      sortCount ?? (query.sortBy === 'createdAt' ? columns.createdAt : name)
    return [
      sql`${primary} ${direction}`,
      ...(query.sortBy === 'name' ? [] : [name]),
      asc(columns.id),
    ]
  }
  const matching = db
    .select({
      ...collectionColumns,
      inLibrary: collectionMemberStatus(mediaType).as('in_library'),
    })
    .from(playlist)
    .where(matchingCollections(mediaType, query, searchedSources))
  // Name and date pages need member counts only after their offset has been applied.
  const candidates = db.$with('candidates').as(
    countSort
      ? matching
      : matching
          .orderBy(...order(playlist))
          .limit(limit)
          .offset(offset),
  )
  const members = collectionMembers(mediaType, {
    collectionId: playlistItem.playlistId,
  })
    .where(visibleMember(mediaType, query))
    .as('visible_members')
  const counts = db
    .select({
      collectionId: members.collectionId,
      memberCount: count().as('member_count'),
    })
    .from(members)
    .innerJoin(candidates, eq(candidates.id, members.collectionId))
    .groupBy(members.collectionId)
    .as('member_counts')
  const memberCount = sql<number>`coalesce(${counts.memberCount}, 0)`.mapWith(
    Number,
  )
  const ordered = db
    .with(candidates)
    .select({
      id: candidates.id,
      name: candidates.name,
      createdAt: candidates.createdAt,
      catalogProvider: candidates.catalogProvider,
      catalogExternalId: candidates.catalogExternalId,
      inLibrary: candidates.inLibrary,
      memberCount,
      seriesId: musicBrainzSeries.id,
      seriesType: musicBrainzSeries.type,
      seriesEntityType: musicBrainzSeries.entityType,
    })
    .from(candidates)
    .leftJoin(counts, eq(counts.collectionId, candidates.id))
    .leftJoin(
      musicBrainzSeries,
      mediaType === 'album' ? seriesIdentity(candidates) : sql`false`,
    )
    .orderBy(...order(candidates, countSort ? memberCount : undefined))
  const rows = await (countSort ? ordered.limit(limit).offset(offset) : ordered)
  const page = rows.slice(0, query.size)
  const sources =
    query.includeSources === 'true'
      ? await collectionSourceDetails(mediaType, page, query)
      : undefined
  return {
    page: query.page,
    size: query.size,
    hasMore: rows.length > query.size,
    items: page.map((row) => ({
      ...row,
      sourceLinks: [],
      ...sources?.get(row.id),
      series: seriesDetails(row),
      createdAt: row.createdAt.toISOString(),
    })),
  }
}

export async function listFilmCollectionBrowsePage(
  query: FilmCollectionBrowseQuery,
) {
  const page = await listCollectionBrowsePage('film', query)
  return FilmCollectionBrowsePageSchema.parse({
    ...page,
    items: page.items.map((row) => ({ ...row, filmCount: row.memberCount })),
  })
}

export async function listAlbumCollectionBrowsePage(
  query: AlbumCollectionBrowseQuery,
) {
  const page = await listCollectionBrowsePage('album', query)
  return AlbumCollectionBrowsePageSchema.parse({
    ...page,
    items: page.items.map((row) => ({ ...row, albumCount: row.memberCount })),
  })
}

async function getCollectionPage<T extends SelectedFields>(
  mediaType: CollectionMediaType,
  id: string,
  query: CollectionQuery,
  columns: T,
  sort: SQLWrapper,
  filter?: SQLWrapper,
) {
  const membership = collectionMembership(mediaType, id, query)
  const memberCountQuery = collectionMemberCount(mediaType, membership)
  const [summary] = await db
    .select({
      ...collectionColumns,
      inLibrary: collectionMemberStatus(mediaType),
      memberCount: sql<number>`(${memberCountQuery})`.mapWith(Number),
      seriesId: musicBrainzSeries.id,
      seriesType: musicBrainzSeries.type,
      seriesEntityType: musicBrainzSeries.entityType,
    })
    .from(playlist)
    .leftJoin(
      musicBrainzSeries,
      mediaType === 'album' ? seriesIdentity(playlist) : sql`false`,
    )
    .where(collectionExists(mediaType, id))
  if (!summary)
    throw new ServerError({ statusCode: 404, message: 'Collection not found' })

  const members = and(membership, filter)
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const [matching] = filter
    ? await collectionMemberCount(mediaType, members)
    : []
  const totalCount = matching?.count ?? summary.memberCount
  const rows = await collectionMembers(mediaType, columns)
    .where(members)
    .orderBy(
      sql`${sort} ${direction} nulls last`,
      memberSortColumns.title,
      asc(mediaItem.id),
    )
    .limit(query.size)
    .offset((query.page - 1) * query.size)
  const sources =
    query.includeSources === 'false'
      ? undefined
      : await collectionSourceDetails(mediaType, [summary], {
          libraryScope: 'all',
        })
  return {
    ...summary,
    sourceLinks: [],
    ...sources?.get(summary.id),
    series: seriesDetails(summary),
    createdAt: summary.createdAt.toISOString(),
    items: {
      page: query.page,
      size: query.size,
      totalCount,
      pageCount: Math.ceil(totalCount / query.size),
      items: rows,
    },
  }
}

export async function getFilmCollection(
  id: string,
  query: FilmCollectionQuery,
) {
  const watchedStates =
    query.watchedStates ?? (query.watched ? [query.watched] : [])
  const dateAdded =
    sql<Date | null>`case when ${mediaItem.inLibrary} then coalesce(${film.dateAdded}, ${mediaItem.createdAt}) end`.mapWith(
      mediaItem.createdAt,
    )
  const sortColumns = {
    ...memberSortColumns,
    runtimeMinutes: film.runtimeMinutes,
    watched: film.watched,
    dateAdded,
  }
  const filter = and(
    query.q ? ilike(mediaItem.title, containsPattern(query.q)) : undefined,
    watchedStates.length
      ? inArray(
          film.watched,
          watchedStates.map((value) => value === 'watched'),
        )
      : undefined,
  )
  const collection = await getCollectionPage(
    'film',
    id,
    query,
    {
      ...memberColumns,
      runtimeMinutes: film.runtimeMinutes,
      watched: film.watched,
      dateAdded,
    },
    sortColumns[query.sortBy],
    filter,
  )
  return FilmCollectionDetailSchema.parse({
    ...collection,
    filmCount: collection.memberCount,
    items: {
      ...collection.items,
      items: collection.items.items.map((row) => ({
        ...row,
        releaseDate: toIsoString(row.releaseDate),
        dateAdded: toIsoString(row.dateAdded),
      })),
    },
  })
}

export async function getAlbumCollection(
  id: string,
  query: AlbumCollectionQuery,
) {
  const artists = sql<
    string[]
  >`coalesce((select array_agg(name order by billing_order, name) from (${albumArtistRows()}) album_credit), '{}')`
  const dateAdded =
    sql<Date | null>`case when ${mediaItem.inLibrary} then ${albumAddedDateExpression} end`.mapWith(
      album.dateAdded,
    )
  const sortColumns = {
    ...memberSortColumns,
    artists: sql`lower(${firstAlbumArtist()})`,
    durationSec: album.durationSec,
    dateAdded,
  }
  const filter =
    query.spotifyLink === 'missing'
      ? sql`${mediaItem.id} = any(${sql.param(await missingSpotifyCollectionAlbumIds(db, id, query))}::text[])`
      : albumCollectionSearch(query)
  const collection = await getCollectionPage(
    'album',
    id,
    query,
    {
      ...memberColumns,
      artists,
      coreCredits: coreSeriesArtistCreditEvidence,
      durationSec: album.durationSec,
      dateAdded,
    },
    sortColumns[query.sortBy],
    filter,
  )
  return AlbumCollectionDetailSchema.parse({
    ...collection,
    albumCount: collection.memberCount,
    items: {
      ...collection.items,
      items: collection.items.items.map((row) => ({
        ...row,
        sourceArtistCredits: readCoreSeriesArtistCredits(row.coreCredits),
        releaseDate: toIsoString(row.releaseDate),
        dateAdded: toIsoString(row.dateAdded),
      })),
    },
  })
}

function albumCollectionSearch(query: AlbumCollectionSpotifyJobQuery) {
  if (!query.q) return
  const pattern = containsPattern(query.q)
  return or(
    ilike(mediaItem.title, pattern),
    sql`exists (select 1 from (${albumArtistRows()}) album_credit where name ilike ${pattern})`,
  )
}

function byMediaId<T extends { id: string }>(references: T[]) {
  const groups = new Map<string, T[]>()
  for (const reference of references) {
    const group = groups.get(reference.id)
    if (group) group.push(reference)
    else groups.set(reference.id, [reference])
  }
  return groups
}

async function missingSpotifyCollectionAlbumIds(
  database: CollectionDatabase,
  id: string,
  query: AlbumCollectionSpotifyJobQuery,
  selection?: QueueAlbumCollectionSpotifyJobs['selection'],
) {
  const candidates = await collectionMembers(
    'album',
    { spotifyUrl: album.spotifyUrl },
    database,
  )
    .where(
      and(
        collectionMembership('album', id, query),
        albumCollectionSearch(query),
        selection?.kind === 'explicit'
          ? sql`${mediaItem.id} = any(${sql.param(selection.ids)}::text[])`
          : selection?.excludedIds.length
            ? sql`${mediaItem.id} <> all(${sql.param(selection.excludedIds)}::text[])`
            : undefined,
      ),
    )
    .orderBy(asc(playlistItem.position), asc(mediaItem.id))
  if (!candidates.length) return []
  const ids = sql.param(candidates.map(({ id }) => id))
  const references = await database
    .select({
      id: providerReference.mediaItemId,
      provider: providerReference.provider,
      referenceType: providerReference.referenceType,
      externalId: providerReference.externalId,
      metadata: sql<Record<string, unknown>>`jsonb_build_object(
          'verified', ${providerReference.metadata}->'verified',
          'rejected', ${providerReference.metadata}->'rejected'
        )`,
    })
    .from(providerReference)
    .where(
      and(
        sql`${providerReference.mediaItemId} = any(${ids}::text[])`,
        or(
          eq(providerReference.referenceType, 'spotify'),
          and(
            eq(providerReference.provider, 'spotify'),
            inArray(
              providerReference.referenceType,
              spotifyAlbumReferenceTypes,
            ),
          ),
        ),
      ),
    )
  const overrides = await database
    .select({
      id: providerReferenceOverride.mediaItemId,
      provider: providerReferenceOverride.provider,
      referenceType: providerReferenceOverride.referenceType,
      externalId: providerReferenceOverride.externalId,
    })
    .from(providerReferenceOverride)
    .where(
      and(
        sql`${providerReferenceOverride.mediaItemId} = any(${ids}::text[])`,
        eq(providerReferenceOverride.provider, 'spotify'),
        inArray(
          providerReferenceOverride.referenceType,
          spotifyAlbumReferenceTypes,
        ),
      ),
    )
    .orderBy(
      asc(providerReferenceOverride.createdAt),
      asc(providerReferenceOverride.id),
    )
  const rejections = await readAlbumMatchRejectionsForItems(
    database,
    candidates.map(({ id }) => id),
  )
  const referencesById = byMediaId(references)
  const overridesById = byMediaId(overrides)
  return candidates.flatMap(({ id, spotifyUrl }) =>
    confirmedSpotifyAlbumId({
      spotifyUrl,
      references: referencesById.get(id) ?? [],
      overrides: overridesById.get(id) ?? [],
      rejected: rejections.get(id) ?? [],
    })
      ? []
      : [id],
  )
}

export async function queueAlbumCollectionSpotifyJobs(
  id: string,
  input: QueueAlbumCollectionSpotifyJobs,
  userId: string | null,
) {
  const { query, selection, expectedCount, confirmBroadRun, batchId } = input
  requireEnrichmentConfirmation(expectedCount, confirmBroadRun)
  const selected = new Set(
    selection.kind === 'explicit' ? selection.ids : selection.excludedIds,
  )
  const requestKey = createHash('sha256')
    .update(
      JSON.stringify([
        query,
        selection.kind,
        [...selected].sort(),
        expectedCount,
      ]),
    )
    .digest('hex')
  return queueSpotifyAlbumLookupJobs(
    { collectionId: id, batchId, expectedCount, requestKey },
    userId,
    async (tx) => {
      const [collection] = await tx
        .select({ id: playlist.id })
        .from(playlist)
        .where(collectionExists('album', id, tx))
      if (!collection)
        throw new ServerError({
          statusCode: 404,
          message: 'Collection not found',
        })
      const ids = await missingSpotifyCollectionAlbumIds(
        tx,
        id,
        query,
        selection,
      )
      if (
        ids.length !== expectedCount ||
        (selection.kind === 'explicit' && ids.length !== selected.size)
      )
        throw new ServerError({
          statusCode: 409,
          message:
            'The collection selection changed. Refresh and select the albums again.',
        })
      return ids
    },
  )
}
