import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MusicBrainzSeriesPassCandidateSchema,
  musicBrainzAlbumSeriesMemberTypes,
  type MusicBrainzSeriesPassCandidate,
  type MusicBrainzSeriesPassMember,
} from '@repo/schemas/musicbrainz-series-pass'
import type { db } from '@/lib/db'
import {
  accepted,
  musicBrainzLocalMarker,
} from '@/services/musicbrainz-id-pass/library'
import type { MusicBrainzSeriesPassSource } from './source'

type Reader = Pick<typeof db, 'execute'>

/*
 * Every read here runs before migration 0100 as well, so `plan` can run
 * read-only against a database without the pass's columns: pre-existing
 * columns are selected by name, and each column 0100 adds is read as
 * `to_jsonb(<alias>)->>'<column>'`, which is null when the column is absent.
 */

const StoredSeriesSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  typeId: z.string(),
  entityType: z.string(),
  ordering: z.string(),
  disambiguation: z.string(),
  aliases: z.array(z.string()),
})
export type MusicBrainzSeriesPassStoredSeries = z.infer<
  typeof StoredSeriesSchema
>

const StoredRelationshipSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  target: z.string(),
  type: z.string(),
  typeId: z.string(),
  forward: z.string(),
  reverse: z.string(),
  ended: z.boolean(),
  linkOrder: z.number().int(),
  number: z.string().nullable(),
})
export type MusicBrainzSeriesPassStoredRelationship = z.infer<
  typeof StoredRelationshipSchema
>

const StoredMemberSchema = z.object({
  seriesId: z.string(),
  relationId: z.number().int(),
  ordinal: z.number().int(),
  entityType: z.string(),
  entityId: z.string(),
  title: z.string(),
  artistCredit: z.string().nullable(),
  number: z.string().nullable(),
  linkOrder: z.number().int(),
  ended: z.boolean(),
  localTrackId: z.string().nullable(),
  localArtistId: z.string().nullable(),
  albumId: z.string().nullable(),
  memberSeriesId: z.string().nullable(),
})
export type MusicBrainzSeriesPassStoredMember = z.infer<
  typeof StoredMemberSchema
>

const storedMemberColumns = sql`m.series_id as "seriesId", m.relation_id as "relationId",
  m.ordinal, m.entity_type as "entityType", m.entity_id as "entityId", m.title,
  m.artist_credit as "artistCredit", m.number, m.link_order as "linkOrder", m.ended,
  m.local_track_id as "localTrackId", m.local_artist_id as "localArtistId",
  to_jsonb(m)->>'album_id' as "albumId",
  to_jsonb(m)->>'member_series_id' as "memberSeriesId"`

const CollectionRowsSchema = z.array(
  z.object({
    id: z.string(),
    seriesId: z.string(),
    mediaItemId: z.string().nullable(),
    position: z.number().int().nullable(),
    runId: z.string().nullable(),
  }),
)

export type MusicBrainzSeriesPassCollection = {
  id: string
  items: { mediaItemId: string; position: number; runId: string | null }[]
}

const VetoRowsSchema = z.array(
  z.object({
    seriesId: z.string(),
    relationId: z.number().int(),
    groupId: z.string(),
    albumId: z.string(),
  }),
)
export type MusicBrainzSeriesPassVeto = z.infer<typeof VetoRowsSchema>[number]

const CandidateRowsSchema = z.array(
  MusicBrainzSeriesPassCandidateSchema.extend({ mbid: z.string() }),
)

/** Relations of one `mbid` column: the MBIDs to look up for each basis. */
export type MusicBrainzSeriesPassMbidSets = Record<
  'releaseGroup' | 'release' | 'recording' | 'artist',
  SQL
>

const albumItem = sql`m.media_type = 'album' and m.metadata->>'legacyHidden' is distinct from 'true'`
const unmarked = sql`not coalesce(r.metadata ? ${musicBrainzLocalMarker}, false)`

/**
 * The SQL that says "item `id` is identified with MBID `mbid`", one row per
 * (basis, mbid, id): albums by release group and by release, tracks by
 * recording, and artists, from the ID pass's evidence and from accepted
 * MusicBrainz references the pass did not write. Columns: basis, mbid, id,
 * "inLibrary", "byId".
 */
