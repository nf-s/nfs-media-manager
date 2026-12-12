import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import type { db } from '@/lib/db'
import { matchReviewItem, playlistItem } from '@/schemas/db'
import {
  observeCatalogOccurrences,
  type CatalogOccurrence,
} from './catalog-discoveries'
import { matchDiscogsListItems } from './discogs-list-matches'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const affectedEntries = z.array(
  z.object({
    collectionId: z.string(),
    jobId: z.string().nullable(),
    responseId: z.string(),
    wasMember: z.boolean(),
    key: z.string().nullable(),
    position: z.number().int().positive().nullable(),
    observedAlbumId: z.string().nullable(),
  }),
)

async function readAffectedEntries(
  tx: Transaction,
  mediaItemId: string,
  keys: Set<string>,
) {
  return affectedEntries.parse(
    (
      await tx.execute(sql`
      with wanted as materialized (
        select array(select jsonb_array_elements_text(${JSON.stringify([...keys])}::jsonb)) as keys
      ), published as materialized (
        select p.id, page.payload, page.response_id, scan.job_id,
          (member.media_item_id is not null) as was_member
        from playlist p
        join album_collection_scan_page page on page.scan_id = p.snapshot_id and page.page = 1
        left join playlist_item member on member.playlist_id = p.id
          and member.media_item_id = ${mediaItemId} and not member.admits_to_library
        cross join wanted w
        join lateral (
          select o.job_id
          from catalog_observation o
          where o.target_kind = 'collection' and o.target_id = p.id
            and o.operation = ${ALBUM_COLLECTION_SCAN_TASK} and o.provider = 'discogs'
            and o.relationship_role = 'published-scan' and o.response_id = page.response_id
          order by o.observed_at desc, o.id desc
          limit 1
        ) scan on true
        where p.kind = 'collection' and p.catalog_provider = 'discogs'
          and page.payload->>'referenceType' = 'discogs-list-item'
          and (member.media_item_id is not null or page.payload->'groupIds' ?| w.keys)
      ), current_evidence as not materialized (
        select p.id as list_id, o.media_item_id, o.details->>'sourceItem' as key, o.position
        from published p join catalog_observation o on o.subject_kind = 'collection'
          and o.subject_id = p.id and o.operation = ${ALBUM_COLLECTION_SCAN_TASK}
          and o.provider = 'discogs' and o.relationship_role = 'collection-member'
          and o.response_id = p.response_id and o.media_item_id is not null
        where o.position > 0 and o.details->>'sourceItem' is not null
      ), affected_members as (
        select distinct e.list_id, e.media_item_id
        from current_evidence e cross join wanted w
        where e.media_item_id = ${mediaItemId} or e.key = any(w.keys)
      ), entries as (
        select p.id as list_id, item.value->>'externalId' as key,
          coalesce((item.value->>'position')::integer, item.ordinality::integer) as position,
          null::text as media_item_id
        from published p cross join wanted w
        cross join lateral jsonb_array_elements(p.payload->'groups') with ordinality item(value, ordinality)
        where p.payload->'groupIds' ?| w.keys and item.value->>'externalId' = any(w.keys)
        union all
        select e.list_id, e.key, e.position, e.media_item_id
        from current_evidence e join affected_members m using (list_id, media_item_id)
      )
      select p.id as "collectionId", p.job_id as "jobId", p.response_id as "responseId",
        p.was_member as "wasMember", e.key, e.position, e.media_item_id as "observedAlbumId"
      from published p left join entries e on e.list_id = p.id
    `)
    ).rows,
  )
}

type List = {
  jobId?: string
  responseId: string
  entries: Map<string, { position: number; observedAlbums: Set<string> }>
  affectedAlbums: Set<string>
}

