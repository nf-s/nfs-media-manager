import { sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  LibraryPlaylistViewSchema,
  PLAYLIST_FOLDER_FILTER_FIELD,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/browse'
import { parseLibraryBrowseView } from '@repo/schemas/library-playlists'
import type { SpotifyPlaylistImportDestination } from '@repo/schemas/tracks'
import {
  PlaylistFolderTreeSchema,
  type PlaylistFolderChange,
  type PlaylistFolderResult,
  type PlaylistFolderTree,
} from '@repo/schemas/playlist-folders'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { checksumJson } from '@/lib/media-utils'
import { playlistFolder, playlistFolderUndo } from '@/schemas/db'
import {
  isLibraryPlaylistNameTaken,
  listsImportedPlaylists,
  lockLibraryPlaylistNames,
  type LibraryPlaylistTransaction,
} from './library-playlist-names'
import { listedImportedPlaylist } from './playlist-directory'

type Library = LibraryPlaylistLibrary
type Tx = LibraryPlaylistTransaction
const conflict = (message: string) =>
  new ServerError({ statusCode: 409, message })
const stale = () =>
  conflict(
    'The folder or playlist is no longer available. Refresh the list and choose again.',
  )

async function readTree(
  reader: Pick<typeof db, 'execute'>,
  library: Library,
  includeInactive = false,
) {
  const result = await reader.execute(sql`select
    coalesce((select json_agg(json_build_object('id', f.id, 'library', f.library, 'name', f.name,
      'parentId', f.parent_id, 'updatedAt', to_char(f.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by lower(f.name), f.id)
      from playlist_folder f where f.library = ${library}), '[]') as folders,
    coalesce((select json_agg(json_build_object('folderId', m.folder_id, 'origin', m.origin,
      'playlistId', m.playlist_id) order by m.origin, m.playlist_id)
      from playlist_folder_member m where m.library = ${library}
      ${
        includeInactive
          ? sql``
          : sql`and ((m.origin = 'library' and exists (select 1 from library_playlist lp
        where lp.id = m.playlist_id and lp.library = m.library and lp.deleted_at is null))
        or (m.origin = 'imported' and exists (select 1 from playlist p where p.id = m.playlist_id and ${listedImportedPlaylist})))`
      }), '[]') as members`)
  return PlaylistFolderTreeSchema.parse(result.rows[0])
}

export function readPlaylistFolders(library: Library) {
  return readTree(db, library)
}

// Edges descend through subfolders and follow the folder filters of smart members.
export async function checkPlaylistFolderDependencies(
  tx: Tx,
  library: Library,
) {
  const tree = await readTree(tx, library, true)
  const edges = new Map(tree.folders.map((f) => [f.id, new Set<string>()]))
  for (const f of tree.folders) if (f.parentId) edges.get(f.parentId)?.add(f.id)
  const smart = z
    .array(
      z.object({
        name: z.string(),
        view: LibraryPlaylistViewSchema,
        folder_id: z.string().nullable(),
      }),
    )
    .parse(
      (
        await tx.execute(sql`
    select lp.name,lp.view,m.folder_id from library_playlist lp
    left join playlist_folder_member m on m.library=lp.library and m.origin='library' and m.playlist_id=lp.id
    where lp.library=${library} and lp.type='smart' and lp.deleted_at is null and lp.view->>'filters' like ${'%' + PLAYLIST_FOLDER_FILTER_FIELD + '%'}
  `)
      ).rows,
    )
  for (const row of smart) {
    const parsed = parseLibraryBrowseView(library, row.view)
    if (!parsed.success) continue
    for (const filter of parsed.data.query.filters) {
      if (filter.field !== PLAYLIST_FOLDER_FILTER_FIELD) continue
      if (!edges.has(filter.value))
        throw conflict(
          `“${row.name}” uses this folder. Change the smart playlist filter first.`,
        )
      if (row.folder_id) edges.get(row.folder_id)?.add(filter.value)
    }
  }
  const active = new Set<string>()
  const done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (active.has(id))
      throw conflict(
        `“${tree.folders.find((f) => f.id === id)?.name}” would include itself through a smart playlist. Choose another folder or change the view.`,
      )
    active.add(id)
    for (const next of edges.get(id) ?? []) visit(next)
    active.delete(id)
    done.add(id)
  }
  for (const id of edges.keys()) visit(id)
}

