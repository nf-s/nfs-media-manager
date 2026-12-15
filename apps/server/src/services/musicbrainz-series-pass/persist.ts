import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import type {
  MusicBrainzSeriesLinkTarget,
  MusicBrainzSeriesPassWrites,
} from '@repo/schemas/musicbrainz-series-pass'
import type { db } from '@/lib/db'
import type { MusicBrainzSeriesPassPlan } from './plan'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type MusicBrainzSeriesPassRun = {
  runId: string
  jobId: string | null
  exportName: string
}

export function emptyMusicBrainzSeriesPassWrites(): MusicBrainzSeriesPassWrites {
  return {
    seriesInserted: 0,
    seriesUpdated: 0,
    seriesRemoved: 0,
    relationshipsInserted: 0,
    relationshipsUpdated: 0,
    relationshipsRemoved: 0,
    membersInserted: 0,
    membersUpdated: 0,
    membersRemoved: 0,
    historyRows: 0,
    memberLinksCleared: 0,
    links: {},
    collectionsCreated: 0,
    collectionItemsAdded: 0,
    collectionItemsRemoved: 0,
  }
}

/** The sum of two windows' writes. */
export function addMusicBrainzSeriesPassWrites(
  left: MusicBrainzSeriesPassWrites,
  right: MusicBrainzSeriesPassWrites,
): MusicBrainzSeriesPassWrites {
  const links = { ...left.links }
  for (const [key, value] of Object.entries(right.links))
    links[key] = (links[key] ?? 0) + value
  return {
    seriesInserted: left.seriesInserted + right.seriesInserted,
    seriesUpdated: left.seriesUpdated + right.seriesUpdated,
    seriesRemoved: left.seriesRemoved + right.seriesRemoved,
    relationshipsInserted:
      left.relationshipsInserted + right.relationshipsInserted,
    relationshipsUpdated:
      left.relationshipsUpdated + right.relationshipsUpdated,
    relationshipsRemoved:
      left.relationshipsRemoved + right.relationshipsRemoved,
    membersInserted: left.membersInserted + right.membersInserted,
    membersUpdated: left.membersUpdated + right.membersUpdated,
    membersRemoved: left.membersRemoved + right.membersRemoved,
    historyRows: left.historyRows + right.historyRows,
    memberLinksCleared: left.memberLinksCleared + right.memberLinksCleared,
    links,
    collectionsCreated: left.collectionsCreated + right.collectionsCreated,
    collectionItemsAdded:
      left.collectionItemsAdded + right.collectionItemsAdded,
    collectionItemsRemoved:
      left.collectionItemsRemoved + right.collectionItemsRemoved,
  }
}

/** The key of a link count in `writes.links`. */
export const musicBrainzSeriesLinkKey = (target: string, basis: string) =>
  `${target}/${basis}`

/** Columns a member row and its history row share, in table order. */
const memberColumns = sql`series_id, relation_id, ordinal, entity_type, entity_id, title,
  artist_credit, number, link_order, ended, link_basis, export_name, run_id, link_run_id,
  local_track_id, local_artist_id, album_id, member_series_id`

const memberRecord = sql`v(series_id text, relation_id integer, ordinal integer,
  entity_type text, entity_id text, title text, artist_credit text, number text,
  link_order integer, ended boolean, entity_changed boolean)`

const seriesRecord = sql`v(id text, name text, type text, type_id text, entity_type text,
  ordering text, disambiguation text, aliases text[], revision text, snapshot_date text)`

const relationshipRecord = sql`v(id integer, source text, target text, type text,
  type_id text, forward text, reverse text, ended boolean, link_order integer, number text)`

const keyRecord = sql`v(series_id text, relation_id integer)`

/** The link column of each target and the table its value must exist in. */
const linkTargets: Record<
  MusicBrainzSeriesLinkTarget,
  { column: SQL; exists: (id: SQL) => SQL }
> = {
  album: {
    column: sql`album_id`,
    exists: (id) => sql`exists (select from media_item t where t.id = ${id})`,
  },
  track: {
    column: sql`local_track_id`,
    exists: (id) =>
      sql`exists (select from library_track t where t.media_item_id = ${id})`,
  },
  artist: {
    column: sql`local_artist_id`,
    exists: (id) => sql`exists (select from artist t where t.id = ${id})`,
  },
  series: {
    column: sql`member_series_id`,
    exists: (id) =>
      sql`exists (select from musicbrainz_series t where t.id = ${id})`,
  },
}

const CountSchema = z.array(z.object({ count: z.number().int() }))

async function count(tx: Transaction, statement: SQL) {
  return CountSchema.parse((await tx.execute(statement)).rows)[0]?.count ?? 0
}

const json = (rows: unknown[]) => sql`${JSON.stringify(rows)}::jsonb`

/** Runs `write` over rows in batches and adds up the counts it returns. */
async function inBatches<Row>(
  rows: readonly Row[],
  write: (batch: Row[]) => Promise<number>,
) {
  let total = 0
  for (const batch of chunks(rows)) total += await write(batch)
  return total
}

