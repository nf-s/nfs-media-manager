import {
  and,
  asc,
  count,
  eq,
  ilike,
  inArray,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzIdSchema,
} from '@repo/schemas/musicbrainz-core'
import {
  SeriesMemberMatchSchema,
  SeriesMemberRosterPageSchema,
  SeriesMemberEntityTypeSchema,
  type SeriesMember,
  type SeriesMemberListQuery,
  type SeriesMembersPageSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { mediaItem, typedSeriesMember } from '@/schemas/db'
import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import {
  effectiveRecordingIdentity,
  isRecordingMbidReference,
} from './effective-recording-mbid'
import {
  matchIdentity,
  mediaItemSubject,
  recordMatchDecision,
} from './match-decisions'
import { requireMusicBrainzSeries } from './musicbrainz-series-directory'
import { vetoMusicBrainzSeriesAlbumLink } from './musicbrainz-series-pass/persist'

export const seriesMemberPageSize =
  SeriesMemberRosterPageSchema.shape.pageSize.value
export const albumSeriesEntityTypes = ['release', 'release_group']

type MemberRow = typeof typedSeriesMember.$inferSelect

const matchToken = z.tuple([
  MusicBrainzIdSchema,
  z.int().positive().max(2_147_483_647),
  z.string().min(1).max(500),
])

export const SeriesMemberMatchIdSchema = z
  .string()
  .max(4300)
  .regex(/^[A-Za-z0-9_-]+$/)

/** The Undo address of one release group member's album link. */
function seriesMemberMatchId(row: MemberRow) {
  return row.albumId && row.entityType === 'release_group'
    ? Buffer.from(
        JSON.stringify([row.seriesId, row.relationId, row.albumId]),
      ).toString('base64url')
    : null
}

const linkReasons: Record<string, string> = {
  release: 'Linked by MusicBrainz release ID.',
  'release-group': 'Linked by MusicBrainz release group ID.',
}

/** A member as the series pass stored it, with its link. */
export function seriesMemberFromRow(row: MemberRow): SeriesMember {
  return SeriesMemberMatchSchema.parse({
    id: row.entityId,
    relationId: row.relationId,
    entityType: row.entityType,
    title: row.title,
    artist: row.artistCredit,
    number: row.number,
    sourceOrder: row.linkOrder,
    sourcePosition: row.ordinal,
    ended: row.ended,
    savedAlbumId: row.albumId,
    matchId: seriesMemberMatchId(row),
    matchReason:
      row.albumId && row.linkRunId?.startsWith('manual-')
        ? 'Chosen manually.'
        : row.albumId
          ? linkReasons[row.linkBasis ?? '']
          : undefined,
    localTrackId: row.localTrackId ?? undefined,
    localArtistId: row.localArtistId ?? undefined,
  })
}

/** The export the series pass last read the series from. */
export function seriesRevision(series: {
  revision: string
  exportName: string | null
}) {
  return series.exportName ?? series.revision
}

export function seriesMemberRows(seriesId: string, page: number) {
  return db
    .select()
    .from(typedSeriesMember)
    .where(eq(typedSeriesMember.seriesId, seriesId))
    .orderBy(asc(typedSeriesMember.ordinal))
    .limit(seriesMemberPageSize)
    .offset((page - 1) * seriesMemberPageSize)
}

export async function seriesMemberTotal(seriesId: string) {
  const [row] = await db
    .select({ total: count() })
    .from(typedSeriesMember)
    .where(eq(typedSeriesMember.seriesId, seriesId))
  return row?.total ?? 0
}

/** The members a list query selects: a search over title and artist, and member types. */
function listedMembers(
  seriesId: string,
  { q, entityTypes }: Pick<SeriesMemberListQuery, 'q' | 'entityTypes'>,
) {
  const pattern = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : undefined
  return and(
    eq(typedSeriesMember.seriesId, seriesId),
    pattern
      ? or(
          ilike(typedSeriesMember.title, pattern),
          ilike(typedSeriesMember.artistCredit, pattern),
        )
      : undefined,
    entityTypes
      ? inArray(typedSeriesMember.entityType, entityTypes)
      : undefined,
  )
}

/** Sort before paging; equal values keep the series order. */
function memberOrder({ sortBy, direction }: SeriesMemberListQuery) {
  const order = direction === 'asc' ? sql`asc` : sql`desc`
  const primary =
    sortBy === 'title'
      ? sql`lower(${typedSeriesMember.title})`
      : sortBy === 'artist'
        ? sql`lower(${typedSeriesMember.artistCredit})`
        : sql`${typedSeriesMember.ordinal}`
  return [
    sql`${primary} ${order} nulls last`,
    asc(typedSeriesMember.ordinal),
    asc(typedSeriesMember.relationId),
  ]
}

export async function readSeriesMembers(
  seriesId: string,
  query: SeriesMemberListQuery,
): Promise<z.infer<typeof SeriesMembersPageSchema>> {
  const series = await requireMusicBrainzSeries(seriesId)
  const where = listedMembers(series.id, query)
  const [rows, [matching], types] = await Promise.all([
    db
      .select()
      .from(typedSeriesMember)
      .where(where)
      .orderBy(...memberOrder(query))
      .limit(seriesMemberPageSize)
      .offset((query.page - 1) * seriesMemberPageSize),
    db.select({ total: count() }).from(typedSeriesMember).where(where),
    db
      .selectDistinct({ entityType: typedSeriesMember.entityType })
      .from(typedSeriesMember)
      .where(eq(typedSeriesMember.seriesId, series.id))
      .orderBy(asc(typedSeriesMember.entityType)),
  ])
  const total = matching?.total ?? 0
  if (query.page > 1 && (query.page - 1) * seriesMemberPageSize >= total)
    throw new ServerError({
      statusCode: 404,
      message: 'Series page unavailable',
    })
  const current = albumSeriesEntityTypes.includes(series.entityType)
    ? rows
    : await currentTypedSeriesLinks(db, rows)
  return {
    seriesId: series.id,
    page: query.page,
    pageSize: seriesMemberPageSize,
    total,
    revision: seriesRevision(series),
    snapshotDate: series.snapshotDate,
    members: current.map(seriesMemberFromRow),
    entityTypes: types.flatMap(({ entityType }) => {
      const type = SeriesMemberEntityTypeSchema.safeParse(entityType).data
      return type ? [type] : []
    }),
  }
}

export async function readSeriesMemberCount(seriesId: string) {
  const series = await requireMusicBrainzSeries(seriesId)
  return { total: await seriesMemberTotal(series.id) }
}

export async function readSeriesAlbumMember(
  seriesId: string,
  relationId: number,
) {
  const series = await requireMusicBrainzSeries(seriesId)
  const [row] = await db
    .select({ member: typedSeriesMember, artworkUrl: mediaItem.artworkUrl })
    .from(typedSeriesMember)
    .leftJoin(mediaItem, eq(mediaItem.id, typedSeriesMember.albumId))
    .where(
      and(
        eq(typedSeriesMember.seriesId, series.id),
        eq(typedSeriesMember.relationId, relationId),
        inArray(typedSeriesMember.entityType, albumSeriesEntityTypes),
      ),
    )
  if (!row)
    throw new ServerError({
      statusCode: 404,
      message: 'Album absent from this series',
    })
  return {
    series,
    member: seriesMemberFromRow(row.member),
    revision: seriesRevision(series),
    snapshotDate: series.snapshotDate,
    albumPin: null,
    artworkUrl: row.artworkUrl,
  }
}

/** Undo one album link through the series pass, which then never relinks it. */
export async function undoSeriesMemberMatch(id: string, userId: string | null) {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    return { undone: false }
  }
  const parsed = matchToken.safeParse(value)
  if (!parsed.success) return { undone: false }
  const [seriesId, relationId, albumId] = parsed.data
  const undone = await db.transaction(async (tx) => {
    // Serialize with series shadows, which also write the pass's albums.
    await lockLibraryTrackWrites(tx)
    const subject = await mediaItemSubject(tx, albumId)
    const [member] = await tx
      .select({
        groupId: typedSeriesMember.entityId,
        linkRunId: typedSeriesMember.linkRunId,
        title: typedSeriesMember.title,
        artistCredit: typedSeriesMember.artistCredit,
      })
      .from(typedSeriesMember)
      .where(
        and(
          eq(typedSeriesMember.seriesId, seriesId),
          eq(typedSeriesMember.relationId, relationId),
          eq(typedSeriesMember.entityType, 'release_group'),
          eq(typedSeriesMember.albumId, albumId),
        ),
      )
    const runId = `undo-${nanoid()}`
    const vetoed = await vetoMusicBrainzSeriesAlbumLink(tx, runId, {
      seriesId,
      relationId,
      albumId,
    })
    const manual = member?.linkRunId?.startsWith('manual-')
    if (vetoed && subject)
      await recordMatchDecision(tx, {
        subject:
          manual && member
            ? {
                kind: 'series-member',
                id: 'series:' + seriesId + ':' + relationId,
                identity: matchIdentity({
                  title: member.title,
                  credits: [member.artistCredit],
                }),
              }
            : subject,
        provider: 'musicbrainz',
        step: 'series-member',
        action: 'reject-match',
        chosen: manual
          ? {
              referenceType: 'library-album',
              externalId: albumId,
              identity: subject.identity,
            }
          : member
            ? {
                referenceType: 'release-group',
                externalId: member.groupId,
                identity: matchIdentity({
                  title: member.title,
                  credits: [member.artistCredit],
                }),
              }
            : null,
        origin: 'current-match',
        details: { seriesId, relationId, runId },
        userId,
      })
    return vetoed
  })
  return { undone }
}

const owner = z.object({ id: z.string(), external_id: MusicBrainzIdSchema })

function uniqueSeriesOwners(rows: readonly z.infer<typeof owner>[]) {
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
  sourceIds: readonly string[],
) {
  const inScope = (id: SQLWrapper) =>
    sql`and ${id} in (select id from possible)`
  const result = await database.execute(sql`
    with possible as materialized (
      select a.id from artist a
      where a.catalog_provider in ('musicbrainz','lastfm') and lower(btrim(a.catalog_external_id))=any(${sql.param(sourceIds)}::text[])
      union
      select state.artist_id from artist_provider_current_state state
      join artist_provider_snapshot snapshot on snapshot.id=state.latest_snapshot_id
      where state.provider in ('musicbrainz','lastfm') and lower(btrim(snapshot.normalized_data->>'externalId'))=any(${sql.param(sourceIds)}::text[])
      union
      ${sourceCoreClaims('artist', sourceIds)}
    ), native_claims as (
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

/** Recheck track and artist links against current local evidence before showing them. */
async function currentTypedSeriesLinks<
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
