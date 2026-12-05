import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { SeriesMemberRosterPageSchema } from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { createStableId, nativeCollectionId } from '@/lib/media-utils'
import { getScrapePlugin } from '@/plugins/registry'
import {
  albumCollectionScanPage,
  musicBrainzSeries,
  playlist,
  providerResponse,
  scrapeJob,
  scrapeJobLog,
} from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import {
  pinnedAlbumSeriesPublications,
  planIndependentPinnedSeriesShadows,
  saveIndependentPinnedSeriesShadows,
} from './album-collection-publish'
import {
  bulkSeriesWindowSize,
  type BulkSeriesEntry,
  type BulkSeriesPlan,
} from './bulk-album-series-plan'
import { observeCatalogOccurrences } from './catalog-discoveries'
import {
  coreCollectionScanPageFromRoster,
  coreSeriesScanReceiptInput,
} from './pinned-album-collection-scan'
import { getProviderSafety } from './provider-requests'
import { providerResponseCaptureValues } from './provider-response-history'

const counts = {
  groups: 0,
  torrents: 0,
  matchedLibrary: 0,
  newShadow: 0,
  reusedShadow: 0,
  needsReview: 0,
}

export class AlbumSeriesPublicationBusy extends Error {}

function isPublicationLockError(error: unknown) {
  const pgLockError = z.object({ code: z.enum(['55P03', '40P01']) })
  return (
    pgLockError.safeParse(error).success ||
    (error instanceof Error && pgLockError.safeParse(error.cause).success)
  )
}

