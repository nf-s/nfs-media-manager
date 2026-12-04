import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { TrackListItem } from '@repo/schemas/tracks'
import {
  SpotifyCodeMatchSchema,
  SpotifyCodeLookupSourceSchema,
  type TidalSimilarKind,
} from '@repo/schemas/tidal'
import { validIsrcSql } from '@/lib/isrc'
import { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'

export function storedSpotifyCodeMatch(
  lookup: { spotifyId: string | null; result: unknown } | null | undefined,
) {
  if (!lookup?.spotifyId) return null
  const match = SpotifyCodeMatchSchema.safeParse(lookup.result)
  return match.success && match.data.spotifyId === lookup.spotifyId
    ? match.data
    : null
}

export function coreSpotifyEvidence(
  kind: TidalSimilarKind,
  id: SQL,
  tidalId: SQL,
) {
  return sql`exists (select 1 from musicbrainz_core_match c
    where c.media_item_id=${id} and c.status <> 'dismissed'
      and c.evidence @> jsonb_build_object('identities', jsonb_build_array(
        jsonb_build_object('provider', 'spotify', 'referenceType', ${kind}::text),
        jsonb_build_object('provider', 'tidal', 'referenceType', ${kind}::text, 'externalId', ${tidalId})
      )))`
}

const PlaybackLookupRow = z.object({
  id: z.string(),
  code: z.string(),
  spotifyId: z.string(),
  result: z.unknown(),
  // ISRC rows are answered by a lookup; only a Last.fm path has a choice.
  source: SpotifyCodeLookupSourceSchema.exclude(['manual']),
  jobId: z.string().nullable(),
  responseId: z.string().nullable(),
})

/** Resolve a page's shadow tracks together. A later Similar read can correct
 * the recording code on the original catalog reference. */
export async function shadowTrackPlaybackMatches(
  ids: string[],
  reader: Pick<typeof db, 'execute'> = db,
) {
  const matches = new Map<
    string,
    Pick<TrackListItem, 'playbackSpotifyTrackId' | 'playbackMatch'>
  >()
  if (!ids.length) return matches
  const targetIds = sql`any(${sql.param(ids)}::text[])`
  const read = await reader.execute(sql`
    with origins as (
      select distinct media_item_id, subject_id from catalog_observation
      where media_item_id = ${targetIds} and provider = 'tidal' and operation = 'similar' and subject_kind = 'track'
    ), saved_codes as (
      select o.media_item_id, item->>'tidalId' as tidal_id, item->>'code' as code,
        dense_rank() over (partition by o.media_item_id, item->>'tidalId' order by s.read_at desc) as recency
      from origins o join tidal_similar s on s.media_item_id = o.subject_id
        and s.provider = 'tidal' and s.kind = 'track'
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(s.items) = 'array' then s.items else '[]'::jsonb end) item
    ), editions as (
      select r.media_item_id, r.external_id, r.metadata,
        case when s.tidal_id is not null then ${validIsrcSql(sql`s.code`)}
          else coalesce(${validIsrcSql(sql`coalesce(r.metadata->>'code', r.metadata->>'isrc')`)}, (
            select min(p.external_id) from provider_reference p
            where p.media_item_id = r.media_item_id and p.provider = 'tidal' and p.reference_type = 'isrc'
              and p.metadata->>'verified' is distinct from 'false' and p.metadata->>'rejected' is distinct from 'true'
              and p.metadata->>'superseded' is distinct from 'true' having count(distinct p.external_id) = 1
          )) end as code
      from provider_reference r left join saved_codes s
        on s.media_item_id = r.media_item_id and s.tidal_id = r.external_id and s.recency = 1
      where r.media_item_id = ${targetIds} and r.provider = 'tidal' and r.reference_type = 'track'
        and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'superseded' is distinct from 'true'
    ), native as (
      select media_item_id, array_agg(distinct external_id) as tidal_ids, min(code) as code
      from editions group by media_item_id having count(distinct code) = 1
        and bool_and(metadata->>'inferredByCore' is distinct from 'true'
          and metadata->>'coreIdentityConflict' is distinct from 'true')
    )
    select native.media_item_id as id, l.code, l.spotify_id as "spotifyId", l.result,
      l.source, l.scrape_job_id as "jobId", l.response_id as "responseId"
    from native
    join spotify_code_lookup l on l.code_type = 'isrc' and l.code = native.code
    where l.spotify_id is not null
      and not exists (select from unnest(native.tidal_ids) t(tidal_id)
        where ${coreSpotifyEvidence('track', sql`native.media_item_id`, sql`t.tidal_id`)})
      and not exists (
        select from provider_reference p join media_item owner on owner.id = p.media_item_id
        where owner.media_type = 'track' and owner.in_library
          and owner.metadata->>'legacyHidden' is distinct from 'true'
          and ((p.provider = 'tidal' and p.reference_type = 'track' and p.external_id = any(native.tidal_ids))
            or (p.reference_type = 'isrc' and p.external_id = native.code))
          and p.metadata->>'verified' is distinct from 'false'
          and p.metadata->>'rejected' is distinct from 'true'
          and p.metadata->>'superseded' is distinct from 'true'
        group by p.reference_type, p.external_id having count(distinct owner.id) > 1)
      and not exists (
        select from provider_reference p where p.media_item_id = native.media_item_id
          and ((p.provider = 'spotify' and p.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[])
              and p.external_id = l.spotify_id)
            or (p.provider = 'tidal' and p.reference_type = 'isrc' and p.external_id = native.code))
          and (p.metadata->>'verified' = 'false' or p.metadata->>'rejected' = 'true'
            or p.metadata->>'superseded' = 'true'))
  `)
  for (const row of PlaybackLookupRow.array().parse(read.rows)) {
    const match = storedSpotifyCodeMatch(row)
    if (match)
      matches.set(row.id, {
        playbackSpotifyTrackId: match.spotifyId,
        playbackMatch: {
          isrc: row.code,
          source: row.source,
          ...(row.jobId && { jobId: row.jobId }),
          ...(row.responseId && { responseId: row.responseId }),
        },
      })
  }
  return matches
}
