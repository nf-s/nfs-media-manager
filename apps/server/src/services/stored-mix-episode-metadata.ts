import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'

type Reader = Pick<typeof db, 'execute'>
const names = z.object({
  tags: z.array(z.string()),
  artists: z.array(z.string()),
})
const episodeFields = names.extend({
  showTags: z.array(z.string()),
  showArtists: z.array(z.string()),
})

export async function storedLotRadioEpisodeFields(
  reader: Reader,
  ids: string[],
) {
  if (!ids.length) return new Map<string, z.infer<typeof episodeFields>>()
  // A missing collection can follow a published list. An explicitly empty
  // collection supersedes an older list, so resolve each field on its own.
  const query = sql`with index_evidence as (
      select o.target_id, o.observed_at, o.id, o.details->'lotRadioEpisodeFields' as metadata
      from catalog_observation o where o.target_kind = 'subscription-item'
        and o.provider = 'lotradio' and o.target_id = any(${sql.param(ids)}::text[])
        and o.details ? 'lotRadioEpisodeFields'
    ), latest_index as (
      select distinct on (target_id) target_id, metadata from index_evidence
      order by target_id, observed_at desc, id desc
    ), latest_tags as (
      select distinct on (target_id) target_id, metadata->'tags' as tags from index_evidence
      where not (metadata ? 'tagsOmitted') order by target_id, observed_at desc, id desc
    ), latest_artists as (
      select distinct on (target_id) target_id, metadata->'artists' as artists from index_evidence
      where not (metadata ? 'artistsOmitted') order by target_id, observed_at desc, id desc
    )
    select target_id as id, latest_index.metadata || jsonb_build_object(
      'tags', coalesce(latest_tags.tags, '[]'::jsonb),
      'artists', coalesce(latest_artists.artists, '[]'::jsonb)
    ) as metadata from latest_index
    left join latest_tags using (target_id) left join latest_artists using (target_id)`
  const fields = z.array(z.object({ id: z.string(), metadata: episodeFields }))
  return new Map(
    fields
      .parse((await reader.execute(query)).rows)
      .map((row) => [row.id, row.metadata]),
  )
}

export async function storedLotRadioDetailFields(
  reader: Reader,
  ids: string[],
) {
  if (!ids.length) return new Map<string, z.infer<typeof names>>()
  // An index prose update supplies genres only. Keep the most recent
  // actually supplied value for each field, including explicit empty arrays.
  const query = sql`with evidence as (
    select o.target_id, o.observed_at, o.id, o.details->'lotRadioDetailFields' as fields
    from catalog_observation o where o.target_kind = 'subscription-item'
      and o.provider = 'lotradio' and o.target_id = any(${sql.param(ids)}::text[])
      and o.details ? 'lotRadioDetailFields'
    ), latest as (
      select distinct on (target_id, field.key) target_id, field.key, field.value
      from evidence cross join lateral jsonb_each(fields) field
      where field.key in ('artists','tags')
      order by target_id, field.key, observed_at desc, id desc
    )
    select target_id as id, '{"artists":[],"tags":[]}'::jsonb || jsonb_object_agg(key, value) as metadata
    from latest group by target_id`
  const fields = z.array(z.object({ id: z.string(), metadata: names }))
  return new Map(
    fields
      .parse((await reader.execute(query)).rows)
      .map((row) => [row.id, row.metadata]),
  )
}

const rows = z.array(
  z.object({
    id: z.string(),
    metadata: z.object({
      description: z.string(),
      tags: z.array(z.string()),
      artists: z.array(z.string()),
    }),
  }),
)

export async function storedMixEpisodeMetadata(
  reader: Pick<typeof db, 'execute'>,
  ids: string[],
) {
  if (!ids.length)
    return new Map<string, z.infer<typeof rows>[number]['metadata']>()
  // Resolve each native item through the observation index, including the older
  // detail reads whose metadata arrived separately from the station listing.
  const query = sql`select distinct on (o.target_id) o.target_id as id,
      o.details->'episodeMetadata' as metadata
    from catalog_observation o where o.target_kind = 'subscription-item'
      and o.target_id = any(${sql.param(ids)}::text[]) and o.details->'episodeMetadata'->>'description' <> ''
    order by o.target_id, o.observed_at desc, o.id desc`
  return new Map(
    rows
      .parse((await reader.execute(query)).rows)
      .map((row) => [row.id, row.metadata]),
  )
}