export function musicBrainzSeriesIdentifiedSql(
  mbids: MusicBrainzSeriesPassMbidSets,
) {
  return sql`select basis, mbid, id, bool_or("inLibrary") as "inLibrary", bool_or("byId") as "byId"
    from (
      select 'release-group' as basis, i.value as mbid, i.media_item_id as id,
        m.in_library as "inLibrary", i.basis = 'id' as "byId"
      from (${mbids.releaseGroup}) q
      join musicbrainz_local_identity i
        on i.service = 'musicbrainz' and i.kind = 'release-group' and i.value = q.mbid
      join media_item m on m.id = i.media_item_id
      where i.item_kind = 'album' and i.entity_mbid = i.value and ${albumItem}
      union all
      select 'release-group', lower(btrim(r.external_id)), r.media_item_id, m.in_library, true
      from (${mbids.releaseGroup}) q
      join provider_reference r
        on r.reference_type = 'release-group' and lower(btrim(r.external_id)) = q.mbid
      join media_item m on m.id = r.media_item_id
      where r.provider = 'musicbrainz' and ${accepted(sql`r.metadata`)} and ${unmarked} and ${albumItem}
      union all
      select 'release', lower(btrim(r.external_id)), r.media_item_id, m.in_library, true
      from (${mbids.release}) q
      join provider_reference r
        on r.reference_type = 'release' and lower(btrim(r.external_id)) = q.mbid
      join media_item m on m.id = r.media_item_id
      where r.provider = 'musicbrainz' and ${accepted(sql`r.metadata`)} and ${unmarked} and ${albumItem}
      union all
      select 'recording', i.value, i.media_item_id, m.in_library, i.basis = 'id'
      from (${mbids.recording}) q
      join musicbrainz_local_identity i
        on i.service = 'musicbrainz' and i.kind = 'recording' and i.value = q.mbid
      join library_track t on t.media_item_id = i.media_item_id
      join media_item m on m.id = t.media_item_id
      where i.item_kind = 'track' and i.entity_mbid = i.value
      union all
      select 'recording', lower(btrim(r.external_id)), r.media_item_id, m.in_library, true
      from (${mbids.recording}) q
      join provider_reference r
        on r.reference_type = 'recording' and lower(btrim(r.external_id)) = q.mbid
      join library_track t on t.media_item_id = r.media_item_id
      join media_item m on m.id = t.media_item_id
      where r.provider = 'musicbrainz' and ${accepted(sql`r.metadata`)} and ${unmarked}
      union all
      select 'artist', i.value, i.artist_id, true, i.basis = 'id'
      from (${mbids.artist}) q
      join musicbrainz_local_identity i
        on i.service = 'musicbrainz' and i.kind = 'artist' and i.value = q.mbid
      join artist a on a.id = i.artist_id
      where i.item_kind = 'artist' and i.entity_mbid = i.value and a.merged_into_id is null
      union all
      select 'artist', lower(btrim(a.catalog_external_id)), a.id, true, true
      from (${mbids.artist}) q
      join artist a on lower(btrim(a.catalog_external_id)) = q.mbid
      where a.catalog_provider = 'musicbrainz' and a.merged_into_id is null
    ) identified
    group by basis, mbid, id`
}

/**
 * Whether item `id` is identified with any MBID of the kind a link of
 * `target` uses, by the rules of `musicBrainzSeriesIdentifiedSql`: an album
 * with a release group or release, a track with a recording, an artist with
 * an artist.
 */