/** Reuse the published capture under the catalog write lock held by the caller. */
export async function refreshStoredDiscogsAlbumMemberships(
  tx: Transaction,
  mediaItemId: string,
  keys: string[],
): Promise<void> {
  const incoming = new Set(keys)
  const rows = await readAffectedEntries(tx, mediaItemId, incoming)
  if (!rows.length) return

  const lists = new Map<string, List>()
  for (const row of rows) {
    const list = lists.get(row.collectionId) ?? {
      jobId: row.jobId ?? undefined,
      responseId: row.responseId,
      entries: new Map(),
      affectedAlbums: new Set(),
    }
    lists.set(row.collectionId, list)
    if (row.wasMember) list.affectedAlbums.add(mediaItemId)
    if (row.key === null || row.position === null) continue
    const entry = list.entries.get(row.key) ?? {
      position: row.position,
      observedAlbums: new Set<string>(),
    }
    if (row.observedAlbumId) {
      list.affectedAlbums.add(row.observedAlbumId)
      entry.observedAlbums.add(row.observedAlbumId)
    }
    list.entries.set(row.key, entry)
  }

  const touchedKeys = new Set(rows.flatMap(({ key }) => (key ? [key] : [])))
  const matches = await matchDiscogsListItems(tx, [...touchedKeys])
  const manual = await tx
    .select()
    .from(matchReviewItem)
    .where(
      and(
        eq(matchReviewItem.step, 'collection-member'),
        inArray(matchReviewItem.sourceId, [...lists.keys()]),
        sql`${matchReviewItem.targetId} is not null`,
      ),
    )
  const chosen = new Map(
    manual.map((item) => [
      JSON.stringify([item.sourceId, item.sourceKey]),
      item.targetId,
    ]),
  )
  const observations: CatalogOccurrence[] = []
  // Affected albums can move to a later entry when their earlier match becomes
  // ambiguous. A newly matched album may still have an earlier untouched entry.
  const exact: (typeof playlistItem.$inferInsert)[] = []
  const additions: (typeof playlistItem.$inferInsert)[] = []
  const stale: { playlistId: string; mediaItemId: string }[] = []
  const resolved: { collectionId: string; key: string }[] = []

  for (const [collectionId, list] of lists) {
    const positions = new Map<string, number>()
    for (const [key, entry] of list.entries) {
      const albums = matches.get(key)
      const choice = chosen.get(JSON.stringify([collectionId, key]))
      const albumId =
        choice ??
        (albums?.size === 1 ? albums.values().next().value : undefined)
      if (
        !albumId ||
        (!choice && albumId === mediaItemId && !incoming.has(key))
      )
        continue
      positions.set(
        albumId,
        Math.min(entry.position, positions.get(albumId) ?? entry.position),
      )
      if (!choice) resolved.push({ collectionId, key })
      if (entry.observedAlbums.has(albumId)) continue
      observations.push({
        target: { kind: 'album', id: albumId },
        origin: {
          provider: 'discogs',
          operation: ALBUM_COLLECTION_SCAN_TASK,
          jobId: list.jobId,
          subjectKind: 'collection',
          subjectId: collectionId,
          relationshipRole: 'collection-member',
          occurrenceKey: key,
          responseId: list.responseId,
          page: 1,
          position: entry.position,
          details: {
            reason: choice
              ? 'Chosen manually.'
              : 'Matched a saved Discogs identifier.',
            sourceItem: key,
          },
        },
      })
    }
    for (const [id, position] of positions) {
      const updates = list.affectedAlbums.has(id) ? exact : additions
      updates.push({
        playlistId: collectionId,
        mediaItemId: id,
        position,
        admitsToLibrary: false,
      })
    }
    for (const id of list.affectedAlbums) {
      if (!positions.has(id))
        stale.push({ playlistId: collectionId, mediaItemId: id })
    }
  }

  if (resolved.length)
    await tx.execute(sql`delete from match_review_item r
    using jsonb_to_recordset(${JSON.stringify(resolved)}::jsonb) as s("collectionId" text,key text)
    where r.source_id=s."collectionId" and r.source_key=s.key and r.step='collection-member'
    and r.target_id is null and r.provider='discogs'`)
  if (stale.length)
    await tx.execute(sql`
    delete from playlist_item p
    using jsonb_to_recordset(${JSON.stringify(stale)}::jsonb) as s("playlistId" text, "mediaItemId" text)
    where p.playlist_id = s."playlistId" and p.media_item_id = s."mediaItemId"
      and not p.admits_to_library
      and not exists(select from match_review_item r where r.step='collection-member'
        and r.source_id=p.playlist_id and r.target_id=p.media_item_id)
  `)
  for (const { rows: updates, position } of [
    { rows: exact, position: sql`excluded.position` },
    {
      rows: additions,
      position: sql`least(${playlistItem.position}, excluded.position)`,
    },
  ]) {
    for (let offset = 0; offset < updates.length; offset += 500)
      await tx
        .insert(playlistItem)
        .values(updates.slice(offset, offset + 500))
        .onConflictDoUpdate({
          target: [playlistItem.playlistId, playlistItem.mediaItemId],
          set: { position },
          setWhere: sql`not ${playlistItem.admitsToLibrary} and ${playlistItem.position} is distinct from ${position}`,
        })
  }
  await observeCatalogOccurrences(tx, observations)
}
