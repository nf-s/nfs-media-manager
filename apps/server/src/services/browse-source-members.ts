import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { LibraryPlaylistViewSchema } from '@repo/schemas/browse'
import { LIBRARY_PLAYLIST_SELECTION_MAX } from '@repo/schemas/library-playlists'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { libraryPlaylist } from '@/schemas/db'
import { catalogScopeCondition } from './catalog-scope'
import { entryItem, listedEntry } from './library-playlist-entries'
import {
  parseLibraryPlaylistView,
  readLibraryPlaylistViewIds,
} from './library-playlist-selection'
import { playlistMember, visiblePlaylists } from './playlist-directory'
import { importedPlaylistBrowseMembers } from './tracks'

export type SourcePlaylistLibrary = 'tracks' | 'albums' | 'films' | 'mixes'

const max = LIBRARY_PLAYLIST_SELECTION_MAX
const MemberIds = z.array(z.object({ id: z.string() }))

function limitMembers(ids: Set<string>) {
  if (ids.size > max)
    throw new ServerError({
      statusCode: 422,
      message:
        'The playlist selection holds more than 10,000 distinct items. Select fewer playlists.',
    })
}

export async function browseSourcePlaylistMembers(
  library: SourcePlaylistLibrary,
  selection: string[],
  scope: CatalogScopeQuery,
) {
  const ids = sql`${sql.param(selection)}::text[]`
  const scopedImported = catalogScopeCondition(
    sql`p.id`,
    playlistMember,
    scope,
    'playlist',
  )
  const imported =
    library === 'tracks' || library === 'albums'
      ? sql`union all
      select m.id, s.ord, m.position from selected s
      join playlist p on p.id = s.id and ${visiblePlaylists} and ${scopedImported}
      cross join lateral (${importedPlaylistBrowseMembers(sql`p.id`, library)}) m`
      : sql``
  const smart = await db
    .select({ view: libraryPlaylist.view })
    .from(libraryPlaylist)
    .where(
      and(
        sql`${libraryPlaylist.id} = any(${ids})`,
        eq(libraryPlaylist.library, library),
        eq(libraryPlaylist.type, 'smart'),
        isNull(libraryPlaylist.deletedAt),
        catalogScopeCondition(
          sql`${libraryPlaylist.id}`,
          sql`true`,
          scope,
          'playlist',
        ),
      ),
    )
  const stored = MemberIds.parse(
    (
      await db.execute(sql`
    with selected as (select * from unnest(${ids}) with ordinality as s(id, ord)),
    members as (
      select ${entryItem(library)} as id, s.ord, e.position from selected s
      join library_playlist lp on lp.id = s.id and lp.library = ${library}
        and lp.type = 'playlist' and lp.deleted_at is null
      join library_playlist_entry e on ${listedEntry(sql`lp.id`)}
      where ${catalogScopeCondition(sql`lp.id`, sql`true`, scope, 'playlist')}
      ${imported}
    ), distinct_members as (
      select distinct on (id) id, ord, position from members where id is not null
      order by id, ord, position
    )
    select id from distinct_members order by ord, position, id limit ${max + 1}
  `)
    ).rows,
  )
  const members = new Set(stored.map(({ id }) => id))
  limitMembers(members)
  const views = new Set<string>()
  for (const { view } of smart) {
    const parsed = LibraryPlaylistViewSchema.parse(view)
    const key = JSON.stringify(parsed)
    if (views.has(key)) continue
    views.add(key)
    const resolved = await readLibraryPlaylistViewIds(
      parseLibraryPlaylistView(library, parsed),
      max + 1,
    )
    for (const id of resolved) members.add(id)
    limitMembers(members)
  }
  return [...members]
}
