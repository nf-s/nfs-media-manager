import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  defaultSoundchartsPlacementSort,
  rankSoundchartsPlacements,
  soundchartsPlacementSortKey,
  SoundchartsPlacementMetadataSchema,
  PlaylistProviderSchema,
  type PlaylistProvider,
  SoundchartsPlaylistMetadataSchema,
  type SoundchartsPlacementMetadata,
  type SoundchartsPlacementPage,
  type SoundchartsPlacementSort,
  type SoundchartsPlatform,
  type SoundchartsPlaylist,
  type SoundchartsPlaylistMetadata,
  type SoundchartsSnapshotEntriesQuery,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { catalogMediaAlias, catalogObservation, scrapeJob } from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { copyPlaylistEntries } from './public-playlist-incremental'
import {
  observeCatalogOccurrences,
  resolveCatalogMediaId,
  type CatalogOccurrence,
  type CatalogOrigin,
} from './catalog-discoveries'
import {
  observeSoundchartsPlaylists,
  readSoundchartsPlaylistEvidence,
  readSoundchartsSource,
  resolvePlaylistAddress,
  soundchartsProvider,
  soundchartsMetadata,
  soundchartsSourceSchema,
} from './soundcharts-playlists'
import {
  observeSoundchartsRecordings,
  persistSoundchartsSeed,
  readSoundchartsRecordingId,
  soundchartsEntrySchema,
  type SoundchartsEntry,
  type SoundchartsEvidence,
} from './soundcharts-recordings'
import {
  hydrateSoundchartsPlaylistTracks,
  readSoundchartsOccurrenceReview,
} from './soundcharts-playlist-tracks'
import { soundchartsPlaylistTrackId } from './soundcharts-playlist-track-identity'
import { publicPlaylistEntries } from './playlist-members'
import { playlistEntrySearch, playlistEntrySortExpression } from './tracks'
import { selectedListening } from './similar-match-decisions'
import {
  readPublicPlaylistOrigin,
  type PublicPlaylistOrigin,
} from './public-spotify-playlist-catalog'

export {
  getSoundchartsSeed,
  persistSoundchartsSeed,
} from './soundcharts-recordings'

type Observation = typeof catalogObservation.$inferSelect
type Reader = Pick<typeof db, 'select'>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type PlacementPage = Omit<
  SoundchartsPlacementPage,
  'configured' | 'job' | 'stale'
> & { itemId: string; recordingId: string | null }
type PlaylistResult = Omit<
  SoundchartsPlaylist,
  'configured' | 'job' | 'stale'
> & { checkedAt: string | null }
type Placement = NonNullable<SoundchartsPlaylist['placement']>

const placementOperation = 'soundcharts-placement'
const pageOperation = 'soundcharts-placement-page'
const contentsOperation = 'playlist-contents'
const completeRole = 'playlist_snapshot'
const entryRole = 'playlist_entry'
const snapshotPageSize = 100
const VersionSchema = z.object({ version: z.string(), responseId: z.string() })
const PlacementPageDetails = VersionSchema.extend({
  nextOffset: z.number().int().nonnegative().nullable(),
  placementSort: z.string().optional(),
})
const PlacementDetails = VersionSchema.extend(soundchartsSourceSchema.shape)
  .extend(SoundchartsPlacementMetadataSchema.shape)
  .extend({
    reportedCount: z.number().int().nonnegative().nullable(),
    sourceObservedAt: z.iso.datetime().nullish(),
    row: z.number().int().nonnegative().optional(),
  })
const SnapshotDetails = VersionSchema.extend({
  complete: z.boolean(),
  limited: z.boolean().optional(),
  pauseReason: z.string().optional(),
  canResume: z.boolean().optional(),
  loaded: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
  sourceObservedAt: z.iso.datetime().nullable(),
  playlistMetadata: SoundchartsPlaylistMetadataSchema.optional(),
  playlistMetadataResponseId: z.string().optional(),
})
const EntryDetails = soundchartsEntrySchema.extend({
  responseJobId: z.string().optional(),
  artists: z.array(z.string()).optional(),
  album: z.string().nullish(),
  trackId: z.string().nullable(),
  spotifyId: z.string().nullish(),
  spotifyAlbumId: z.string().nullish(),
  unavailableReason: z.string().nullish(),
  responseId: z.string().optional(),
})

type PlacementInput = SoundchartsPlaylistMetadata &
  SoundchartsPlacementMetadata & {
    providerPlaylistId: string
    platformPlaylistId: string | null
    title: string
    curator: string | null
    artworkUrl: string | null
    sourceUrl: string | null
    territory: string | null
    reportedPosition: number | null
    reportedTrackCount: number | null
    sourceObservedAt?: Date
  }
