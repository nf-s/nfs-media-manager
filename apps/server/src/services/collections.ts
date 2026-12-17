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
import { z } from 'zod'
import { requireSavedAlbumSeries } from './musicbrainz-series-directory'
import type { SelectedFields } from 'drizzle-orm/pg-core'
import {
  AlbumCollectionBrowsePageSchema,
  AlbumCollectionDetailSchema,
  type AlbumCollectionBrowseQuery,
  type AlbumCollectionMetadataInput,
  type QueueAlbumCollectionMetadata,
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
import { parseSeriesCollectionId } from '@repo/schemas/musicbrainz-series-directory'
import {
  FilmCollectionBrowsePageSchema,
  FilmCollectionDetailSchema,
  type FilmCollectionBrowseQuery,
  type FilmCollectionQuery,
} from '@repo/schemas/film-collections'
import type { SourceNavigationLink } from '@repo/schemas/tags'
import type { MediaProviderPlugin } from '@repo/media-plugin-sdk'
import { albumAddedDateExpression } from './album-added-dates'
import { visibleRankedCollectionMember } from './album-collection-ranks'
import {
  albumArtistRows,
  coreSeriesArtistCreditEvidence,
  firstAlbumArtist,
} from './album-artist-credits'
import { readCoreSeriesArtistCredits } from '@repo/schemas/album-artist-credits'
import { expandSourceTemplate, sourceLink } from '@/lib/source-navigation'
import { listLoadedScrapePlugins } from '@/plugins/registry'
import { catalogScopeCondition } from './catalog-scope'
import { browseAlbumCollectionSourceEligibility } from './browse-source-sql'
import { collectionDirectoryReader } from './collection-directory-query'
import { memberCollectionSource } from './collection-source-filters'
import {
  collectionPayloadEvidence,
  getCollectionSourceLinksForItems,
  matchingCollectionNames,
} from './source-navigation'
import { db } from '@/lib/db'
import {
  BrowseSelectionRowsSchema,
  browseSelectionStatement,
  type BrowseSelectionPositions,
} from '@/lib/browse-selection'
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
  providerReference,
  providerReferenceOverride,
} from '@/schemas/db'
import {
  confirmedSpotifyAlbumId,
  spotifyAlbumReferenceTypes,
} from '@/lib/album-match-identities'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { requireEnrichmentConfirmation } from './film-enrichment'
import { queueSpotifyAlbumLookupJobs } from './jobs'
import {
  planCollectionMetadata,
  submitCollectionMetadata,
} from './album-collection-metadata'
import { loadAlbums, loadFilms } from './media'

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
  return and(
    eq(playlistItem.playlistId, id),
    visibleMember(mediaType, query, sql`${id}`),
  )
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
      visibleMember(mediaType, scope, sql`${playlist.id}`),
    ),
  )
  return sql<number>`(${members})`.mapWith(Number)
}

function visibleMember(
  mediaType: CollectionMediaType,
  scope: CatalogScopeQuery,
  collectionId?: SQL,
) {
  return and(
    eq(mediaItem.mediaType, mediaType),
    mediaType === 'album'
      ? visibleRankedCollectionMember(scope, collectionId)
      : undefined,
    sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
    catalogScopeCondition(
      sql`${mediaItem.id}`,
      sql`${mediaItem.inLibrary}`,
      scope,
    ),
  )
}

// Batch the projected collection metadata. Stored response bodies still use
// the separate row and byte limits in getCollectionSourceLinksForItems.
const COLLECTION_LINK_BATCH = 2_000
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
    or(seriesPassCollection(), imports, discovered),
  )
}

/** A collection the series pass created or added items to. */
function seriesPassCollection() {
  return or(
    isNotNull(playlist.musicBrainzSeriesRunId),
    exists(
      db
        .select({ id: playlistItem.mediaItemId })
        .from(playlistItem)
        .where(
          and(
            eq(playlistItem.playlistId, playlist.id),
            isNotNull(playlistItem.musicBrainzSeriesRunId),
          ),
        ),
    ),
  )
}

function collectionSourceCondition(
  mediaType: CollectionMediaType,
  provider: string,
  collectionIds?: readonly string[],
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
    memberCollectionSource(mediaType, provider, collectionIds),
  )
}

function hasCollectionMetadata(
  detail: typeof album | typeof film,
  provider: string,
) {
  const key = `plugin.${provider}.details`
  return sql`coalesce(${mediaItem.metadata}->${key}, ${detail.metadata}->${key})->'collections' is not null`
}

