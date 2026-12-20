import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  LibraryPlaylistViewSchema,
  PLAYLIST_FOLDER_FILTER_FIELD,
  type BrowseFilter,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/browse'
import { PlaylistFolderEvidenceSchema } from '@repo/schemas/playlist-folders'
import { db } from '@/lib/db'
import { queryBrowsePlaylistViewItems } from './browse'
import { entryItem, listedEntry } from './library-playlist-entries'
import { parseLibraryPlaylistView } from './library-playlist-selection'
import { listedImportedPlaylist } from './playlist-directory'
import { publicPlaylistBrowseMembers } from './public-playlist-browse'
import { canReadRecordingOrder } from './recording-groups'
import { querySubscriptionPlaylistViewItems } from './subscription-library'
import { importedPlaylistBrowseMembers } from './tracks'

const SmartRowsSchema = z.array(
  z.object({
    id: z.string(),
    view: LibraryPlaylistViewSchema,
    readableOrder: z.boolean(),
  }),
)

/** Read descendant folders within a single library, including the folder itself. */
function folderTree(library: LibraryPlaylistLibrary, folderId: string) {
  return sql`with recursive folder_tree(id) as (
    select f.id from playlist_folder f where f.library = ${library} and f.id = ${folderId}
    union
    select f.id from playlist_folder f join folder_tree t on f.parent_id = t.id
    where f.library = ${library}
  )`
}

function folderAssignments(library: LibraryPlaylistLibrary) {
  return sql`from folder_tree t join playlist_folder_member m on m.folder_id = t.id
    and m.library = ${library}`
}

function libraryAssignments(library: LibraryPlaylistLibrary) {
  return sql`${folderAssignments(library)}
    join library_playlist p on p.id = m.playlist_id and m.origin = 'library'
      and p.library = m.library and p.deleted_at is null`
}

function importedFolderItems(library: 'albums' | 'tracks') {
  return sql`select ${library === 'albums' ? sql`distinct` : sql``} item.id
    from (
      select stored.id from (${importedPlaylistBrowseMembers(sql`p.id`, library)}) stored
      union all
      select snapshot_item.id from (${publicPlaylistBrowseMembers(library === 'albums' ? 'album' : 'track')}) snapshot_item
    ) item`
}

async function smartFolderItems(
  library: LibraryPlaylistLibrary,
  tree: SQL,
  path: readonly string[],
) {
  const { rows } = await db.execute(sql`${tree}
    select p.id, p.view, ${library === 'tracks' ? canReadRecordingOrder : sql`false`} as "readableOrder"
    ${libraryAssignments(library)} where p.type = 'smart'`)
  const branches: SQL[] = []
  for (const { id, view, readableOrder } of SmartRowsSchema.parse(rows)) {
    const parsed = parseLibraryPlaylistView(library, view)
    let members: SQL
    switch (parsed.library) {
      case 'albums':
        members = await queryBrowsePlaylistViewItems(
          'album',
          parsed.query,
          path,
        )
        break
      case 'tracks':
        members = await queryBrowsePlaylistViewItems(
          'track',
          parsed.query,
          path,
          readableOrder,
        )
        break
      case 'films':
        members = await queryBrowsePlaylistViewItems('film', parsed.query, path)
        break
      case 'subscriptions':
      case 'mixes':
        members = await querySubscriptionPlaylistViewItems(parsed.query, path)
        break
    }
    branches.push(sql`union all
      select p.id as playlist_id, p.origin, item.id
      from folder_playlists p cross join (${members}) item
      where p.id = ${id} and p.origin = 'library' and p.type = 'smart'
        and p.view = ${JSON.stringify(view)}::jsonb`)
  }
  return sql.join(branches, sql` `)
}

async function folderMembership(
  library: LibraryPlaylistLibrary,
  folderId: string,
  path: readonly string[],
) {
  const tree = folderTree(library, folderId)
  const imports = library === 'albums' || library === 'tracks'
  const importedPlaylists = imports
    ? sql`union all
      select p.id, 'imported'::text, p.name, 'playlist'::text, null::jsonb
      ${folderAssignments(library)}
      join playlist p on p.id = m.playlist_id and m.origin = 'imported'
      where ${listedImportedPlaylist}`
    : sql``
  const importedItems = imports
    ? sql`union all
      select p.id, f.origin, item.id from folder_playlists f
      join playlist p on p.id = f.id and f.origin = 'imported'
      cross join lateral (${importedFolderItems(library)}) item`
    : sql``
  return sql`${tree}, folder_playlists as materialized (
    select p.id, 'library'::text as origin, p.name, p.type, p.view
    ${libraryAssignments(library)}
    ${importedPlaylists}
  ), folder_items as (
    select p.id as playlist_id, p.origin, ${entryItem(library)} as id
    from folder_playlists p join library_playlist_entry e on ${listedEntry(sql`p.id`)}
    where p.origin = 'library' and p.type = 'playlist' and ${entryItem(library)} is not null
    ${importedItems}
    ${await smartFolderItems(library, tree, [...path, folderId])}
  )`
}

/**
 * Plans membership for the IDs in Browse filters. A repeated folder on a
 * dependency path has no members, which also protects reads of old or
 * concurrently changed views from recursing into themselves.
 */
export async function playlistFolderFilterMembers(
  library: LibraryPlaylistLibrary,
  filters: readonly BrowseFilter[],
  path: readonly string[] = [],
) {
  const plan = new Map<string, SQL>()
  for (const filter of filters) {
    if (filter.field !== PLAYLIST_FOLDER_FILTER_FIELD || plan.has(filter.value))
      continue
    const members = path.includes(filter.value)
      ? sql`select null::text as id where false`
      : sql`${await folderMembership(library, filter.value, path)} select id from folder_items`
    plan.set(filter.value, members)
  }
  return plan
}

/** Distinct folder items, all listed occurrences, and each contributing playlist. */
export async function readPlaylistFolderEvidence(
  library: LibraryPlaylistLibrary,
  folderId: string,
) {
  const membership = await folderMembership(library, folderId, [])
  // Aggregate the occurrences once. Only the whole-folder grouping has a
  // null origin, even for an empty folder. Compare IDs bytewise while
  // keeping the display order below in the library's normal collation.
  const { rows } = await db.execute(sql`${membership}, playlist_counts as (
    select playlist_id collate "C" as playlist_id, origin collate "C" as origin,
      count(distinct id collate "C")::int as count, count(*)::int as entries
    from folder_items
    group by grouping sets ((playlist_id collate "C", origin collate "C"), ())
  )
  select totals.count as "itemCount", totals.entries as "entryCount",
    coalesce((select jsonb_agg(jsonb_build_object(
      'playlistId', p.id, 'origin', p.origin, 'name', p.name, 'type', p.type,
      'itemCount', coalesce(c.count, 0)) order by lower(p.name), p.name, p.id, p.origin)
      from folder_playlists p left join playlist_counts c on c.playlist_id = p.id
        and c.origin = p.origin), '[]'::jsonb) as playlists
  from playlist_counts totals where totals.origin is null`)
  return PlaylistFolderEvidenceSchema.parse(rows[0])
}