type PlacementPageInput = SoundchartsEvidence & {
  /** When one job reads multiple pages, each page needs its own publication version. */
  version?: string
  /** An unlinked public entry keeps its evidence without creating a library track. */
  publicEntry?: boolean
  itemId: string
  recordingId: string | null
  platform: SoundchartsPlatform
  offset: number
  sort?: SoundchartsPlacementSort
  total: number
  nextOffset: number | null
  lookupResponseId?: string
  placements: PlacementInput[]
}
type SnapshotInput = SoundchartsEvidence & {
  playlistId: string
  total?: number
  prefix?: Observation[]
  tail?: Observation[]
  pauseReason?: string
  sourceObservedAt?: Date
  entries: SoundchartsEntry[]
  pages?: { first: number; last: number; responseId: string }[]
  playlistMetadata?: SoundchartsPlaylistMetadata
  playlistMetadataResponseId?: string
}

function soundchartsObservation(operation: string) {
  return and(
    eq(catalogObservation.provider, soundchartsProvider),
    eq(catalogObservation.operation, operation),
  )
}

function generation(version: string) {
  return sql`${catalogObservation.details}->>'version' = ${version}`
}

function origin(input: SoundchartsEvidence, operation: string): CatalogOrigin {
  return {
    provider: soundchartsProvider,
    operation,
    occurrenceKey: input.jobId,
    observedAt: input.observedAt,
    jobId: input.jobId,
    responseId: input.responseId,
  }
}

/** Make a cold job shareable as soon as its verified identity is published. */
export async function bindSoundchartsPlacementJob(
  jobId: string,
  recordingId: string,
  lookup?: Omit<SoundchartsEvidence, 'jobId'> & { itemId: string },
) {
  await db.transaction(async (tx) => {
    if (lookup)
      await persistSoundchartsSeed({ ...lookup, recordingId, jobId }, tx)
    await tx
      .update(scrapeJob)
      .set({
        options: sql`${scrapeJob.options} || ${JSON.stringify({ recordingId })}::jsonb`,
      })
      .where(eq(scrapeJob.id, jobId))
  })
}

export async function getSoundchartsPlaylistSource(address: string) {
  const playlistId = await resolvePlaylistAddress(db, address)
  if (!playlistId) return null
  const source = await readSoundchartsSource(db, playlistId)
  return source
    ? {
        playlistId,
        platform: source.platform,
        providerPlaylistId: source.providerPlaylistId,
        territory: source.storefront,
      }
    : null
}

export async function publishSoundchartsPlacements(
  input: PlacementPageInput,
  transaction?: Transaction,
) {
  const version = input.version ?? input.jobId
  const sources = input.placements.map((item) =>
    soundchartsSourceSchema.parse({
      ...soundchartsMetadata(item),
      providerPlaylistId: item.providerPlaylistId,
      platform: input.platform,
      platformPlaylistId: item.platformPlaylistId,
      storefront: item.territory,
      name: item.title,
      curator: item.curator,
      artworkUrl: item.artworkUrl,
      sourceUrl: item.sourceUrl,
      trackCount: item.reportedTrackCount,
    }),
  )
  const publish = async (tx: Transaction) => {
    await lockLibraryTrackWrites(tx)
    const subjectKind = input.publicEntry ? 'playlist-entry' : 'track'
    const itemId = input.publicEntry
      ? input.itemId
      : await resolveCatalogMediaId(tx, input.itemId)
    const [stored] = await tx
      .select({ id: catalogObservation.id })
      .from(catalogObservation)
      .where(
        and(
          soundchartsObservation(pageOperation),
          eq(catalogObservation.subjectKind, subjectKind),
          eq(catalogObservation.subjectId, itemId),
          generation(version),
        ),
      )
      .limit(1)
    if (stored) return
    if (!input.publicEntry && input.recordingId && input.lookupResponseId)
      await persistSoundchartsSeed(
        {
          ...input,
          recordingId: input.recordingId,
          responseId: input.lookupResponseId,
        },
        tx,
      )
    const details = {
      version,
      responseId: input.responseId,
      recordingId: input.recordingId,
    }
    const sourceOrigin = {
      ...origin(input, placementOperation),
      occurrenceKey: version,
    }
    const observed = await observeSoundchartsPlaylists(
      tx,
      sources,
      sourceOrigin,
    )
    const placements = observed.flatMap(
      ({ source, playlistId }, index): CatalogOccurrence[] => {
        const placement = input.placements[index]
        if (!placement) return []
        return [
          {
            target: { kind: 'playlist', id: playlistId },
            origin: {
              ...sourceOrigin,
              occurrenceKey: `${version}:${index}`,
              subjectKind,
              subjectId: itemId,
              relationshipRole: 'playlist_placement',
              page: input.offset,
              position: placement.reportedPosition ?? undefined,
              details: {
                ...details,
                ...source,
                ...soundchartsMetadata(source),
                reportedCount: placement.reportedTrackCount,
                peakPosition: placement.peakPosition ?? null,
                peakPositionAt: placement.peakPositionAt ?? null,
                enteredAt: placement.enteredAt ?? null,
                exitedAt: placement.exitedAt ?? null,
                row: index,
                sourceObservedAt:
                  placement.sourceObservedAt?.toISOString() ?? null,
              },
            },
          },
        ]
      },
    )
    await observeCatalogOccurrences(tx, [
      ...placements,
      {
        target: { kind: subjectKind, id: itemId },
        origin: {
          ...sourceOrigin,
          operation: pageOperation,
          subjectKind,
          subjectId: itemId,
          page: input.offset,
          details: {
            ...details,
            platform: input.platform,
            placementSort: soundchartsPlacementSortKey(
              input.sort ?? defaultSoundchartsPlacementSort,
            ),
            nextOffset: input.nextOffset,
            total: input.total,
          },
        },
      },
    ])
  }
  await (transaction ? publish(transaction) : db.transaction(publish))
}