export function musicBrainzSeriesHoldsIdentitySql(
  target: 'album' | 'track' | 'artist',
  id: SQL,
) {
  const evidence = (itemKind: string, kinds: SQL, item: SQL) =>
    sql`exists (select from musicbrainz_local_identity i
      where ${item} = ${id} and i.service = 'musicbrainz' and i.kind in ${kinds}
        and i.item_kind = ${itemKind} and i.entity_mbid = i.value)`
  const reference = (types: SQL) =>
    sql`exists (select from provider_reference r
      where r.media_item_id = ${id} and r.provider = 'musicbrainz'
        and r.reference_type in ${types} and ${accepted(sql`r.metadata`)} and ${unmarked})`
  if (target === 'album')
    return sql`(exists (select from media_item item where item.id = ${id}
        and item.media_type = 'album' and item.metadata->>'legacyHidden' is distinct from 'true')
      and (${evidence('album', sql`('release-group')`, sql`i.media_item_id`)}
        or ${reference(sql`('release-group', 'release')`)}))`
  if (target === 'track')
    return sql`(${evidence('track', sql`('recording')`, sql`i.media_item_id`)}
      or ${reference(sql`('recording')`)})`
  return sql`exists (select from artist a where a.id = ${id} and a.merged_into_id is null
    and (${evidence('artist', sql`('artist')`, sql`i.artist_id`)}
      or (a.catalog_provider = 'musicbrainz' and a.catalog_external_id is not null)))`
}

/** A relation of one `mbid` column, for `musicBrainzSeriesIdentifiedSql`. */
export const mbidList = (values: Iterable<string>) =>
  sql`select unnest(${sql.param([...new Set(values)])}::text[]) as mbid`

export const candidateKey = (basis: string, mbid: string) =>
  `${basis}\u001f${mbid}`

export type MusicBrainzSeriesPassLibrary = {
  /** Stored series the source returned, and stored series in the window's range. */
  series: Map<string, MusicBrainzSeriesPassStoredSeries>
  /** Stored series in the window's range that the local database no longer has. */
  goneIds: string[]
  relationships: MusicBrainzSeriesPassStoredRelationship[]
  members: MusicBrainzSeriesPassStoredMember[]
  /** Members of other series whose link points at a gone series. */
  linkedToGone: MusicBrainzSeriesPassStoredMember[]
  /** The album collection of each album series of the window that has one. */
  collections: Map<string, MusicBrainzSeriesPassCollection>
  vetoes: MusicBrainzSeriesPassVeto[]
  /** Items identified with an MBID, by `candidateKey(basis, mbid)`. */
  candidates: Map<string, MusicBrainzSeriesPassCandidate[]>
}

/** The candidates' MBIDs: each member's own, and a release member's release group. */
function memberMbids(members: readonly MusicBrainzSeriesPassMember[]) {
  const sets = {
    releaseGroup: new Set<string>(),
    release: new Set<string>(),
    recording: new Set<string>(),
    artist: new Set<string>(),
  }
  for (const member of members) {
    if (member.entityType === 'release_group')
      sets.releaseGroup.add(member.entityId)
    if (member.entityType === 'release') {
      sets.release.add(member.entityId)
      if (member.releaseGroupId) sets.releaseGroup.add(member.releaseGroupId)
    }
    if (member.entityType === 'recording') sets.recording.add(member.entityId)
    if (member.entityType === 'artist') sets.artist.add(member.entityId)
  }
  return sets
}

/**
 * What the app database holds for one window: the stored series, series
 * relationships and members the window owns, the album collections of its
 * album series, vetoes and every item identified with a member's MBID.
 * Series IDs are compared with `collate "C"`, the local database's uuid order.
 */
