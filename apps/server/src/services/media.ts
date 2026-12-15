import {
  listBrowseFacets,
  queryBrowseIds,
  queryBrowsePageIds,
  type BrowseQueryOptions,
} from './browse'
import type { ArchivableBrowseFacetQuery } from '@repo/schemas/browse'
import type { RatingsBrowsePageRow } from './ratings-explorer'
import { getCollectionSourceLinks } from './source-navigation'
import { lockFilmReferenceWrites } from './film-reference-state'
import { withStoredTrailerLinks } from './stored-trailers'
import { getAlbumProviderDetails } from './album-provider-details'
import {
  readAlbumMatchRejections,
  readAlbumMatchRejectionsForItems,
} from './album-match-rejections'
import { listAlbumRelationshipSources } from './entity-relationships'
import { albumAddedDates } from './album-added-dates'
import { readAlbumRecord, readEditionCounts } from './album-editions'
import { albumTrackPlaylistNames } from './album-playlists'
import { loadTracks } from './tracks'
import { loadArtistTags } from './music-tags'
import { listObservedEditionTracks } from './music-provider-observations'
import { observeCatalogOccurrence } from './catalog-discoveries'
import {
  matchChoiceDecision,
  mediaItemSubject,
  recordMatchDecision,
  type MatchDecisionInput,
} from './match-decisions'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  coreSeriesCreditsMetadataKey,
  readCoreSeriesArtistCredits,
} from '@repo/schemas/album-artist-credits'
import {
  type AlbumDetail,
  type AlbumListItem,
  type AlbumPatchInput,
  type AlbumQuery,
  type FilmDetail,
  type FilmListItem,
  type FilmPatchInput,
  type FilmQuery,
} from '@repo/schemas/media'
import { nanoid } from 'nanoid'
import { db } from '@/lib/db'
import {
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  isSpotifyAlbumReference,
  discogsAlbumReferenceTypes,
  isDiscogsAlbumReference,
  legacySpotifyAlbumReference,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { spotifyAlbumId } from '@/lib/spotify-api'
import { AlbumMetacriticUrlSchema } from '@repo/schemas/provider-identification'
import { ServerError } from '@/lib/error'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { measureRequestPhase } from '@/lib/request-log'
import { withRymRatingSourceLink } from '@/lib/rym-rating-links'
import {
  createStableId,
  parseOptionalDate,
  slugifyParts,
  toIsoString,
} from '@/lib/media-utils'
import {
  album,
  film,
  mediaItem,
  mediaOverride,
  providerReference,
  providerReferenceOverride,
  scrapeJob,
  tagOccurrence,
} from '@/schemas/db'

type CommonCredit = {
  artist: { id: string; name: string }
  role: string
  billingOrder: number
}

type CommonTag = {
  tagId: string
  tag: { name: string; kind: string; hidden: boolean }
}

type CommonLink = {
  provider: string
  label: string
  url: string
}

type CommonReference = {
  provider: string
  referenceType: string
  externalId: string
  isPrimary: boolean
  metadata: Record<string, JsonValue> | null
}

type CommonPlaylistItem = {
  position: number
  playlist: { id: string; name: string; kind: 'playlist' | 'collection' }
}

type CommonRecord<TMediaType extends 'album' | 'film'> = {
  id: string
  mediaType: TMediaType
  slug: string
  title: string
  originalTitle: string | null
  summary: string | null
  artworkUrl: string | null
  releaseDate: Date | null
  sourceLabel: string | null
  inLibrary?: boolean
  metadata: Record<string, JsonValue> | null
  createdAt: Date
  updatedAt: Date
  credits: CommonCredit[]
  tags: CommonTag[]
  links: CommonLink[]
  providerReferences: CommonReference[]
  playlistItems: CommonPlaylistItem[]
}

const commonMediaRelations = {
  credits: {
    columns: { role: true, billingOrder: true },
    with: { artist: { columns: { id: true, name: true } } },
  },
  tags: {
    columns: { tagId: true },
    with: { tag: { columns: { name: true, kind: true, hidden: true } } },
  },
  links: { columns: { provider: true, label: true, url: true } },
  providerReferences: {
    columns: {
      provider: true,
      referenceType: true,
      externalId: true,
      isPrimary: true,
      metadata: true,
    },
  },
  playlistItems: {
    columns: { position: true },
    with: { playlist: { columns: { id: true, name: true, kind: true } } },
  },
} satisfies NonNullable<
  Parameters<typeof db.query.mediaItem.findMany>[0]
>['with']

type CommonPayload<TMediaType extends 'album' | 'film'> = {
  inLibrary?: boolean
  id: string
  mediaType: TMediaType
  slug: string
  title: string
  originalTitle: string | null
  summary: string | null
  artworkUrl: string | null
  releaseDate: string | null
  sourceLabel: string | null
  metadata: Record<string, JsonValue> | null
  tags: AlbumListItem['tags']
  credits: AlbumListItem['credits']
  links: AlbumListItem['links']
  providerReferences: AlbumListItem['providerReferences']
  playlists: AlbumListItem['playlists']
  createdAt: string
  updatedAt: string
}

function mapCredits(credits: CommonCredit[]): AlbumListItem['credits'] {
  return credits
    .map((credit) => ({
      id: credit.artist.id,
      name: credit.artist.name,
      role: credit.role,
      billingOrder: credit.billingOrder,
    }))
    .sort(
      (left, right) =>
        left.billingOrder - right.billingOrder ||
        left.name.localeCompare(right.name),
    )
}

// A year or decade, such as "2026" or "90s", says nothing about the music.
const YEAR_TAG = /^(?:\d{4}|\d{2})s?$/

/**
 * Preferred tags come first, then other tags, then years. Preferred are an
 * album's Rate Your Music tags and a film's genres.
 */
function mapTags(
  items: CommonTag[],
  preferredTagIds?: Set<string>,
): AlbumListItem['tags'] {
  const rank = (item: CommonTag) =>
    preferredTagIds?.has(item.tagId)
      ? 0
      : YEAR_TAG.test(item.tag.name.trim())
        ? 2
        : 1
  return items
    .filter((item) => !item.tag.hidden)
    .sort(
      (left, right) =>
        rank(left) - rank(right) || left.tag.name.localeCompare(right.tag.name),
    )
    .map((item) => ({
      id: item.tagId,
      name: item.tag.name,
      kind: item.tag.kind,
    }))
}

/** The tags of each item that have an occurrence matching the condition, by item ID. */
async function occurrenceTagIds(mediaItemIds: string[], condition: SQL) {
  const rows = await db
    .select({
      mediaItemId: tagOccurrence.mediaItemId,
      tagId: tagOccurrence.tagId,
    })
    .from(tagOccurrence)
    .where(and(inArray(tagOccurrence.mediaItemId, mediaItemIds), condition))
  const byItem = new Map<string, Set<string>>()
  for (const row of rows) {
    const tags = byItem.get(row.mediaItemId) ?? new Set<string>()
    tags.add(row.tagId)
    byItem.set(row.mediaItemId, tags)
  }
  return byItem
}

/** The Rate Your Music tags of each album, by album ID. */
const rymTagIds = (albumIds: string[]) =>
  occurrenceTagIds(albumIds, eq(tagOccurrence.source, 'rym'))

/**
 * A film's preferred tag IDs. A keyword with a merged genre occurrence counts,
 * as does a genre stored before occurrences were recorded.
 */
function filmGenreTagIds(items: CommonTag[], occurrenceIds: Iterable<string>) {
  const ids = new Set(occurrenceIds)
  for (const item of items) if (item.tag.kind === 'genre') ids.add(item.tagId)
  return ids
}

function filmGenreOccurrences(id: SQL) {
  return db
    .select({
      ids: sql`coalesce(array_agg(distinct ${tagOccurrence.tagId}), '{}'::text[])`,
    })
    .from(tagOccurrence)
    .where(
      and(eq(tagOccurrence.mediaItemId, id), eq(tagOccurrence.kind, 'genre')),
    )
}

function mapLinks(items: CommonLink[]): AlbumListItem['links'] {
  return items
    .map((item) => ({
      provider: item.provider,
      label: item.label,
      url: item.url,
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider))
}

function mapReferences(
  items: CommonReference[],
): AlbumListItem['providerReferences'] {
  return items
    .map((item) => ({
      provider: item.provider,
      referenceType: item.referenceType,
      externalId: item.externalId,
      isPrimary: item.isPrimary,
      metadata: item.metadata ?? null,
    }))
    .sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        left.referenceType.localeCompare(right.referenceType),
    )
}

function mapPlaylists(items: CommonPlaylistItem[]): AlbumListItem['playlists'] {
  return items
    .map((item) => ({
      id: item.playlist.id,
      name: item.playlist.name,
      kind: item.playlist.kind,
      position: item.position,
    }))
    .sort(
      (left, right) =>
        left.position - right.position || left.name.localeCompare(right.name),
    )
}

/** Adds the playlists an album is in only through its library tracks. */
function withTrackPlaylists(
  playlists: AlbumListItem['playlists'],
  names: string[] = [],
): AlbumListItem['playlists'] {
  const listed = new Set(
    playlists
      .filter((item) => item.kind === 'playlist')
      .map((item) => item.name),
  )
  return [
    ...playlists,
    ...names
      .filter((name) => !listed.has(name))
      .map((name): AlbumListItem['playlists'][number] => ({
        name,
        kind: 'playlist',
        position: 0,
      })),
  ]
}

function buildCommonPayload<TMediaType extends 'album' | 'film'>(
  record: CommonRecord<TMediaType>,
  preferredTagIds?: Set<string>,
): CommonPayload<TMediaType> {
  return {
    id: record.id,
    mediaType: record.mediaType,
    slug: record.slug,
    title: record.title,
    originalTitle: record.originalTitle,
    summary: record.summary,
    artworkUrl: record.artworkUrl,
    releaseDate: toIsoString(record.releaseDate),
    sourceLabel: record.sourceLabel,
    inLibrary: record.inLibrary,
    metadata: record.metadata ?? null,
    tags: mapTags(record.tags, preferredTagIds),
    credits: mapCredits(record.credits),
    links: withRymRatingSourceLink(mapLinks(record.links), record.metadata),
    providerReferences: mapReferences(record.providerReferences),
    playlists: mapPlaylists(record.playlistItems),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

function withAlbumMetacriticMatch(
  item: CommonPayload<'album'>,
  rejections: readonly RejectedAlbumIdentity[],
): CommonPayload<'album'> {
  if (
    !rejections.some(
      ({ provider, referenceType }) =>
        provider === 'google-custom-search' &&
        referenceType === 'metacritic-url',
    )
  )
    return item
  const isRejected = createAlbumMatchRejectionPredicate(
    'metacritic',
    rejections,
  )
  const browse = item.metadata?.browse
  return {
    ...item,
    links: item.links.filter(({ provider, url }) => {
      if (!/^https?:\/\/(?:www[.])?metacritic[.]com\//i.test(url)) return true
      return (
        provider === 'metacritic' &&
        AlbumMetacriticUrlSchema.safeParse(url).success &&
        !isRejected({ referenceType: 'metacritic-url', externalId: url })
      )
    }),
    metadata: {
      ...item.metadata,
      browse: {
        ...(isJsonRecord(browse) ? browse : {}),
        ratingMetacriticValue: null,
        ratingMetacriticVotes: null,
      },
    },
  }
}

function reorderRecords<TRecord extends { id: string }>(
  records: TRecord[],
  ids: string[],
): TRecord[] {
  const order = new Map(ids.map((id, index) => [id, index]))

  return [...records].sort((left, right) => {
    const leftIndex = order.get(left.id) ?? 0
    const rightIndex = order.get(right.id) ?? 0
    return leftIndex - rightIndex
  })
}

export const listAlbumFilterOptions = ({
  includeArchived,
  ...query
}: ArchivableBrowseFacetQuery) =>
  listBrowseFacets('album', query, {
    includeArchived: includeArchived === 'true',
  })
export const listFilmFilterOptions = ({
  includeArchived,
  ...query
}: ArchivableBrowseFacetQuery) =>
  listBrowseFacets('film', query, {
    includeArchived: includeArchived === 'true',
  })

export async function listAlbums(
  query: AlbumQuery,
  options: BrowseQueryOptions = {},
): Promise<{ items: AlbumListItem[]; totalCount: number; pageCount: number }> {
  const { ids, totalCount, pageCount, listeningScrobbles, ratings } =
    await queryBrowseIds('album', query, options)
  return {
    items: await loadAlbums(ids, listeningScrobbles, ratings),
    totalCount,
    pageCount,
  }
}

export async function listAlbumBrowsePage(query: AlbumQuery) {
  const { ids, listeningScrobbles, hasMore, ratings } =
    await measureRequestPhase('ids', () => queryBrowsePageIds('album', query))
  return {
    items: await measureRequestPhase('hydrate', () =>
      loadAlbums(ids, listeningScrobbles, ratings),
    ),
    page: query.page,
    size: query.size,
    hasMore,
  }
}

export async function loadAlbums(
  ids: string[],
  listeningScrobbles: ReadonlyMap<string, number> | undefined,
  ratings?: ReadonlyMap<string, RatingsBrowsePageRow>,
) {
  if (!ids.length) return []

  const records = await db.query.mediaItem.findMany({
    where: (table, operators) => operators.inArray(table.id, ids),
    with: {
      album: true,
      ...commonMediaRelations,
    },
  })

  const [
    preferredTags,
    artistTags,
    addedDates,
    trackPlaylists,
    rejections,
    editionCounts,
  ] = await Promise.all([
    rymTagIds(ids),
    loadArtistTags(ids),
    albumAddedDates(ids),
    albumTrackPlaylistNames(ids),
    readAlbumMatchRejectionsForItems(db, ids),
    readEditionCounts(ids),
  ])
  const items = reorderRecords(records, ids).flatMap((record) => {
    if (!record.album) {
      return []
    }

    const common = withAlbumMetacriticMatch(
      buildCommonPayload(
        {
          ...record,
          mediaType: 'album',
          metadata: { ...record.album.metadata, ...record.metadata },
        },
        preferredTags.get(record.id),
      ),
      rejections.get(record.id) ?? [],
    )
    const rating = ratings?.get(record.id)
    const artistTagNames = artistTags.get(record.id) ?? []
    const item: AlbumListItem = {
      ...common,
      sourceArtistCredits: readCoreSeriesArtistCredits(
        record.metadata?.[coreSeriesCreditsMetadataKey],
      ),
      artistTags: artistTagNames,
      playlists: withTrackPlaylists(
        common.playlists,
        trackPlaylists.get(record.id),
      ),
      mediaType: 'album',
      ...(rating && {
        ratings: {
          ...rating,
          artworkUrl: common.artworkUrl,
          credits: common.credits.filter(({ role }) => role === 'artist'),
          tags: common.tags.map(({ name }) => name),
          artistTags: artistTagNames,
          watched: null,
          album: {
            trackCount: record.album.trackCount,
            spotifyUrl: record.album.spotifyUrl ?? null,
            links: common.links
              .filter(({ url }) =>
                url.toLowerCase().includes('open.spotify.com'),
              )
              .map(({ url }) => ({ url })),
            providerReferences: common.providerReferences
              .filter(({ referenceType }) => referenceType === 'spotify')
              .map(({ referenceType, externalId }) => ({
                referenceType,
                externalId,
              })),
          },
        },
      }),
      ...(listeningScrobbles
        ? { listeningScrobbles: listeningScrobbles.get(record.id) ?? 0 }
        : {}),
      dateAdded: record.inLibrary
        ? (addedDates.get(record.id)?.dateAdded ??
          toIsoString(record.album.dateAdded))
        : null,
      dateAddedSource: addedDates.get(record.id)?.dateAddedSource,
      durationSec: record.album.durationSec ?? null,
      spotifyUrl: record.album.spotifyUrl ?? null,
      trackCount: record.album.trackCount,
      editionOfId: record.album.editionOfId,
      editionCount: editionCounts.get(record.id) ?? 0,
    }

    return [item]
  })

  return items
}

export async function listFilms(
  query: FilmQuery,
  options: BrowseQueryOptions = {},
): Promise<{ items: FilmListItem[]; totalCount: number; pageCount: number }> {
  const { ids, totalCount, pageCount, ratings } = await queryBrowseIds(
    'film',
    query,
    options,
  )
  return { items: await loadFilms(ids, ratings), totalCount, pageCount }
}

export async function listFilmBrowsePage(query: FilmQuery) {
  const { ids, hasMore, ratings } = await measureRequestPhase('ids', () =>
    queryBrowsePageIds('film', query),
  )
  return {
    items: await measureRequestPhase('hydrate', () => loadFilms(ids, ratings)),
    page: query.page,
    size: query.size,
    hasMore,
  }
}

export async function loadFilms(
  ids: string[],
  ratings?: ReadonlyMap<string, RatingsBrowsePageRow>,
) {
  if (!ids.length) return []

  const records = await db.query.mediaItem.findMany({
    where: (table, operators) => operators.inArray(table.id, ids),
    extras: (table) => ({
      genreOccurrenceIds: sql<
        string[]
      >`${filmGenreOccurrences(sql`${table.id}`)}`.as('genre_occurrence_ids'),
    }),
    with: {
      film: true,
      ...commonMediaRelations,
    },
  })

  const items = reorderRecords(records, ids).flatMap((record) => {
    if (!record.film) {
      return []
    }

    const rating = ratings?.get(record.id)
    const common = buildCommonPayload(
      {
        ...record,
        mediaType: 'film',
        metadata: { ...record.film.metadata, ...record.metadata },
      },
      filmGenreTagIds(record.tags, record.genreOccurrenceIds),
    )
    const item: FilmListItem = {
      ...common,
      mediaType: 'film',
      ...(rating && {
        ratings: {
          ...rating,
          artworkUrl: common.artworkUrl,
          credits: common.credits.filter(({ role }) => role === 'director'),
          tags: common.tags.map(({ name }) => name),
          watched: record.film.watched,
          album: null,
          artistTags: [],
        },
      }),
      dateAdded: record.inLibrary
        ? (record.film.dateAdded ?? record.createdAt).toISOString()
        : undefined,
      dateAddedSource:
        record.film.dateAddedSource ?? 'Library import (original date unknown)',
      runtimeMinutes: record.film.runtimeMinutes ?? null,
      watched: record.film.watched,
      sourceKind: record.film.sourceKind ?? null,
      budget: record.film.budget ?? null,
      boxOffice: record.film.boxOffice ?? null,
    }

    return [item]
  })

  return items
}

export async function getAlbumDetail(id: string): Promise<AlbumDetail | null> {
  const record = await db.query.mediaItem.findFirst({
    where: (table, operators) =>
      operators.and(
        operators.eq(table.id, id),
        operators.eq(table.mediaType, 'album'),
      ),
    with: {
      album: {
        with: {
          tracks: { columns: { trackMediaItemId: true, position: true } },
        },
      },
      ...commonMediaRelations,
      referenceOverrides: {
        columns: { provider: true, referenceType: true, externalId: true },
        where: (table, operators) =>
          operators.inArray(table.provider, ['spotify', 'tidal']),
        orderBy: (table, operators) => [
          operators.asc(table.createdAt),
          operators.asc(table.id),
        ],
      },
    },
  })

  if (!record?.album) {
    return null
  }

  const metadata = { ...record.album.metadata, ...record.metadata }
  // Keep the independent reads in small batches. Relationship resolution
  // also starts its own reads, so run it separately from these batches.
  const [addedDates, preferredTags, rejections, trackPositions] =
    await Promise.all([
      albumAddedDates([id]),
      rymTagIds([id]),
      readAlbumMatchRejections(db, id),
      record.album.tracks.length
        ? record.album.tracks
        : listObservedEditionTracks(db, id),
    ])
  const [trackRows, artistTags, providerDetails] = await Promise.all([
    loadTracks(trackPositions.map((entry) => entry.trackMediaItemId)),
    loadArtistTags([id]),
    getAlbumProviderDetails(id, (link) => {
      const reject = createAlbumMatchRejectionPredicate(
        link.service,
        rejections,
      )
      if (
        reject({ referenceType: 'url', externalId: link.url }) ||
        reject({ referenceType: 'album', externalId: link.externalId })
      )
        return false
      const current = (ref: { provider: string; referenceType: string }) =>
        link.service === 'spotify'
          ? isSpotifyAlbumReference(ref)
          : ref.provider === 'tidal' && ref.referenceType === 'album'
      const { active } = effectiveReferenceOverrides(
        record.referenceOverrides.filter(current),
        reject,
      )
      const serviceId = (value: string) =>
        link.service === 'spotify' ? spotifyAlbumId(value) : value
      if (active.length)
        return active.every(
          (ref) => serviceId(ref.externalId) === link.externalId,
        )
      if (
        link.service === 'spotify' &&
        record.album?.spotifyUrl &&
        spotifyAlbumId(record.album.spotifyUrl) !== link.externalId
      )
        return false
      return record.providerReferences
        .filter(current)
        .every(
          (ref) =>
            isAcceptedAlbumReference(ref) &&
            serviceId(ref.externalId) === link.externalId,
        )
    }),
  ])
  const [collectionSources, trackPlaylists, metadataJob] = await Promise.all([
    getCollectionSourceLinks(id, metadata, 'album'),
    albumTrackPlaylistNames([id]),
    record.inLibrary
      ? db.query.scrapeJob.findFirst({
          columns: { id: true },
          where: sql`${scrapeJob.options}->>'task' = 'album-admission-metadata' and ${scrapeJob.options}->>'albumId' = ${id}`,
          orderBy: (table, { desc }) => [desc(table.createdAt), desc(table.id)],
        })
      : undefined,
  ])
  const relationshipSources = await listAlbumRelationshipSources(id)
  const albumRecord = await readAlbumRecord(id, record.album.editionOfId)
  const addedDate = addedDates.get(id)
  const common = withAlbumMetacriticMatch(
    buildCommonPayload(
      {
        ...record,
        mediaType: 'album',
        metadata,
      },
      preferredTags.get(id),
    ),
    rejections,
  )
  const tracks = new Map(trackRows.map((item) => [item.id, item]))
  const spotifyHint = legacySpotifyAlbumReference({
    spotifyUrl: record.album.spotifyUrl,
    references: record.providerReferences,
    overrides: record.referenceOverrides,
    rejected: rejections,
  })
  const albumDetail: AlbumDetail = {
    metadataJobId: metadataJob?.id,
    artistTags: artistTags.get(id) ?? [],
    sourceArtistCredits: readCoreSeriesArtistCredits(
      record.metadata?.[coreSeriesCreditsMetadataKey],
    ),
    providerDetails,
    relationshipSources,
    collectionSources,
    ...common,
    ...(spotifyHint && {
      providerReferences: [...common.providerReferences, spotifyHint],
    }),
    playlists: withTrackPlaylists(common.playlists, trackPlaylists.get(id)),
    mediaType: 'album',
    dateAdded: record.inLibrary
      ? (addedDate?.dateAdded ?? toIsoString(record.album.dateAdded))
      : null,
    dateAddedSource: addedDate?.dateAddedSource,
    storedDateAdded: toIsoString(record.album.dateAdded),
    durationSec: record.album.durationSec ?? null,
    spotifyUrl: record.album.spotifyUrl ?? null,
    trackCount: record.album.trackCount,
    editionOfId: record.album.editionOfId,
    editionCount: albumRecord.editions.length,
    editions: albumRecord.editions,
    editionOf: albumRecord.editionOf,
    tracks: trackPositions
      .flatMap((entry) => {
        const track = tracks.get(entry.trackMediaItemId)
        return track ? [{ position: entry.position, track }] : []
      })
      .sort((left, right) => left.position - right.position),
  }

  return albumDetail
}

export async function getFilmDetail(id: string): Promise<FilmDetail | null> {
  const record = await db.query.mediaItem.findFirst({
    where: (table, operators) =>
      operators.and(
        operators.eq(table.id, id),
        operators.eq(table.mediaType, 'film'),
      ),
    with: {
      film: true,
      ...commonMediaRelations,
    },
  })

  if (!record?.film) {
    return null
  }

  const genreOccurrences = await occurrenceTagIds(
    [id],
    eq(tagOccurrence.kind, 'genre'),
  )
  const filmDetail: FilmDetail = {
    collectionSources: await getCollectionSourceLinks(
      id,
      { ...record.film.metadata, ...record.metadata },
      'film',
    ),
    ...buildCommonPayload(
      {
        ...record,
        mediaType: 'film',
        metadata: { ...record.film.metadata, ...record.metadata },
      },
      filmGenreTagIds(record.tags, genreOccurrences.get(id) ?? []),
    ),
    mediaType: 'film',
    dateAdded: record.inLibrary
      ? (record.film.dateAdded ?? record.createdAt).toISOString()
      : undefined,
    dateAddedSource:
      record.film.dateAddedSource ?? 'Library import (original date unknown)',
    runtimeMinutes: record.film.runtimeMinutes ?? null,
    watched: record.film.watched,
    sourceKind: record.film.sourceKind ?? null,
    budget: record.film.budget ?? null,
    boxOffice: record.film.boxOffice ?? null,
  }

  return (await withStoredTrailerLinks([filmDetail]))[0] ?? filmDetail
}

function buildAlbumOverrideEntries(input: AlbumPatchInput) {
  const entries: Array<{
    field: string
    value: string | number | boolean | null
  }> = []

  if (typeof input.title !== 'undefined') {
    entries.push({ field: 'title', value: input.title })
  }
  if (typeof input.originalTitle !== 'undefined') {
    entries.push({ field: 'originalTitle', value: input.originalTitle })
  }
  if (typeof input.summary !== 'undefined') {
    entries.push({ field: 'summary', value: input.summary })
  }
  if (typeof input.artworkUrl !== 'undefined') {
    entries.push({ field: 'artworkUrl', value: input.artworkUrl })
  }
  if (typeof input.releaseDate !== 'undefined') {
    entries.push({ field: 'releaseDate', value: input.releaseDate })
  }
  if (typeof input.sourceLabel !== 'undefined') {
    entries.push({ field: 'sourceLabel', value: input.sourceLabel })
  }
  if (typeof input.dateAdded !== 'undefined') {
    entries.push({ field: 'dateAdded', value: input.dateAdded })
  }
  if (typeof input.durationSec !== 'undefined') {
    entries.push({ field: 'durationSec', value: input.durationSec })
  }
  if (typeof input.spotifyUrl !== 'undefined') {
    entries.push({ field: 'spotifyUrl', value: input.spotifyUrl })
  }

  return entries
}

function buildFilmOverrideEntries(input: FilmPatchInput) {
  const entries: Array<{
    field: string
    value: string | number | boolean | null
  }> = []

  if (input.dateAdded !== undefined) {
    entries.push({ field: 'dateAdded', value: input.dateAdded })
  }

  if (typeof input.title !== 'undefined') {
    entries.push({ field: 'title', value: input.title })
  }
  if (typeof input.originalTitle !== 'undefined') {
    entries.push({ field: 'originalTitle', value: input.originalTitle })
  }
  if (typeof input.summary !== 'undefined') {
    entries.push({ field: 'summary', value: input.summary })
  }
  if (typeof input.artworkUrl !== 'undefined') {
    entries.push({ field: 'artworkUrl', value: input.artworkUrl })
  }
  if (typeof input.releaseDate !== 'undefined') {
    entries.push({ field: 'releaseDate', value: input.releaseDate })
  }
  if (typeof input.sourceLabel !== 'undefined') {
    entries.push({ field: 'sourceLabel', value: input.sourceLabel })
  }
  if (typeof input.runtimeMinutes !== 'undefined') {
    entries.push({ field: 'runtimeMinutes', value: input.runtimeMinutes })
  }
  if (typeof input.watched !== 'undefined') {
    entries.push({ field: 'watched', value: input.watched })
  }
  if (typeof input.sourceKind !== 'undefined') {
    entries.push({ field: 'sourceKind', value: input.sourceKind })
  }
  if (typeof input.budget !== 'undefined') {
    entries.push({ field: 'budget', value: input.budget })
  }
  if (typeof input.boxOffice !== 'undefined') {
    entries.push({ field: 'boxOffice', value: input.boxOffice })
  }

  return entries
}

type MediaMatchSubject = NonNullable<
  Awaited<ReturnType<typeof mediaItemSubject>>
>
type MediaMatchChoice = Awaited<ReturnType<typeof matchChoiceDecision>>

/** The owner's choice of one stored provider identifier, as a decision. */
function referenceOverrideDecision(
  subject: MediaMatchSubject,
  step: 'album-lookup' | 'film-lookup',
  choice: MediaMatchChoice,
  override: { provider: string; referenceType: string; externalId: string },
  overrideId: string,
  note: string | undefined,
  userId: string | null,
): MatchDecisionInput {
  const { identity, details, ...decision } = choice
  return {
    ...decision,
    subject,
    provider: override.provider,
    step,
    chosen: {
      referenceType: override.referenceType,
      externalId: override.externalId,
      identity,
    },
    details: { ...details, overrideId },
    note,
    userId,
  }
}

export async function patchAlbum(
  id: string,
  input: AlbumPatchInput,
  userId: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    const subject =
      input.referenceOverrides?.length || input.spotifyUrl
        ? await mediaItemSubject(tx, id)
        : null
    await tx
      .update(mediaItem)
      .set({
        title: input.title ?? undefined,
        originalTitle: input.originalTitle ?? undefined,
        summary: input.summary ?? undefined,
        artworkUrl: input.artworkUrl ?? undefined,
        releaseDate: parseOptionalDate(input.releaseDate) ?? undefined,
        sourceLabel: input.sourceLabel ?? undefined,
        slug: input.title ? slugifyParts(input.title, id) : undefined,
        updatedAt: new Date(),
      })
      .where(eq(mediaItem.id, id))

    await tx
      .update(album)
      .set({
        dateAdded: parseOptionalDate(input.dateAdded) ?? undefined,
        durationSec: input.durationSec ?? undefined,
        spotifyUrl: input.spotifyUrl ?? undefined,
        updatedAt: new Date(),
      })
      .where(eq(album.mediaItemId, id))

    for (const overrideEntry of buildAlbumOverrideEntries(input)) {
      await tx.insert(mediaOverride).values({
        id: nanoid(),
        mediaItemId: id,
        field: overrideEntry.field,
        value: overrideEntry.value,
        note: input.note ?? null,
        createdByUserId: userId,
      })
    }

    const identities = [
      ...(input.referenceOverrides ?? []),
      ...(input.spotifyUrl
        ? [
            {
              provider: 'spotify',
              referenceType: 'album',
              externalId: input.spotifyUrl,
            },
          ]
        : []),
    ]
    if (identities.length) {
      const rejections = await readAlbumMatchRejections(tx, id)
      if (
        identities.some((identity) =>
          createAlbumMatchRejectionPredicate(
            identity.provider,
            rejections,
          )(identity),
        )
      )
        throw new ServerError({
          statusCode: 409,
          message:
            'This album match was previously rejected. Choose a different match.',
        })
    }

    if (subject && input.spotifyUrl)
      await recordMatchDecision(tx, {
        subject,
        provider: 'spotify',
        step: 'album-lookup',
        action: 'enter-identifier',
        origin: 'identifier',
        chosen: { referenceType: 'album', externalId: input.spotifyUrl },
        note: input.note,
        userId,
      })

    let choice: MediaMatchChoice | undefined
    for (const override of input.referenceOverrides ?? []) {
      const discogs = isDiscogsAlbumReference(override)
      await tx
        .delete(providerReference)
        .where(
          and(
            eq(providerReference.mediaItemId, id),
            eq(providerReference.provider, override.provider),
            discogs
              ? inArray(
                  providerReference.referenceType,
                  discogsAlbumReferenceTypes,
                )
              : eq(providerReference.referenceType, override.referenceType),
          ),
        )

      await tx.insert(providerReference).values({
        id: createStableId(
          'pref',
          `${id}:${override.provider}:${override.referenceType}:${override.externalId}`,
        ),
        mediaItemId: id,
        provider: override.provider,
        referenceType: override.referenceType,
        externalId: override.externalId,
        isPrimary: true,
        metadata: {},
      })

      const overrideId = nanoid()
      await tx.insert(providerReferenceOverride).values({
        id: overrideId,
        mediaItemId: id,
        provider: override.provider,
        referenceType: override.referenceType,
        externalId: override.externalId,
        note: input.note ?? null,
        createdByUserId: userId,
        // Album edits serialize on the media row. Record the time of selection.
        createdAt: discogs ? sql`clock_timestamp()` : undefined,
      })
      if (subject) {
        choice ??= await matchChoiceDecision(tx, input.match, subject)
        await recordMatchDecision(
          tx,
          referenceOverrideDecision(
            subject,
            'album-lookup',
            choice,
            override,
            overrideId,
            input.note,
            userId,
          ),
        )
      }
    }
  })
}

export async function patchFilm(
  id: string,
  input: FilmPatchInput,
  userId: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockFilmReferenceWrites(tx)
    const subject = input.referenceOverrides?.length
      ? await mediaItemSubject(tx, id)
      : null
    await tx
      .update(mediaItem)
      .set({
        title: input.title ?? undefined,
        originalTitle: input.originalTitle ?? undefined,
        summary: input.summary ?? undefined,
        artworkUrl: input.artworkUrl ?? undefined,
        releaseDate: parseOptionalDate(input.releaseDate) ?? undefined,
        sourceLabel: input.sourceLabel ?? undefined,
        slug: input.title ? slugifyParts(input.title, id) : undefined,
        updatedAt: new Date(),
      })
      .where(eq(mediaItem.id, id))

    await tx
      .update(film)
      .set({
        dateAdded:
          input.dateAdded === undefined
            ? undefined
            : parseOptionalDate(input.dateAdded),
        dateAddedSource:
          input.dateAdded === undefined
            ? undefined
            : input.dateAdded === null
              ? null
              : 'Manual',
        runtimeMinutes: input.runtimeMinutes ?? undefined,
        watched: input.watched ?? undefined,
        sourceKind: input.sourceKind ?? undefined,
        budget: input.budget ?? undefined,
        boxOffice: input.boxOffice ?? undefined,
        updatedAt: new Date(),
      })
      .where(eq(film.mediaItemId, id))

    for (const overrideEntry of buildFilmOverrideEntries(input)) {
      await tx.insert(mediaOverride).values({
        id: nanoid(),
        mediaItemId: id,
        field: overrideEntry.field,
        value:
          overrideEntry.value === null
            ? sql`'null'::jsonb`
            : overrideEntry.value,
        note: input.note ?? null,
        createdByUserId: userId,
      })
    }

    let choice: MediaMatchChoice | undefined
    for (const override of input.referenceOverrides ?? []) {
      const shared =
        ['imdb', 'tmdb'].includes(override.referenceType) &&
        override.provider === override.referenceType
      if (shared) {
        const related = await tx
          .selectDistinct({
            id: mediaItem.id,
            title: mediaItem.title,
            inLibrary: mediaItem.inLibrary,
          })
          .from(providerReference)
          .innerJoin(mediaItem, eq(mediaItem.id, providerReference.mediaItemId))
          .where(
            and(
              ne(mediaItem.id, id),
              eq(mediaItem.mediaType, 'film'),
              eq(providerReference.referenceType, override.referenceType),
              eq(providerReference.externalId, override.externalId),
              sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
            ),
          )
        const conflict = related.find((match) => match.inLibrary)
        if (conflict)
          throw new ServerError({
            statusCode: 409,
            message: `This ID already belongs to ${conflict.title}. Resolve the duplicate before assigning it.`,
          })
        for (const candidate of related)
          await observeCatalogOccurrence(
            tx,
            { kind: 'film', id: candidate.id },
            {
              provider: override.provider,
              operation: 'film-match-chosen',
              occurrenceKey: JSON.stringify([
                override.referenceType,
                override.externalId,
              ]),
              subjectKind: 'film',
              subjectId: id,
              relationshipRole: 'chosen-match',
            },
          )
      }
      await tx
        .delete(providerReference)
        .where(
          and(
            eq(providerReference.mediaItemId, id),
            shared
              ? undefined
              : eq(providerReference.provider, override.provider),
            eq(providerReference.referenceType, override.referenceType),
          ),
        )

      await tx.insert(providerReference).values({
        id: createStableId(
          'pref',
          `${id}:${override.provider}:${override.referenceType}:${override.externalId}`,
        ),
        mediaItemId: id,
        provider: override.provider,
        referenceType: override.referenceType,
        externalId: override.externalId,
        isPrimary: true,
        metadata: {},
      })

      const overrideId = nanoid()
      await tx.insert(providerReferenceOverride).values({
        id: overrideId,
        mediaItemId: id,
        provider: override.provider,
        referenceType: override.referenceType,
        externalId: override.externalId,
        note: input.note ?? null,
        createdByUserId: userId,
      })
      if (subject) {
        choice ??= await matchChoiceDecision(tx, input.match, subject)
        await recordMatchDecision(
          tx,
          referenceOverrideDecision(
            subject,
            'film-lookup',
            choice,
            override,
            overrideId,
            input.note,
            userId,
          ),
        )
      }
    }
  })
}
