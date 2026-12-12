import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MusicBrainzSeriesPassMemberSchema,
  MusicBrainzSeriesPassRelationshipSchema,
  MusicBrainzSeriesPassSeriesSchema,
} from '@repo/schemas/musicbrainz-series-pass'
import type { db } from '@/lib/db'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import {
  musicBrainzSeriesHoldsIdentitySql,
  musicBrainzSeriesIdentifiedSql,
} from './library'
import { musicBrainzSeriesPassSourceSql } from './source'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const batchSize = 20000
const exampleLimit = 20

/**
 * Reads `query` on the local database through a cursor and hands each batch
 * to `insert`, so the whole source passes through bounded memory.
 */
async function stream<Row>(
  local: MusicBrainzLocalDatabase,
  name: string,
  query: string,
  row: z.ZodType<Row>,
  insert: (rows: Row[]) => Promise<void>,
) {
  const rows = z.array(row)
  await local.query(`declare ${name} no scroll cursor for ${query}`)
  for (;;) {
    const batch = rows.parse(
      (await local.query(`fetch forward ${String(batchSize)} from ${name}`))
        .rows,
    )
    if (batch.length === 0) break
    await insert(batch)
  }
  await local.query(`close ${name}`)
}

const array = (values: unknown[], type: SQL) =>
  sql`${sql.param(values)}::${type}`

async function loadSource(tx: Transaction, local: MusicBrainzLocalDatabase) {
  await tx.execute(sql`create temporary table series_pass_source_series (
    id text primary key, type text not null, type_id text not null,
    entity_type text not null, ordering text not null, name text not null) on commit drop`)
  await tx.execute(sql`create temporary table series_pass_source_relationship (
    id integer primary key, source text not null, target text not null,
    type_id text not null, link_order integer not null, number text,
    ended boolean not null) on commit drop`)
  await tx.execute(sql`create temporary table series_pass_source_member (
    series_id text not null, relation_id integer not null, entity_type text not null,
    entity_id text not null, ordinal integer not null, link_order integer not null,
    number text, ended boolean not null, release_group_id text,
    primary key (series_id, relation_id)) on commit drop`)
  await local.query('begin read only')
  try {
    await stream(
      local,
      'series_pass_series',
      musicBrainzSeriesPassSourceSql.series,
      MusicBrainzSeriesPassSeriesSchema,
      async (rows) => {
        await tx.execute(sql`insert into series_pass_source_series
          (id, type, type_id, entity_type, ordering, name)
          select * from unnest(
            ${array(
              rows.map((row) => row.id),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.type),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.typeId),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.entityType),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.ordering),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.name),
              sql`text[]`,
            )})`)
      },
    )
    await stream(
      local,
      'series_pass_relationships',
      musicBrainzSeriesPassSourceSql.relationships,
      MusicBrainzSeriesPassRelationshipSchema,
      async (rows) => {
        await tx.execute(sql`insert into series_pass_source_relationship
          (id, source, target, type_id, link_order, number, ended)
          select * from unnest(
            ${array(
              rows.map((row) => row.id),
              sql`integer[]`,
            )},
            ${array(
              rows.map((row) => row.source),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.target),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.typeId),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.linkOrder),
              sql`integer[]`,
            )},
            ${array(
              rows.map((row) => row.number),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.ended),
              sql`boolean[]`,
            )})`)
      },
    )
    await stream(
      local,
      'series_pass_members',
      musicBrainzSeriesPassSourceSql.members,
      MusicBrainzSeriesPassMemberSchema,
      async (rows) => {
        await tx.execute(sql`insert into series_pass_source_member
          (series_id, relation_id, entity_type, entity_id, ordinal, link_order, number,
            ended, release_group_id)
          select * from unnest(
            ${array(
              rows.map((row) => row.seriesId),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.relationId),
              sql`integer[]`,
            )},
            ${array(
              rows.map((row) => row.entityType),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.entityId),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.ordinal),
              sql`integer[]`,
            )},
            ${array(
              rows.map((row) => row.linkOrder),
              sql`integer[]`,
            )},
            ${array(
              rows.map((row) => row.number),
              sql`text[]`,
            )},
            ${array(
              rows.map((row) => row.ended),
              sql`boolean[]`,
            )},
            ${array(
              rows.map((row) => row.releaseGroupId),
              sql`text[]`,
            )})`)
      },
    )
  } finally {
    await local.query('commit')
  }
  await tx.execute(sql`analyze series_pass_source_series`)
  await tx.execute(sql`analyze series_pass_source_relationship`)
  await tx.execute(sql`analyze series_pass_source_member`)
}

const GroupRowsSchema = z.array(
  z.object({
    group: z.string(),
    count: z.number().int(),
    examples: z.array(z.string()),
  }),
)

export type MusicBrainzSeriesPassDifference = {
  count: number
  groups: Record<string, number>
  examples: string[]
}

