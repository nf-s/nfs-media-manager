import { sql, type SQLWrapper } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzIdSchema,
} from '@repo/schemas/musicbrainz-core'
import { SeriesMemberSchema } from '@repo/schemas/musicbrainz-series-directory'
import { z } from 'zod'
import {
  effectiveRecordingIdentity,
  isRecordingMbidReference,
  mediaIdsByEffectiveRecording,
} from './effective-recording-mbid'

const typedSeriesType = z.enum([
  'artist',
  'recording',
  'event',
  'work',
  'series',
])
const occurrence = SeriesMemberSchema.pick({
  relationId: true,
  entityType: true,
  id: true,
  title: true,
  artist: true,
  number: true,
  sourceOrder: true,
  ended: true,
}).extend({ sourcePosition: z.int().positive(), entityType: typedSeriesType })

export const typedSeriesSource = z.object({
  seriesId: z.uuid(),
  entityType: typedSeriesType,
  members: z.array(occurrence).max(10_000),
})
export type TypedSeriesSource = z.infer<typeof typedSeriesSource>

const owner = z.object({ id: z.string(), external_id: MusicBrainzIdSchema })

export function uniqueSeriesOwners(rows: readonly z.infer<typeof owner>[]) {
  const owners = new Map<string, Set<string>>()
  for (const { id, external_id } of rows) {
    const known = owners.get(external_id) ?? new Set<string>()
    known.add(id)
    owners.set(external_id, known)
  }
  const unique = new Map<string, string>()
  for (const [externalId, ids] of owners) {
    if (ids.size !== 1) continue
    const [id] = ids
    if (id !== undefined) unique.set(externalId, id)
  }
  return unique
}

const artistIdentityInput = z.object({
  id: z.string(),
  native: z.array(z.string()),
  status: z.string().nullable(),
  evidence: z.unknown(),
})

function acceptedArtistIdentity(input: z.infer<typeof artistIdentityInput>) {
  if (input.status === 'dismissed') return null
  const acceptable = input.status === 'automatic' || input.status === 'manual'
  const core = acceptable
    ? MusicBrainzCoreEvidenceSchema.safeParse(input.evidence).data
    : undefined
  if (acceptable && !core) return null
  const fromCore = (core?.identities ?? [])
    .filter(
      ({ provider, referenceType }) =>
        provider === 'musicbrainz' && referenceType === 'artist',
    )
    .flatMap(({ externalId }) => {
      const id = MusicBrainzIdSchema.safeParse(externalId).data
      return id ? [id] : []
    })
  const redirects = new Map(
    (core?.redirects ?? [])
      .filter(
        ({ canonicalId, referenceType }) =>
          referenceType === 'artist' && fromCore.includes(canonicalId),
      )
      .map(({ externalId, canonicalId }) => [externalId, canonicalId]),
  )
  const ids = new Set(fromCore)
  if (input.status !== 'manual')
    for (const value of input.native) {
      const id = MusicBrainzIdSchema.safeParse(value.trim()).data
      if (id) ids.add(redirects.get(id) ?? id)
    }
  const [externalId] = ids
  return ids.size === 1 && externalId
    ? { id: input.id, external_id: externalId }
    : null
}

type QueryDatabase = Pick<NodePgDatabase, 'execute'>

async function artistCandidates(
  database: QueryDatabase,
  sourceIds?: readonly string[],
) {
  const inScope = (id: SQLWrapper) =>
    sourceIds ? sql`and ${id} in (select id from possible)` : sql``
  const possible = sourceIds
    ? sql`
    possible as materialized (
      select a.id from artist a
      where a.catalog_provider in ('musicbrainz','lastfm') and lower(btrim(a.catalog_external_id))=any(${sql.param(sourceIds)}::text[])
      union
      select state.artist_id from artist_provider_current_state state
      join artist_provider_snapshot snapshot on snapshot.id=state.latest_snapshot_id
      where state.provider in ('musicbrainz','lastfm') and lower(btrim(snapshot.normalized_data->>'externalId'))=any(${sql.param(sourceIds)}::text[])
      union
      ${sourceCoreClaims('artist', sourceIds)}
    ),`
    : sql``
  const result = await database.execute(sql`
    with ${possible} native_claims as (
      select a.id,a.catalog_external_id external_id from artist a
      where a.catalog_provider in ('musicbrainz','lastfm') and a.catalog_external_id is not null ${inScope(sql`a.id`)}
      union all
      select state.artist_id,snapshot.normalized_data->>'externalId'
      from artist_provider_current_state state
      join artist_provider_snapshot snapshot on snapshot.id=state.latest_snapshot_id
      where state.provider in ('musicbrainz','lastfm') and snapshot.normalized_data->>'externalId' is not null
        ${inScope(sql`state.artist_id`)}
    ), native as (select id, array_agg(distinct external_id) as ids from native_claims group by id)
    select a.id, coalesce(native.ids,array[]::text[]) native, core.status, core.evidence
    from artist a
    left join native on native.id=a.id
    left join musicbrainz_core_match core on core.artist_id=a.id
    where a.merged_into_id is null and (native.id is not null or core.artist_id is not null) ${inScope(sql`a.id`)}
  `)
  return z
    .array(artistIdentityInput)
    .parse(result.rows)
    .flatMap((artist) => {
      const accepted = acceptedArtistIdentity(artist)
      return accepted ? [accepted] : []
    })
}

