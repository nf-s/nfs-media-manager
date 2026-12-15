import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  ReviewChoiceSchema,
  ReviewTargetsPageSchema,
  ReviewTargetsQuerySchema,
  type ReviewChoice,
} from '@repo/schemas/find-match'
import { db } from '@/lib/db'
import { nativeCollectionId } from '@/lib/media-utils'
import { ServerError } from '@/lib/error'
import {
  catalogObservation,
  matchReviewItem,
  mediaItem,
  playlistItem,
} from '@/schemas/db'
import { lockLibraryTrackWrites } from './library-write-coordination'
import { aliasScope, chooseAlias } from './match-aliases'
import { previousScanReviews } from './match-review-tasks'
import { observeCatalogOccurrences } from './catalog-discoveries'
import { crossListedCollectionRank } from './album-collection-ranks'
import {
  matchIdentity,
  matchCandidate,
  mediaItemSubjects,
  recordMatchDecision,
} from './match-decisions'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const changed = () =>
  new ServerError({
    statusCode: 409,
    message: 'This match has changed. Refresh and try again.',
  })

export async function listReviewTargets(
  input: z.infer<typeof ReviewTargetsQuerySchema>,
) {
  const { page, size, q, target } = ReviewTargetsQuerySchema.parse(input)
  const scope = sql`from (${aliasScope(target)}) m where strpos(lower(m.title),lower(${q}))>0 or m.id=${q}`
  const [result] = z
    .array(
      z.object({
        total: z.coerce.number(),
        items: z.array(z.object({ id: z.string(), title: z.string() })),
      }),
    )
    .parse(
      (
        await db.execute(sql`
 select (select count(*) ${scope}) total,coalesce(json_agg(t),'[]') items from (
   select id,title ${scope} order by lower(title),id limit ${size} offset ${(page - 1) * size}
 ) t`)
      ).rows,
    )
  const totalCount = result?.total ?? 0
  const rows = result?.items ?? []
  const found =
    target === 'album' || target === 'film'
      ? await mediaItemSubjects(
          db,
          rows.map((r) => r.id),
        )
      : undefined
  return ReviewTargetsPageSchema.parse({
    page,
    size,
    totalCount,
    pageCount: Math.ceil(totalCount / size),
    items: rows.map(({ id, title }) => ({
      id,
      identity: found?.get(id)?.identity ?? matchIdentity({ title }),
    })),
  })
}

async function chooseSeriesAlbum(
  tx: Transaction,
  { id, revision, targetId }: ReviewChoice,
) {
  const runId = 'manual-' + nanoid()
  const [row] = z
    .array(
      z.object({
        series_id: z.string(),
        relation_id: z.number(),
        title: z.string(),
        artist_credit: z.string().nullable(),
        ordinal: z.number(),
        entity_id: z.string(),
      }),
    )
    .parse(
      (
        await tx.execute(sql`
  update typed_series_member m set album_id=${targetId},link_run_id=${runId}
  from musicbrainz_series s
  where m.series_id=s.id and m.entity_type in ('release_group','release') and m.album_id is null
    and s.id=split_part(${id},':',2) and 'series:'||s.id||':'||m.relation_id=${id}
    and s.revision||':'||m.entity_id=${revision}
  returning m.series_id,m.relation_id,m.title,m.artist_credit,m.ordinal,m.entity_id`)
      ).rows,
    )
  if (!row) throw changed()
  await tx.execute(sql`insert into playlist(id,name,kind,catalog_provider,catalog_external_id)
    select ${nativeCollectionId('musicbrainz', row.series_id)},name,'collection','musicbrainz',id
    from musicbrainz_series where id=${row.series_id} and entity_type in ('release','release_group')
    on conflict (kind,catalog_provider,catalog_external_id) do nothing`)
  await tx.execute(sql`insert into playlist_item (playlist_id,media_item_id,position,admits_to_library,musicbrainz_series_run_id)
 select id,${targetId},${row.ordinal},false,${runId} from playlist where kind='collection' and catalog_provider='musicbrainz' and catalog_external_id=${row.series_id}
 on conflict do nothing`)
  return {
    step: 'series-member',
    provider: 'musicbrainz',
    identity: matchIdentity({ title: row.title, credits: [row.artist_credit] }),
    reason: 'unlinked-member',
    jobId: null,
    candidates: [],
    sourceId: row.series_id,
    sourceKey: row.entity_id,
  }
}