const memberRow = (
  member: MusicBrainzSeriesPassPlan['members']['insert'][number],
  entityChanged = false,
) => ({
  series_id: member.seriesId,
  relation_id: member.relationId,
  ordinal: member.ordinal,
  entity_type: member.entityType,
  entity_id: member.entityId,
  title: member.title,
  artist_credit: member.artistCredit,
  number: member.number,
  link_order: member.linkOrder,
  ended: member.ended,
  entity_changed: entityChanged,
})

const seriesRow = (
  series: MusicBrainzSeriesPassPlan['series']['update'][number],
  revision: { revision: string; snapshotDate: string } | null = null,
) => ({
  id: series.id,
  name: series.name,
  type: series.type,
  type_id: series.typeId,
  entity_type: series.entityType,
  ordering: series.ordering,
  disambiguation: series.disambiguation,
  aliases: series.aliases,
  revision: revision?.revision ?? null,
  snapshot_date: revision?.snapshotDate ?? null,
})

const relationshipRow = (
  row: MusicBrainzSeriesPassPlan['relationships']['insert'][number],
) => ({
  id: row.id,
  source: row.source,
  target: row.target,
  type: row.type,
  type_id: row.typeId,
  forward: row.forward,
  reverse: row.reverse,
  ended: row.ended,
  link_order: row.linkOrder,
  number: row.number,
})

/**
 * A member row (alias `row`) this run inserted: it carries the run and the
 * run has no before-image of it. Changing or removing it leaves no history,
 * so reverting the run removes it without a trace.
 */
const insertedByRun = (
  runId: string,
  row: SQL,
) => sql`(${row}.run_id is not distinct from ${runId}
  and not exists (select from typed_series_member_history h
    where h.changed_run_id = ${runId} and h.series_id = ${row}.series_id
      and h.relation_id = ${row}.relation_id))`

/** Whether this run's change log says it inserted the row. */
const loggedInserted = (runId: string, kind: string, rowId: SQL) =>
  sql`exists (select from musicbrainz_series_pass_change c
    where c.run_id = ${runId} and c.kind = ${kind} and c.row_id = ${rowId}
      and c.change = 'inserted')`

/**
 * A CTE that drops the `'inserted'` change-log rows of rows this run inserted
 * and a removal (CTE `removed`) deletes again: nothing is left to revert.
 * Updates need no such step: the `'inserted'` row's key keeps out a before-image.
 */
const forgetInserted = (runId: string, kind: string, rowId: SQL) =>
  sql`forgotten as (
    delete from musicbrainz_series_pass_change c using removed
    where c.run_id = ${runId} and c.kind = ${kind} and c.row_id = ${rowId}
      and c.change = 'inserted')`

/** A member row whose source columns differ from the planned row `v`. */
const memberDiffers = sql`(m.ordinal, m.entity_type, m.entity_id, m.title, m.artist_credit,
    m.number, m.link_order, m.ended)
  is distinct from (v.ordinal, v.entity_type, v.entity_id, v.title, v.artist_credit,
    v.number, v.link_order, v.ended)`

/**
 * Writes one planned window in the job's finishing transaction and returns
 * what it wrote. Every before-image goes to the run's history and change log
 * (the first image of a row wins), so the run can be reverted. A second apply
 * of the same export writes nothing.
 */
