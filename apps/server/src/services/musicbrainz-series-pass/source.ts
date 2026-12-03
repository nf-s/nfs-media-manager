import { z } from 'zod'
import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import {
  MusicBrainzSeriesPassMemberSchema,
  MusicBrainzSeriesPassRelationshipSchema,
  MusicBrainzSeriesPassSeriesSchema,
  type MusicBrainzSeriesPassMember,
  type MusicBrainzSeriesPassRelationship,
  type MusicBrainzSeriesPassSeries,
} from '@repo/schemas/musicbrainz-series-pass'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { seriesNumberAttribute } from '@/services/musicbrainz-local/derived-tables'

/**
 * Which series a read covers: the series of one window (`$1`, an array of
 * series MBIDs), or every series, for `verify`.
 */
type Scope = 'window' | 'all'

const windowSeries =
  'select id from musicbrainz.series where gid = any($1::uuid[])'

const numberOf = (link: string) => `(select v.text_value
    from musicbrainz.link_attribute_text_value v
    join musicbrainz.link_attribute_type t on t.id = v.attribute_type
    where v.link = ${link} and t.gid = '${seriesNumberAttribute}'
    order by v.text_value limit 1)`

function seriesSql(scope: Scope) {
  // A window reads its own series and every series a series relationship
  // joins to one of them, so both ends of its relationships and its series
  // members exist when it writes them.
  const from =
    scope === 'all'
      ? 'musicbrainz.series s'
      : `(with w as (${windowSeries})
          select id from w
          union select r.entity1 from musicbrainz.l_series_series r join w on w.id = r.entity0
          union select r.entity0 from musicbrainz.l_series_series r join w on w.id = r.entity1) ids
        join musicbrainz.series s on s.id = ids.id`
  return `select s.gid::text as id, s.name::text as name, t.name::text as type,
      t.gid::text as "typeId", t.entity_type::text as "entityType",
      o.name::text as ordering, s.comment::text as disambiguation,
      array(select distinct a.name::text collate "C" from musicbrainz.series_alias a
        where a.series = s.id order by 1) as aliases
    from ${from}
    join musicbrainz.series_type t on t.id = s.type
    join musicbrainz.series_ordering_type o on o.id = s.ordering_type
    order by s.gid`
}

function relationshipsSql(scope: Scope) {
  return `select r.id, s0.gid::text as source, s1.gid::text as target,
      lt.name::text as type, lt.gid::text as "typeId",
      lt.link_phrase::text as forward, lt.reverse_link_phrase::text as reverse,
      l.ended, r.link_order as "linkOrder", ${numberOf('r.link')} as number
    from musicbrainz.l_series_series r
    join musicbrainz.series s0 on s0.id = r.entity0
    join musicbrainz.series s1 on s1.id = r.entity1
    join musicbrainz.link l on l.id = r.link
    join musicbrainz.link_type lt on lt.id = l.link_type
    ${scope === 'all' ? '' : `where r.entity0 in (${windowSeries})`}
    order by r.id`
}

const memberName = (table: string) =>
  `(select e.name::text from musicbrainz.${table} e where e.id = m.member_id)`

const memberCredit = (table: string) => `(select c.name::text
    from musicbrainz.${table} e join musicbrainz.artist_credit c on c.id = e.artist_credit
    where e.id = m.member_id)`

function membersSql(scope: Scope) {
  return `select m.series_gid::text as "seriesId", m.relationship_id as "relationId",
      m.position as ordinal, replace(m.member_type, '-', '_') as "entityType",
      m.member_gid::text as "entityId",
      case m.member_type
        when 'artist' then ${memberName('artist')}
        when 'event' then ${memberName('event')}
        when 'recording' then ${memberName('recording')}
        when 'release' then ${memberName('release')}
        when 'release-group' then ${memberName('release_group')}
        when 'series' then ${memberName('series')}
        when 'work' then ${memberName('work')}
      end as title,
      case m.member_type
        when 'recording' then ${memberCredit('recording')}
        when 'release' then ${memberCredit('release')}
        when 'release-group' then ${memberCredit('release_group')}
      end as "artistCredit",
      m.number, m.link_order as "linkOrder", m.ended,
      case m.member_type
        when 'release-group' then m.member_gid::text
        when 'release' then (select g.gid::text from musicbrainz.release e
          join musicbrainz.release_group g on g.id = e.release_group where e.id = m.member_id)
      end as "releaseGroupId"
    from media_manager.series_member m
    ${scope === 'all' ? '' : `where m.series_id in (${windowSeries})`}
    order by m.series_gid, m.position`
}

/** The three source reads, as `verify` streams them over every series. */
export const musicBrainzSeriesPassSourceSql = {
  series: seriesSql('all'),
  relationships: relationshipsSql('all'),
  members: membersSql('all'),
}

const WindowIdsSchema = z.array(z.object({ id: MusicBrainzIdSchema }))

export type MusicBrainzSeriesPassSource = {
  /** Series MBIDs of the window, in MBID order. */
  windowIds: string[]
  /** The last window MBID when more series follow; null on the last window. */
  next: string | null
  /** The window's series and every series related to one of them. */
  series: MusicBrainzSeriesPassSeries[]
  /** Relationships whose source series is in the window. */
  relationships: MusicBrainzSeriesPassRelationship[]
  /** Members of the window's series. */
  members: MusicBrainzSeriesPassMember[]
}

/**
 * Reads one window of series from the local MusicBrainz database: `limit`
 * series after `after` in MBID order, their related series, relationships and
 * members. Reads one more ID to learn whether another window follows.
 */
export async function readMusicBrainzSeriesPassSource(
  database: MusicBrainzLocalDatabase,
  window: { after: string | null; limit: number },
): Promise<MusicBrainzSeriesPassSource> {
  const ids = WindowIdsSchema.parse(
    (
      await database.query(
        `select gid::text as id from musicbrainz.series
          where ($1::uuid is null or gid > $1::uuid) order by gid limit $2`,
        [window.after, window.limit + 1],
      )
    ).rows,
  ).map((row) => row.id)
  const windowIds = ids.slice(0, window.limit)
  const next = ids.length > window.limit ? (windowIds.at(-1) ?? null) : null
  if (!windowIds.length)
    return { windowIds, next, series: [], relationships: [], members: [] }
  // One statement at a time: the session is a single connection.
  const series = await database.query(seriesSql('window'), [windowIds])
  const relationships = await database.query(relationshipsSql('window'), [
    windowIds,
  ])
  const members = await database.query(membersSql('window'), [windowIds])
  return {
    windowIds,
    next,
    series: z.array(MusicBrainzSeriesPassSeriesSchema).parse(series.rows),
    relationships: z
      .array(MusicBrainzSeriesPassRelationshipSchema)
      .parse(relationships.rows),
    members: z.array(MusicBrainzSeriesPassMemberSchema).parse(members.rows),
  }
}
