import { sanitizeProviderResponseBody } from '@repo/media-plugin-sdk'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import {
  type MusicBrainzLocalRecordingLookupInput,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  MAX_PROVIDER_RESPONSE_BYTES,
  type ProviderResponseBody,
} from '@repo/schemas/provider-response'
import {
  TRACK_RECORDING_LOOKUP_SOURCE,
  TrackRecordingLookupEvidenceSchema,
  type TrackRecordingLookupEvidence,
} from '@repo/schemas/track-recording-lookup'
import { sql, type SQLWrapper } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { env } from '@/env'
import { db } from '@/lib/db'
import { checksumJson } from '@/lib/media-utils'
import { providerSnapshot } from '@/schemas/db'
import {
  acceptedRecordingReference,
  effectiveRecordingLookupIds,
  isRecordingMbidReference,
} from './effective-recording-mbid'
import { lookupMusicBrainzLocalRecordings } from './musicbrainz-local/lookup'
import type { MusicBrainzLookupObserver } from './musicbrainz-local/remote'
import { spotifySearchArtistNames } from './spotify-track-search-evidence'

const timeoutMs = 1_500
// Ten IDs of either kind means this item exceeded the interactive input budget.
const idLimit = 10

export const TrackRecordingLookupKeySchema = z.object({
  recordingIds: z.array(z.string()),
  trackIds: z.array(z.string()),
  rejected: z.array(z.string()),
  dismissed: z.boolean(),
  artist: z.string().nullable(),
  title: z.string(),
})
export type TrackRecordingLookupKey = z.infer<
  typeof TrackRecordingLookupKeySchema
>

/** The input and decisions which must still agree when a caller acts on a saved answer. */
export function trackRecordingLookupKey(id: SQLWrapper) {
  const releaseTrack = sql`r.provider = 'musicbrainz' and r.reference_type = 'release-track'`
  const accepted = acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)
  return sql`(select jsonb_build_object(
    'recordingIds', ${effectiveRecordingLookupIds(id)},
    'trackIds', array(select distinct lower(btrim(r.external_id)) as mbid from provider_reference r
      where r.media_item_id = ${id} and ${releaseTrack} and ${accepted}
      and btrim(r.external_id) ~* ${musicBrainzIdPattern.source} order by mbid limit ${idLimit}),
    'rejected', array(select distinct lower(btrim(r.external_id)) as mbid from provider_reference r
      where r.media_item_id = ${id} and ((${releaseTrack}) or (r.provider = 'musicbrainz-core' and r.reference_type = 'recording') or
        ${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)})
      and (r.metadata->>'rejected' = 'true' or r.metadata->>'superseded' = 'true' or r.metadata->>'verified' = 'false') order by mbid),
    'dismissed', exists(select from musicbrainz_core_match c where c.media_item_id = ${id} and c.status = 'dismissed'),
    'title', m.title, 'artist', (${spotifySearchArtistNames(sql`m.id`)})[1]
  ) from media_item m where m.id = ${id})`
}

type LookupInput = {
  kind: 'recording' | 'track' | 'name'
  input: MusicBrainzLocalRecordingLookupInput
}

function inputsFor(key: TrackRecordingLookupKey, index: number): LookupInput[] {
  if (
    key.dismissed ||
    key.recordingIds.length >= idLimit ||
    key.trackIds.length >= idLimit
  )
    return []
  const inputs: LookupInput[] = []
  for (const kind of ['recording', 'track'] satisfies Array<
    'recording' | 'track'
  >) {
    for (const mbid of kind === 'recording' ? key.recordingIds : key.trackIds) {
      inputs.push({ kind, input: { key: `${index}-${inputs.length}`, mbid } })
    }
  }
  if (inputs.length) return inputs
  const artist = key.artist?.trim()
  const title = key.title.trim()
  if (!artist || !title || artist.length > 2000 || title.length > 2000)
    return []
  return [{ kind: 'name', input: { key: String(index), artist, title } }]
}

export function interpretTrackRecordingLookup(
  key: TrackRecordingLookupKey,
  inputs: LookupInput[],
  answer: MusicBrainzLocalRecordingLookupResult,
): Omit<TrackRecordingLookupEvidence, 'snapshotId'> {
  const base: Omit<TrackRecordingLookupEvidence, 'snapshotId'> = {
    status: 'unmatched',
    recordings: [],
    reason: null,
    exportName: answer.status === 'ok' ? answer.exportName : null,
  }
  if (
    key.dismissed ||
    key.recordingIds.length >= idLimit ||
    key.trackIds.length >= idLimit
  ) {
    return { ...base, status: key.dismissed ? 'conflict' : 'incomplete' }
  }
  if (!inputs.length) return base
  if (answer.status === 'unavailable')
    return { ...base, status: 'unavailable', reason: answer.reason }
  const rows = inputs.map(({ input }) =>
    answer.results.find((row) => row.key === input.key),
  )
  const recordings = rows.flatMap((row) => row?.recordings ?? [])
  const result = {
    ...base,
    recordings: [
      ...new Map(recordings.map((record) => [record.mbid, record])).values(),
    ],
  }
  if (rows.some((row) => !row || row.outcome === 'skipped' || row.truncated))
    return { ...result, status: 'incomplete' }
  if (
    recordings.some(({ mbid }) => key.rejected.includes(mbid)) ||
    inputs.some(({ input }) => input.mbid && key.rejected.includes(input.mbid))
  )
    return { ...result, status: 'conflict' }
  if (!recordings.length) return result
  if (inputs.every(({ kind }) => kind === 'name'))
    return { ...result, status: 'name' }
  const exact = inputs.every(({ kind, input }, index) => {
    const row = rows[index]
    if (row?.outcome !== 'matched' || row.recordings.length !== 1) return false
    const match = row.recordings[0]
    if (!match) return false
    return kind === 'recording'
      ? (match.method === 'mbid' && match.mbid === input.mbid) ||
          match.method === 'mbid-redirect'
      : match.method === 'track' || match.method === 'track-redirect'
  })
  const [first] = recordings
  if (exact && first && recordings.every(({ mbid }) => mbid === first.mbid)) {
    return { ...result, status: 'confirmed', recordings: [first] }
  }
  return { ...result, status: 'conflict' }
}