export async function placeNewPlaylist(
  tx: Tx,
  library: Library,
  playlistId: string,
  folderId: string,
) {
  const result =
    await tx.execute(sql`insert into playlist_folder_member(library,folder_id,origin,playlist_id)
    select library,id,'library',${playlistId} from playlist_folder where id=${folderId} and library=${library}
    on conflict (library,origin,playlist_id) do nothing returning folder_id`)
  if (!result.rows.length) throw stale()
}

/** Queued imports may finish after a destination was removed. Keep the playlist in that case. */
export async function placeImportedPlaylist(
  tx: Tx,
  playlistId: string,
  destination: SpotifyPlaylistImportDestination,
) {
  const { library, folderId } = destination
  await lockLibraryPlaylistNames(tx, library)
  await tx.execute(sql`insert into playlist_folder_member(library,folder_id,origin,playlist_id)
    select library,id,'imported',${playlistId} from playlist_folder where id=${folderId} and library=${library}
    on conflict (library,origin,playlist_id) do update set folder_id=excluded.folder_id`)
}

async function validatePlaylists(
  tx: Tx,
  library: Library,
  playlists: Extract<PlaylistFolderChange, { action: 'move' }>['playlists'],
) {
  if (!playlists.length) return
  const imported = listsImportedPlaylists(library)
    ? sql`union all
    select p.id from playlist p join selection s on s.id=p.id and s.origin='imported' where ${listedImportedPlaylist}`
    : sql``
  const rows = await tx.execute(sql`with selection as (
      select distinct item->>'playlistId' as id,item->>'origin' as origin from jsonb_array_elements(${JSON.stringify(playlists)}::jsonb) item
    ) select lp.id from library_playlist lp join selection s on s.id=lp.id and s.origin='library'
      where lp.library=${library} and lp.deleted_at is null ${imported}`)
  if (rows.rows.length !== playlists.length) throw stale()
}

async function moveMembers(
  tx: Tx,
  library: Library,
  playlists: Extract<PlaylistFolderChange, { action: 'move' }>['playlists'],
  parentId: string | null,
) {
  if (!playlists.length) return
  const rows = sql`select item->>'origin' as origin, item->>'playlistId' as id from jsonb_array_elements(${JSON.stringify(playlists)}::jsonb) item`
  if (!parentId) {
    await tx.execute(
      sql`delete from playlist_folder_member m using (${rows}) s where m.library=${library} and m.origin=s.origin and m.playlist_id=s.id`,
    )
    return
  }
  await tx.execute(sql`insert into playlist_folder_member(library,origin,playlist_id,folder_id)
    select ${library},origin,id,${parentId} from (${rows}) s
    on conflict (library,origin,playlist_id) do update set folder_id=excluded.folder_id`)
}

async function applyChange(
  tx: Tx,
  library: Library,
  tree: PlaylistFolderTree,
  change: Exclude<PlaylistFolderChange, { action: 'undo' }>,
) {
  const folders = new Map(tree.folders.map((f) => [f.id, f]))
  const folder = (id: string) => {
    const value = folders.get(id)
    if (!value) throw stale()
    return value
  }
  if ('parentId' in change && change.parentId) folder(change.parentId)
  if ('name' in change) {
    const duplicate =
      await tx.execute(sql`select 1 from playlist_folder where library=${library} and lower(name)=lower(${change.name})
      ${change.action === 'rename' ? sql`and id<>${change.id}` : sql``}`)
    if (
      duplicate.rows.length ||
      ((change.action === 'create' ||
        folder(change.id).name.toLowerCase() !== change.name.toLowerCase()) &&
        (await isLibraryPlaylistNameTaken(tx, library, change.name)))
    )
      throw conflict('This name is already in use. Choose another name.')
  }
  switch (change.action) {
    case 'create':
      await tx.insert(playlistFolder).values({
        id: nanoid(),
        library,
        parentId: change.parentId,
        name: change.name,
      })
      break
    case 'rename':
      folder(change.id)
      await tx.execute(
        sql`update playlist_folder set name=${change.name}, updated_at=now() where id=${change.id} and library=${library}`,
      )
      break
    case 'remove': {
      const { id, parentId } = folder(change.id)
      await tx.execute(
        sql`update playlist_folder set parent_id=${parentId},updated_at=now() where parent_id=${id} and library=${library}`,
      )
      await moveMembers(
        tx,
        library,
        tree.members.filter((m) => m.folderId === id),
        parentId,
      )
      await tx.execute(
        sql`delete from playlist_folder where id=${id} and library=${library}`,
      )
      break
    }
    case 'move': {
      const { parentId, playlists } = change
      const moved = new Set(change.folders)
      for (let id = parentId; id; id = folder(id).parentId) {
        if (moved.has(id))
          throw conflict(
            'A folder cannot move inside itself. Choose a different folder.',
          )
      }
      await validatePlaylists(tx, library, playlists)
      const positions = new Map(
        tree.members.map((m) => [m.origin + ':' + m.playlistId, m.folderId]),
      )
      if (
        change.folders.map(folder).every((f) => f.parentId === parentId) &&
        playlists.every(
          (p) =>
            (positions.get(p.origin + ':' + p.playlistId) ?? null) === parentId,
        )
      )
        throw conflict('Already in this folder. Choose a different folder.')
      if (moved.size)
        await tx.execute(sql`update playlist_folder set parent_id=${parentId},updated_at=now()
        where library=${library} and id=any(${sql.param(change.folders)}::text[])`)
      await moveMembers(tx, library, playlists, parentId)
      break
    }
  }
}