export async function persistMusicBrainzSeriesPassPlan(
  tx: Transaction,
  plan: MusicBrainzSeriesPassPlan,
  run: MusicBrainzSeriesPassRun,
): Promise<MusicBrainzSeriesPassWrites> {
  const written = emptyMusicBrainzSeriesPassWrites()
  const { runId, exportName } = run

  // 1. Series.
  written.seriesInserted = await inBatches(plan.series.insert, (batch) =>
    count(
      tx,
      sql`with v as (select * from jsonb_to_recordset(${json(batch.map((row) => seriesRow(row, row)))}) as ${seriesRecord}),
      inserted as (
        insert into musicbrainz_series (id, name, type, type_id, entity_type, ordering,
          disambiguation, aliases, revision, snapshot_date, export_name)
        select id, name, type, type_id, entity_type, ordering, disambiguation, aliases,
          revision, snapshot_date, ${exportName}
        from v on conflict (id) do nothing returning id),
      logged as (
        insert into musicbrainz_series_pass_change (run_id, kind, row_id, change)
        select ${runId}, 'series', id, 'inserted' from inserted on conflict do nothing)
      select count(*)::integer as count from inserted`,
    ),
  )
  written.seriesUpdated = await inBatches(plan.series.update, (batch) =>
    count(
      tx,
      sql`with v as (select * from jsonb_to_recordset(${json(batch.map((row) => seriesRow(row)))}) as ${seriesRecord}),
      prior as (select s.* from musicbrainz_series s join v on v.id = s.id),
      updated as (
        update musicbrainz_series s set name = v.name, type = v.type, type_id = v.type_id,
          entity_type = v.entity_type, ordering = v.ordering,
          disambiguation = v.disambiguation, aliases = v.aliases, export_name = ${exportName}
        from v
        where s.id = v.id
          and ((s.name, s.type, s.type_id, s.entity_type, s.ordering, s.disambiguation)
              is distinct from (v.name, v.type, v.type_id, v.entity_type, v.ordering, v.disambiguation)
            or not (s.aliases @> v.aliases and v.aliases @> s.aliases))
        returning s.id),
      logged as (
        insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
        select ${runId}, 'series', prior.id, 'updated', to_jsonb(prior)
        from prior join updated on updated.id = prior.id on conflict do nothing)
      select count(*)::integer as count from updated`,
    ),
  )

  // 2. Members that go, before a gone series' delete would cascade to them.
  for (const batch of chunks(plan.members.remove)) {
    const [removed] = z
      .array(z.object({ history: z.number().int(), removed: z.number().int() }))
      .parse(
        (
          await tx.execute(sql`
            with v as (select * from jsonb_to_recordset(${json(
              batch.map((key) => ({
                series_id: key.seriesId,
                relation_id: key.relationId,
              })),
            )}) as ${keyRecord}),
            prior as (
              select m.* from typed_series_member m
              join v on v.series_id = m.series_id and v.relation_id = m.relation_id),
            history as (
              insert into typed_series_member_history (changed_run_id, change, ${memberColumns})
              select ${runId}, 'deleted', ${memberColumns} from prior
              where not ${insertedByRun(runId, sql`prior`)}
              on conflict do nothing returning 1),
            removed as (
              delete from typed_series_member m using v
              where m.series_id = v.series_id and m.relation_id = v.relation_id
              returning 1)
            select (select count(*) from history)::integer as history,
              (select count(*) from removed)::integer as removed`)
        ).rows,
      )
    written.historyRows += removed?.history ?? 0
    written.membersRemoved += removed?.removed ?? 0
  }

  // 3. Relationships: those that go, then new and changed ones.
  written.relationshipsRemoved = await inBatches(
    plan.relationships.remove,
    (batch) =>
      count(
        tx,
        sql`with removed as (
          delete from musicbrainz_series_relationship r
          where r.id = any(${sql.param(batch)}::integer[]) returning r.*),
        ${forgetInserted(runId, 'relationship', sql`removed.id::text`)},
        logged as (
          insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
          select ${runId}, 'relationship', removed.id::text, 'deleted', to_jsonb(removed)
          from removed where not ${loggedInserted(runId, 'relationship', sql`removed.id::text`)}
          on conflict do nothing)
        select count(*)::integer as count from removed`,
      ),
  )
  written.relationshipsInserted = await inBatches(
    plan.relationships.insert,
    (batch) =>
      count(
        tx,
        sql`with v as (select * from jsonb_to_recordset(${json(batch.map(relationshipRow))}) as ${relationshipRecord}),
        inserted as (
          insert into musicbrainz_series_relationship (id, source, target, type, type_id,
            forward, reverse, ended, link_order, number)
          select id, source, target, type, type_id, forward, reverse, ended, link_order, number
          from v on conflict (id) do nothing returning id),
        logged as (
          insert into musicbrainz_series_pass_change (run_id, kind, row_id, change)
          select ${runId}, 'relationship', id::text, 'inserted' from inserted on conflict do nothing)
        select count(*)::integer as count from inserted`,
      ),
  )
  written.relationshipsUpdated = await inBatches(
    plan.relationships.update,
    (batch) =>
      count(
        tx,
        sql`with v as (select * from jsonb_to_recordset(${json(batch.map(relationshipRow))}) as ${relationshipRecord}),
        prior as (select r.* from musicbrainz_series_relationship r join v on v.id = r.id),
        updated as (
          update musicbrainz_series_relationship r set source = v.source, target = v.target,
            type = v.type, type_id = v.type_id, forward = v.forward, reverse = v.reverse,
            ended = v.ended, link_order = v.link_order, number = v.number
          from v
          where r.id = v.id
            and (r.source, r.target, r.type, r.type_id, r.forward, r.reverse, r.ended,
                r.link_order, r.number)
              is distinct from (v.source, v.target, v.type, v.type_id, v.forward, v.reverse,
                v.ended, v.link_order, v.number)
          returning r.id),
        logged as (
          insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
          select ${runId}, 'relationship', prior.id::text, 'updated', to_jsonb(prior)
          from prior join updated on updated.id = prior.id on conflict do nothing)
        select count(*)::integer as count from updated`,
      ),
  )

  // 4. Series the local database no longer has. Rows of other series that
  // link to one lose the link here, with history, not through the foreign key.
  for (const batch of chunks(plan.series.remove)) {
    const [unlinked] = z
      .array(z.object({ history: z.number().int(), cleared: z.number().int() }))
      .parse(
        (
          await tx.execute(sql`
            with prior as (
              select m.* from typed_series_member m
              where m.member_series_id = any(${sql.param(batch)}::text[])),
            history as (
              insert into typed_series_member_history (changed_run_id, change, ${memberColumns})
              select ${runId}, 'updated', ${memberColumns} from prior
              where not ${insertedByRun(runId, sql`prior`)}
              on conflict do nothing returning 1),
            cleared as (
              update typed_series_member m
              set member_series_id = null, link_basis = null, link_run_id = null
              from prior
              where m.series_id = prior.series_id and m.relation_id = prior.relation_id
              returning 1)
            select (select count(*) from history)::integer as history,
              (select count(*) from cleared)::integer as cleared`)
        ).rows,
      )
    written.historyRows += unlinked?.history ?? 0
    written.memberLinksCleared += unlinked?.cleared ?? 0
  }
  written.seriesRemoved = await inBatches(plan.series.remove, (batch) =>
    count(
      tx,
      sql`with removed as (
        delete from musicbrainz_series s where s.id = any(${sql.param(batch)}::text[])
        returning s.*),
      ${forgetInserted(runId, 'series', sql`removed.id`)},
      logged as (
        insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
        select ${runId}, 'series', removed.id, 'deleted', to_jsonb(removed)
        from removed where not ${loggedInserted(runId, 'series', sql`removed.id`)}
        on conflict do nothing)
      select count(*)::integer as count from removed`,
    ),
  )

  // 5. Changed members. Every row whose ordinal moves steps aside before any
  // row takes its new ordinal, because the unique (series_id, ordinal) index
  // is checked row by row and a series can span batches.
  const memberUpdates = chunks(plan.members.update).map(
    (batch) =>
      sql`(select * from jsonb_to_recordset(${json(
        batch.map((row) => memberRow(row.member, row.entityChanged)),
      )}) as ${memberRecord})`,
  )
  const match = sql`m.series_id = v.series_id and m.relation_id = v.relation_id`
  for (const values of memberUpdates) {
    written.historyRows += await count(
      tx,
      sql`with history as (
        insert into typed_series_member_history (changed_run_id, change, ${memberColumns})
        select ${runId}, 'updated', m.series_id, m.relation_id, m.ordinal, m.entity_type,
          m.entity_id, m.title, m.artist_credit, m.number, m.link_order, m.ended,
          m.link_basis, m.export_name, m.run_id, m.link_run_id, m.local_track_id,
          m.local_artist_id, m.album_id, m.member_series_id
        from typed_series_member m join ${values} v on ${match}
        where ${memberDiffers} and not ${insertedByRun(runId, sql`m`)}
        on conflict do nothing returning 1)
      select count(*)::integer as count from history`,
    )
    await tx.execute(sql`
      update typed_series_member m set ordinal = -m.relation_id
      from ${values} v where ${match} and m.ordinal <> v.ordinal and ${memberDiffers}`)
  }
  const changed = sql`(m.entity_type, m.entity_id) is distinct from (v.entity_type, v.entity_id)`
  for (const values of memberUpdates) {
    written.membersUpdated += (
      await tx.execute(sql`
        update typed_series_member m set ordinal = v.ordinal, entity_type = v.entity_type,
          entity_id = v.entity_id, title = v.title, artist_credit = v.artist_credit,
          number = v.number, link_order = v.link_order, ended = v.ended,
          run_id = ${runId}, export_name = ${exportName},
          album_id = case when ${changed} then null else m.album_id end,
          local_track_id = case when ${changed} then null else m.local_track_id end,
          local_artist_id = case when ${changed} then null else m.local_artist_id end,
          member_series_id = case when ${changed} then null else m.member_series_id end,
          link_basis = case when ${changed} then null else m.link_basis end,
          link_run_id = case when ${changed} then null else m.link_run_id end
        from ${values} v where ${match} and ${memberDiffers}
        returning 1`)
    ).rows.length
  }

  // 6. New members.
  written.membersInserted = await inBatches(
    plan.members.insert,
    async (batch) =>
      (
        await tx.execute(sql`
        insert into typed_series_member (series_id, relation_id, ordinal, entity_type,
          entity_id, title, artist_credit, number, link_order, ended, run_id, export_name)
        select series_id, relation_id, ordinal, entity_type, entity_id, title,
          artist_credit, number, link_order, ended, ${runId}, ${exportName}
        from jsonb_to_recordset(${json(batch.map((member) => memberRow(member)))}) as ${memberRecord}
        on conflict do nothing returning 1`)
      ).rows.length,
  )

  // 7. Links, only where the row holds none.
  written.links = await persistSeriesLinks(tx, plan.links.writes, runId)

  // 8. Album collections.
  written.collectionsCreated = await inBatches(
    plan.collections.create,
    async (batch) =>
      (
        await tx.execute(sql`
          insert into playlist (id, name, kind, catalog_provider, catalog_external_id,
            checked_at, snapshot_id, musicbrainz_series_run_id)
          select v.id, v.name, 'collection', 'musicbrainz', v.series_id, now(), ${run.jobId}, ${runId}
          from jsonb_to_recordset(${json(
            batch.map((row) => ({
              id: row.id,
              name: row.name,
              series_id: row.seriesId,
            })),
          )}) as v(id text, name text, series_id text)
          on conflict (kind, catalog_provider, catalog_external_id) do nothing
          returning id`)
      ).rows.length,
  )
  written.collectionItemsAdded = await inBatches(
    plan.collections.add,
    async (batch) =>
      (
        await tx.execute(sql`
          insert into playlist_item (playlist_id, media_item_id, position,
            admits_to_library, musicbrainz_series_run_id)
          select p.id, v.album_id, v.position, false, ${runId}
          from jsonb_to_recordset(${json(
            batch.map((row) => ({
              series_id: row.seriesId,
              album_id: row.albumId,
              position: row.position,
            })),
          )}) as v(series_id text, album_id text, position integer)
          join playlist p on p.kind = 'collection' and p.catalog_provider = 'musicbrainz'
            and p.catalog_external_id = v.series_id
          where exists (select from media_item i where i.id = v.album_id)
          on conflict do nothing returning 1`)
      ).rows.length,
  )
  written.collectionItemsRemoved = await inBatches(
    plan.collections.remove,
    (batch) => removeCollectionItems(tx, runId, batch),
  )
  return written
}