function completionMarker(playlistId: string) {
  return and(
    soundchartsObservation(contentsOperation),
    eq(catalogObservation.targetKind, 'playlist'),
    eq(catalogObservation.targetId, playlistId),
    eq(catalogObservation.relationshipRole, completeRole),
  )
}

/** Publish a contiguous list. Only a traversal to the end can be imported. */
export async function publishSoundchartsSnapshot(
  input: SnapshotInput,
  transaction?: Transaction,
) {
  const entries = soundchartsEntrySchema
    .array()
    .max(10_000)
    .parse(input.entries)
  const start = input.prefix?.length ?? 0
  const end = start + entries.length
  const loaded = end + (input.tail?.length ?? 0)
  const total = input.total ?? loaded
  const limited = loaded < total || !!input.tail?.length || !!input.pauseReason
  if (
    loaded > total ||
    entries.some(({ position }, index) => position !== start + index + 1)
  )
    throw new Error('Soundcharts did not return a complete ordered playlist.')
  const pages = input.pages ?? [
    { first: start + 1, last: end, responseId: input.responseId },
  ]
  let nextPosition = start + 1
  for (const { first, last } of pages) {
    if (
      first !== nextPosition ||
      !Number.isInteger(last) ||
      last < (entries.length ? first : 0) ||
      last > end
    )
      throw new Error('Soundcharts playlist response coverage is incomplete.')
    nextPosition = last + 1
  }
  if (nextPosition !== end + 1 || (!entries.length && pages.length !== 1))
    throw new Error('Soundcharts playlist response coverage is incomplete.')
  const publish = async (tx: Transaction) => {
    await lockLibraryTrackWrites(tx)
    const playlistId = await resolvePlaylistAddress(tx, input.playlistId)
    const source = playlistId
      ? await readSoundchartsSource(tx, playlistId)
      : null
    if (!playlistId || !source)
      throw new Error('Soundcharts playlist source is unavailable.')
    const [stored] = await tx
      .select({ id: catalogObservation.id })
      .from(catalogObservation)
      .where(
        and(
          soundchartsObservation(contentsOperation),
          eq(catalogObservation.targetKind, 'playlist'),
          eq(catalogObservation.targetId, playlistId),
          generation(input.jobId),
        ),
      )
      .limit(1)
    if (stored) return
    const snapshotOrigin = {
      ...origin(input, contentsOperation),
      subjectKind: 'playlist',
      subjectId: playlistId,
    }
    if (input.prefix?.length)
      await copyPlaylistEntries(
        tx,
        playlistId,
        soundchartsProvider,
        input.jobId,
        input.prefix,
        1,
      )
    if (input.tail?.length)
      await copyPlaylistEntries(
        tx,
        playlistId,
        soundchartsProvider,
        input.jobId,
        input.tail,
        end + 1,
      )
    const linkedTracks = await observeSoundchartsRecordings(
      tx,
      source.platform,
      entries,
      snapshotOrigin,
    )
    const version = { version: input.jobId, responseId: input.responseId }
    const observations = pages.flatMap(({ first, last, responseId }) =>
      entries
        .slice(first - start - 1, last - start)
        .flatMap((entry): CatalogOccurrence[] => {
          const trackId = linkedTracks[entry.position - start - 1] ?? null
          const entryOrigin = {
            ...snapshotOrigin,
            responseId,
            page: first - 1,
            relationshipRole: entryRole,
            position: entry.position,
            details: { ...entry, ...version, responseId, trackId },
          }
          const occurrence = {
            target: {
              kind: 'playlist-entry',
              id: createStableId(
                'playlist-entry',
                `${input.jobId}:${entry.position}`,
              ),
            },
            origin: entryOrigin,
          }
          // The occurrence survives if a linked track is later merged or removed.
          return trackId
            ? [
                occurrence,
                {
                  target: { kind: 'track', id: trackId },
                  origin: entryOrigin,
                },
              ]
            : [occurrence]
        }),
    )
    await observeCatalogOccurrences(tx, [
      ...observations,
      {
        target: { kind: 'playlist', id: playlistId },
        origin: {
          ...snapshotOrigin,
          relationshipRole: limited ? 'playlist_preview' : completeRole,
          details: {
            ...version,
            total,
            complete: !limited,
            ...(limited && {
              limited: true,
              loaded,
              canResume: !input.tail?.length && loaded < total,
            }),
            ...(input.pauseReason && { pauseReason: input.pauseReason }),
            sourceObservedAt: input.sourceObservedAt?.toISOString() ?? null,
            ...(input.playlistMetadata && {
              playlistMetadata: soundchartsMetadata(
                SoundchartsPlaylistMetadataSchema.parse(input.playlistMetadata),
              ),
            }),
            ...(input.playlistMetadataResponseId && {
              playlistMetadataResponseId: input.playlistMetadataResponseId,
            }),
          },
        },
      },
    ])
  }
  await (transaction ? publish(transaction) : db.transaction(publish))
}