export async function readMusicBrainzSeriesPassLibrary(
  database: Reader,
  window: { after: string | null },
  source: MusicBrainzSeriesPassSource,
): Promise<MusicBrainzSeriesPassLibrary> {
  // The last window's range is open: every later stored series is gone.
  const last = source.next === null ? null : (source.windowIds.at(-1) ?? null)
  const inRange = (column: SQL) =>
    sql`(${window.after === null ? sql`true` : sql`${column} collate "C" > ${window.after}`}
      and ${last === null ? sql`true` : sql`${column} collate "C" <= ${last}`})`
  const windowIds = sql.param(source.windowIds)
  const series = z.array(StoredSeriesSchema).parse(
    (
      await database.execute(sql`
        select s.id, s.name, s.type, s.type_id as "typeId", s.entity_type as "entityType",
          s.ordering, s.disambiguation, s.aliases
        from musicbrainz_series s
        where s.id = any(${sql.param(source.series.map((row) => row.id))}::text[])
          or ${inRange(sql`s.id`)}`)
    ).rows,
  )
  const windowSet = new Set(source.windowIds)
  const after = window.after
  const goneIds = series
    .filter(
      (row) =>
        !windowSet.has(row.id) &&
        (after === null || row.id > after) &&
        (last === null || row.id <= last),
    )
    .map((row) => row.id)
    .sort()
  const gone = sql.param(goneIds)
  const owners = sql.param([...source.windowIds, ...goneIds])
  const albumSeries = source.series
    .filter(
      (row) =>
        windowSet.has(row.id) &&
        musicBrainzAlbumSeriesMemberTypes.includes(row.entityType),
    )
    .map((row) => row.id)
  const mbids = memberMbids(source.members)
  // One statement at a time: the dry run reads through a single transaction.
  const relationships = await database.execute(sql`
        select r.id, r.source, r.target, r.type, r.type_id as "typeId", r.forward,
          r.reverse, r.ended, r.link_order as "linkOrder", r.number
        from musicbrainz_series_relationship r
        where ${inRange(sql`r.source`)} or r.source = any(${windowIds}::text[])
          or r.id = any(${sql.param(source.relationships.map((row) => row.id))}::integer[])
          or r.source = any(${gone}::text[]) or r.target = any(${gone}::text[])
        order by r.id`)
  const members = await database.execute(sql`
        select ${storedMemberColumns} from typed_series_member m
        where m.series_id = any(${owners}::text[])
        order by m.series_id, m.ordinal`)
  const collections = await database.execute(sql`
        select p.id, p.catalog_external_id as "seriesId", i.media_item_id as "mediaItemId",
          i.position, to_jsonb(i)->>'musicbrainz_series_run_id' as "runId"
        from playlist p
        left join playlist_item i on i.playlist_id = p.id
        where p.kind = 'collection' and p.catalog_provider = 'musicbrainz'
          and p.catalog_external_id = any(${sql.param(albumSeries)}::text[])
        order by p.id, i.media_item_id`)
  const vetoes = await database.execute(sql`
        select v.series_id as "seriesId", v.relation_id as "relationId",
          v.group_id as "groupId", v.album_id as "albumId"
        from musicbrainz_series_match_veto v
        where v.series_id = any(${windowIds}::text[])`)
  const candidates = await database.execute(
    musicBrainzSeriesIdentifiedSql({
      releaseGroup: mbidList(mbids.releaseGroup),
      release: mbidList(mbids.release),
      recording: mbidList(mbids.recording),
      artist: mbidList(mbids.artist),
    }),
  )
  // Rows of other series that link to a gone series. Read only when a series
  // has gone, since the column has no index before migration 0100.
  const linkedToGone = goneIds.length
    ? (
        await database.execute(sql`
          select ${storedMemberColumns} from typed_series_member m
          where to_jsonb(m)->>'member_series_id' = any(${gone}::text[])
            and not m.series_id = any(${gone}::text[])
          order by m.series_id, m.relation_id`)
      ).rows
    : []
  const collectionMap = new Map<string, MusicBrainzSeriesPassCollection>()
  for (const row of CollectionRowsSchema.parse(collections.rows)) {
    const collection = collectionMap.get(row.seriesId) ?? {
      id: row.id,
      items: [],
    }
    collectionMap.set(row.seriesId, collection)
    if (row.mediaItemId !== null && collection.id === row.id)
      collection.items.push({
        mediaItemId: row.mediaItemId,
        position: row.position ?? 0,
        runId: row.runId,
      })
  }
  const candidateMap = new Map<string, MusicBrainzSeriesPassCandidate[]>()
  for (const row of CandidateRowsSchema.parse(candidates.rows)) {
    const key = candidateKey(row.basis, row.mbid)
    const list = candidateMap.get(key) ?? []
    candidateMap.set(key, list)
    list.push({
      id: row.id,
      basis: row.basis,
      inLibrary: row.inLibrary,
      byId: row.byId,
    })
  }
  return {
    series: new Map(series.map((row) => [row.id, row])),
    goneIds,
    relationships: z.array(StoredRelationshipSchema).parse(relationships.rows),
    members: z.array(StoredMemberSchema).parse(members.rows),
    linkedToGone: z.array(StoredMemberSchema).parse(linkedToGone),
    collections: collectionMap,
    vetoes: VetoRowsSchema.parse(vetoes.rows),
    candidates: candidateMap,
  }
}