function sourceCoreClaims(
  type: 'artist' | 'recording',
  sourceIds: readonly string[],
) {
  const id = type === 'artist' ? sql`c.artist_id` : sql`c.media_item_id`
  return sql`select ${id} as id from musicbrainz_core_match c
    where ${id} is not null and c.status in ('automatic','manual') and exists (
      select from jsonb_array_elements(case when jsonb_typeof(c.evidence->'identities')='array'
        then c.evidence->'identities' else '[]'::jsonb end) i(value)
      where i.value->>'provider'='musicbrainz' and i.value->>'referenceType'=${type}
        and lower(btrim(i.value->>'externalId'))=any(${sql.param(sourceIds)}::text[])
    )`
}

function possibleTrackOwners(sourceIds: readonly string[]) {
  const ids = sql`${sql.param(sourceIds)}::text[]`
  return sql`select r.media_item_id as id from provider_reference r
      where ${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)}
        and lower(btrim(r.external_id))=any(${ids})
    union
    select x.media_item_id from provider_reference_override x
      where x.provider='musicbrainz' and x.reference_type='recording' and lower(btrim(x.external_id))=any(${ids})
    union
    ${sourceCoreClaims('recording', sourceIds)}
    union
    select t.track_media_item_id from lastfm_scrobble s
    join lastfm_track_source t using (username,artist_key,track_key)
    where s.track_mbid is not null and lower(btrim(s.track_mbid))=any(${ids})`
}

function activeTypedTrack(
  id: SQLWrapper,
  metadata: SQLWrapper,
  externalId: SQLWrapper,
  manual: SQLWrapper,
) {
  return sql`${metadata}->>'legacyHidden' is distinct from 'true'
    and not exists (select from catalog_media_alias x where x.alias_id=${id})
    and not exists (select from musicbrainz_core_match c where c.media_item_id=${id} and c.status='dismissed')
    and (${manual} or not exists (
      select from provider_reference r where r.media_item_id=${id}
        and ${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)}
        and lower(btrim(r.external_id))=${externalId}
        and r.metadata->>'rejected'='true' and r.metadata->>'superseded' is distinct from 'true'
    ))`
}

/** Recheck attached IDs against current local evidence before showing links. */
export async function currentTypedSeriesLinks<
  T extends {
    entityId: string
    localTrackId: string | null
    localArtistId: string | null
  },
>(database: QueryDatabase, rows: readonly T[]) {
  const tracks = [
    ...new Set(
      rows.flatMap(({ localTrackId, entityId }) =>
        localTrackId ? [entityId] : [],
      ),
    ),
  ]
  const artists = [
    ...new Set(
      rows.flatMap(({ localArtistId, entityId }) =>
        localArtistId ? [entityId] : [],
      ),
    ),
  ]
  const [trackClaims, artistClaims] = await Promise.all([
    tracks.length
      ? database
          .execute(
            sql`
      select m.id, effective.external_id
      from (${possibleTrackOwners(tracks)}) candidate join media_item m on m.id=candidate.id
      join library_track t on t.media_item_id=m.id
      cross join lateral ${effectiveRecordingIdentity(sql`m.id`)} effective
      where m.media_type='track' and effective.external_id=any(${sql.param(tracks)}::text[])
        and ${activeTypedTrack(sql`m.id`, sql`m.metadata`, sql`effective.external_id`, sql`effective.manual`)}
    `,
          )
          .then((result) => z.array(owner).parse(result.rows))
      : [],
    artists.length ? artistCandidates(database, artists) : [],
  ])
  const recordingOwners = uniqueSeriesOwners(trackClaims)
  const artistOwners = uniqueSeriesOwners(artistClaims)
  return rows.map((row) => ({
    ...row,
    localTrackId:
      row.localTrackId && recordingOwners.get(row.entityId) === row.localTrackId
        ? row.localTrackId
        : null,
    localArtistId:
      row.localArtistId && artistOwners.get(row.entityId) === row.localArtistId
        ? row.localArtistId
        : null,
  }))
}

export async function readTypedSeriesOwners(
  database: NodePgDatabase,
  kinds: ReadonlySet<string>,
) {
  return database.transaction(
    async (tx) => {
      await tx.execute(sql`set local statement_timeout = '45s'`)
      const records = kinds.has('recording')
        ? z.array(owner).parse(
            (
              await tx.execute(sql`
      select e.id,e.external_id
      from (${mediaIdsByEffectiveRecording()}) e
      join library_track t on t.media_item_id=e.id
      join media_item m on m.id=e.id and m.media_type='track'
      where ${activeTypedTrack(sql`m.id`, sql`m.metadata`, sql`e.external_id`, sql`e.manual`)}
    `)
            ).rows,
          )
        : []
      const artists = kinds.has('artist') ? await artistCandidates(tx) : []
      return {
        recording: uniqueSeriesOwners(records),
        artist: uniqueSeriesOwners(artists),
      }
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  )
}

export function typedSeriesMemberRows(
  source: TypedSeriesSource,
  owners: Awaited<ReturnType<typeof readTypedSeriesOwners>>,
) {
  return source.members.map((member) => ({
    seriesId: source.seriesId,
    relationId: member.relationId,
    ordinal: member.sourcePosition,
    entityType: source.entityType,
    entityId: member.id,
    title: member.title,
    artistCredit: member.artist,
    number: member.number,
    linkOrder: member.sourceOrder,
    ended: member.ended,
    localTrackId:
      member.entityType === 'recording'
        ? (owners.recording.get(member.id) ?? null)
        : null,
    localArtistId:
      member.entityType === 'artist'
        ? (owners.artist.get(member.id) ?? null)
        : null,
  }))
}
