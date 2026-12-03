import { z } from 'zod'
import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import {
  MusicBrainzSeriesShadowGroupSchema,
  type MusicBrainzSeriesShadowGroup,
} from '@repo/schemas/musicbrainz-series-shadows'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { partialDateSql } from '@/services/musicbrainz-local/resolver-sql'

/** Release groups that are album series members: their own memberships and their releases'. */
const memberGroups = `select m.member_gid as gid from media_manager.series_member m
    where m.member_type = 'release-group'
  union
  select g.gid from media_manager.series_member m
    join musicbrainz.release r on r.id = m.member_id
    join musicbrainz.release_group g on g.id = r.release_group
    where m.member_type = 'release'`

const windowSql = `select ids.gid::text as id from (${memberGroups}) ids
  where ($1::uuid is null or ids.gid > $1::uuid)
  order by ids.gid limit $2`

const member = `json_build_object('seriesId', m.series_gid, 'relationId', m.relationship_id,
  'entityType', replace(m.member_type, '-', '_'), 'entityId', m.member_gid)`

/** A release's earliest dated release event, as a partial date. */
const releaseDate = `(select min(${partialDateSql('event.date')}) from (
    select date_year, date_month, date_day from musicbrainz.release_country
      where release = r.id
    union all
    select date_year, date_month, date_day from musicbrainz.release_unknown_country
      where release = r.id) event)`

const groupsSql = `select g.gid::text as id, g.name::text as title,
    coalesce((
      select json_agg(json_build_object('mbid', a.gid, 'creditedAs', c.name,
        'joinPhrase', c.join_phrase) order by c.position)
      from musicbrainz.artist_credit_name c
      join musicbrainz.artist a on a.id = c.artist
      where c.artist_credit = g.artist_credit), '[]'::json) as artists,
    (select ${partialDateSql('meta.first_release_date')}
      from musicbrainz.release_group_meta meta
      where meta.id = g.id) as "firstReleaseDate",
    (select r.gid::text from musicbrainz.release r
      join musicbrainz.release_meta art on art.id = r.id
      where r.release_group = g.id and art.cover_art_presence = 'present'
      order by ${releaseDate} nulls last, r.id limit 1) as "coverArtReleaseId",
    (select json_agg(x.member order by x.series_gid, x.relationship_id) from (
      select m.series_gid, m.relationship_id, ${member} as member
      from media_manager.series_member m
      where m.member_type = 'release-group' and m.member_id = g.id
      union all
      select m.series_gid, m.relationship_id, ${member}
      from musicbrainz.release r
      join media_manager.series_member m
        on m.member_type = 'release' and m.member_id = r.id
      where r.release_group = g.id) x) as members
  from musicbrainz.release_group g
  where g.gid = any($1::uuid[])
  order by g.gid`

const WindowIdsSchema = z.array(z.object({ id: MusicBrainzIdSchema }))

export type MusicBrainzSeriesShadowsSource = {
  /** The window's release groups, in MBID order. */
  groups: MusicBrainzSeriesShadowGroup[]
  /** The last MBID when more release groups follow; null on the last window. */
  next: string | null
}

/**
 * Reads one window from the local MusicBrainz database: `limit` release groups
 * after `after`, in MBID order, among those that are members of an album or
 * edition series, each with its title, credited artists, first release date
 * and memberships. Reads one more ID to learn whether another window follows.
 */
export async function readMusicBrainzSeriesShadowsSource(
  database: MusicBrainzLocalDatabase,
  window: { after: string | null; limit: number },
): Promise<MusicBrainzSeriesShadowsSource> {
  const ids = WindowIdsSchema.parse(
    (await database.query(windowSql, [window.after, window.limit + 1])).rows,
  ).map((row) => row.id)
  const windowIds = ids.slice(0, window.limit)
  const next = ids.length > window.limit ? (windowIds.at(-1) ?? null) : null
  if (!windowIds.length) return { groups: [], next }
  const groups = await database.query(groupsSql, [windowIds])
  return {
    groups: z.array(MusicBrainzSeriesShadowGroupSchema).parse(groups.rows),
    next,
  }
}