const StoredKeySchema = z.object({
  id: z.string(),
  key: TrackRecordingLookupKeySchema,
  saved: z.unknown(),
})
const SavedLookupSchema = z.object({
  key: TrackRecordingLookupKeySchema,
  evidence: TrackRecordingLookupEvidenceSchema,
})

function captureBody(text: string): ProviderResponseBody {
  if (new TextEncoder().encode(text).length > MAX_PROVIDER_RESPONSE_BYTES) {
    return { state: 'unavailable', reason: 'byte-limit' }
  }
  // An Access challenge or a proxy error page is not catalogue data.
  if (!text.trimStart().startsWith('{'))
    return { state: 'unavailable', reason: 'unsupported-format' }
  return sanitizeProviderResponseBody(
    { state: 'captured', text },
    'application/json',
    [
      env.MUSICBRAINZ_LOOKUP_TOKEN,
      env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET,
      env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID,
    ].filter((value): value is string => Boolean(value)),
  )
}

/** Called for one Spotify search or the two sides of an explicitly opened comparison. */
export async function lookupTrackRecordingEvidence(
  trackIds: readonly string[],
  options: { jobId?: string; expectedKey?: TrackRecordingLookupKey } = {},
) {
  const ids = [...new Set(trackIds)]
  if (ids.length > 2 || (options.expectedKey && ids.length !== 1))
    throw new RangeError(
      'Expected a single search target or one duplicate pair',
    )
  const evidence = new Map<string, TrackRecordingLookupEvidence>()
  if (!ids.length) return evidence
  const queried = await db.execute(sql`select lt.media_item_id as id,
      ${options.expectedKey ? sql`${JSON.stringify(options.expectedKey)}::jsonb` : trackRecordingLookupKey(sql`lt.media_item_id`)} as key,
      (select s.normalized_data from provider_snapshot s where s.media_item_id = lt.media_item_id
        and s.provider = 'musicbrainz' and s.source = ${TRACK_RECORDING_LOOKUP_SOURCE}
        and s.created_at >= now() - interval '5 minutes'
        order by s.created_at desc, s.id desc limit 1) as saved
    from library_track lt where lt.media_item_id = any(${sql.param(ids)}::text[]) order by lt.media_item_id`)
  const subjects = StoredKeySchema.array().parse(queried.rows)
  for (const { id, key, saved } of subjects) {
    const cached = SavedLookupSchema.safeParse(saved).data
    if (
      !options.jobId &&
      cached &&
      checksumJson(key) === checksumJson(cached.key) &&
      cached.evidence.status !== 'unavailable' &&
      cached.evidence.status !== 'incomplete'
    ) {
      evidence.set(id, cached.evidence)
    }
  }
  // Compare answers from one export. If one side needs a new lookup, refresh both together.
  if (
    evidence.size === subjects.length &&
    new Set([...evidence.values()].map((item) => item.exportName)).size <= 1
  )
    return evidence
  const pending = subjects.map(({ id, key }, index) => ({
    id,
    key,
    inputs: inputsFor(key, index),
  }))
  if (!pending.length) return evidence
  const inputs = pending.flatMap((item) =>
    item.inputs.map(({ input }) => input),
  )
  let exchange: { status: number | null; body: ProviderResponseBody } | null =
    null
  const observe: MusicBrainzLookupObserver = (read) => {
    exchange = read.ok
      ? { status: read.status, body: captureBody(read.text) }
      : {
          status: null,
          body: { state: 'unavailable', reason: 'transport-error' },
        }
  }
  const answer: MusicBrainzLocalRecordingLookupResult = inputs.length
    ? await lookupMusicBrainzLocalRecordings(inputs, { timeoutMs, observe })
    : { status: 'ok', exportName: '', elapsedMs: 0, results: [] }
  const rows = pending.map((item) => {
    const snapshotId = nanoid()
    const entry = {
      ...interpretTrackRecordingLookup(item.key, item.inputs, answer),
      snapshotId,
    }
    if (!inputs.length) entry.exportName = null
    evidence.set(item.id, entry)
    const payload = {
      inputs,
      subjectKeys: item.inputs.map(({ input }) => input.key),
      response: exchange,
      result: inputs.length ? answer : null,
    }
    return {
      id: snapshotId,
      mediaItemId: item.id,
      scrapeJobId: options.jobId,
      provider: 'musicbrainz',
      source: TRACK_RECORDING_LOOKUP_SOURCE,
      checksum: checksumJson(payload),
      payload,
      normalizedData: { key: item.key, evidence: entry },
    }
  })
  await db.insert(providerSnapshot).values(rows)
  return evidence
}