/** Set only empty member links and report the rows actually changed. */
export async function persistSeriesLinks(
  tx: Transaction,
  links: MusicBrainzSeriesPassPlan['links']['writes'],
  runId: string,
) {
  const counts: MusicBrainzSeriesPassWrites['links'] = {}
  for (const [target, { column, exists }] of Object.entries(linkTargets)) {
    const writes = links.filter((write) => write.target === target)
    for (const batch of chunks(writes)) {
      const rows = z.array(z.object({ basis: z.string() })).parse(
        (
          await tx.execute(sql`
            update typed_series_member m
            set ${column} = v.id, link_basis = v.basis, link_run_id = ${runId}
            from jsonb_to_recordset(${json(
              batch.map((write) => ({
                series_id: write.seriesId,
                relation_id: write.relationId,
                id: write.id,
                basis: write.basis,
              })),
            )}) as v(series_id text, relation_id integer, id text, basis text)
            where m.series_id = v.series_id and m.relation_id = v.relation_id
              and m.${column} is null and ${exists(sql`v.id`)}
            returning v.basis`)
        ).rows,
      )
      for (const row of rows) {
        const key = musicBrainzSeriesLinkKey(target, row.basis)
        counts[key] = (counts[key] ?? 0) + 1
      }
    }
  }
  return counts
}

