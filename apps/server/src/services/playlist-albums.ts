import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  COLLECTION_SIMILAR_CANDIDATES,
  COLLECTION_SIMILAR_LIMIT,
  COLLECTION_SIMILAR_SHARED_LIST_LIMIT,
  type AlbumSimilarSource,
} from '@repo/schemas/collection-similar'
import {
  PlaylistAlbumEvidenceSchema,
  PlaylistAlbumsSchema,
} from '@repo/schemas/playlist-albums'
import type { PlaylistExploreParams } from '@repo/schemas/playlist-explore'
import { TidalSuggestionSchema } from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { similarAlbumsForMembers } from './collection-similar'
import { musicPlaylistMembers } from './library-playlist-members'
import { playlistAlbums } from './metadata-coverage'
import { getPlaylistMembership } from './playlist-directory'
import { mapSuggestions } from './similar-library-matches'

/** Both recommendation sources and the Lists table see the same distinct albums. */
export async function playlistAlbumMembersForExplore(
  params: PlaylistExploreParams,
  userId: string,
): Promise<SQL> {
  if (params.kind === 'playlist') {
    const playlist = await getPlaylistMembership(params.id, userId)
    return sql`select distinct album_id as id from (${playlistAlbums(playlist)}) albums`
  }
  const playlist = await musicPlaylistMembers(params.id)
  if (playlist.library !== 'albums')
    throw new ServerError({
      statusCode: 422,
      message: 'Choose an album playlist.',
    })
  return sql`select distinct id from (${playlist.members}) albums where id is not null`
}

const SavedListsSchema = z.object({
  members: z.array(z.string()),
  read: z.number().int().nonnegative(),
  ranked: z.array(
    z.object({
      suggestion: TidalSuggestionSchema,
      links: z.number().int().positive(),
      evidence: z.array(PlaylistAlbumEvidenceSchema).min(1),
    }),
  ),
})

/** One vote per distinct seed album and TIDAL release. Hydrate the leading
 * candidates in a batch using the same current identities as Album → Similar. */
async function savedTidalAlbums(members: SQL) {
  const result = await db.execute(sql`
    with members as materialized (${members}), saved as materialized (
      select m.id, t.items from members m join tidal_similar t on t.media_item_id = m.id
        and t.provider = 'tidal' and t.kind = 'album'
    ), links as materialized (
      select distinct on (s.id, item->>'tidalId') s.id, item->>'tidalId' as tidal_id, item, position
      from saved s cross join lateral jsonb_array_elements(s.items) with ordinality row(item, position)
      order by s.id, item->>'tidalId', position
    ), top as (
      select tidal_id, count(*)::int as links, min(position) as best from links
      where tidal_id not in (
        select r.external_id from members m join provider_reference r on r.media_item_id = m.id
        where r.provider = 'tidal' and r.reference_type = 'album'
      )
      group by tidal_id order by links desc, best, tidal_id limit ${COLLECTION_SIMILAR_CANDIDATES}
    ), evidence as (
      select l.*, m.title, row_number() over (partition by l.tidal_id order by l.position, l.id) as rank
      from links l join top using (tidal_id) join media_item m on m.id = l.id
    ), ranked as (
      select t.tidal_id, t.links, t.best, (jsonb_agg(e.item order by e.rank))->0 as suggestion,
        jsonb_agg(jsonb_build_object('id',e.id,'title',e.title,'position',e.position) order by e.rank) as evidence
      from top t join evidence e using (tidal_id)
      where e.rank <= ${COLLECTION_SIMILAR_SHARED_LIST_LIMIT}
      group by t.tidal_id, t.links, t.best
    )
    select array(select id from members) as members, (select count(*)::int from saved) as read,
      coalesce(jsonb_agg(ranked order by links desc, best, tidal_id),'[]'::jsonb) as ranked
    from ranked`)
  const { members: ids, read, ranked } = SavedListsSchema.parse(result.rows[0])
  const mapped = ranked.length
    ? await mapSuggestions(
        db,
        'album',
        ranked.map((row) => row.suggestion),
      )
    : []
  const seen = new Set(ids)
  const items = []
  for (const [index, item] of mapped.entries()) {
    const row = ranked[index]
    if (!row || item.hiddenLibraryMatch) continue
    const id = item.library?.id ?? item.catalogMediaItemId
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    items.push({ item, links: row.links, evidence: row.evidence })
    if (items.length === COLLECTION_SIMILAR_LIMIT) break
  }
  return { source: 'tidal', albums: ids.length, read, items }
}

export async function getPlaylistAlbums(
  params: PlaylistExploreParams,
  source: AlbumSimilarSource,
  userId: string,
) {
  const members = await playlistAlbumMembersForExplore(params, userId)
  return PlaylistAlbumsSchema.parse(
    source === 'lists'
      ? { source, items: await similarAlbumsForMembers(members) }
      : await savedTidalAlbums(members),
  )
}