const byGeneration = [
  desc(catalogObservation.observedAt),
  desc(catalogObservation.jobId),
  desc(catalogObservation.id),
]

function playlistSource(
  playlistId: string,
  source: Omit<PublicPlaylistOrigin, 'observedAt'>,
): SoundchartsPlaylist['source'] {
  return {
    ...soundchartsMetadata(source),
    playlistId,
    platform: source.platform,
    storefront: source.storefront,
    name: source.name,
    artworkUrl: source.artworkUrl,
    sourceUrl: source.sourceUrl,
    discoveryProvider: source.discoveryProvider,
    metadataReceipt: source.metadataReceipt,
  }
}

type PlaylistEvidence = Awaited<
  ReturnType<typeof readSoundchartsPlaylistEvidence>
>

function placementResult(
  placement: Observation,
  detail: z.infer<typeof PlacementDetails>,
  evidence: PlaylistEvidence,
): Placement {
  const candidate = detail.row === undefined ? undefined : evidence[detail.row]
  const saved =
    candidate?.providerPlaylistId === detail.providerPlaylistId &&
    candidate.platform === detail.platform
      ? candidate
      : undefined
  return {
    ...playlistSource(placement.targetId, detail),
    ...soundchartsMetadata(detail, saved?.metadata),
    peakPosition: detail.peakPosition ?? saved?.placement?.peakPosition ?? null,
    peakPositionAt:
      detail.peakPositionAt ?? saved?.placement?.peakPositionAt ?? null,
    enteredAt: detail.enteredAt ?? saved?.placement?.enteredAt ?? null,
    exitedAt: detail.exitedAt ?? saved?.placement?.exitedAt ?? null,
    position: placement.position,
    positionAt: detail.sourceObservedAt ?? null,
    reportedCount: detail.reportedCount,
    observedAt: detail.sourceObservedAt ?? placement.observedAt.toISOString(),
    jobId: placement.jobId ?? detail.version,
    responseId: placement.responseId ?? detail.responseId,
  }
}

export function readSoundchartsCatalogue<T>(
  read: (tx: Transaction) => Promise<T>,
  { transaction }: { transaction?: Transaction } = {},
) {
  return transaction
    ? read(transaction)
    : db.transaction(read, {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      })
}