/**
 * Removes collection items a pass added (with a run marker), logging each
 * as deleted under the run so `revert --run` puts it back. Items without a
 * marker stay.
 */
function removeCollectionItems(
  tx: Transaction,
  runId: string,
  rows: readonly { playlistId: string; albumId: string }[],
) {
  return count(
    tx,
    sql`with v as (select * from jsonb_to_recordset(${json(
      rows.map((row) => ({
        playlist_id: row.playlistId,
        media_item_id: row.albumId,
      })),
    )}) as v(playlist_id text, media_item_id text)),
    removed as (
      delete from playlist_item i using v
      where i.playlist_id = v.playlist_id and i.media_item_id = v.media_item_id
        and i.musicbrainz_series_run_id is not null
      returning i.playlist_id, i.media_item_id, i.musicbrainz_series_run_id as run_id,
        to_jsonb(i) as before),
    logged as (
      insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
      select ${runId}, 'collection-item', jsonb_build_array(playlist_id, media_item_id)::text,
        'deleted', before
      -- An item this run added leaves no trace when it goes again.
      from removed where removed.run_id <> ${runId}
      on conflict do nothing)
    select count(*)::integer as count from removed`,
  )
}

function chunks<Row>(rows: readonly Row[]) {
  const batches: Row[][] = []
  for (let start = 0; start < rows.length; start += 1000)
    batches.push(rows.slice(start, start + 1000))
  return batches
}

/** A history row's link, or null when its target no longer exists. */
const restoredLink = (target: MusicBrainzSeriesLinkTarget) => {
  const { column, exists } = linkTargets[target]
  return sql`case when ${exists(sql`h.${column}`)} then h.${column} end`
}

const restoredMember = sql`h.series_id, h.relation_id, h.ordinal, h.entity_type, h.entity_id,
  h.title, h.artist_credit, h.number, h.link_order, h.ended, h.link_basis, h.export_name,
  h.run_id, h.link_run_id, ${restoredLink('track')}, ${restoredLink('artist')},
  ${restoredLink('album')}, ${restoredLink('series')}`

const changes = (runId: string, kind: string, change: string) =>
  sql`c.run_id = ${runId} and c.kind = ${kind} and c.change = ${change}`

/**
 * Change-log rows with a before-image. Whichever change the run recorded
 * first, the row is written back if it exists and inserted if it does not:
 * a run can update a row and remove it in a later window.
 */
const beforeImages = (runId: string, kind: string) =>
  sql`c.run_id = ${runId} and c.kind = ${kind} and c.change in ('updated', 'deleted')`