async function collectionLinks(
  mediaType: CollectionMediaType,
  collections: readonly Pick<
    typeof playlist.$inferSelect,
    'id' | 'name' | 'catalogProvider' | 'catalogExternalId'
  >[],
  scope: CatalogScopeQuery,
  metadataProvider?: string,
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
  const evidence = metadataProvider
    ? { current: sql<boolean>`false`, history: sql<boolean>`false` }
    : collectionPayloadEvidence(
        mediaItem.id,
        plugins.filter((plugin) =>
          plugin.manifest.mediaTypes.includes(mediaType),
        ),
        collectionNames,
      )
  const hasMetadata = metadataProvider
    ? hasCollectionMetadata(detail, metadataProvider)
    : or(
        sql`${mediaItem.metadata} @? '$.*.collections'`,
        sql`${detail.metadata} @? '$.*.collections'`,
      )
  let after: string | undefined
  do {
    const batch = collectionMembers(mediaType, {
      collectionIds: sql<string[]>`array_agg(${playlistItem.playlistId})`.as(
        'collection_ids',
      ),
    })
      .where(
        and(
          inArray(playlistItem.playlistId, collectionIds),
          visibleMember(mediaType, scope),
          or(hasMetadata, evidence.current, evidence.history),
          after ? gt(playlistItem.mediaItemId, after) : undefined,
        ),
      )
      .groupBy(mediaItem.id)
      .orderBy(asc(mediaItem.id))
      .limit(COLLECTION_LINK_BATCH)
      .as('collection_link_members')

    const members = await db
      .select({
        id: batch.id,
        collectionIds: batch.collectionIds,
        currentSource: evidence.current,
        historicalSource: evidence.history,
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
      .from(batch)
      .innerJoin(mediaItem, eq(mediaItem.id, batch.id))
      .innerJoin(detail, eq(detail.mediaItemId, mediaItem.id))
      .orderBy(asc(batch.id))
    if (!members.length) break
    const byItem = await getCollectionSourceLinksForItems(
      members,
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

function collectionInLibrary(qualifyingMember: SQL) {
  return sql<boolean>`(${playlist.addedToLibrary} or ((${playlist.catalogProvider} is null or ${playlist.catalogProvider} = 'musicbrainz') and ${qualifyingMember}))`
}

export function collectionMemberStatus(mediaType: CollectionMediaType) {
  const qualifying = collectionMembers(mediaType, {}).where(
    and(eq(playlistItem.playlistId, playlist.id), visibleMember(mediaType, {})),
  )
  return collectionInLibrary(exists(qualifying))
}

function directoryCollectionFilters(
  mediaType: CollectionMediaType,
  query: Pick<CollectionQuery, 'q'> &
    CatalogScopeQuery &
    CollectionBrowseFilters,
  searchedSources: CollectionSource[] = [],
) {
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
                  inArray(musicBrainzSeries.type, query.seriesType),
                ),
              ),
          )
        : sql`false`
      : undefined,
  )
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
    directoryCollectionFilters(mediaType, query, searchedSources),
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

export async function collectionSourceDetails(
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
  const collectionIds = collections.map(({ id }) => id)
  const sourceIds = sql<string[]>`array_remove(array[${sql.join(
    options.map(
      ({ id }) =>
        sql`case when ${collectionSourceCondition(mediaType, id, collectionIds)} then ${id}::text end`,
    ),
    sql`, `,
  )}], null)`
  const [matching, links] = await Promise.all([
    db
      .select({ id: playlist.id, sourceIds })
      .from(playlist)
      .where(inArray(playlist.id, collectionIds)),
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

function metadataOnlyCollectionLinks(plugin: MediaProviderPlugin) {
  // A stored-response reader or relabelled series can supply links outside metadata.
  return !plugin.readStoredCollections && plugin.manifest.id !== 'musicbrainz'
}

/** Only send possible links to the verifier. Name, URL and uniqueness still
 * need the same checks as a collection opened directly. */
export function possibleLegacyAlbumCollectionSource(
  plugin: MediaProviderPlugin,
) {
  if (!metadataOnlyCollectionLinks(plugin)) return undefined
  return exists(
    collectionMembers('album', {}).where(
      and(
        eq(playlistItem.playlistId, playlist.id),
        visibleMember('album', { libraryScope: 'all' }),
        hasCollectionMetadata(album, plugin.manifest.id),
      ),
    ),
  )
}

export async function albumCollectionLinksForVerification(
  collections: Parameters<typeof collectionLinks>[1],
  plugin: MediaProviderPlugin,
) {
  const scope = { libraryScope: 'all' } satisfies CatalogScopeQuery
  if (metadataOnlyCollectionLinks(plugin))
    return collectionLinks('album', collections, scope, plugin.manifest.id)
  const details = await collectionSourceDetails('album', collections, scope)
  return new Map([...details].map(([id, { sourceLinks }]) => [id, sourceLinks]))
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

type CollectionDirectoryQuery =
  | FilmCollectionBrowseQuery
  | AlbumCollectionBrowseQuery

function unfilteredMemberships(
  query: CollectionQuery & CollectionBrowseFilters,
) {
  return (
    !query.q && !query.sources && !query.seriesType && !query.discoverySources
  )
}

/** The unfiltered directory needs the same memberships for eligibility, library
 * status and visible counts. Summarize them once, including shadow members. */
function directoryMemberships(
  mediaType: CollectionMediaType,
  query: CatalogScopeQuery,
) {
  const detail = mediaType === 'album' ? album : film
  const counts = db
    .select({
      collectionId: playlistItem.playlistId,
      displayed:
        sql<number>`count(*) filter (where ${visibleMember(mediaType, query)})`.as(
          'displayed_members',
        ),
      owned: sql<number>`count(*) filter (where ${mediaItem.inLibrary})`.as(
        'library_members',
      ),
    })
    .from(playlistItem)
    .innerJoin(mediaItem, eq(mediaItem.id, playlistItem.mediaItemId))
    .innerJoin(detail, eq(detail.mediaItemId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.mediaType, mediaType),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
    .groupBy(playlistItem.playlistId)
    .as('directory_members')
  const inLibrary = collectionInLibrary(sql`coalesce(${counts.owned}, 0) > 0`)
  const memberCount = sql<number>`coalesce(${counts.displayed}, 0)`.mapWith(
    Number,
  )
  const eligible = and(
    eq(playlist.kind, 'collection'),
    or(isNotNull(counts.collectionId), importedAlbumCollection(mediaType)),
    catalogScopeCondition(sql`${playlist.id}`, inLibrary, query, 'collection'),
  )
  return { counts, inLibrary, memberCount, eligible }
}

async function filmDirectory(query: FilmCollectionBrowseQuery) {
  const searchedSources = await searchCollectionSources('film', query.q)
  const sourceFiltered = Boolean(
    query.sources || searchedSources.length || query.discoverySources,
  )
  // Source predicates can push the planner toward several broad membership
  // scans. Use the media-item index there, and keep the ordinary join adaptive.
  const membership = sourceFiltered
    ? sql`lateral (
    select ${playlistItem.playlistId}
    from ${playlistItem}
    where ${playlistItem.mediaItemId} = ${mediaItem.id}
    offset 0
  ) film_membership`
    : sql`${playlistItem} film_membership`
  const membershipCondition = sourceFiltered
    ? sql`true`
    : sql`film_membership.media_item_id = ${mediaItem.id}`
  const collectionId = sql<string>`film_membership.playlist_id`
  const counts = db
    .select({
      collectionId: collectionId.as('collection_id'),
      owned: sql<number>`count(*) filter (where ${mediaItem.inLibrary})`.as(
        'library_members',
      ),
      displayed: sql<number>`count(*) filter (where ${catalogScopeCondition(
        sql`${mediaItem.id}`,
        sql`${mediaItem.inLibrary}`,
        query,
      )})`.as('displayed_members'),
    })
    .from(mediaItem)
    .innerJoin(film, eq(film.mediaItemId, mediaItem.id))
    .innerJoin(membership, membershipCondition)
    .where(visibleMember('film', { libraryScope: 'all' }))
    .groupBy(collectionId)
    .as('film_directory_members')
  const inLibrary = collectionInLibrary(sql`${counts.owned} > 0`)
  const eligible = and(
    directoryCollectionFilters('film', query, searchedSources),
    catalogScopeCondition(sql`${playlist.id}`, inLibrary, query, 'collection'),
  )
  const read = collectionDirectoryReader(sourceFiltered)
  return { counts, inLibrary, eligible, read }
}

export async function countFilmCollections(query: FilmCollectionBrowseQuery) {
  const { counts, eligible, read } = await filmDirectory(query)
  const [row] = await read((database) =>
    database
      .select({ totalCount: count() })
      .from(playlist)
      .innerJoin(counts, eq(counts.collectionId, playlist.id))
      .where(eligible),
  )
  return { totalCount: row?.totalCount ?? 0 }
}
type AlbumCollectionSourceFilter = Awaited<
  ReturnType<typeof browseAlbumCollectionSourceEligibility>
>

function selectedCollectionSource(filter?: AlbumCollectionSourceFilter) {
  return filter?.(
    sql`${playlist.id}`,
    sql`${playlist.catalogProvider}`,
    sql`${playlist.catalogExternalId}`,
  )
}

export async function countAlbumCollections(query: AlbumCollectionBrowseQuery) {
  const sourceFilter =
    query.eligibleOnly === 'true'
      ? await browseAlbumCollectionSourceEligibility()
      : undefined
  const fromSource = selectedCollectionSource(sourceFilter)
  const search = unfilteredMemberships(query)
    ? []
    : await searchCollectionSources('album', query.q)
  const { counts, eligible } = directoryMemberships('album', query)
  const read = albumDirectoryReader(query, search)
  const [[row], series] = await Promise.all([
    read((database) =>
      unfilteredMemberships(query)
        ? database
            .select({ totalCount: count() })
            .from(playlist)
            .leftJoin(counts, eq(counts.collectionId, playlist.id))
            .where(and(eligible, fromSource))
        : database
            .select({ totalCount: count() })
            .from(playlist)
            .where(
              and(matchingCollections('album', query, search), fromSource),
            ),
    ),
    // A series without a collection has no source to scrape.
    sourceFilter ? 0 : countSeriesOnly(query, search),
  ])
  return { totalCount: (row?.totalCount ?? 0) + series }
}

function albumDirectoryReader(
  query: AlbumCollectionBrowseQuery,
  searchedSources: CollectionSource[],
) {
  return collectionDirectoryReader(
    Boolean(query.sources || query.discoverySources || searchedSources.length),
  )
}

/** Series columns of a directory row. For an album series, also the number of
 * members the series pass holds and whether its collection has been checked. */
function albumSeriesColumns(checkedAt: SQLWrapper) {
  const albumSeries = sql`${musicBrainzSeries.entityType} in ('release', 'release_group')`
  return {
    seriesId: sql<string | null>`${musicBrainzSeries.id}`.as('series_id'),
    seriesType: sql<string | null>`${musicBrainzSeries.type}`.as('series_type'),
    seriesEntityType: sql<string | null>`${musicBrainzSeries.entityType}`.as(
      'series_entity_type',
    ),
    seriesChecked: sql<boolean>`${checkedAt} is not null`.as('series_checked'),
    seriesMemberCount: sql<number | null>`case when ${albumSeries} then
      (select count(*)::int from typed_series_member t where t.series_id = ${musicBrainzSeries.id}) end`.as(
      'series_member_count',
    ),
    seriesOnly: sql<boolean>`false`.as('series_only'),
  }
}

/** The directory address of a series that has no collection. */
const seriesOnlyId = sql`'musicbrainz-series:' || s.id`

/** Series without a collection can be listed in this query: they are outside
 * the library and their only source is MusicBrainz Core. */
function listsSeriesOnly(query: AlbumCollectionBrowseQuery) {
  return (
    ((query.libraryScope ?? 'library') !== 'library' ||
      query.discoverySourceScope === 'selection') &&
    (!query.sources || query.sources.split(',').includes('musicbrainz-core'))
  )
}

/** The series the directory lists by themselves: every series without a
 * collection, matched by name, disambiguation, alias or MBID. */
function seriesOnlyConditions(
  query: AlbumCollectionBrowseQuery,
  searchedSources: CollectionSource[],
) {
  const { q } = query
  const pattern = q ? containsPattern(q) : ''
  return sql.join(
    [
      sql`not exists (select from ${playlist} p where p.kind = 'collection'
        and p.catalog_provider = 'musicbrainz' and p.catalog_external_id = s.id)`,
      ...(q && !searchedSources.some(({ id }) => id === 'musicbrainz-core')
        ? [
            sql`(s.name ilike ${pattern} or s.disambiguation ilike ${pattern}
              or s.id = ${q.toLowerCase()}
              or exists (select from unnest(s.aliases) alias where alias ilike ${pattern}))`,
          ]
        : []),
      ...(query.seriesType
        ? [sql`s.type = any(${sql.param(query.seriesType)}::text[])`]
        : []),
      catalogScopeCondition(seriesOnlyId, sql`false`, query, 'collection'),
    ],
    sql` and `,
  )
}

/** The member count of a series listed without a collection. */
const seriesOnlyMembers = (id: SQL) =>
  sql`(select count(*)::int from typed_series_member t where t.series_id = ${id})`

/** Unsliced directory rows for the Playlists union. Keep the existing
 * membership, discovery, provider and series rules on both sides of it. */
export async function playlistCollectionRows(
  mediaType: CollectionMediaType,
  query: AlbumCollectionBrowseQuery | FilmCollectionBrowseQuery,
) {
  if (mediaType === 'film') {
    const { counts, inLibrary, eligible } = await filmDirectory({
      ...query,
      sortBy: 'name',
    })
    return sql`select ${playlist.id} id, ${playlist.name} name,
      ${playlist.createdAt} created_at, ${playlist.catalogProvider} catalog_provider,
      ${playlist.catalogExternalId} catalog_external_id, ${inLibrary} in_library,
      ${counts.displayed}::int member_count, null::text series_id,
      null::text series_type, null::text series_entity_type, false series_checked,
      null::int series_member_count, false series_only
      from ${playlist} join ${counts} on ${counts.collectionId} = ${playlist.id}
      where ${eligible}`
  }
  const albums: AlbumCollectionBrowseQuery = { ...query, sortBy: 'name' }
  const eligibility =
    albums.eligibleOnly === 'true'
      ? await browseAlbumCollectionSourceEligibility()
      : undefined
  const search = await searchCollectionSources('album', albums.q)
  const unfiltered = unfilteredMemberships(albums)
  const membership = directoryMemberships('album', albums)
  const eligible = unfiltered
    ? membership.eligible
    : matchingCollections('album', albums, search)
  const rows = db
    .select({
      ...collectionColumns,
      inLibrary: (unfiltered
        ? membership.inLibrary
        : collectionMemberStatus('album')
      ).as('in_library'),
      memberCount: (unfiltered
        ? membership.memberCount
        : collectionItemCount('album', albums)
      ).as('member_count'),
      ...albumSeriesColumns(playlist.checkedAt),
    })
    .from(playlist)
    .leftJoin(musicBrainzSeries, seriesIdentity(playlist))
    .where(and(eligible, selectedCollectionSource(eligibility)))
  const collections = unfiltered
    ? rows.leftJoin(
        membership.counts,
        eq(membership.counts.collectionId, playlist.id),
      )
    : rows
  if (eligibility || !listsSeriesOnly(albums)) return sql`${collections}`
  return sql`${collections} union all
    select ${seriesOnlyId}, s.name, null::timestamp, 'musicbrainz', s.id, false,
      ${seriesOnlyMembers(sql`s.id`)}, s.id, s.type, s.entity_type, false,
      ${seriesOnlyMembers(sql`s.id`)}, true
    from musicbrainz_series s where ${seriesOnlyConditions(albums, search)}`
}

export function playlistCollectionSource(
  mediaType: CollectionMediaType,
  provider: string,
) {
  return sql`case when c.series_only then ${provider === 'musicbrainz-core'}
    else exists (select from ${playlist} where ${playlist.id} = c.id
      and ${collectionSourceCondition(mediaType, provider)}) end`
}

async function countSeriesOnly(
  query: AlbumCollectionBrowseQuery,
  searchedSources: CollectionSource[],
) {
  if (!listsSeriesOnly(query)) return 0
  const { rows } = await db.execute(
    sql`select count(*)::int total from musicbrainz_series s
      where ${seriesOnlyConditions(query, searchedSources)}`,
  )
  return z.object({ total: z.number() }).parse(rows[0]).total
}

const directoryColumns = sql.raw(
  'id, name, created_at, catalog_provider, catalog_external_id, in_library, member_count, series_id, series_type, series_entity_type, series_checked, series_member_count, series_only',
)

/** The order of a directory that merges collections and series. */
function seriesDirectoryOrder(query: AlbumCollectionBrowseQuery) {
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const name = sql`lower(name)`
  const primary =
    query.sortBy === 'albumCount'
      ? sql`member_count`
      : query.sortBy === 'createdAt'
        ? sql`created_at`
        : name
  return sql`${primary} ${direction} nulls last${
    query.sortBy === 'name' ? sql`` : sql`, ${name}`
  }, id asc`
}

/**
 * Collections and series without a collection in one order. Each part is
 * read up to the end of the requested page, so the merged page is exact.
 * With `totals`, the collection part carries its `total_count`.
 */
function withSeriesOnly(
  query: AlbumCollectionBrowseQuery,
  collections: SQLWrapper,
  searchedSources: CollectionSource[],
  { offset, limit, totals }: { offset: number; limit: number; totals: boolean },
) {
  const order = seriesDirectoryOrder(query)
  // A count sort needs every count; other sorts count only the rows read.
  const series = sql`select * from (select ${seriesOnlyId} id, s.name,
      null::timestamptz created_at, 'musicbrainz' catalog_provider,
      s.id catalog_external_id, false in_library,
      ${query.sortBy === 'albumCount' ? seriesOnlyMembers(sql`s.id`) : sql`null::int`} member_count,
      s.id series_id, s.type series_type, s.entity_type series_entity_type,
      false series_checked, true series_only
      ${totals ? sql`, count(*) over () part_total` : sql``}
    from musicbrainz_series s
    where ${seriesOnlyConditions(query, searchedSources)}) series_rows
    order by ${order} limit ${offset + limit}`
  const merged = sql`select ${directoryColumns}${totals ? sql`, total_count part_total` : sql``}
      from (${collections}) collection_part
    union all
    select id, name, created_at, catalog_provider, catalog_external_id,
      in_library, member_count, series_id, series_type, series_entity_type,
      series_checked, member_count, series_only${totals ? sql`, part_total` : sql``}
    from (select id, name, created_at, catalog_provider, catalog_external_id,
        in_library, coalesce(member_count, ${seriesOnlyMembers(sql`series_read.series_id`)}) member_count,
        series_id, series_type, series_entity_type, series_checked, series_only
        ${totals ? sql`, part_total` : sql``}
      from (${series}) series_read) series_part`
  const total = totals
    ? sql`, (coalesce(max(part_total) filter (where not series_only) over (), 0)
        + coalesce(max(part_total) filter (where series_only) over (), 0))::int total_count`
    : sql``
  return sql`select ${directoryColumns}${total} from (${merged}) directory
    order by ${order} limit ${limit} offset ${offset}`
}

function directoryOrder(
  query: CollectionDirectoryQuery,
  columns: { name: SQLWrapper; createdAt: SQLWrapper; id: SQLWrapper },
  sortCount?: SQL,
) {
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const name = sql`lower(${columns.name})`
  const primary =
    sortCount ?? (query.sortBy === 'createdAt' ? columns.createdAt : name)
  return [
    sql`${primary} ${direction}`,
    ...(query.sortBy === 'name' ? [] : [name]),
    asc(columns.id),
  ]
}

async function albumDirectoryRows(
  query: AlbumCollectionBrowseQuery,
  eligibility?: AlbumCollectionSourceFilter,
) {
  const countSort = query.sortBy === 'albumCount'
  const offset = (query.page - 1) * query.size
  const limit = query.size + 1
  const selected = selectedCollectionSource(eligibility)
  // A series without a collection has no source to scrape.
  const series = !eligibility && listsSeriesOnly(query)
  // With series rows, collections are read from the start to the page's end.
  const read = series ? { offset: 0, limit: offset + limit } : { offset, limit }
  if (unfilteredMemberships(query)) {
    const { counts, inLibrary, memberCount, eligible } = directoryMemberships(
      'album',
      query,
    )
    const statement = db
      .select({
        ...collectionColumns,
        inLibrary: inLibrary.as('in_library'),
        memberCount: memberCount.as('member_count'),
        ...albumSeriesColumns(playlist.checkedAt),
        totalCount: sql<number>`count(*) over ()`
          .mapWith(Number)
          .as('total_count'),
      })
      .from(playlist)
      .leftJoin(counts, eq(counts.collectionId, playlist.id))
      .leftJoin(musicBrainzSeries, seriesIdentity(playlist))
      .where(and(eligible, selected))
      .orderBy(
        ...directoryOrder(query, playlist, countSort ? memberCount : undefined),
      )
      .limit(read.limit)
      .offset(read.offset)
    return readAlbumDirectoryPage(
      query,
      series
        ? withSeriesOnly(query, statement, [], { offset, limit, totals: true })
        : statement,
      offset === 0 ? 0 : undefined,
      [],
    )
  }
  const searchedSources = await searchCollectionSources('album', query.q)
  const matching = db
    .select({
      ...collectionColumns,
      checkedAt: playlist.checkedAt,
      inLibrary: collectionMemberStatus('album').as('in_library'),
    })
    .from(playlist)
    .where(and(matchingCollections('album', query, searchedSources), selected))
  // Name and date pages need member counts only after their offset has been applied.
  const candidates = db.$with('candidates').as(
    countSort
      ? matching
      : matching
          .orderBy(...directoryOrder(query, playlist))
          .limit(read.limit)
          .offset(read.offset),
  )
  const members = collectionMembers('album', {
    collectionId: playlistItem.playlistId,
  })
    .where(visibleMember('album', query))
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
      memberCount: memberCount.as('member_count'),
      ...albumSeriesColumns(candidates.checkedAt),
    })
    .from(candidates)
    .leftJoin(counts, eq(counts.collectionId, candidates.id))
    .leftJoin(musicBrainzSeries, seriesIdentity(candidates))
    .orderBy(
      ...directoryOrder(query, candidates, countSort ? memberCount : undefined),
    )
  const statement = countSort
    ? ordered.limit(read.limit).offset(read.offset)
    : ordered
  return readAlbumDirectoryPage(
    query,
    series
      ? withSeriesOnly(query, statement, searchedSources, {
          offset,
          limit,
          totals: false,
        })
      : statement,
    undefined,
    searchedSources,
  )
}

function seriesImportState(
  memberCount: number | null,
  checked: boolean,
): 'imported' | 'saved' | undefined {
  if (memberCount === null) return undefined
  return checked ? 'imported' : 'saved'
}

async function readAlbumDirectoryPage(
  query: AlbumCollectionBrowseQuery,
  statement: SQLWrapper,
  emptyTotal: number | undefined,
  searchedSources: CollectionSource[],
) {
  const { rows } = await albumDirectoryReader(
    query,
    searchedSources,
  )((database) =>
    database.execute(
      sql`select to_jsonb(directory) row from (${statement}) directory`,
    ),
  )
  const items = z
    .array(
      z.object({
        row: z.object({
          id: z.string(),
          name: z.string(),
          created_at: z.coerce.date().nullable(),
          catalog_provider: z.string().nullable(),
          catalog_external_id: z.string().nullable(),
          in_library: z.boolean(),
          member_count: z.coerce.number(),
          series_id: z.string().nullable(),
          series_type: z.string().nullable(),
          series_entity_type: z.string().nullable(),
          series_checked: z.boolean(),
          series_member_count: z.coerce.number().nullable(),
          series_only: z.boolean(),
          total_count: z.coerce.number().optional(),
        }),
      }),
    )
    .parse(rows)
    .map(({ row }) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      catalogProvider: row.catalog_provider,
      catalogExternalId: row.catalog_external_id,
      inLibrary: row.in_library,
      memberCount: row.member_count,
      seriesId: row.series_id,
      seriesType: row.series_type,
      seriesEntityType: row.series_entity_type,
      seriesOnly: row.series_only,
      seriesImportState: row.series_only
        ? undefined
        : seriesImportState(row.series_member_count, row.series_checked),
      sourceMemberCount: row.series_member_count ?? undefined,
      totalCount: row.total_count,
    }))
  return {
    rows: items,
    totalCount: items[0]?.totalCount ?? emptyTotal,
  }
}

async function filmCollectionBrowseOrder(query: FilmCollectionBrowseQuery) {
  const { counts, inLibrary, eligible, read } = await filmDirectory(query)
  const matching = db
    .select({
      ...collectionColumns,
      inLibrary: inLibrary.as('in_library'),
      filmCount: sql<number>`${counts.displayed}`
        .mapWith(Number)
        .as('film_count'),
      totalCount: sql<number>`count(*) over ()`
        .mapWith(Number)
        .as('total_count'),
    })
    .from(playlist)
    .innerJoin(counts, eq(counts.collectionId, playlist.id))
    .where(eligible)
    .as('matching_film_collections')
  const order = directoryOrder(
    query,
    matching,
    query.sortBy === 'filmCount' ? sql`${matching.filmCount}` : undefined,
  )
  return { read, matching, order }
}

export async function queryFilmCollectionSelectionRows(
  query: FilmCollectionBrowseQuery,
  selection: BrowseSelectionPositions,
) {
  const { read, matching, order } = await filmCollectionBrowseOrder(query)
  const ranked = db
    .select({
      id: matching.id,
      rank: sql`row_number() over (order by ${sql.join(order, sql`, `)})`.as(
        'rank',
      ),
    })
    .from(matching)
  const { rows } = await read((database) =>
    database.execute(browseSelectionStatement(ranked, selection)),
  )
  return BrowseSelectionRowsSchema.parse(rows)
}

export async function listFilmCollectionBrowsePage(
  query: FilmCollectionBrowseQuery,
) {
  const { read, matching, order } = await filmCollectionBrowseOrder(query)
  const offset = (query.page - 1) * query.size
  const rows = await read((database) =>
    database
      .select()
      .from(matching)
      .orderBy(...order)
      .limit(query.size + 1)
      .offset(offset),
  )
  const totalCount = rows[0]?.totalCount ?? (offset === 0 ? 0 : undefined)
  const page = rows.slice(0, query.size)
  const sources =
    query.includeSources === 'true'
      ? await collectionSourceDetails('film', page, query)
      : undefined
  return FilmCollectionBrowsePageSchema.parse({
    page: query.page,
    size: query.size,
    hasMore: rows.length > query.size,
    ...(totalCount === undefined ? {} : { totalCount }),
    items: page.map(({ totalCount: _, ...row }) => ({
      ...row,
      sourceLinks: [],
      ...sources?.get(row.id),
      createdAt: row.createdAt.toISOString(),
    })),
  })
}

function albumCollectionOrder(
  query: AlbumCollectionBrowseQuery,
  search: CollectionSource[],
  eligibility?: AlbumCollectionSourceFilter,
) {
  const source = selectedCollectionSource(eligibility)
  const fromSource = source ? sql`and ${source}` : sql``
  const countSort = query.sortBy === 'albumCount'
  let collections: SQL
  if (unfilteredMemberships(query)) {
    const { counts, memberCount, eligible } = directoryMemberships(
      'album',
      query,
    )
    const order = directoryOrder(
      query,
      playlist,
      countSort ? memberCount : undefined,
    )
    collections = sql`select ${playlist.id} as id, ${playlist.name} as name,
      ${playlist.createdAt} as created_at, ${memberCount} as member_count,
      row_number() over (order by ${sql.join(order, sql`, `)}) as rank
      from ${playlist} left join ${counts} on ${counts.collectionId} = ${playlist.id}
      where ${eligible} ${fromSource}`
  } else {
    const members = countSort
      ? sql`(select count(*) from ${playlistItem}
      join ${mediaItem} on ${mediaItem.id} = ${playlistItem.mediaItemId}
      join ${album} on ${album.mediaItemId} = ${mediaItem.id}
      where ${playlistItem.playlistId} = ${playlist.id} and ${visibleMember('album', query)})`
      : undefined
    const order = directoryOrder(query, playlist, members)
    collections = sql`select ${playlist.id} as id, ${playlist.name} as name,
      ${playlist.createdAt} as created_at, ${members ?? sql`null::int`} as member_count,
      row_number() over (order by ${sql.join(order, sql`, `)}) as rank
      from ${playlist} where ${matchingCollections('album', query, search)} ${fromSource}`
  }
  if (eligibility || !listsSeriesOnly(query)) return collections
  // The same order as `withSeriesOnly`, over every row.
  return sql`select id, row_number() over (order by ${seriesDirectoryOrder(query)}) as rank
    from (select id, name, created_at, member_count from (${collections}) collection_part
      union all
      select ${seriesOnlyId} id, s.name, null::timestamptz created_at,
        ${countSort ? seriesOnlyMembers(sql`s.id`) : sql`null::int`} member_count
      from musicbrainz_series s where ${seriesOnlyConditions(query, search)}) directory`
}

export async function queryAlbumCollectionSelectionRows(
  query: AlbumCollectionBrowseQuery,
  selection: BrowseSelectionPositions,
) {
  const eligibility =
    query.eligibleOnly === 'true'
      ? await browseAlbumCollectionSourceEligibility()
      : undefined
  const search = unfilteredMemberships(query)
    ? []
    : await searchCollectionSources('album', query.q)
  const { rows } = await albumDirectoryReader(
    query,
    search,
  )((database) =>
    database.execute(
      browseSelectionStatement(
        albumCollectionOrder(query, search, eligibility),
        selection,
      ),
    ),
  )
  return BrowseSelectionRowsSchema.parse(rows)
}

/** A series listed without a collection comes from MusicBrainz Core alone. */
function seriesOnlySources(query: AlbumCollectionBrowseQuery) {
  return query.includeSources === 'true'
    ? {
        sources: collectionSourcesByMedia.album.filter(
          ({ id }) => id === 'musicbrainz-core',
        ),
      }
    : undefined
}

export async function listAlbumCollectionBrowsePage(
  query: AlbumCollectionBrowseQuery,
) {
  const eligibility =
    query.eligibleOnly === 'true'
      ? await browseAlbumCollectionSourceEligibility()
      : undefined
  const omitMembership =
    query.libraryScope === 'all' &&
    !query.discoverySources &&
    query.includeLibraryMembership === 'false'
  const directory = await albumDirectoryRows(query, eligibility)
  const page = directory.rows.slice(0, query.size)
  const sources =
    query.includeSources === 'true' && page.some((row) => !row.seriesOnly)
      ? await collectionSourceDetails('album', page, query)
      : undefined
  return AlbumCollectionBrowsePageSchema.parse({
    page: query.page,
    size: query.size,
    hasMore: directory.rows.length > query.size,
    ...(directory.totalCount === undefined
      ? {}
      : { totalCount: directory.totalCount }),
    items: page.map((row) => ({
      ...row,
      inLibrary: omitMembership ? undefined : row.inLibrary,
      albumCount: row.memberCount,
      sourceLinks: [],
      ...(row.seriesOnly ? seriesOnlySources(query) : sources?.get(row.id)),
      series: seriesDetails(row),
      createdAt: row.createdAt?.toISOString() ?? null,
    })),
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
  const browseItems = byId(
    await loadFilms(collection.items.items.map((row) => row.id)),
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
        browseItem: browseItems.get(row.id) ?? null,
      })),
    },
  })
}