async function chooseCollectionAlbum(
  tx: Transaction,
  { id, revision, targetId }: ReviewChoice,
) {
  if (id.startsWith('scan:')) {
    const [prior] = z
      .array(
        z.object({
          source_id: z.string(),
          source_key: z.string(),
          provider: z.string(),
          job_id: z.string().nullable(),
          position: z.number(),
          previous_id: z.string().nullable(),
          identity: z.object({
            title: z.string(),
            credits: z.array(z.string()),
            year: z.number().nullable(),
          }),
          reason: z.string(),
          candidates: z.array(z.object({ id: z.string(), reason: z.string() })),
        }),
      )
      .parse(
        (
          await tx.execute(sql`
        select * from (${previousScanReviews()}) prior where id=${id}`)
        ).rows,
      )
    if (!prior || revision !== id) throw changed()
    await tx.insert(matchReviewItem).values({
      id,
      revision,
      step: 'collection-member',
      library: 'album',
      sourceId: prior.source_id,
      sourceKey: prior.source_key,
      provider: prior.provider,
      jobId: prior.job_id,
      position: prior.position,
      previousId: prior.previous_id,
      identity: matchIdentity(prior.identity),
      reason: prior.reason,
      candidates: prior.candidates.slice(0, 20).map((candidate, index) =>
        matchCandidate(index + 1, {
          referenceType: 'library-album',
          externalId: candidate.id,
          reason: candidate.reason,
        }),
      ),
    })
  }
  const [row] = await tx
    .update(matchReviewItem)
    .set({ targetId })
    .where(
      and(
        eq(matchReviewItem.id, id),
        eq(matchReviewItem.revision, revision),
        isNull(matchReviewItem.targetId),
        eq(matchReviewItem.step, 'collection-member'),
        sql`exists(select from playlist p where p.id=${matchReviewItem.sourceId} and p.kind='collection')`,
      ),
    )
    .returning()
  if (!row) throw changed()
  const operation = 'album-collection-scan'
  let referenceType: string | null | undefined
  const position = row.position ?? 0
  if (row.previousId) {
    const [source] = await tx
      .select({
        referenceType: sql<
          string | null
        >`${catalogObservation.details}#>>'{source,referenceType}'`,
      })
      .from(catalogObservation)
      .where(
        and(
          eq(catalogObservation.subjectKind, 'collection'),
          eq(catalogObservation.subjectId, row.sourceId),
          eq(catalogObservation.operation, operation),
          eq(catalogObservation.provider, row.provider),
          eq(catalogObservation.relationshipRole, 'collection-member'),
          eq(catalogObservation.mediaItemId, row.previousId),
          eq(catalogObservation.position, position),
          sql`${catalogObservation.details}#>>'{source,groupId}' = ${row.sourceKey}`,
        ),
      )
      .orderBy(desc(catalogObservation.observedAt))
      .limit(1)
    referenceType = source?.referenceType
  }
  if (row.previousId && row.previousId !== targetId) {
    const previous = and(
      eq(playlistItem.playlistId, row.sourceId),
      eq(playlistItem.mediaItemId, row.previousId),
      eq(playlistItem.position, position),
      isNull(playlistItem.musicBrainzCoreSnapshotId),
      isNull(playlistItem.musicBrainzSeriesRunId),
    )
    const crossRank = crossListedCollectionRank(
      sql`${row.sourceId}`,
      sql`${row.previousId}`,
      sql`${row.provider}`,
    )
    const removed = await tx
      .delete(playlistItem)
      .where(
        and(
          previous,
          eq(playlistItem.admitsToLibrary, false),
          sql`${crossRank} is null`,
        ),
      )
      .returning({ id: playlistItem.mediaItemId })
    if (!removed.length) {
      const retained = await tx
        .update(playlistItem)
        .set({ position: sql`coalesce(${crossRank}, 0)` })
        .where(previous)
        .returning({ id: playlistItem.mediaItemId })
      if (!retained.length) throw changed()
    }
  }
  const hasDirectRank = sql`exists (select 1 from catalog_observation o
    where o.subject_kind = 'collection' and o.subject_id = ${row.sourceId}
      and o.operation = ${operation} and o.provider = ${row.provider}
      and o.relationship_role = 'collection-member' and o.media_item_id = ${targetId}
      and o.position = ${playlistItem.position})`
  await tx
    .insert(playlistItem)
    .values({
      playlistId: row.sourceId,
      mediaItemId: targetId,
      position,
      admitsToLibrary: false,
    })
    .onConflictDoUpdate({
      target: [playlistItem.playlistId, playlistItem.mediaItemId],
      set: {
        position: sql`case when ${playlistItem.position} > 0 and ${hasDirectRank}
          then least(${playlistItem.position}, excluded.position)
          else excluded.position end`,
      },
      setWhere: and(
        sql`excluded.position > 0`,
        isNull(playlistItem.musicBrainzCoreSnapshotId),
        isNull(playlistItem.musicBrainzSeriesRunId),
      ),
    })
  await observeCatalogOccurrences(tx, [
    {
      target: { kind: 'album', id: targetId },
      origin: {
        operation,
        provider: row.provider,
        subjectKind: 'collection',
        subjectId: row.sourceId,
        relationshipRole: 'collection-member',
        occurrenceKey: 'manual:' + row.id,
        position: row.position ?? undefined,
        details: {
          sourceItem: row.sourceKey,
          reason: 'Chosen manually.',
          ...(referenceType && {
            source: { groupId: row.sourceKey, referenceType },
          }),
        },
      },
    },
  ])
  return row
}