const rowCount = async (tx: Transaction, statement: SQL) =>
  (await tx.execute(statement)).rows.length

/**
 * Restores the state before one run: removes the members, relationships,
 * series and collection items it added, puts back every row it changed or
 * removed from its history and change log, and clears the links it set. A
 * series it added that other rows still reference stays, with its change-log
 * row, so a later revert can finish.
 */
export async function revertMusicBrainzSeriesPassRun(
  tx: Transaction,
  runId: string,
) {
  const membersRemoved = await rowCount(
    tx,
    sql`delete from typed_series_member m
      where m.run_id = ${runId} and not exists (
        select from typed_series_member_history h
        where h.changed_run_id = ${runId} and h.series_id = m.series_id
          and h.relation_id = m.relation_id)
      returning 1`,
  )
  // Rows the run changed get their links back from history below.
  const linksCleared = await rowCount(
    tx,
    sql`update typed_series_member set
      album_id = case when entity_type in ('release', 'release_group') then null else album_id end,
      local_track_id = case when entity_type = 'recording' then null else local_track_id end,
      local_artist_id = case when entity_type = 'artist' then null else local_artist_id end,
      member_series_id = case when entity_type = 'series' then null else member_series_id end,
      link_basis = null, link_run_id = null
    where link_run_id = ${runId} returning 1`,
  )

  const series = sql`jsonb_populate_record(null::musicbrainz_series, c.before)`
  const seriesRestored =
    (await rowCount(
      tx,
      sql`update musicbrainz_series s set name = b.name, type = b.type, type_id = b.type_id,
        entity_type = b.entity_type, ordering = b.ordering, disambiguation = b.disambiguation,
        aliases = b.aliases, revision = b.revision, snapshot_date = b.snapshot_date,
        export_name = b.export_name
      from musicbrainz_series_pass_change c cross join lateral ${series} b
      where ${beforeImages(runId, 'series')} and s.id = c.row_id
      returning 1`,
    )) +
    (await rowCount(
      tx,
      sql`insert into musicbrainz_series
      select b.* from musicbrainz_series_pass_change c cross join lateral ${series} b
      where ${beforeImages(runId, 'series')}
      on conflict do nothing returning 1`,
    ))

  const relationship = sql`jsonb_populate_record(null::musicbrainz_series_relationship, c.before)`
  const relationshipsRemoved = await rowCount(
    tx,
    sql`delete from musicbrainz_series_relationship r
      using musicbrainz_series_pass_change c
      where ${changes(runId, 'relationship', 'inserted')} and r.id::text = c.row_id
      returning 1`,
  )
  const relationshipsRestored =
    (await rowCount(
      tx,
      sql`update musicbrainz_series_relationship r set source = b.source, target = b.target,
        type = b.type, type_id = b.type_id, forward = b.forward, reverse = b.reverse,
        ended = b.ended, link_order = b.link_order, number = b.number
      from musicbrainz_series_pass_change c cross join lateral ${relationship} b
      where ${beforeImages(runId, 'relationship')} and r.id::text = c.row_id
        and exists (select from musicbrainz_series s where s.id = b.source)
        and exists (select from musicbrainz_series s where s.id = b.target)
      returning 1`,
    )) +
    (await rowCount(
      tx,
      sql`insert into musicbrainz_series_relationship
      select b.* from musicbrainz_series_pass_change c cross join lateral ${relationship} b
      where ${beforeImages(runId, 'relationship')}
        and exists (select from musicbrainz_series s where s.id = b.source)
        and exists (select from musicbrainz_series s where s.id = b.target)
      on conflict do nothing returning 1`,
    ))

  // Members come back after their series, so a link to a restored series
  // holds. As with the change log, any before-image is written back if the
  // row exists and inserted if it does not.
  const history = sql`h.changed_run_id = ${runId} and h.series_id = m.series_id
    and h.relation_id = m.relation_id`
  await tx.execute(sql`
    update typed_series_member m set ordinal = -m.relation_id
    from typed_series_member_history h where ${history}`)
  const membersRestored =
    (await rowCount(
      tx,
      sql`update typed_series_member m set ordinal = h.ordinal, entity_type = h.entity_type,
        entity_id = h.entity_id, title = h.title, artist_credit = h.artist_credit,
        number = h.number, link_order = h.link_order, ended = h.ended,
        link_basis = h.link_basis, export_name = h.export_name, run_id = h.run_id,
        link_run_id = h.link_run_id, local_track_id = ${restoredLink('track')},
        local_artist_id = ${restoredLink('artist')}, album_id = ${restoredLink('album')},
        member_series_id = ${restoredLink('series')}
      from typed_series_member_history h where ${history}
      returning 1`,
    )) +
    (await rowCount(
      tx,
      sql`insert into typed_series_member (${memberColumns})
      select ${restoredMember} from typed_series_member_history h
      where h.changed_run_id = ${runId}
        and exists (select from musicbrainz_series s where s.id = h.series_id)
      on conflict do nothing returning 1`,
    ))
  const historyRows = await rowCount(
    tx,
    sql`delete from typed_series_member_history where changed_run_id = ${runId} returning 1`,
  )

  const collectionItemsRemoved = await rowCount(
    tx,
    sql`delete from playlist_item where musicbrainz_series_run_id = ${runId} returning 1`,
  )
  const item = sql`jsonb_populate_record(null::playlist_item, c.before)`
  const collectionItemsRestored = await rowCount(
    tx,
    sql`insert into playlist_item
      select b.* from musicbrainz_series_pass_change c cross join lateral ${item} b
      where ${changes(runId, 'collection-item', 'deleted')}
        and exists (select from playlist p where p.id = b.playlist_id)
        and exists (select from media_item i where i.id = b.media_item_id)
      on conflict do nothing returning 1`,
  )
  const collectionsRemoved = await rowCount(
    tx,
    sql`delete from playlist p where p.musicbrainz_series_run_id = ${runId}
      and not exists (select from playlist_item i where i.playlist_id = p.id)
      returning 1`,
  )
  const collectionsKept = await count(
    tx,
    sql`select count(*)::integer as count from playlist where musicbrainz_series_run_id = ${runId}`,
  )

  const seriesRemoved = await rowCount(
    tx,
    sql`delete from musicbrainz_series s using musicbrainz_series_pass_change c
      where ${changes(runId, 'series', 'inserted')} and s.id = c.row_id
        and not exists (select from typed_series_member m where m.series_id = s.id)
        and not exists (select from typed_series_member m where m.member_series_id = s.id)
        and not exists (select from musicbrainz_series_relationship r where r.source = s.id)
        and not exists (select from musicbrainz_series_relationship r where r.target = s.id)
      returning 1`,
  )
  // A series the run added that is still referenced keeps its row here.
  const seriesKept = await count(
    tx,
    sql`select count(*)::integer as count from musicbrainz_series_pass_change c
      where ${changes(runId, 'series', 'inserted')}
        and exists (select from musicbrainz_series s where s.id = c.row_id)`,
  )
  await tx.execute(sql`
    delete from musicbrainz_series_pass_change c
    where c.run_id = ${runId} and not (
      c.kind = 'series' and c.change = 'inserted'
      and exists (select from musicbrainz_series s where s.id = c.row_id))`)

  return {
    linksCleared,
    membersRemoved,
    membersRestored,
    historyRows,
    seriesRestored,
    seriesRemoved,
    seriesKept,
    relationshipsRemoved,
    relationshipsRestored,
    collectionItemsRemoved,
    collectionItemsRestored,
    collectionsRemoved,
    collectionsKept,
  }
}