export async function getSoundchartsPlacements(
  id: string,
  platform: SoundchartsPlatform,
  offset: number,
  sort: SoundchartsPlacementSort = defaultSoundchartsPlacementSort,
  transaction?: Transaction,
): Promise<PlacementPage> {
  return readSoundchartsCatalogue(
    async (tx) => {
      const itemId = await resolveCatalogMediaId(tx, id)
      const recordingId = await readSoundchartsRecordingId(tx, itemId)
      const order = soundchartsPlacementSortKey(sort)
      const storedOrder = sql`${catalogObservation.details}->>'placementSort'`
      const requestedOrder = sql`${storedOrder} = ${order}`
      const acceptsLegacy =
        order === soundchartsPlacementSortKey(defaultSoundchartsPlacementSort)
      const [marker] = await tx
        .select()
        .from(catalogObservation)
        .where(
          and(
            soundchartsObservation(pageOperation),
            recordingId
              ? sql`${catalogObservation.details}->>'recordingId' = ${recordingId}`
              : eq(catalogObservation.mediaItemId, itemId),
            eq(catalogObservation.page, offset),
            sql`${catalogObservation.details}->>'platform' = ${platform}`,
            acceptsLegacy
              ? or(requestedOrder, sql`${storedOrder} is null`)
              : requestedOrder,
          ),
        )
        .orderBy(desc(sql`${storedOrder} is not null`), ...byGeneration)
        .limit(1)
      if (!marker)
        return {
          itemId,
          recordingId,
          observedAt: null,
          nextOffset: null,
          items: [],
        }
      const detail = PlacementPageDetails.parse(marker.details)
      const rows = marker.subjectId
        ? await tx
            .select()
            .from(catalogObservation)
            .where(
              and(
                soundchartsObservation(placementOperation),
                eq(
                  catalogObservation.subjectKind,
                  marker.subjectKind ?? 'track',
                ),
                eq(catalogObservation.subjectId, marker.subjectId),
                generation(detail.version),
              ),
            )
            .orderBy(sql`(${catalogObservation.details}->>'row')::int`)
        : []
      const details = rows.map((row) => ({
        row,
        detail: PlacementDetails.parse(row.details),
      }))
      const evidence = details.some(
        ({ detail }) => detail.subscriberCount === undefined,
      )
        ? await readSoundchartsPlaylistEvidence(
            tx,
            marker.responseId ?? detail.responseId,
          )
        : []
      return {
        itemId,
        recordingId,
        observedAt: marker.observedAt.toISOString(),
        nextOffset: detail.nextOffset,
        items: rankSoundchartsPlacements(
          details.map(({ row, detail }) =>
            placementResult(row, detail, evidence),
          ),
          sort,
        ),
        ...(!detail.placementSort && { legacyOrder: true }),
      }
    },
    {
      transaction,
    },
  )
}

async function readSeedPlacement(
  reader: Reader,
  playlistId: string,
  seedId: string,
  recordingId: string | null,
) {
  const aliases = reader
    .select({ id: catalogMediaAlias.aliasId })
    .from(catalogMediaAlias)
    .where(eq(catalogMediaAlias.mediaItemId, seedId))
  const [placement] = await reader
    .select()
    .from(catalogObservation)
    .where(
      and(
        soundchartsObservation(placementOperation),
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.subjectKind, 'track'),
        recordingId
          ? sql`${catalogObservation.details}->>'recordingId' = ${recordingId}`
          : or(
              eq(catalogObservation.subjectId, seedId),
              sql`${catalogObservation.subjectId} in (${aliases})`,
            ),
      ),
    )
    .orderBy(...byGeneration)
    .limit(1)
  if (!placement) return null
  const detail = PlacementDetails.parse(placement.details)
  const evidence =
    detail.subscriberCount === undefined
      ? await readSoundchartsPlaylistEvidence(
          reader,
          placement.responseId ?? detail.responseId,
        )
      : []
  return placementResult(placement, detail, evidence)
}

function snapshotOccurrences(playlistId: string) {
  return and(
    eq(catalogObservation.operation, contentsOperation),
    sql`${catalogObservation.provider} in ('soundcharts','social-fetch','groundsocial')`,
    eq(catalogObservation.targetKind, 'playlist-entry'),
    eq(catalogObservation.subjectKind, 'playlist'),
    eq(catalogObservation.subjectId, playlistId),
  )
}

const occurrenceTrackId = soundchartsPlaylistTrackId(
  sql`${catalogObservation.details}->>'trackId'`,
)
const occurrenceColumns = {
  key: catalogObservation.targetId,
  details: catalogObservation.details,
  trackId: occurrenceTrackId,
}

