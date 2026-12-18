import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import { catalogMediaAlias, catalogObservation, mediaItem } from '@/schemas/db'
import {
  observeCatalogOccurrences,
  type CatalogOccurrence,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<Transaction, 'select'>
type Identity = 'recordingId' | 'spotifyId'

export type PlaylistCheckpointEntry = {
  addedAt?: unknown
  recordingId?: unknown
  spotifyId?: unknown
}

function additionDate(entry: PlaylistCheckpointEntry) {
  return typeof entry.addedAt === 'string' ? Date.parse(entry.addedAt) : NaN
}

export function playlistDateOrder(entries: readonly PlaylistCheckpointEntry[]) {
  let previous = Infinity
  for (const entry of entries) {
    const date = additionDate(entry)
    if (!Number.isFinite(date))
      return 'The source did not supply every date added.'
    if (date > previous)
      return 'The source is not returning tracks newest first.'
    previous = date
  }
}

function checkpointKey(entry: PlaylistCheckpointEntry, identity: Identity) {
  const id = entry[identity]
  const date = additionDate(entry)
  return typeof id === 'string' && id && Number.isFinite(date)
    ? JSON.stringify([id, date])
    : undefined
}

type Overlap =
  | { kind: 'overlap'; added: number; matched: number }
  | { kind: 'pending' }
  | { kind: 'unsafe'; reason: string }

/** A stop requires the fetched prefix to match the saved head and its entire
 * equal-date group. New entries at that date or a changed overlap are ambiguous. */
export function findPlaylistOverlap(
  fresh: readonly PlaylistCheckpointEntry[],
  saved: readonly PlaylistCheckpointEntry[],
  identity: Identity,
): Overlap {
  const dateProblem = playlistDateOrder(fresh) ?? playlistDateOrder(saved)
  if (dateProblem) return { kind: 'unsafe', reason: dateProblem }
  const head = saved[0]
  if (!head) return { kind: 'pending' }
  const date = additionDate(head)
  const added = fresh.findIndex((entry) => additionDate(entry) <= date)
  if (added < 0) return { kind: 'pending' }
  const keys = saved.map((entry) => checkpointKey(entry, identity))
  const groupLength = saved.findIndex((entry) => additionDate(entry) < date)
  const group = keys.slice(0, groupLength < 0 ? keys.length : groupLength)
  const matched = Math.min(saved.length, fresh.length - added)
  const unsafe: Overlap = {
    kind: 'unsafe',
    reason:
      'The saved tracks could not be matched reliably by identity and date added.',
  }
  if (
    group.some((key) => !key) ||
    new Set(group).size !== group.length ||
    fresh.slice(added, added + matched).some((entry, index) => {
      const key = checkpointKey(entry, identity)
      return !key || key !== keys[index]
    })
  )
    return unsafe
  if (matched < group.length || fresh.length === added + group.length)
    return { kind: 'pending' }
  const following = fresh[added + group.length]
  if (following && additionDate(following) >= date) return unsafe
  return { kind: 'overlap', added, matched }
}

/** An incremental read can stop only when both the boundary and the change
 * in total agree. A pause leaves the previous list available for review. */
export function checkPlaylistSync(
  fresh: readonly PlaylistCheckpointEntry[],
  previous: NonNullable<Awaited<ReturnType<typeof readPlaylistGeneration>>>,
  identity: Identity,
  total: number,
  atLimit: boolean,
): Overlap {
  const overlap = findPlaylistOverlap(
    fresh,
    previous.entries.map((row) => row.details ?? {}),
    identity,
  )
  const priorTotal = previous.marker.details?.total
  if (
    overlap.kind === 'overlap' &&
    (typeof priorTotal !== 'number' || priorTotal + overlap.added !== total)
  )
    return {
      kind: 'unsafe',
      reason:
        'The playlist total changed beyond the newly added tracks. Refresh the playlist to check the changes.',
    }
  if (overlap.kind === 'pending' && atLimit)
    return {
      kind: 'unsafe',
      reason:
        'The saved tracks were not reached within the read limit. Review a full refresh in Sources.',
    }
  return overlap
}

export async function readPlaylistGeneration(
  reader: Reader,
  playlistId: string,
  provider: string,
  version: string,
) {
  const [marker] = await reader
    .select()
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.provider, provider),
        eq(catalogObservation.operation, 'playlist-contents'),
        eq(catalogObservation.targetKind, 'playlist'),
        eq(catalogObservation.targetId, playlistId),
        eq(catalogObservation.jobId, version),
        inArray(catalogObservation.relationshipRole, [
          'playlist_preview',
          'playlist_snapshot',
          'playlist_progress',
        ]),
      ),
    )
    .limit(1)
  const generation = marker?.details?.version
  if (!marker || typeof generation !== 'string') return
  return {
    marker,
    entries: await readPlaylistEntries(
      reader,
      playlistId,
      provider,
      generation,
    ),
  }
}