/** A member and the item its link must still name for a change to apply. */
export type MusicBrainzSeriesMemberLinkKey = {
  seriesId: string
  relationId: number
  itemId: string
}

/** The item a member row (alias `m`) links to, in the column of its type. */
const linkedItem = sql`case
  when m.entity_type in ('release', 'release_group') then m.album_id
  when m.entity_type = 'recording' then m.local_track_id
  when m.entity_type = 'artist' then m.local_artist_id
  when m.entity_type = 'series' then m.member_series_id end`

const LinkChangeSchema = z.array(
  z.object({ history: z.number().int(), changed: z.number().int() }),
)

/**
 * Writes the before-image of each keyed row (CTE `prior`) that still links
 * its item and passes `eligible` to the run's history (`updated`; the first
 * image of a row wins), then applies `change` to those rows. Returns the rows
 * changed and history rows written.
 */
async function changeMemberLinks(
  tx: Transaction,
  runId: string,
  rows: Record<string, string | number>[],
  record: SQL,
  change: { eligible: SQL; update: SQL },
) {
  let changed = 0
  let historyRows = 0
  for (const batch of chunks(rows)) {
    const [result] = LinkChangeSchema.parse(
      (
        await tx.execute(sql`
          with v as (select * from jsonb_to_recordset(${json(batch)}) as ${record}),
          prior as (
            select m.* from typed_series_member m
            join v on v.series_id = m.series_id and v.relation_id = m.relation_id
            where ${linkedItem} = v.item_id and ${change.eligible}),
          history as (
            insert into typed_series_member_history (changed_run_id, change, ${memberColumns})
            select ${runId}, 'updated', ${memberColumns} from prior
            where not ${insertedByRun(runId, sql`prior`)}
            on conflict do nothing returning 1),
          changed as (${change.update})
          select (select count(*) from history)::integer as history,
            (select count(*) from changed)::integer as changed`)
      ).rows,
    )
    changed += result?.changed ?? 0
    historyRows += result?.history ?? 0
  }
  return { changed, historyRows }
}

/**
 * Clears the links of members under a run, each only while the row still
 * links the given item: writes the row's before-image to the run's history,
 * then sets the link column of the member's type and `link_basis` to null.
 * `run_id` and `link_run_id` stay as they are, so `revert --run` writes the
 * link back from the history row.
 */