/** Recheck the recorded occurrence and its eligible editions in the review transaction. */
export async function findStoredSoundchartsMatchReview(
  tx: Transaction,
  playlistId: string,
  key: string,
) {
  const [row] = await tx
    .select(occurrenceColumns)
    .from(catalogObservation)
    .where(
      and(
        snapshotOccurrences(playlistId),
        eq(catalogObservation.targetId, key),
      ),
    )
    .orderBy(...byGeneration)
    .limit(1)
    .for('share', { of: catalogObservation })
  if (!row) return
  return readSoundchartsOccurrenceReview(tx, playlistId, {
    key,
    entry: EntryDetails.parse(row.details),
    id: row.trackId,
  })
}

export async function readSnapshotMarker(
  tx: Pick<Transaction, 'select'>,
  playlistId: string,
  {
    selected,
    version,
    activeJob,
    includePreview = true,
  }: {
    selected?: PlaylistProvider
    version?: string
    activeJob?: string
    includePreview?: boolean
  },
) {
  const published = inArray(
    catalogObservation.relationshipRole,
    includePreview ? [completeRole, 'playlist_preview'] : [completeRole],
  )
  const progress = version ?? activeJob
  const [marker] = await tx
    .select({
      provider: catalogObservation.provider,
      observedAt: catalogObservation.observedAt,
      jobId: catalogObservation.jobId,
      responseId: catalogObservation.responseId,
      details: catalogObservation.details,
    })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.operation, contentsOperation),
        sql`${catalogObservation.provider} in ('soundcharts','social-fetch','groundsocial')`,
        progress
          ? or(
              published,
              and(
                eq(catalogObservation.relationshipRole, 'playlist_progress'),
                generation(progress),
              ),
            )
          : published,
        version ? eq(catalogObservation.jobId, version) : undefined,
      ),
    )
    .orderBy(
      ...(selected ? [desc(eq(catalogObservation.provider, selected))] : []),
      desc(published),
      ...byGeneration,
    )
    .limit(1)
  return marker
}

type SnapshotEntrySort = Pick<
  SoundchartsSnapshotEntriesQuery,
  'q' | 'sortBy' | 'direction'
>
const defaultSnapshotEntrySort: SnapshotEntrySort = {
  sortBy: 'position',
  direction: 'asc',
}
const SnapshotOccurrenceRows = z.array(
  z.object({
    key: z.string(),
    details: EntryDetails,
    trackId: z.string().nullable(),
  }),
)
const SortedSnapshotPage = z.object({
  totalCount: z.number().int().nonnegative(),
  maxScrobbles: z.number().int().nonnegative(),
  rows: SnapshotOccurrenceRows,
})

// The snapshot describes each occurrence, including tracks with no local ID.
// Use its captured values when present, with the shared library expressions
// providing metadata and listening information for matched recordings.
const storedArtists = sql`(select string_agg(value, ', ' order by ordinal)
  from jsonb_array_elements_text(pi.details->'artists') with ordinality as artists(value, ordinal))`
const selectedEditions = sql`cardinality(pi.track_ids) > 1 and mi.in_library`
const occurrenceScrobbles = sql`case when ${selectedEditions}
  then (${selectedListening(sql`pi.track_ids`, sql`count(*)::int`)})
  else lt.scrobble_count end`
function snapshotEntrySortExpression(key: SnapshotEntrySort['sortBy']) {
  const linked = playlistEntrySortExpression(key)
  switch (key) {
    case 'title':
      return sql`coalesce(lower(pi.details->>'title'), ${linked})`
    case 'artists':
      return sql`coalesce(lower(${storedArtists}), lower(pi.details->>'artist'), ${linked})`
    case 'album':
      return sql`coalesce(lower(pi.details->>'album'), ${linked})`
    case 'duration':
      return sql`coalesce((pi.details->>'durationSec')::int, ${linked})`
    case 'scrobbles':
      return occurrenceScrobbles
    case 'lastListened':
      return sql`case when ${selectedEditions}
        then (${selectedListening(sql`pi.track_ids`, sql`max(listened_at)`)})
        else ${linked} end`
    case 'kind':
      return sql`'track'::text`
    default:
      return linked
  }
}

