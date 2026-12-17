import { sql, type SQL } from 'drizzle-orm'
import type { LibraryPlaylistLibrary } from '@repo/schemas/browse'

export function playlistFolderPaths(library: LibraryPlaylistLibrary) {
  return sql`with recursive paths(id, path) as (
      select f.id, f.name from playlist_folder f where f.library=${library} and f.parent_id is null
      union all
      select f.id, paths.path || ' / ' || f.name from playlist_folder f
        join paths on f.parent_id=paths.id where f.library=${library}
    )`
}

// Match a folder path as a set of playlist IDs, before paging the picker.
export function matchesPlaylistPath(
  library: LibraryPlaylistLibrary,
  origin: 'imported' | 'library',
  id: SQL,
  name: SQL,
  query: string,
) {
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`
  return sql`(${name} ilike ${pattern} or ${id} in (
    ${playlistFolderPaths(library)}
    select m.playlist_id from paths join playlist_folder_member m on m.folder_id=paths.id
      where m.library=${library} and m.origin=${origin} and paths.path ilike ${pattern}
  ))`
}