function albumMemberColumns() {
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
    sourceNumber: memberSortColumns.position,
    durationSec: album.durationSec,
    dateAdded,
  }
  return { artists, dateAdded, sortColumns }
}

async function albumMemberFilter(
  database: CollectionDatabase,
  id: string,
  query: AlbumCollectionMetadataInput['query'],
) {
  return query.spotifyLink === 'missing'
    ? sql`${mediaItem.id} = any(${sql.param(await missingSpotifyCollectionAlbumIds(database, id, query))}::text[])`
    : albumCollectionSearch(query)
}

async function collectionMetadataPlan(
  database: CollectionDatabase,
  id: string,
  input: AlbumCollectionMetadataInput,
) {
  const [collection] = await database
    .select({ id: playlist.id })
    .from(playlist)
    .where(collectionExists('album', id, database))
  if (!collection)
    throw new ServerError({ statusCode: 404, message: 'Collection not found' })
  const { query, selection } = input
  const { artists, sortColumns } = albumMemberColumns()
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const rows = await collectionMembers(
    'album',
    {
      position: playlistItem.position,
      title: mediaItem.title,
      artists,
      inLibrary: mediaItem.inLibrary,
      spotifyUrl: album.spotifyUrl,
    },
    database,
  )
    .where(
      and(
        collectionMembership('album', id, query),
        await albumMemberFilter(database, id, query),
        selection.kind === 'explicit'
          ? sql`${mediaItem.id} = any(${sql.param(selection.ids)}::text[])`
          : selection.excludedIds.length
            ? sql`${mediaItem.id} <> all(${sql.param(selection.excludedIds)}::text[])`
            : undefined,
      ),
    )
    .orderBy(
      sql`${sortColumns[query.sortBy]} ${direction} nulls last`,
      memberSortColumns.title,
      asc(mediaItem.id),
    )
  return planCollectionMetadata(database, id, input, rows)
}

