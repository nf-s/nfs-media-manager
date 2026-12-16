import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { MixIdSchema, MixStationSchema } from '@repo/schemas/subscriptions'
import { db } from '@/lib/db'
import { visiblePlaylists } from './playlist-members'

const RecentSourceSchema = z
  .object({
    kind: z.enum([
      'album',
      'playlist',
      'library-playlist',
      'artist',
      'mix',
      'similar',
      'explore',
    ]),
    itemId: z
      .string()
      .min(1)
      .max(500)
      .refine((id) => !id.includes('\0')),
  })
  .refine(
    ({ kind, itemId }) =>
      kind !== 'mix' || MixIdSchema.safeParse(itemId).success,
    { path: ['itemId'], message: 'Invalid mix ID' },
  )

export const RecentSourceListSchema = z.array(RecentSourceSchema).max(8)

export async function resolveRecentSources(
  sources: z.infer<typeof RecentSourceListSchema>,
) {
  if (!sources.length) return { sources: [] }

  const requested = sql.join(
    sources.map(
      ({ kind, itemId }, position) =>
        sql`(${kind}::text, ${itemId}::text, ${position}::int)`,
    ),
    sql`, `,
  )
  const result = await db.execute(sql`
    with requested(kind, item_id, position) as (values ${requested}), existing as (
      select r.* from requested r
      join album a on a.media_item_id = r.item_id
      join media_item m on m.id = a.media_item_id and m.media_type = 'album'
      where r.kind = 'album'

      union all
      select r.* from requested r
      where r.kind = 'playlist' and exists (
        select from playlist p
        where p.id in (r.item_id, (
          select target_id from catalog_observation
          where target_kind = 'playlist' and subject_kind = 'playlist'
            and operation = 'playlist-identity' and subject_id = r.item_id
          limit 1
        )) and ${visiblePlaylists}
      )

      union all
      select r.* from requested r
      join library_playlist p on p.id = r.item_id and p.deleted_at is null
      where r.kind = 'library-playlist'

      union all
      select r.* from requested r
      join artist a on a.id = r.item_id
      where r.kind = 'artist'

      union all
      select r.* from requested r
      join subscription_item i on i.id = r.item_id
      where r.kind = 'mix' and i.type = any(${sql.param(MixStationSchema.options)}::text[])

      union all
      select r.* from requested r
      left join catalog_media_alias a on a.alias_id = r.item_id
      join library_track t on t.media_item_id = coalesce(a.media_item_id, r.item_id)
      where r.kind in ('similar', 'explore')
    )
    select kind, item_id as "itemId" from existing order by position`)

  return { sources: RecentSourceListSchema.parse(result.rows) }
}