export async function clearMusicBrainzSeriesMemberLinks(
  tx: Transaction,
  runId: string,
  keys: readonly MusicBrainzSeriesMemberLinkKey[],
) {
  const { changed, historyRows } = await changeMemberLinks(
    tx,
    runId,
    keys.map((key) => ({
      series_id: key.seriesId,
      relation_id: key.relationId,
      item_id: key.itemId,
    })),
    sql`v(series_id text, relation_id integer, item_id text)`,
    {
      eligible: sql`true`,
      update: sql`update typed_series_member m set
        album_id = case when m.entity_type in ('release', 'release_group') then null else m.album_id end,
        local_track_id = case when m.entity_type = 'recording' then null else m.local_track_id end,
        local_artist_id = case when m.entity_type = 'artist' then null else m.local_artist_id end,
        member_series_id = case when m.entity_type = 'series' then null else m.member_series_id end,
        link_basis = null
      from prior
      where m.series_id = prior.series_id and m.relation_id = prior.relation_id
      returning 1`,
    },
  )
  return { cleared: changed, historyRows }
}

/** Clears one member's link under a run; see `clearMusicBrainzSeriesMemberLinks`. */
export async function clearMusicBrainzSeriesMemberLink(
  tx: Transaction,
  runId: string,
  key: MusicBrainzSeriesMemberLinkKey,
) {
  return clearMusicBrainzSeriesMemberLinks(tx, runId, [key])
}

const VetoedMemberSchema = z.array(
  z.object({ groupId: z.string(), collectionId: z.string().nullable() }),
)

/**
 * Undoes one release group member's album link under a run: records the
 * veto the pass reads so it never links that album to the member again,
 * clears the link with a history row, and removes the album's item from the
 * series collection once no member of the series links it, with a change-log
 * row. `revert --run` restores the link and the item; the veto stays.
 * Returns false when the member no longer links the album.
 */
export async function vetoMusicBrainzSeriesAlbumLink(
  tx: Transaction,
  runId: string,
  key: { seriesId: string; relationId: number; albumId: string },
) {
  const [member] = VetoedMemberSchema.parse(
    (
      await tx.execute(sql`
        select m.entity_id as "groupId", p.id as "collectionId"
        from typed_series_member m
        left join playlist p on p.kind = 'collection' and p.catalog_provider = 'musicbrainz'
          and p.catalog_external_id = m.series_id
        where m.series_id = ${key.seriesId} and m.relation_id = ${key.relationId}
          and m.entity_type = 'release_group' and m.album_id = ${key.albumId}
        for update of m`)
    ).rows,
  )
  if (!member) return false
  await tx.execute(sql`
    insert into musicbrainz_series_match_veto (series_id, relation_id, group_id, album_id)
    values (${key.seriesId}, ${key.relationId}, ${member.groupId}, ${key.albumId})
    on conflict do nothing`)
  await clearMusicBrainzSeriesMemberLink(tx, runId, {
    seriesId: key.seriesId,
    relationId: key.relationId,
    itemId: key.albumId,
  })
  const [linked] = CountSchema.parse(
    (
      await tx.execute(sql`
        select count(*)::integer as count from typed_series_member
        where series_id = ${key.seriesId} and album_id = ${key.albumId}`)
    ).rows,
  )
  if (member.collectionId && !linked?.count)
    await removeCollectionItems(tx, runId, [
      { playlistId: member.collectionId, albumId: key.albumId },
    ])
  return true
}

/**
 * Moves the links of track and artist members to another item under a run,
 * each only while the row still links the given item and the new item
 * exists: writes the row's before-image to the run's history, then sets the
 * link, `link_basis` and `link_run_id` as a link the run set. `revert --run`
 * clears it and writes the earlier link back from history.
 */
export async function moveMusicBrainzSeriesMemberLinks(
  tx: Transaction,
  runId: string,
  moves: readonly (MusicBrainzSeriesMemberLinkKey & {
    to: string
    basis: 'recording' | 'artist'
  })[],
) {
  const track = linkTargets.track.exists(sql`v.to_id`)
  const artist = linkTargets.artist.exists(sql`v.to_id`)
  const { changed, historyRows } = await changeMemberLinks(
    tx,
    runId,
    moves.map((move) => ({
      series_id: move.seriesId,
      relation_id: move.relationId,
      item_id: move.itemId,
      to_id: move.to,
      basis: move.basis,
    })),
    sql`v(series_id text, relation_id integer, item_id text, to_id text, basis text)`,
    {
      eligible: sql`((m.entity_type = 'recording' and ${track})
        or (m.entity_type = 'artist' and ${artist}))`,
      update: sql`update typed_series_member m set
        local_track_id = case when m.entity_type = 'recording' then v.to_id else m.local_track_id end,
        local_artist_id = case when m.entity_type = 'artist' then v.to_id else m.local_artist_id end,
        link_basis = v.basis, link_run_id = ${runId}
      from prior join v on v.series_id = prior.series_id and v.relation_id = prior.relation_id
      where m.series_id = prior.series_id and m.relation_id = prior.relation_id
      returning 1`,
    },
  )
  return { moved: changed, historyRows }
}