export async function chooseReviewTarget(input: ReviewChoice, userId: string) {
  const choice = ReviewChoiceSchema.parse(input)
  return db.transaction(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const alias = await chooseAlias(tx, choice, userId)
    if (alias) return alias
    const [target] = await tx
      .select({ id: mediaItem.id })
      .from(mediaItem)
      .where(
        and(
          eq(mediaItem.id, choice.targetId),
          eq(mediaItem.mediaType, 'album'),
          eq(mediaItem.inLibrary, true),
          sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        ),
      )
      .for('update')
    if (!target) throw changed()
    const series = choice.id.startsWith('series:')
    const item = series
      ? await chooseSeriesAlbum(tx, choice)
      : await chooseCollectionAlbum(tx, choice)
    const subjects = await mediaItemSubjects(tx, [
      target.id,
      ...item.candidates.flatMap((c) => c.externalId ?? []),
    ])
    const decisionId = await recordMatchDecision(tx, {
      subject: {
        id: choice.id,
        kind: series ? 'series-member' : 'collection-member',
        identity: item.identity,
      },
      provider: item.provider,
      step: item.step,
      action: 'choose-candidate',
      chosen: {
        referenceType: 'library-album',
        externalId: target.id,
        identity: subjects.get(target.id)?.identity,
      },
      origin: item.candidates.some((c) => c.externalId === target.id)
        ? 'stored-candidates'
        : 'search',
      matcher: {
        classification: 'needs-review',
        reasonCode: item.reason,
        jobId: item.jobId,
        candidates: item.candidates.map((c) => ({
          ...c,
          ...(c.externalId ? subjects.get(c.externalId)?.identity : undefined),
        })),
      },
      details: { sourceId: item.sourceId, sourceKey: item.sourceKey },
      userId,
    })
    return { decisionId }
  })
}
