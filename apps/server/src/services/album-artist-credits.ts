import { sql, type SQL } from 'drizzle-orm'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import { mediaItem } from '@/schemas/db'

export const coreSeriesArtistCreditEvidence = sql`${mediaItem.metadata}->${coreSeriesCreditsMetadataKey}::text`
export const hasCoreSeriesArtistCreditEvidence = sql`${mediaItem.metadata} ? ${coreSeriesCreditsMetadataKey}::text`
const coreCredits = sql`${coreSeriesArtistCreditEvidence}->'credits'`

/** Labels from Core fill vacant billing positions. They do not create artist identities. */
export function unlinkedAlbumArtistRows() {
  // Keep the guarded cast separate from the occupied-slot check so PostgreSQL
  // can plan the latter as an anti join.
  const order = sql`case when jsonb_typeof(credit.value->'billingOrder') = 'number'
    then (credit.value->>'billingOrder')::numeric end`
  return sql`select credit.value->>'name' as name, ${order} as billing_order
    from jsonb_array_elements(case when jsonb_typeof(${coreCredits}) = 'array'
      then ${coreCredits} else '[]'::jsonb end) credit(value)
    where jsonb_typeof(credit.value->'name') = 'string' and btrim(credit.value->>'name') <> ''
      and credit.value->>'musicbrainzId' ~* ${musicBrainzIdPattern.source}
      and ${order} >= 0 and ${order} = trunc(${order})
      and not exists (
        select 1 from media_credit c where c.media_item_id = ${mediaItem.id}
          and c.role = 'artist' and c.billing_order = ${order}
      )`
}

export function albumArtistRows(): SQL {
  return sql`select a.name, c.billing_order from media_credit c
    join artist a on a.id = c.artist_id
    where c.media_item_id = ${mediaItem.id} and c.role = 'artist'
    union all ${unlinkedAlbumArtistRows()}`
}

export function firstAlbumArtist() {
  return sql`(select name from (${albumArtistRows()}) album_credit
    order by billing_order, name limit 1)`
}

/** Resolves the first credited artist of each candidate before ordering a page. */
export function firstAlbumArtistRows(candidates: SQL) {
  return sql`with linked as materialized (
    select distinct on (c.media_item_id) c.media_item_id, a.name, c.billing_order
    from ${candidates} candidate
    join media_credit c on c.media_item_id = candidate.id and c.role = 'artist'
    join artist a on a.id = c.artist_id
    order by c.media_item_id, c.billing_order, a.name
  ), retained_candidates as materialized (
    select candidate.id from ${candidates} candidate
    left join linked on linked.media_item_id = candidate.id
    where linked.billing_order is null or linked.billing_order > 0
  )
  select distinct on (credits.media_item_id) credits.media_item_id, lower(credits.name) as name
  from (
    select media_item_id, name, billing_order from linked
    union all
    select ${mediaItem.id}, core.name, core.billing_order
    from retained_candidates
    join ${mediaItem} on ${mediaItem.id} = retained_candidates.id
    cross join lateral (${unlinkedAlbumArtistRows()}) core
    where ${hasCoreSeriesArtistCreditEvidence}
  ) credits
  order by credits.media_item_id, credits.billing_order, credits.name`
}