/** Publish a bounded set of source-proved collections in one transaction. */
export async function publishBulkAlbumSeriesWave(input: {
  pin: BulkSeriesPlan['pin']
  entries: readonly BulkSeriesEntry[]
  batchId: string
  canContinue: () => Promise<boolean>
  kind: 'empty' | 'new-shadows'
}) {
  if (!input.entries.length) return new Set<string>()
  if (
    input.entries.length > bulkSeriesWindowSize ||
    input.entries.some((row) =>
      input.kind === 'empty'
        ? row.members !== 0
        : row.members < 1 || row.members > 50,
    )
  )
    throw new Error(
      'An Album series publication window must be bounded and use one-page sources.',
    )
  const lookup = musicBrainzCatalogueBatchLookup('series-members')
  if (!lookup)
    throw new Error('The pinned MusicBrainz series catalogue is unavailable.')
  const startedAt = new Date()
  const source = await lookup(
    input.entries.map((row) => `series:${row.seriesId}:1`),
  )
  const safety = await getProviderSafety('musicbrainz')
  if (safety.halted || safety.cooldownUntil || !(await input.canContinue()))
    throw new Error(
      'The local import does not have an active lease and provider slot.',
    )
  const selected = new Map(
    input.entries.map((row) => {
      const record = source.get(`series:${row.seriesId}:1`)
      const roster = SeriesMemberRosterPageSchema.safeParse(record?.value).data
      if (
        !record ||
        !roster ||
        record.revision !== input.pin.revision ||
        record.snapshotDate !== input.pin.snapshotDate ||
        roster.seriesId !== row.seriesId ||
        roster.page !== 1 ||
        roster.total !== row.members ||
        roster.members.length !== row.members
      )
        throw new Error(
          'The approved Album series no longer matches the pinned roster.',
        )
      return [row.seriesId, { ...row, roster }]
    }),
  )
  return db
    .transaction(async (tx) => {
      if (input.kind === 'new-shadows')
        await tx.execute(sql`set local lock_timeout = '250ms'`)
      await lockLibraryTrackWrites(tx)
      if (input.kind === 'new-shadows') {
        // Album edits and some provider writes do not take the catalogue advisory lock.
        // Reserve the matching inputs before reading them. NOWAIT avoids holding one
        // table while waiting on another writer that may need it.
        await tx.execute(sql`lock table media_item, album, artist, media_credit,
        provider_reference, provider_reference_override, external_link, lastfm_album_link,
        media_override, provider_current_state,
        musicbrainz_core_match, catalog_media_alias, musicbrainz_series_match_veto
        in share row exclusive mode nowait`)
      }
      // Job creation takes this lock alone. Fall back to ordinary jobs if it is busy.
      const gate = await tx.execute(
        sql`select pg_try_advisory_xact_lock(614104) as held`,
      )
      if (!z.object({ held: z.boolean() }).parse(gate.rows[0]).held)
        return new Set<string>()
      const ids = [...selected.keys()]
      const inFlight = await tx
        .select({ id: sql<string>`${scrapeJob.options}->>'externalId'` })
        .from(scrapeJob)
        .where(
          and(
            eq(scrapeJob.provider, 'musicbrainz'),
            inArray(scrapeJob.status, ['queued', 'running']),
            sql`${scrapeJob.options}->>'task' = ${ALBUM_COLLECTION_SCAN_TASK}`,
            sql`${scrapeJob.options}->>'externalId' = any(${sql.param(ids)}::text[])`,
          ),
        )
      const active = new Set(inFlight.map(({ id }) => id))
      const directory = await tx
        .select({
          series: musicBrainzSeries,
          collectionId: playlist.id,
          snapshotId: playlist.snapshotId,
        })
        .from(musicBrainzSeries)
        .leftJoin(
          playlist,
          and(
            eq(playlist.kind, 'collection'),
            eq(playlist.catalogProvider, 'musicbrainz'),
            eq(playlist.catalogExternalId, musicBrainzSeries.id),
          ),
        )
        .where(inArray(musicBrainzSeries.id, ids))
      if (directory.length !== selected.size)
        throw new Error('The approved Album series directory changed.')
      const directoryById = new Map(
        directory.map((row) => [row.series.id, row]),
      )
      const prepared = []
      for (const seriesId of ids) {
        const item = directoryById.get(seriesId)
        if (!item)
          throw new Error('The approved Album series directory changed.')
        const { series, collectionId, snapshotId } = item
        const entry = selected.get(series.id)
        if (
          !entry ||
          series.entityType !== entry.entityType ||
          series.revision !== input.pin.mirrorCommit ||
          series.snapshotDate !== input.pin.snapshotDate
        )
          throw new Error('The approved Album series directory changed.')
        // A saved collection with prior state is left for the normal replay and supersession checks.
        if (snapshotId || active.has(series.id)) {
          if (input.kind === 'new-shadows') break
          continue
        }
        const page = coreCollectionScanPageFromRoster({
          series,
          roster: entry.roster,
          revision: input.pin.revision,
          snapshotDate: input.pin.snapshotDate,
        })
        if (!page.core)
          throw new Error('The Album series has no pinned source proof.')
        const id = nanoid()
        const claim =
          collectionId ?? nativeCollectionId('musicbrainz', series.id)
        const receipt = providerResponseCaptureValues(
          coreSeriesScanReceiptInput(id, page),
        )
        if (receipt.bodyState !== 'captured')
          throw new Error('The source receipt could not be retained.')
        prepared.push({ series, claim, id, page, pinned: page.core, receipt })
      }
      const plugin =
        input.kind === 'new-shadows'
          ? await getScrapePlugin('musicbrainz')
          : undefined
      if (input.kind === 'new-shadows' && !plugin)
        throw new Error('The MusicBrainz scan plugin is unavailable.')
      const planned = plugin
        ? await planIndependentPinnedSeriesShadows(
            tx,
            prepared.map(({ claim, id, page, receipt }) => ({
              collectionId: claim,
              jobId: id,
              page,
              responseId: receipt.id,
            })),
            plugin,
          )
        : undefined
      const results = prepared.flatMap((row) => {
        const shadows = planned?.get(row.series.id)
        return planned && !shadows
          ? []
          : [
              {
                ...row,
                shadows,
                counts: {
                  ...counts,
                  groups: row.page.totalGroups,
                  newShadow: shadows?.length ?? 0,
                },
              },
            ]
      })
      if (!results.length) return new Set<string>()
      if (!(await input.canContinue()))
        throw new Error('The local Album series import lease ended.')
      const finishedAt = new Date()
      const claimed = await tx
        .insert(playlist)
        .values(
          results.map(
            ({ series, claim, id }): typeof playlist.$inferInsert => ({
              id: claim,
              kind: 'collection',
              name: series.name,
              catalogProvider: 'musicbrainz',
              catalogExternalId: series.id,
              checkedAt: finishedAt,
              snapshotId: id,
            }),
          ),
        )
        .onConflictDoUpdate({
          target: playlist.id,
          set: { checkedAt: finishedAt, snapshotId: sql`excluded.snapshot_id` },
          setWhere: sql`${playlist.kind} = 'collection' and ${playlist.catalogProvider} = excluded.catalog_provider
        and ${playlist.catalogExternalId} = excluded.catalog_external_id and ${playlist.snapshotId} is null`,
        })
        .returning({ id: playlist.id })
      if (claimed.length !== results.length)
        throw new Error('An Album series already has another publication.')
      await tx.insert(scrapeJob).values(
        results.map(
          ({
            series,
            claim,
            id,
            counts,
            page,
          }): typeof scrapeJob.$inferInsert => ({
            id,
            provider: 'musicbrainz',
            status: 'succeeded',
            startedAt,
            finishedAt,
            scope: { mediaItemIds: [], mediaType: 'album', limit: 1 },
            options: {
              task: ALBUM_COLLECTION_SCAN_TASK,
              collectionId: claim,
              provider: 'musicbrainz',
              externalId: series.id,
              scanId: id,
              batchId: input.batchId,
              pinnedSeries: true,
              pinnedSeriesImport: {
                id: series.id,
                revision: input.pin.revision,
              },
              groupKey: createStableId(
                ALBUM_COLLECTION_SCAN_TASK,
                JSON.stringify(['musicbrainz', series.id]),
              ),
              collectionScan: { status: 'complete', pages: 1, ...counts },
              progress: { pagesRead: 1, totalPages: page.pages },
            },
            confirmBroadRun: false,
          }),
        ),
      )
      await tx
        .insert(providerResponse)
        .values(results.map(({ receipt }) => receipt))
      await tx.insert(albumCollectionScanPage).values(
        results.map(({ id, page, receipt }) => ({
          scanId: id,
          page: page.page,
          payload: page,
          responseId: receipt.id,
        })),
      )
      await saveIndependentPinnedSeriesShadows(
        tx,
        results.flatMap(({ shadows }) => shadows ?? []),
      )
      await observeCatalogOccurrences(
        tx,
        results.flatMap(
          ({ id, claim, series, page, pinned, receipt, counts }) =>
            pinnedAlbumSeriesPublications({
              collectionId: claim,
              jobId: id,
              responseId: receipt.id,
              source: {
                externalId: series.id,
                name: page.name,
                url: page.sourceUrl ?? null,
              },
              pinned,
              counts,
            }),
        ),
      )
      await tx.insert(scrapeJobLog).values(
        results.map(({ id, counts }) => ({
          id: nanoid(),
          jobId: id,
          level: 'info',
          message: 'Validated and saved the collection.',
          metadata: counts,
        })),
      )
      return new Set(results.map(({ series }) => series.id))
    })
    .catch((error: unknown) => {
      if (input.kind === 'new-shadows' && isPublicationLockError(error))
        throw new AlbumSeriesPublicationBusy(
          'Another catalogue writer is active.',
          { cause: error },
        )
      throw error
    })
}