/** Counts rows of `rows` (columns `group` and `key`) by group, with example keys. */
async function grouped(
  tx: Transaction,
  rows: SQL,
): Promise<MusicBrainzSeriesPassDifference> {
  const groups = GroupRowsSchema.parse(
    (
      await tx.execute(sql`
        select "group", count(*)::integer as count,
          (array_agg(key order by key))[1:20] as examples
        from (${rows}) x group by "group" order by "group"`)
    ).rows,
  )
  return {
    count: groups.reduce((total, row) => total + row.count, 0),
    groups: Object.fromEntries(groups.map((row) => [row.group, row.count])),
    examples: groups
      .flatMap((row) => row.examples)
      .sort()
      .slice(0, exampleLimit),
  }
}

/** Both directions of a difference between the source and the stored rows. */
async function differences(
  tx: Transaction,
  options: { source: SQL; stored: SQL; describe: (rows: SQL) => SQL },
) {
  return {
    sourceOnly: await grouped(
      tx,
      options.describe(sql`(${options.source} except ${options.stored})`),
    ),
    storedOnly: await grouped(
      tx,
      options.describe(sql`(${options.stored} except ${options.source})`),
    ),
  }
}

const memberColumns = sql`series_id, relation_id, entity_type, entity_id, ordinal, link_order, number, ended`
const seriesColumns = sql`id, type_id, entity_type, ordering, name`
const relationshipColumns = sql`id, source, target, type_id, link_order, number, ended`

/** The release group MBID of a stored member `m`, from the source row `s`. */
const releaseGroupOf = sql`case when m.entity_type = 'release_group' then m.entity_id else s.release_group_id end`

const identifiedAlbum = sql`(
  (i.basis = 'release' and m.entity_type = 'release' and i.mbid = m.entity_id)
  or (i.basis = 'release-group' and i.mbid = ${releaseGroupOf}))`

const memberKey = sql`m.series_id || '/' || m.relation_id::text`

/**
 * Checks the app database against the whole local MusicBrainz database, row
 * for row: series, series relationships and members in both directions, links
 * against identity, linkable members without a link, and the album
 * collections. Needs migration 0100. Writes only temporary tables.
 */
