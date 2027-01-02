import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PlaylistExploreParams } from '@repo/schemas/playlist-explore'
import {
  PlaylistListsPageSchema,
  type PlaylistListsQuery,
} from '@repo/schemas/playlist-lists'
import { db } from '@/lib/db'
import { albumArtistRows } from './album-artist-credits'
import { playlistAlbumMembersForExplore } from './playlist-albums'

const ResultSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  items: z.array(z.unknown()),
})

/** A collection can hold an album only once. Count each distinct playlist
 * album in every collection it belongs to, including one-album collections. */
export async function getPlaylistLists(
  params: PlaylistExploreParams,
  query: PlaylistListsQuery,
  userId: string,
) {
  const members = await playlistAlbumMembersForExplore(params, userId)
  const { page, size, q, sortBy, direction, listId } = query
  const order = direction === 'asc' ? sql`asc` : sql`desc`
  const sort = listId
    ? sql`sort_name, id`
    : sortBy === 'name'
      ? sql`sort_name ${order}, id`
      : sql`shared ${order}, sort_name, id`
  const memberships = sql`from members
    join playlist_item pi on pi.media_item_id = members.id
    join playlist p on p.id = pi.playlist_id and p.kind = 'collection'`
  const ranked = listId
    ? sql`
        select media_item.id, media_item.title, lower(media_item.title) as sort_name
        ${memberships}
        join media_item on media_item.id = members.id
        where p.id = ${listId}`
    : sql`
        select p.id, p.name, p.catalog_provider as provider,
          lower(p.name) as sort_name, count(*)::int as shared
        ${memberships}
        ${q ? sql`where strpos(lower(p.name), lower(${q})) > 0` : sql``}
        group by p.id`
  const result = await db.execute(sql`
    with members as (${members}), ranked as (${ranked}), visible as (
      select * from ranked order by ${sort}
      limit ${size} offset ${(page - 1) * size}
    ), items as (
      ${
        listId
          ? sql`select visible.*, array(select name from (${albumArtistRows()}) credit
            order by billing_order, name) as artists
          from visible join media_item on media_item.id = visible.id`
          : sql`select * from visible`
      }
    )
    select (select count(*)::int from ranked) as "totalCount",
      coalesce(jsonb_agg(items order by ${sort}), '[]'::jsonb) as items
    from items`)
  const data = ResultSchema.parse(result.rows[0])
  return PlaylistListsPageSchema.parse({
    kind: listId ? 'albums' : 'lists',
    page,
    size,
    pageCount: Math.ceil(data.totalCount / size),
    ...data,
  })
}
