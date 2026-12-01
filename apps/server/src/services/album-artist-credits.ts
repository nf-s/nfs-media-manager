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