async function readSortedSnapshotPage(
  tx: Transaction,
  playlistId: string,
  version: string,
  offset: number,
  query: SnapshotEntrySort,
) {
  const pattern = `%${(query.q ?? '').replace(/[\\%_]/g, '\\$&')}%`
  const search = query.q
    ? sql`where (${playlistEntrySearch(pattern)}
        or coalesce(lt.album_name, am.title) ilike ${pattern}
        or pi.details->>'title' ilike ${pattern}
        or pi.details->>'album' ilike ${pattern}
        or pi.details->>'artist' ilike ${pattern}
        or ${storedArtists} ilike ${pattern})`
    : sql``
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`
  const order = sql`sort_value ${direction} nulls last, position, key`
  const { rows } = await tx.execute(sql`
    with matched as materialized (
      select pi.key, pi.details, pi.position, ${occurrenceScrobbles} as scrobble_count,
        ${snapshotEntrySortExpression(query.sortBy)} as sort_value
      from (${publicPlaylistEntries(playlistId, sql`${version}`, true)}) pi
      left join library_track lt on lt.media_item_id = pi.media_item_id
      left join media_item mi on mi.id = pi.media_item_id
      left join media_item am on am.id = lt.album_media_item_id
      ${search}
    ), occurrence_page as materialized (
      select * from matched order by ${order}
      limit ${snapshotPageSize} offset ${offset}
    )
    select (select count(*)::int from matched) as "totalCount",
      (select coalesce(max(scrobble_count), 0) from matched) as "maxScrobbles",
      coalesce((select jsonb_agg(jsonb_build_object(
        'key', key, 'details', details,
        'trackId', ${soundchartsPlaylistTrackId(sql`occurrence_page.details->>'trackId'`)}
      ) order by ${order}) from occurrence_page), '[]'::jsonb) as rows
  `)
  return SortedSnapshotPage.parse(rows[0])
}

async function readSnapshotEntries(
  tx: Transaction,
  playlistId: string,
  marker: Pick<Observation, 'provider' | 'jobId'>,
  details: z.infer<typeof SnapshotDetails>,
  offset: number,
  query = defaultSnapshotEntrySort,
) {
  const sorted =
    query.q || query.sortBy !== 'position' || query.direction !== 'asc'
      ? await readSortedSnapshotPage(
          tx,
          playlistId,
          details.version,
          offset,
          query,
        )
      : undefined
  // Resolve aliases and playable recording targets after taking the page.
  const rows =
    sorted?.rows ??
    SnapshotOccurrenceRows.parse(
      (
        await tx.execute(sql`
    with occurrence_page as materialized (
      select target_id, details, position from ${catalogObservation}
      where ${snapshotOccurrences(playlistId)} and ${generation(details.version)}
      order by position
      limit ${snapshotPageSize} offset ${offset}
    )
    select target_id as key, details,
      ${soundchartsPlaylistTrackId(sql`occurrence_page.details->>'trackId'`)} as "trackId"
    from occurrence_page
    order by position
  `)
      ).rows,
    )
  const ordered = rows.map(({ key, details: entry, trackId }) => ({
    key,
    entry,
    id: trackId,
  }))
  const hydrated = await hydrateSoundchartsPlaylistTracks(
    tx,
    playlistId,
    ordered,
  )
  return {
    provider: PlaylistProviderSchema.parse(marker.provider),
    jobId: marker.jobId ?? details.version,
    ...(sorted && {
      totalCount: sorted.totalCount,
      maxScrobbles: sorted.maxScrobbles,
    }),
    nextOffset:
      offset + snapshotPageSize <
      (sorted?.totalCount ?? details.loaded ?? details.total)
        ? offset + snapshotPageSize
        : null,
    entries: hydrated.map((row, index) => {
      const entry = ordered[index]?.entry
      return {
        ...row,
        artists: entry?.artists,
        album: entry?.album,
        dateAdded: entry?.addedAt,
        responseId: entry?.responseId,
        responseJobId:
          entry?.responseJobId ??
          (details.version !== marker.jobId ? details.version : undefined),
        spotifyId: entry?.spotifyId,
        spotifyAlbumId: entry?.spotifyAlbumId,
        unavailableReason: entry?.unavailableReason,
      }
    }),
  }
}

/** Versioned continuation reads only the ordered slice and its recording data. */
export function readPublicPlaylistEntries(
  address: string,
  version: string,
  offset: number,
  query = defaultSnapshotEntrySort,
) {
  return readSoundchartsCatalogue(async (tx) => {
    const playlistId = await resolvePlaylistAddress(tx, address)
    const marker = playlistId
      ? await readSnapshotMarker(tx, playlistId, { version })
      : undefined
    if (!playlistId || !marker)
      throw new ServerError({
        statusCode: 404,
        message: 'Playlist snapshot not found',
      })
    return readSnapshotEntries(
      tx,
      playlistId,
      marker,
      SnapshotDetails.parse(marker.details),
      offset,
      query,
    )
  })
}

export async function getSoundchartsPlaylist(
  address: string,
  seedTrackId: string | undefined,
  offset = 0,
  version?: string,
  {
    transaction,
    resolved,
    selected = 'soundcharts',
    activeJob,
    includePreview,
  }: {
    transaction?: Transaction
    resolved?: {
      playlistId: string
      storedSource: PublicPlaylistOrigin
    }
    selected?: PlaylistProvider
    activeJob?: string
    includePreview?: boolean
  } = {},
): Promise<PlaylistResult | null> {
  return readSoundchartsCatalogue(
    async (tx) => {
      const playlistId =
        resolved?.playlistId ?? (await resolvePlaylistAddress(tx, address))
      if (!playlistId) return null
      const storedSource =
        resolved?.storedSource ??
        (await readPublicPlaylistOrigin(tx, playlistId))
      if (!storedSource) return null
      const source = playlistSource(playlistId, storedSource)
      const seedId = seedTrackId
        ? await resolveCatalogMediaId(tx, seedTrackId)
        : null
      const seedRecordingId = seedId
        ? await readSoundchartsRecordingId(tx, seedId)
        : null
      const placement = seedId
        ? await readSeedPlacement(tx, playlistId, seedId, seedRecordingId)
        : null
      const marker = await readSnapshotMarker(tx, playlistId, {
        selected,
        version,
        activeJob,
        includePreview,
      })
      if (!marker) {
        if (version)
          throw new ServerError({
            statusCode: 404,
            message: 'Playlist snapshot not found',
          })
        return { source, placement, snapshot: null, checkedAt: null }
      }
      const details = SnapshotDetails.parse(marker.details)
      // A native track list does not replace Soundcharts playlist metadata or its receipt.
      const metadataMarker =
        marker.provider === 'soundcharts'
          ? marker
          : (
              await tx
                .select()
                .from(catalogObservation)
                .where(completionMarker(playlistId))
                .orderBy(...byGeneration)
                .limit(1)
            )[0]
      const metadataDetails = metadataMarker
        ? SnapshotDetails.parse(metadataMarker.details)
        : undefined
      const snapshotMetadata =
        metadataDetails?.playlistMetadata ??
        (metadataMarker && metadataDetails
          ? await readSoundchartsPlaylistEvidence(
              tx,
              metadataMarker.responseId ?? metadataDetails.responseId,
            )
          : []
        ).find(
          (item) =>
            item.providerPlaylistId === storedSource.providerPlaylistId &&
            item.platform === storedSource.platform &&
            !item.placement,
        )?.metadata
      const metadata =
        snapshotMetadata &&
        metadataMarker &&
        metadataMarker.observedAt >= storedSource.observedAt
          ? soundchartsMetadata(snapshotMetadata, source)
          : soundchartsMetadata(source, snapshotMetadata)
      const metadataReceipt =
        metadataMarker && metadataDetails?.playlistMetadataResponseId
          ? {
              jobId: metadataMarker.jobId ?? metadataDetails.version,
              responseId: metadataDetails.playlistMetadataResponseId,
              observedAt: metadataMarker.observedAt.toISOString(),
            }
          : undefined
      const entryFilter = and(
        snapshotOccurrences(playlistId),
        generation(details.version),
      )
      const page = await readSnapshotEntries(
        tx,
        playlistId,
        marker,
        details,
        offset,
      )
      const loaded = details.loaded ?? details.total
      const recordingId = sql`${catalogObservation.details}->>'recordingId'`
      const seedPositions = seedId
        ? (
            await tx
              .select({ position: catalogObservation.position })
              .from(catalogObservation)
              .where(
                and(
                  entryFilter,
                  seedRecordingId
                    ? or(
                        sql`${recordingId} = ${seedRecordingId}`,
                        sql`${recordingId} is null and ${occurrenceTrackId} = ${seedId}`,
                      )
                    : sql`${occurrenceTrackId} = ${seedId}`,
                ),
              )
              .orderBy(catalogObservation.position)
          ).flatMap(({ position }) => position ?? [])
        : []
      return {
        source: {
          ...source,
          ...metadata,
          metadataReceipt: metadataReceipt ?? source.metadataReceipt,
        },
        placement,
        checkedAt:
          marker.provider === selected && details.complete
            ? marker.observedAt.toISOString()
            : null,
        snapshot: {
          ...page,
          complete: details.complete,
          limited: details.limited,
          canResume: details.canResume,
          pauseReason: details.pauseReason,
          loaded,
          observedAt:
            details.sourceObservedAt ?? marker.observedAt.toISOString(),
          responseId: marker.responseId ?? details.responseId,
          seedPositions,
          total: details.total,
        },
      }
    },
    {
      transaction,
    },
  )
}