// Undo is restricted to the server's last snapshot, with a guard against newer placements.
async function undoChange(
  tx: Tx,
  library: Library,
  token: string,
  current: PlaylistFolderTree,
) {
  const result =
    await tx.execute(sql`delete from playlist_folder_undo where library=${library} and token=${token}
    and created_at > now()-interval '24 hours' returning previous`)
  const saved = z
    .object({
      previous: z.object({
        tree: PlaylistFolderTreeSchema,
        revision: z.string(),
      }),
    })
    .safeParse(result.rows[0])
  if (!saved.success || saved.data.previous.revision !== checksumJson(current))
    throw conflict(
      'The folder list has changed or this undo expired. Refresh the list to continue.',
    )
  const { tree } = saved.data.previous
  // A playlist created since a removal or rename can now own the old name.
  const currentNames = new Map(
    current.folders.map((folder) => [folder.id, folder.name.toLowerCase()]),
  )
  for (const folder of tree.folders) {
    if (
      currentNames.get(folder.id) !== folder.name.toLowerCase() &&
      (await isLibraryPlaylistNameTaken(tx, library, folder.name))
    )
      throw conflict(
        `“${folder.name}” is now in use. Rename that playlist before undoing this change.`,
      )
  }
  await tx.execute(
    sql`delete from playlist_folder_member where library=${library}`,
  )
  await tx.execute(sql`insert into playlist_folder (id,library,name,parent_id,updated_at)
    select f->>'id',${library},f->>'name',f->>'parentId',(f->>'updatedAt')::timestamp
    from jsonb_array_elements(${JSON.stringify(tree.folders)}::jsonb) f
    on conflict (id) do update set name=excluded.name,parent_id=excluded.parent_id,updated_at=excluded.updated_at`)
  await tx.execute(
    sql`delete from playlist_folder where library=${library} and not (id=any(${sql.param(tree.folders.map((f) => f.id))}::text[]))`,
  )
  await tx.execute(sql`insert into playlist_folder_member (library,origin,playlist_id,folder_id)
    select ${library},m->>'origin',m->>'playlistId',m->>'folderId'
    from jsonb_array_elements(${JSON.stringify(tree.members)}::jsonb) m`)
}

export async function changePlaylistFolders(
  library: Library,
  change: PlaylistFolderChange,
): Promise<PlaylistFolderResult> {
  return db.transaction(async (tx) => {
    await lockLibraryPlaylistNames(tx, library)
    const before = await readTree(tx, library, true)
    if (change.action === 'undo')
      await undoChange(tx, library, change.token, before)
    else await applyChange(tx, library, before, change)
    await checkPlaylistFolderDependencies(tx, library)
    const tree = await readTree(tx, library)
    if (change.action === 'undo') return { tree, undo: null }
    const token = nanoid()
    const previous = {
      tree: before,
      revision: checksumJson(await readTree(tx, library, true)),
    }
    await tx
      .insert(playlistFolderUndo)
      .values({ library, token, previous })
      .onConflictDoUpdate({
        target: playlistFolderUndo.library,
        set: { token, previous, createdAt: sql`now()` },
      })
    return { tree, undo: { action: 'undo', token } }
  })
}
