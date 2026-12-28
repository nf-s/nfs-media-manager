'use client'

import {
  useQueries,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import type {
  PlaylistFolder,
  PlaylistFolderTree,
} from '@repo/schemas/playlist-folders'
import {
  PlaylistBrowsePageSchema,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import { listRowHeight, tableRowHeight } from '@/hooks/useVirtualTable'
import {
  browseCountOptions,
  browseNetwork,
  requestBrowsePage,
} from '@/hooks/useVirtualBrowse'
import { cardGrid, type BrowseView } from '@/utils/media-grid'
import { prefetchMissingQuery } from '@/utils/query-cache'
import {
  browsePageSize,
  browseWindow,
  virtualPageOptions,
} from '@/utils/virtual-browse'
import { playlistFolderOptions } from './playlist-folders'

export type PlaylistDirectoryScope = {
  apiBaseUrl: string
  filters: Record<string, string>
  sortBy: string
  direction: 'asc' | 'desc'
}

type Viewport = {
  columns: number
  gap: number
  rowHeight: number
  viewportHeight: number
  scrollTop: number
  headerHeight: number
}

type Group =
  | {
      kind: 'folder'
      folder: PlaylistFolder
      depth: number
      playlistCount: number
    }
  | {
      kind: 'items'
      parentId: string | null
      depth: number
      estimate: number
      noChildren: boolean
    }

/** The virtual directory follows the visible tree in folder-first order. */
function directoryGroups(
  tree: PlaylistFolderTree,
  expanded: ReadonlySet<string>,
  total: number | undefined,
  scope: PlaylistDirectoryScope,
  skipItemsIn?: string,
) {
  const children = new Map<string | null, PlaylistFolder[]>()
  const members = new Map<string, number>()
  const totals = new Map<string, number>()
  const parents = new Map(
    tree.folders.map((folder) => [folder.id, folder.parentId]),
  )
  for (const folder of tree.folders) {
    const siblings = children.get(folder.parentId)
    if (siblings) siblings.push(folder)
    else children.set(folder.parentId, [folder])
  }
  for (const { folderId } of tree.members)
    members.set(folderId, (members.get(folderId) ?? 0) + 1)
  for (const [folderId, count] of members) {
    if (folderId === skipItemsIn) continue
    const path = new Set<string>()
    let cursor: string | null = folderId
    while (cursor && !path.has(cursor)) {
      path.add(cursor)
      totals.set(cursor, (totals.get(cursor) ?? 0) + count)
      cursor = parents.get(cursor) ?? null
    }
  }
  const seen = new Set<string>()
  const groups: Group[] = []
  function append(parentId: string | null, depth: number) {
    const siblings = children.get(parentId) ?? []
    siblings.sort((a, b) => {
      const names = a.name.localeCompare(b.name)
      const sort =
        scope.sortBy === 'updated'
          ? a.updatedAt.localeCompare(b.updatedAt) || names
          : names
      return scope.direction === 'desc' ? -sort : sort
    })
    for (const folder of siblings) {
      if (seen.has(folder.id)) continue
      seen.add(folder.id)
      groups.push({
        kind: 'folder',
        folder,
        depth,
        playlistCount: totals.get(folder.id) ?? 0,
      })
      if (expanded.has(folder.id)) append(folder.id, depth + 1)
    }
    if (parentId === skipItemsIn) return
    groups.push({
      kind: 'items',
      parentId,
      depth,
      noChildren: siblings.length === 0,
      estimate:
        parentId === null
          ? total === undefined
            ? 1
            : Math.max(0, total - tree.members.length)
          : (members.get(parentId) ?? 0),
    })
  }
  append(null, 0)
  return groups
}

export function playlistDirectoryKey(
  { filters, sortBy, direction }: PlaylistDirectoryScope,
  includeSources?: boolean,
) {
  return [
    'playlists',
    'browse',
    filters,
    sortBy,
    direction,
    ...(includeSources === undefined ? [] : [includeSources]),
  ]
}

export function playlistDirectoryPage(
  scope: PlaylistDirectoryScope,
  page: number,
  size: number,
  signal: AbortSignal,
  extra?: Record<string, string>,
  priority?: RequestPriority,
) {
  return requestBrowsePage(
    scope.apiBaseUrl,
    'playlists',
    new URLSearchParams({
      ...scope.filters,
      ...extra,
      sortBy: scope.sortBy,
      direction: scope.direction,
      page: String(page),
      size: String(size),
    }),
    PlaylistBrowsePageSchema,
    { signal, priority },
  )
}

type Page = Awaited<ReturnType<typeof playlistDirectoryPage>>

/** Warm the default directory and at most one folder in display order. */
export async function prefetchPlaylistDirectory(
  client: QueryClient,
  apiBaseUrl: string,
  library: LibraryPlaylistLibrary,
) {
  const folders = playlistFolderOptions(apiBaseUrl, library, 'low')
  await prefetchMissingQuery(client, folders)
  const tree = client.getQueryData(folders.queryKey)
  if (!tree) return
  const scope: PlaylistDirectoryScope = {
    apiBaseUrl,
    filters: { q: '', library },
    sortBy: 'name',
    direction: 'asc',
  }
  function warm(parentFolder?: string) {
    const request = parentFolder
      ? { ...scope, filters: { ...scope.filters, parentFolder } }
      : scope
    return prefetchMissingQuery(client, {
      ...virtualPageOptions(playlistDirectoryKey(request), 1, (page, signal) =>
        playlistDirectoryPage(
          request,
          page,
          browsePageSize,
          signal,
          undefined,
          'low',
        ),
      ),
      ...browseNetwork,
    })
  }
  if (!tree.folders.length) return warm()
  const populated = new Set(tree.members.map((member) => member.folderId))
  const first = directoryGroups(tree, new Set(), undefined, scope).find(
    (group) => group.kind === 'folder' && populated.has(group.folder.id),
  )
  await Promise.all([
    warm('root'),
    first?.kind === 'folder' && warm(first.folder.id),
  ])
}

export function usePlaylistDirectoryWindow(
  tree: PlaylistFolderTree | undefined,
  expanded: ReadonlySet<string>,
  total: number | undefined,
  scope: PlaylistDirectoryScope,
  view: BrowseView,
  viewport: Viewport,
  skipItemsIn?: string,
) {
  const client = useQueryClient()
  const { columns, gap, rowHeight, scrollTop, viewportHeight, headerHeight } =
    viewport
  const visualEnd = scrollTop + Math.max(0, viewportHeight - headerHeight)
  const isGrid = view === 'grid'
  const folderRowHeight = view === 'table' ? tableRowHeight : listRowHeight
  const padding = isGrid
    ? cardGrid.paddingTop + cardGrid.paddingBottom - gap
    : 0
  const margin = rowHeight * 4
  let top = 0
  const groups = (
    tree ? directoryGroups(tree, expanded, total, scope, skipItemsIn) : []
  ).map((group) => {
    if (group.kind === 'folder') {
      const height = folderRowHeight
      const near =
        top + height >= scrollTop - margin && top <= visualEnd + margin
      top += height
      return { ...group, near, height }
    }
    const parentFolder = group.parentId ?? 'root'
    const filters = { ...scope.filters, parentFolder }
    const queryKey = playlistDirectoryKey({ ...scope, filters })
    const count = browseCountOptions({
      apiBaseUrl: scope.apiBaseUrl,
      collection: 'playlists',
      params: new URLSearchParams(filters),
    })
    const first = client.getQueryData<Page>([...queryKey, 1])
    const known =
      first?.hasMore === false
        ? first.items.length
        : client.getQueryData(count.queryKey)?.totalCount
    const groupTotal =
      known ?? Math.max(group.estimate, first?.items.length ?? 0)
    const emptyFolder =
      group.parentId !== null && group.noChildren && groupTotal === 0
    const height =
      groupTotal > 0
        ? Math.ceil(groupTotal / columns) * rowHeight + padding
        : emptyFolder
          ? folderRowHeight
          : 0
    const near = top + height >= scrollTop - margin && top <= visualEnd + margin
    const localTop = Math.max(0, scrollTop - top)
    const localEnd = Math.min(height, visualEnd - top)
    const window = browseWindow({
      total: groupTotal,
      columns,
      rowHeight,
      scrollTop: localTop,
      viewportHeight: Math.max(0, localEnd - localTop),
    })
    // A group below the viewport contributes its extent but does not fetch rows.
    const pages =
      near && (group.estimate > 0 || group.parentId === null)
        ? [...new Set([...window.pages, ...(known === undefined ? [1] : [])])]
        : []
    const firstSlot = window.start
    const lastSlot = window.end
    top += height
    return {
      ...group,
      near,
      height,
      emptyFolder,
      window,
      groupTotal,
      known,
      firstSlot,
      lastSlot,
      count: { ...count, enabled: near && first?.hasMore === true },
      pages: pages.map((number) => ({
        number,
        options: {
          ...virtualPageOptions(queryKey, number, (page, signal) =>
            playlistDirectoryPage(scope, page, browsePageSize, signal, {
              parentFolder,
            }),
          ),
          ...browseNetwork,
        },
      })),
    }
  })
  const counts = useQueries({
    queries: groups.flatMap((group) =>
      group.kind === 'items' ? [group.count] : [],
    ),
  })
  const queries = useQueries({
    queries: groups.flatMap((group) =>
      group.kind === 'items' ? group.pages.map(({ options }) => options) : [],
    ),
  })
  let queryIndex = 0
  let countIndex = 0
  const visible: { index: number; id: string }[] = []
  const result = groups.map((group) => {
    if (group.kind === 'folder') return group
    const count = counts[countIndex++]
    const pageData = new Map<number, Page>()
    const retry: (() => Promise<unknown>)[] = []
    if (count?.isError) retry.push(count.refetch)
    let busy = count?.isFetching ?? false
    for (const { number } of group.pages) {
      const query = queries[queryIndex++]
      if (query?.data) pageData.set(number, query.data)
      if (query?.isError) retry.push(query.refetch)
      if (query?.isFetching) busy = true
    }
    const slots: { index: number; item: PlaylistSummary | undefined }[] = []
    if (group.near) {
      for (let index = group.firstSlot; index < group.lastSlot; index++) {
        const item = pageData.get(Math.floor(index / browsePageSize) + 1)
          ?.items[index % browsePageSize]
        slots.push({ index, item })
        if (
          item?.directoryPosition !== undefined &&
          index >= group.window.firstVisibleDataIndex &&
          index < group.window.visibleDataEnd
        )
          visible.push({ index: item.directoryPosition, id: item.id })
      }
    }
    return {
      ...group,
      busy,
      retry,
      slots,
      total: group.groupTotal,
      padTop: group.near ? group.window.padTop : group.window.height,
      padBottom: group.near ? group.window.padBottom : 0,
    }
  })
  return { groups: result, visible }
}