export function readPlaylistEntries(
  reader: Reader,
  playlistId: string,
  provider: string,
  version: string,
) {
  return reader
    .select()
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.provider, provider),
        eq(catalogObservation.operation, 'playlist-contents'),
        eq(catalogObservation.subjectKind, 'playlist'),
        eq(catalogObservation.subjectId, playlistId),
        eq(catalogObservation.targetKind, 'playlist-entry'),
        eq(catalogObservation.relationshipRole, 'playlist_entry'),
        sql`${catalogObservation.details}->>'version' = ${version}`,
      ),
    )
    .orderBy(catalogObservation.position)
}

type SavedEntry = Awaited<ReturnType<typeof readPlaylistEntries>>[number]

export async function copyPlaylistEntries(
  tx: Transaction,
  playlistId: string,
  provider: string,
  jobId: string,
  rows: readonly SavedEntry[],
  startPosition: number,
) {
  // Entry observations deliberately outlive their media records. Recreate a
  // linked track observation only if its recorded address still resolves.
  await lockLibraryTrackWrites(tx)
  const trackIds = [
    ...new Set(
      rows.flatMap((row) => {
        const trackId = row.details?.trackId
        return typeof trackId === 'string' ? [trackId] : []
      }),
    ),
  ]
  const existing = new Set<string>()
  if (trackIds.length) {
    const tracks = await tx
      .select({ id: mediaItem.id })
      .from(mediaItem)
      .where(inArray(mediaItem.id, trackIds))
    const aliases = await tx
      .select({ id: catalogMediaAlias.aliasId })
      .from(catalogMediaAlias)
      .where(inArray(catalogMediaAlias.aliasId, trackIds))
    for (const { id } of [...tracks, ...aliases]) existing.add(id)
  }
  const copies = rows.flatMap((row, index): CatalogOccurrence[] => {
    const position = startPosition + index
    const targetId =
      position === row.position
        ? row.targetId
        : createStableId('playlist-entry', JSON.stringify([jobId, position]))
    const details = {
      ...row.details,
      version: jobId,
      position,
      responseJobId: row.details?.responseJobId ?? row.jobId,
    }
    const trackId = row.details?.trackId
    const origin = {
      provider,
      operation: 'playlist-contents',
      occurrenceKey: jobId,
      jobId,
      observedAt: row.observedAt,
      responseId: row.responseId ?? undefined,
      subjectKind: 'playlist',
      subjectId: playlistId,
      relationshipRole: 'playlist_entry',
      page: row.page ?? undefined,
      position,
      details,
    }
    return [
      { target: { kind: 'playlist-entry', id: targetId }, origin },
      ...(typeof trackId === 'string' && existing.has(trackId)
        ? [{ target: { kind: 'track', id: trackId }, origin }]
        : []),
    ]
  })
  return observeCatalogOccurrences(tx, copies)
}