export async function verifyMusicBrainzSeriesPass(
  appDb: Pick<typeof db, 'transaction'>,
  local: MusicBrainzLocalDatabase,
) {
  const exported = await readMusicBrainzLocalExport(local)
  return appDb.transaction(async (tx) => {
    await loadSource(tx, local)
    const members = await differences(tx, {
      source: sql`select ${memberColumns} from series_pass_source_member`,
      stored: sql`select ${memberColumns} from typed_series_member`,
      describe: (rows) => sql`
        select coalesce(ss.type, ms.type, '') || ' / ' || d.entity_type as "group",
          d.series_id || '/' || d.relation_id::text as key
        from ${rows} d
        left join series_pass_source_series ss on ss.id = d.series_id
        left join musicbrainz_series ms on ms.id = d.series_id`,
    })
    const series = await differences(tx, {
      source: sql`select ${seriesColumns} from series_pass_source_series`,
      stored: sql`select ${seriesColumns} from musicbrainz_series`,
      describe: (rows) => sql`
        select d.entity_type as "group", d.id as key from ${rows} d`,
    })
    const relationships = await differences(tx, {
      source: sql`select ${relationshipColumns} from series_pass_source_relationship`,
      stored: sql`select ${relationshipColumns} from musicbrainz_series_relationship`,
      describe: (rows) => sql`
        select d.type_id as "group", d.id::text as key from ${rows} d`,
    })

    await tx.execute(sql`create temporary table series_pass_identified on commit drop as
      ${musicBrainzSeriesIdentifiedSql({
        releaseGroup: sql`select entity_id as mbid from typed_series_member where entity_type = 'release_group'
          union select release_group_id from series_pass_source_member
            where entity_type = 'release' and release_group_id is not null`,
        release: sql`select distinct entity_id as mbid from typed_series_member where entity_type = 'release'`,
        recording: sql`select distinct entity_id as mbid from typed_series_member where entity_type = 'recording'`,
        artist: sql`select distinct entity_id as mbid from typed_series_member where entity_type = 'artist'`,
      })}`)
    await tx.execute(
      sql`create index on series_pass_identified (mbid, basis, id)`,
    )
    await tx.execute(sql`analyze series_pass_identified`)

    const member = sql`typed_series_member m
      left join series_pass_source_member s
        on s.series_id = m.series_id and s.relation_id = m.relation_id`
    // Links whose item is not identified with the member's MBID, with whether
    // the item is identified with another MBID of that kind (`holds`) and
    // whether a run of the pass set the link (`pass_set`).
    await tx.execute(sql`create temporary table series_pass_link_disagree on commit drop as
      select 'album' as "group", ${memberKey} as key,
        ${musicBrainzSeriesHoldsIdentitySql('album', sql`m.album_id`)} as holds,
        m.link_run_id is not null as pass_set
      from ${member}
      where m.album_id is not null and m.entity_type in ('release', 'release_group')
        -- A manual choice asserts membership only. Check its collection item below.
        and not exists (select from match_decision d
          where m.link_run_id like 'manual-%' and d.subject_kind='series-member'
            and d.subject_id='series:'||m.series_id||':'||m.relation_id
            and d.provider='musicbrainz' and d.step='series-member' and d.action='choose-candidate'
            and d.chosen_external_id=m.album_id and d.superseded_by_id is null)
        and not exists (select from series_pass_identified i
          where i.id = m.album_id and ${identifiedAlbum})
      union all
      select 'track', ${memberKey},
        ${musicBrainzSeriesHoldsIdentitySql('track', sql`m.local_track_id`)},
        m.link_run_id is not null
      from ${member}
      where m.local_track_id is not null and not exists (
        select from series_pass_identified i
        where i.basis = 'recording' and i.mbid = m.entity_id and i.id = m.local_track_id)
      union all
      select 'artist', ${memberKey},
        ${musicBrainzSeriesHoldsIdentitySql('artist', sql`m.local_artist_id`)},
        m.link_run_id is not null
      from ${member}
      where m.local_artist_id is not null and not exists (
        select from series_pass_identified i
        where i.basis = 'artist' and i.mbid = m.entity_id and i.id = m.local_artist_id)`)
    const disagreeing = (where: SQL) =>
      grouped(
        tx,
        sql`select "group", key from series_pass_link_disagree where ${where}`,
      )
    const linksDisagree = await disagreeing(sql`true`)
    const conflicting = await disagreeing(sql`holds`)
    const unverifiable = await disagreeing(sql`not holds and pass_set`)
    const unverifiablePrePass = await disagreeing(
      sql`not holds and not pass_set`,
    )
    const unlinked = await grouped(
      tx,
      sql`select 'album' as "group", ${memberKey} as key from ${member}
        where m.album_id is null and m.entity_type in ('release', 'release_group')
          and exists (select from series_pass_identified i
            where ${identifiedAlbum} and not exists (
              select from musicbrainz_series_match_veto v
              where v.series_id = m.series_id and v.relation_id = m.relation_id
                and v.group_id = ${releaseGroupOf} and v.album_id = i.id))
        union all
        select 'track', ${memberKey} from ${member}
        where m.local_track_id is null and m.entity_type = 'recording' and exists (
          select from series_pass_identified i where i.basis = 'recording' and i.mbid = m.entity_id)
        union all
        select 'artist', ${memberKey} from ${member}
        where m.local_artist_id is null and m.entity_type = 'artist' and exists (
          select from series_pass_identified i where i.basis = 'artist' and i.mbid = m.entity_id)
        union all
        select 'series', ${memberKey} from ${member}
        where m.member_series_id is null and m.entity_type = 'series' and exists (
          select from musicbrainz_series ms where ms.id = m.entity_id)`,
    )
    const collection = sql`playlist p join playlist_item i on i.playlist_id = p.id
      where p.kind = 'collection' and p.catalog_provider = 'musicbrainz'`
    const missingItems = await grouped(
      tx,
      sql`select 'album' as "group", ${memberKey} as key
        from typed_series_member m
        join musicbrainz_series ms on ms.id = m.series_id
          and ms.entity_type in ('release', 'release_group')
        where m.album_id is not null and not exists (
          select from ${collection}
            and p.catalog_external_id = m.series_id and i.media_item_id = m.album_id)`,
    )
    const itemsWithoutMember = await grouped(
      tx,
      sql`select 'album' as "group", p.catalog_external_id || '/' || i.media_item_id as key
        from ${collection} and not exists (
          select from typed_series_member m
          where m.series_id = p.catalog_external_id and m.album_id = i.media_item_id)`,
    )
    const empty = (sets: {
      sourceOnly: MusicBrainzSeriesPassDifference
      storedOnly: MusicBrainzSeriesPassDifference
    }) => sets.sourceOnly.count === 0 && sets.storedOnly.count === 0
    return {
      ok:
        empty(members) &&
        empty(series) &&
        empty(relationships) &&
        conflicting.count === 0 &&
        unverifiable.count === 0 &&
        unlinked.count === 0 &&
        missingItems.count === 0,
      exportName: exported?.exportName ?? null,
      series,
      relationships,
      members,
      links: {
        disagreeWithIdentity: linksDisagree,
        conflicting,
        unverifiable,
        unverifiablePrePass,
        linkableUnlinked: unlinked,
      },
      collections: {
        missingItems,
        itemsWithoutMember: itemsWithoutMember.count,
      },
    }
  })
}

export type MusicBrainzSeriesPassVerification = Awaited<
  ReturnType<typeof verifyMusicBrainzSeriesPass>
>
