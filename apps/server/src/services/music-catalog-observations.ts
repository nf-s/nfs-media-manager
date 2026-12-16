import { and, desc, eq, gte, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { SpotifyTrackSearchCandidate } from '@repo/schemas/spotify-track-search'
import {
  TIDAL_SIMILAR_LIMIT,
  tidalSuggestionTitle,
  type LastfmSimilarItem,
  type TidalSimilarKind,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { albumNameKey } from '@/lib/album-import-candidates'
import { db } from '@/lib/db'
import { parseOptionalDate } from '@/lib/media-utils'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { providerResponse } from '@/schemas/db'
import { lockLibraryTrackWritesInTransaction } from './library-write-coordination'
import {
  discoveryCoreBasis,
  discoveryCoreBlocked,
  discoveryCoreEvidence,
} from './catalog-core-discoveries'
import {
  observeCatalogMedia,
  observeCatalogOccurrences,
  observeResolvedCatalogBatch,
  resolveCatalogObservation,
  resolveDiscoveryReferences,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import type { SpotifySearchObservation } from './provider-search-task-replay'
import { mapSuggestions } from './similar-library-matches'
import {
  LASTFM_SIMILAR_TARGET,
  LastfmMatchDetailsSchema,
  lastfmMatchKey,
  lastfmRecordPrecedence,
  similarRowPlayback,
  type LastfmMatchDetails,
} from './similar-playback-match'
import {
  shareSimilarReferences,
  type SimilarOrigin,
} from './tidal-similar-references'
import { spotifyTrackBilling } from './spotify-artist-credits'
import {
  observeSpotifyCatalogEntries,
  type SpotifyCatalogEntry,
} from './spotify-catalog-observation-batch'
import { recordSpotifyCatalogCodes } from './spotify-catalog-codes'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type MusicObservationOrigin = Omit<
  CatalogOrigin,
  'occurrenceKey' | 'provider'
> & {
  key: string
  position: number
}

export async function latestCatalogResponseId(
  database: Pick<typeof db, 'select'>,
  jobId: string,
  provider: string,
) {
  const [latest] = await database
    .select({ id: providerResponse.id })
    .from(providerResponse)
    .where(
      and(
        eq(providerResponse.jobId, jobId),
        eq(providerResponse.provider, provider),
        eq(providerResponse.phase, 'task'),
        gte(providerResponse.status, 200),
        lt(providerResponse.status, 300),
      ),
    )
    .orderBy(desc(providerResponse.attempt), desc(providerResponse.ordinal))
    .limit(1)
  return latest?.id
}

function occurrence(
  provider: string,
  { key, ...origin }: MusicObservationOrigin,
) {
  return {
    ...origin,
    provider,
    occurrenceKey: JSON.stringify([key, origin.page, origin.position]),
  }
}

export function spotifyTrackAndAlbumObservations(
  track: Omit<
    Pick<
      SpotifyTrackSearchCandidate,
      | 'spotifyTrackId'
      | 'title'
      | 'durationSec'
      | 'spotifyAlbumId'
      | 'albumName'
      | 'artworkUrl'
      | 'artists'
      | 'artistCredits'
      | 'artistBilling'
      | 'spotifyUrl'
    >,
    'durationSec'
  > & {
    durationSec?: number | null
    playable?: boolean
    releaseDate?: string | null
    albumArtistCredits?: { id?: string; name: string }[]
    isrc?: string | null
  },
  origin: MusicObservationOrigin,
) {
  const trackOrigin = occurrence('spotify', origin)
  const spotifyAlbumId = SpotifyIdSchema.safeParse(track.spotifyAlbumId).data
  const releaseDate = parseOptionalDate(track.releaseDate)
  const album = track.albumName
    ? {
        media: {
          kind: 'album',
          title: track.albumName,
          provider: 'spotify',
          referenceType: 'spotify',
          externalId: spotifyAlbumId,
          provisionalKey: JSON.stringify([
            'spotify-track-album',
            track.spotifyTrackId,
            track.albumName,
          ]),
          artworkUrl: track.artworkUrl,
          releaseDate,
          spotifyUrl: spotifyAlbumId
            ? `https://open.spotify.com/album/${spotifyAlbumId}`
            : undefined,
          credits: track.albumArtistCredits?.map(({ id, name }) => ({
            externalId: id,
            name,
          })),
        } satisfies CatalogMedia,
        origin: {
          ...trackOrigin,
          relationshipRole: 'candidate_album',
        },
      }
    : undefined
  const recording = {
    media: {
      kind: 'track',
      title: track.title,
      provider: 'spotify',
      referenceType: 'track',
      externalId: track.spotifyTrackId,
      artworkUrl: track.artworkUrl ?? undefined,
      releaseDate,
      spotifyUrl: track.spotifyUrl,
      playable: track.playable,
      durationSec: track.durationSec,
      spotifyAlbumId,
      albumName: track.albumName ?? undefined,
      credits: spotifyTrackBilling(track).map(({ id, name }) => ({
        externalId: id,
        name,
      })),
    } satisfies CatalogMedia,
    origin: trackOrigin,
  }
  return { album, recording }
}

export async function observeSpotifyTrackAndAlbum(
  tx: Transaction,
  {
    album,
    recording,
    isrc,
  }: ReturnType<typeof spotifyTrackAndAlbumObservations> & {
    isrc?: string | null
  },
  savedAlbumId?: string,
) {
  const albumId =
    savedAlbumId ??
    (album
      ? await observeCatalogMedia(tx, album.media, album.origin)
      : undefined)
  const trackId = await observeCatalogMedia(
    tx,
    { ...recording.media, albumId },
    recording.origin,
  )
  await recordSpotifyCatalogCodes(tx, [
    {
      mediaItemId: trackId,
      kind: 'track',
      value: isrc,
      origin: recording.origin,
    },
  ])
  return { trackId, albumId }
}

export async function observeSpotifySearchTrack(
  tx: Transaction,
  track: Parameters<typeof spotifyTrackAndAlbumObservations>[0],
  origin: MusicObservationOrigin,
) {
  return (
    await observeSpotifyTrackAndAlbum(tx, {
      ...spotifyTrackAndAlbumObservations(track, origin),
      isrc: track.isrc,
    })
  ).trackId
}

export async function observeSpotifySearchResults(
  tx: Transaction,
  observations: SpotifySearchObservation[],
  origin: Omit<MusicObservationOrigin, 'position'>,
) {
  const entries = observations.map(
    ({ position, playable, track, mention }): SpotifyCatalogEntry => {
      const source = {
        ...origin,
        position,
        details: { ...origin.details, playable },
      }
      if (track)
        return {
          ...spotifyTrackAndAlbumObservations({ ...track, playable }, source),
          isrc: track.isrc,
        }
      return {
        recording: {
          media: {
            kind: 'track',
            title: mention.name,
            provider: 'spotify',
            referenceType: 'track',
            playable: false,
            credits: mention.artists.map(({ id, name }) => ({
              name,
              externalId: SpotifyIdSchema.safeParse(id).data,
            })),
          },
          origin: occurrence('spotify', source),
        },
      }
    },
  )
  return observeSpotifyCatalogEntries(tx, entries, 'search')
}

export function tidalSuggestionMedia(
  kind: TidalSimilarKind,
  item: TidalSuggestion,
): CatalogMedia {
  return {
    kind,
    title: tidalSuggestionTitle(item),
    provider: 'tidal',
    referenceType: kind,
    externalId: item.tidalId,
    releaseDate: parseOptionalDate(item.releaseDate) ?? undefined,
    durationSec: item.durationSec ?? undefined,
    credits:
      item.artistCredits?.map(({ id, name }) => ({ name, externalId: id })) ??
      item.artists.map((name) => ({ name })),
    referenceMetadata: {
      url: item.url,
      version: item.version,
      durationSec: item.durationSec,
      code: item.code,
    },
  }
}

function tidalLinkedAlbumMedia(
  release: NonNullable<TidalSuggestion['linkedAlbums']>[number],
): CatalogMedia {
  return {
    kind: 'album',
    title: release.title,
    provider: 'tidal',
    referenceType: 'album',
    externalId: release.id,
    releaseDate: parseOptionalDate(release.releaseDate),
    credits: release.artistCredits?.map(({ id, name }) => ({
      name,
      externalId: id,
    })),
  }
}

type TidalObservation = {
  item: TidalSuggestion
  origin: MusicObservationOrigin
}

/** Resolve a page of native IDs and Core candidates together under the catalog lock. */
export async function observeTidalSuggestions(
  tx: Transaction,
  kind: TidalSimilarKind,
  entries: readonly TidalObservation[],
  { requireCoreDecision = false } = {},
) {
  if (!entries.length) return []
  await lockLibraryTrackWritesInTransaction(tx, 'tidal-observation')
  const suggestions = new Map(
    entries.map(({ item }) => [item.tidalId, tidalSuggestionMedia(kind, item)]),
  )
  const albums = new Map(
    entries.flatMap(({ item }) =>
      (item.linkedAlbums ?? []).map((release) => [
        release.id,
        tidalLinkedAlbumMedia(release),
      ]),
    ),
  )
  const suggestionMatches = await resolveDiscoveryReferences(tx, [
    ...suggestions.values(),
  ])
  const albumMatches = await resolveDiscoveryReferences(tx, [
    ...albums.values(),
  ])
  const batch: ReturnType<typeof resolveCatalogObservation>[] | undefined =
    kind === 'track' &&
    !requireCoreDecision &&
    entries.length > 1 &&
    entries.length <= TIDAL_SIMILAR_LIMIT &&
    entries.every(
      ({ item, origin }) =>
        origin.operation === 'similar' &&
        item.tidalId &&
        item.linkedAlbums?.every(({ id }) => id) !== false,
    )
      ? []
      : undefined
  const observe = async (
    media: CatalogMedia,
    origin: CatalogOrigin,
    matches: typeof suggestionMatches,
  ) => {
    if (!batch)
      return observeCatalogMedia(tx, media, origin, undefined, matches)
    const entry = resolveCatalogObservation(media, origin, matches)
    batch.push(entry)
    return entry.id
  }
  const ids: (string | undefined)[] = []
  for (const { item, origin } of entries) {
    const media =
      suggestions.get(item.tidalId) ?? tidalSuggestionMedia(kind, item)
    const id = suggestionMatches
      .get(item.tidalId)
      ?.references.values()
      .next().value
    const core = id ? discoveryCoreBasis(media, id) : undefined
    const conflict = discoveryCoreBlocked(media)
    if (
      requireCoreDecision &&
      !core &&
      !conflict &&
      !discoveryCoreEvidence(media)
    ) {
      ids.push(undefined)
      continue
    }
    if (conflict)
      media.referenceMetadata = {
        ...media.referenceMetadata,
        coreIdentityConflict: true,
      }
    const corroboratingId = core?.identities.find(
      (identity) =>
        identity.provider === 'musicbrainz' &&
        identity.referenceType !== 'release-group',
    )?.externalId
    if (corroboratingId)
      media.referenceMetadata = {
        ...media.referenceMetadata,
        libraryMatch: { basis: 'musicbrainz-core', value: corroboratingId },
      }
    const observed = occurrence('tidal', origin)
    const trackId = await observe(media, observed, suggestionMatches)
    ids.push(trackId)
    for (const [index, release] of (item.linkedAlbums ?? []).entries())
      await observe(
        albums.get(release.id) ?? tidalLinkedAlbumMedia(release),
        {
          ...observed,
          subjectKind: 'track',
          subjectId: trackId,
          relationshipRole: 'release',
          position: index + 1,
          occurrenceKey: JSON.stringify([
            observed.occurrenceKey,
            'release',
            index + 1,
          ]),
        },
        albumMatches,
      )
  }
  if (batch) await observeResolvedCatalogBatch(tx, batch)
  return ids
}

export async function observeTidalSuggestion(
  tx: Transaction,
  kind: TidalSimilarKind,
  item: TidalSuggestion,
  origin: MusicObservationOrigin,
) {
  const [id] = await observeTidalSuggestions(tx, kind, [{ item, origin }])
  if (!id) throw new Error('Missing observed TIDAL suggestion')
  return id
}

/** Preserve the identity and the evidence for the library item a Similar result opens. */
export async function observeTidalSimilarLibraryMatches(
  tx: Transaction,
  suggestions: readonly TidalSuggestion[],
  input: SimilarOrigin,
  kind: TidalSimilarKind = 'track',
) {
  const items = await mapSuggestions(tx, kind, suggestions)
  await observeCatalogOccurrences(
    tx,
    items.flatMap((item, index) => {
      const id = item.library?.id
      if (
        !id ||
        id === item.catalogMediaItemId ||
        id === input.seedId ||
        !item.libraryMatch
      )
        return []
      return [
        {
          target: { kind, id },
          origin: occurrence('tidal', {
            operation: 'similar',
            key: input.jobId ?? input.seedId,
            subjectKind: kind,
            subjectId: input.seedId,
            jobId: input.jobId,
            responseId: input.responseId,
            observedAt: input.observedAt,
            page: 1,
            position: item.catalogPosition ?? index + 1,
            relationshipRole: 'library-match',
            details: { [item.libraryMatch.basis]: item.libraryMatch.value },
          }),
        },
      ]
    }),
  )
  await shareSimilarReferences(tx, kind, items, input)
  return items
}

type LastfmRow = { row: LastfmSimilarItem; position: number }
type LastfmMatchRecord = {
  targetId: string
  details: LastfmMatchDetails
  position: number
}

const LastfmMatchStateRows = z.array(
  z.object({
    targetId: z.string(),
    details: LastfmMatchDetailsSchema,
    position: z.number().int(),
  }),
)

/**
 * What each row of the seed's Last.fm Similar list was last recorded
 * opening, by its path: a track, or a release when it opens none now.
 */
async function lastfmMatchState(
  reader: Pick<typeof db, 'execute'>,
  seedId: string,
) {
  const result = await reader.execute(sql`
    select distinct on (o.details->>'lastfmPath')
      o.target_id as "targetId", o.details, coalesce(o.position, 0) as position
    from catalog_observation o
    where o.subject_kind = 'track' and o.subject_id = ${seedId}
      and o.operation = 'similar' and o.provider = 'lastfm'
      and o.target_kind = ${LASTFM_SIMILAR_TARGET}
    order by o.details->>'lastfmPath', ${lastfmRecordPrecedence({
      observedAt: sql`o.observed_at`,
      details: sql`o.details`,
      id: sql`o.id`,
    })}`)
  return new Map(
    LastfmMatchStateRows.parse(result.rows).map((record) => [
      record.details.lastfmPath,
      record,
    ]),
  )
}

function lastfmMatchDetails(row: LastfmSimilarItem): LastfmMatchDetails {
  const review = row.matchReview
  const decision = review?.decision
  const outcome = row.musicbrainz?.status === 'matched' ? row.musicbrainz : null
  const ownRecording = review?.candidates.some(
    ({ id, spotifyTrackId }) =>
      spotifyTrackId !== null && decision?.trackIds.includes(id),
  )
  return {
    lastfmPath: row.lastfmPath,
    title: row.title,
    artists: row.artists,
    artistKey: albumNameKey(row.artists[0] ?? ''),
    trackKey: albumNameKey(row.title),
    ...(row.libraryMatch && {
      basis: row.libraryMatch.basis,
      value: row.libraryMatch.value,
    }),
    ...(outcome && {
      recording: {
        isrc: outcome.isrc,
        spotifyTrackId: outcome.spotifyTrackId,
        lengthMs: outcome.lengthMs,
      },
    }),
    ...(decision?.changeId && { decision: decision.changeId }),
    ...(ownRecording && { ownRecording: true }),
  }
}

/**
 * The records that bring the seed's stored rows up to date (SIMILAR-27):
 * a row that opens a track other than its last record says, or plays or is
 * decided differently, is recorded opening it, and the track it opened
 * before is released. With `complete`, the rows are the whole list, so a
 * row no longer in it releases its track. Rows recorded as they are add
 * nothing.
 */
export async function lastfmSimilarMatchChanges(
  reader: Pick<typeof db, 'execute'>,
  seedId: string,
  rows: readonly LastfmRow[],
  complete: boolean,
): Promise<LastfmMatchRecord[]> {
  const state = await lastfmMatchState(reader, seedId)
  const opened = (path: string) => {
    const record = state.get(path)
    return record && !record.details.released ? record : undefined
  }
  const release = (record: LastfmMatchRecord): LastfmMatchRecord => ({
    ...record,
    details: { ...record.details, released: true },
  })
  const changes = rows.flatMap(({ row, position }) => {
    const { trackId } = similarRowPlayback(row)
    const before = opened(row.lastfmPath)
    const details = lastfmMatchDetails(row)
    if (
      trackId &&
      before?.targetId === trackId &&
      lastfmMatchKey(before.details) === lastfmMatchKey(details)
    )
      return []
    return [
      ...(trackId ? [{ targetId: trackId, details, position }] : []),
      ...(before && before.targetId !== trackId ? [release(before)] : []),
    ]
  })
  if (!complete) return changes
  const listed = new Set(rows.map(({ row }) => row.lastfmPath))
  return [
    ...changes,
    ...[...state.keys()].flatMap((path) => {
      const before = opened(path)
      return before && !listed.has(path) ? [release(before)] : []
    }),
  ]
}

/**
 * Records what the seed's Last.fm Similar rows open now (SIMILAR-27), as
 * `observeTidalSimilarLibraryMatches` records the library item a TIDAL row
 * opens, but only where a row changed since its last record.
 */
export async function observeLastfmSimilarMatches(
  tx: Transaction,
  rows: readonly LastfmRow[],
  input: {
    seedId: string
    complete: boolean
    jobId?: string
    responseId?: string
    observedAt: Date
  },
) {
  const changes = await lastfmSimilarMatchChanges(
    tx,
    input.seedId,
    rows,
    input.complete,
  )
  const key = JSON.stringify([input.seedId, input.observedAt.toISOString()])
  await observeCatalogOccurrences(
    tx,
    changes.map(({ targetId, details, position }) => ({
      target: { kind: LASTFM_SIMILAR_TARGET, id: targetId },
      origin: occurrence('lastfm', {
        operation: 'similar',
        key,
        subjectKind: 'track',
        subjectId: input.seedId,
        jobId: input.jobId,
        responseId: input.responseId,
        observedAt: input.observedAt,
        page: 1,
        position,
        ...(!details.released && { relationshipRole: 'library-match' }),
        details,
      }),
    })),
  )
  return changes
}