export async function previewAlbumCollectionMetadata(
  id: string,
  input: AlbumCollectionMetadataInput,
) {
  return (await collectionMetadataPlan(db, id, input)).preview
}

export async function queueAlbumCollectionMetadata(
  id: string,
  input: QueueAlbumCollectionMetadata,
  userId: string | null,
) {
  return submitCollectionMetadata(id, input, userId, (tx) =>
    collectionMetadataPlan(tx, id, input),
  )
}

export async function getAlbumCollection(
  id: string,
  query: AlbumCollectionQuery,
) {
  if (parseSeriesCollectionId(id))
    return getAlbumCollection(
      (await requireSavedAlbumSeries(id)).collectionId,
      query,
    )
  const { artists, dateAdded, sortColumns } = albumMemberColumns()
  const metadata = query.metadataStatus
    ? byId(
        (
          await previewAlbumCollectionMetadata(id, {
            query,
            selection: { kind: 'matching', excludedIds: [] },
            providers: [],
            limit: 'all',
          })
        ).items,
      )
    : undefined
  const filter = metadata
    ? sql`${mediaItem.id} = any(${sql.param([...metadata.keys()])}::text[])`
    : await albumMemberFilter(db, id, query)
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
  const browseItems = byId(
    await loadAlbums(
      collection.items.items.map((row) => row.id),
      undefined,
    ),
  )
  return AlbumCollectionDetailSchema.parse({
    ...collection,
    albumCount: collection.memberCount,
    items: {
      ...collection.items,
      items: collection.items.items.map((row) => ({
        ...row,
        issueProviders:
          query.metadataStatus === 'review' || query.metadataStatus === 'failed'
            ? metadata?.get(row.id)?.[query.metadataStatus]
            : undefined,
        sourceArtistCredits: readCoreSeriesArtistCredits(row.coreCredits),
        releaseDate: toIsoString(row.releaseDate),
        dateAdded: toIsoString(row.dateAdded),
        browseItem: browseItems.get(row.id) ?? null,
      })),
    },
  })
}

/** A page's Browse items by ID, read in one call for the page (BROWSE-03d). */
function byId<T extends { id: string }>(items: T[]) {
  return new Map(items.map((item) => [item.id, item]))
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
