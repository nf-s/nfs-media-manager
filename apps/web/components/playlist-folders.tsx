'use client'

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import { Folder, FolderPlus, ListMusic, Plus } from 'lucide-react'
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  PLAYLIST_FOLDER_FILTER_FIELD,
  type BrowseFilter,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/browse'
import type { PlaylistSummary } from '@repo/schemas/tracks'
import { Select } from '@repo/ui/components/ds/toolbar'
import {
  PlaylistFolderTreeSchema,
  PlaylistFolderResultSchema,
  PlaylistFolderEvidenceSchema,
  type PlaylistFolderTree,
  type PlaylistFolderChange,
  type PlaylistFolder,
} from '@repo/schemas/playlist-folders'
import { Button } from '@repo/ui/components/ui/button'
import { Notice } from '@repo/ui/components/ds/feedback'
import {
  PlaylistTree,
  PlaylistFolderDisclosure,
} from '@repo/ui/components/ds/playlist-folder'
import { formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import {
  libraryBrowsePaths,
  libraryItemCount,
  libraryPlaylistsKey,
  libraryPlaylistNouns,
} from '@/utils/library-playlists'
import { ReadButton } from './read-button'
import { useConfig } from './providers'

export { PlaylistFolderDisclosure }

export type Target = {
  id: string
  name: string
  origin: 'folder' | 'library' | 'imported'
}

export function directoryPlaylistTarget(
  row: PlaylistSummary,
): Target | undefined {
  if (row.origin === 'collection') return
  return {
    id: row.id,
    name: row.name,
    origin: row.origin === 'library' ? 'library' : 'imported',
  }
}

type Library = LibraryPlaylistLibrary
type Entry = { playlistId: string; origin: 'library' | 'imported' }
const base = '/api/v1/library-playlists/folders'
const treeKey = (library: Library | null) => [
  ...libraryPlaylistsKey,
  'folders',
  library,
]
export function playlistFolderOptions(
  apiBaseUrl: string,
  library: Library | null,
  priority?: RequestPriority,
) {
  return queryOptions({
    queryKey: treeKey(library),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${base}?library=${library}`,
        PlaylistFolderTreeSchema,
        { signal, priority },
      ),
    staleTime: 30000,
  })
}

export function usePlaylistFolders(library: Library | null, enabled = true) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    ...playlistFolderOptions(apiBaseUrl, library),
    enabled: enabled && !!library,
  })
}

export function usePlaylistFolderMutation(library: Library) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  return useMutation({
    // Each response replaces this library's whole tree, including the undo order.
    scope: { id: `${apiBaseUrl}${base}/${library}` },
    mutationFn: (change: PlaylistFolderChange) =>
      fetchApiData(apiBaseUrl, base, PlaylistFolderResultSchema, {
        method: 'POST',
        body: JSON.stringify({ library, change }),
      }),
    onSuccess: async (result) => {
      const queryKey = treeKey(library)
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, result.tree)
      void client.invalidateQueries({
        predicate: ({ queryKey: key }) =>
          key[0] === 'playlists' ||
          (key[0] === libraryPlaylistsKey[0] && key[1] !== 'folders') ||
          JSON.stringify(key).includes(PLAYLIST_FOLDER_FILTER_FIELD),
      })
    },
  })
}

export function playlistParent(
  tree: PlaylistFolderTree | undefined,
  origin: Entry['origin'],
  playlistId: string,
) {
  return (
    tree?.members.find(
      (m) => m.origin === origin && m.playlistId === playlistId,
    )?.folderId ?? null
  )
}

export function directoryFolderPath(
  tree: PlaylistFolderTree | undefined,
  id: string | null,
) {
  const parents: PlaylistFolder[] = []
  const seen = new Set<string>()
  let current = id
  while (current && !seen.has(current)) {
    seen.add(current)
    const folder = tree?.folders.find((f) => f.id === current)
    if (!folder) break
    parents.unshift(folder)
    current = folder.parentId
  }
  return parents
}
export function playlistFolderPath(
  tree: PlaylistFolderTree | undefined,
  folderId: string | null,
) {
  return (
    directoryFolderPath(tree, folderId)
      .map((f) => f.name)
      .join(' / ') || 'Playlists'
  )
}

export function playlistFolderHref(library: Library, id: string) {
  const params = new URLSearchParams({
    filters: JSON.stringify([
      { field: PLAYLIST_FOLDER_FILTER_FIELD, value: id, mode: 'required' },
    ]),
    libraryScope: 'all',
  })
  if (library === 'tracks') params.set('groupRecordings', 'false')
  return `${libraryBrowsePaths[library]}?${params}`
}

export function usePlaylistFolderEvidence(library: Library, id: string) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: [...libraryPlaylistsKey, 'folder-evidence', library, id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${base}/evidence?${new URLSearchParams({ library, folderId: id })}`,
        PlaylistFolderEvidenceSchema,
        { signal },
      ),
    staleTime: 30000,
  })
}

type FolderCountProps = {
  library: Library
  folderId: string
}

function FolderCountLabel({ library, folderId }: FolderCountProps) {
  const evidence = usePlaylistFolderEvidence(library, folderId)
  if (evidence.data) return libraryItemCount(library, evidence.data.itemCount)
  return evidence.isError ? 'Browse' : '…'
}

export function PlaylistFolderCount({ library, folderId }: FolderCountProps) {
  // The directory renders extra rows for scrolling. Search also keeps
  // collapsed branches mounted. Unmount the reader outside the viewport
  // so an in-flight refresh can't overwrite a later invalidation.
  const link = useRef<HTMLAnchorElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const element = link.current
    if (!element || typeof IntersectionObserver !== 'function') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) setVisible(entry.isIntersecting)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const tree = usePlaylistFolders(library)
  const label = `Browse ${libraryPlaylistNouns[library].other} in ${playlistFolderPath(tree.data, folderId)}`
  return (
    <Button size="xs" asChild>
      <Link
        ref={link}
        prefetch={false}
        title={label}
        aria-label={label}
        href={playlistFolderHref(library, folderId)}
      >
        {visible ? (
          <FolderCountLabel library={library} folderId={folderId} />
        ) : (
          '…'
        )}
      </Link>
    </Button>
  )
}

export function FolderStatus({
  read,
}: {
  read: ReturnType<typeof usePlaylistFolders>
}) {
  if (read.isError)
    return (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={() => read.refetch()}>
            Retry
          </ReadButton>
        }
      >
        Could not load playlist folders.
      </Notice>
    )
  return read.isPending ? (
    <span className="ds-muted" role="status">
      Loading folders…
    </span>
  ) : null
}

function Branch({
  folder,
  children,
  action,
  extra,
  hasChildren,
  initiallyOpen = true,
  open,
  onToggle,
}: {
  folder: PlaylistFolder
  children: ReactNode
  action?: (toggle: () => void) => ReactNode
  extra?: ReactNode
  hasChildren: boolean
  initiallyOpen?: boolean
  open?: boolean
  onToggle?: () => void
}) {
  const [expandedLocally, setExpanded] = useState(initiallyOpen)
  const expanded = open ?? expandedLocally
  const group = useId()
  const toggle = onToggle ?? (() => setExpanded((current) => !current))
  return (
    <>
      <div className="ds-playlist-line">
        {hasChildren ? (
          <PlaylistFolderDisclosure
            name={folder.name}
            expanded={expanded}
            onToggle={toggle}
            controls={group}
          />
        ) : (
          <span className="ds-playlist-spacer" aria-hidden />
        )}
        {action?.(toggle)}
        {extra}
      </div>
      {hasChildren && (
        <div
          className="ds-playlist-branch"
          id={group}
          role="group"
          aria-label={folder.name}
          hidden={!expanded}
        >
          {children}
        </div>
      )}
    </>
  )
}

function folderLabel(name: string) {
  return (
    <>
      <Folder className="ds-i" aria-hidden />
      <span className="ds-truncate">{name}</span>
    </>
  )
}

export function FolderModes({
  library,
  filters,
  onChange,
}: {
  library: Library
  filters: BrowseFilter[]
  onChange: (filters: BrowseFilter[]) => void
}) {
  const read = usePlaylistFolders(library)
  const tree = read.data
  const children = (id: string | null) =>
    tree?.folders.filter((f) => f.parentId === id) ?? []
  const field = PLAYLIST_FOLDER_FILTER_FIELD
  function branch(id: string | null): ReactNode {
    return children(id).map((folder) => {
      const value = folder.id
      const index = filters.findIndex(
        (f) => f.field === field && f.value === value,
      )
      return (
        <Branch
          key={value}
          folder={folder}
          hasChildren={children(value).length > 0}
          action={() => (
            <>
              {folderLabel(folder.name)}
              <Select
                controlSize="md"
                aria-label={folder.name}
                value={index === -1 ? '' : (filters[index]?.mode ?? 'any')}
                onChange={(event) => {
                  const mode = event.target.value
                  const rest = filters.filter((_, i) => i !== index)
                  if (
                    mode === 'any' ||
                    mode === 'required' ||
                    mode === 'exclude'
                  )
                    rest.push({ field, value, mode })
                  onChange(rest)
                }}
              >
                <option value="">Off</option>
                <option value="any">Any</option>
                <option value="required">Required</option>
                <option value="exclude">Exclude</option>
              </Select>
            </>
          )}
        >
          {branch(value)}
        </Branch>
      )
    })
  }
  return (
    <>
      <FolderStatus read={read} />
      {tree?.folders.length ? (
        <PlaylistTree
          depth={Math.max(
            ...tree.folders.map(
              (f) => directoryFolderPath(tree, f.parentId).length,
            ),
          )}
        >
          {branch(null)}
        </PlaylistTree>
      ) : (
        tree && (
          <span className="ds-muted">
            Create a folder in Playlists to filter by it.
          </span>
        )
      )}
    </>
  )
}

export function PlaylistFolderField({
  library,
  value,
  onChange,
  onNewFolder,
  exclude = [],
  disabled = false,
}: {
  library: Library
  value: string | null
  onChange: (value: string | null) => void
  onNewFolder?: (parentId: string | null) => void
  exclude?: readonly string[]
  disabled?: boolean
}) {
  const read = usePlaylistFolders(library)
  const group = useId()
  const tree = read.data
  const children = (parentId: string | null) =>
    tree?.folders.filter(
      (f) => f.parentId === parentId && !exclude.includes(f.id),
    ) ?? []
  function option(folder?: PlaylistFolder) {
    const id = folder?.id ?? null
    return (
      <label className="ds-menu-item">
        {folder ? (
          folderLabel(folder.name)
        ) : (
          <>
            <ListMusic className="ds-i" aria-hidden />
            Playlists
          </>
        )}
        <input
          type="radio"
          name={group}
          className="ds-check"
          disabled={disabled}
          checked={value === id}
          onChange={() => onChange(id)}
        />
      </label>
    )
  }
  function branch(parentId: string | null): ReactNode {
    return children(parentId).map((folder) => (
      <Branch
        key={folder.id}
        folder={folder}
        action={() => option(folder)}
        hasChildren={children(folder.id).length > 0}
      >
        {branch(folder.id)}
      </Branch>
    ))
  }
  return (
    <div
      className="ds-field ds-playlist-destination"
      role="group"
      aria-label="Folder"
    >
      <div className="ds-actions">
        Folder{' '}
        <span className="ds-muted">{playlistFolderPath(tree, value)}</span>
        {onNewFolder && (
          <Button
            type="button"
            size="xs"
            disabled={disabled}
            onClick={() => onNewFolder(value)}
          >
            <FolderPlus className="ds-i" aria-hidden />
            New folder
          </Button>
        )}
      </div>
      <FolderStatus read={read} />
      <div className="ds-pop-list">
        <div className="ds-playlist-line">
          <span className="ds-playlist-spacer" aria-hidden />
          {option()}
        </div>
        <PlaylistTree
          depth={Math.max(
            1,
            ...(tree?.folders.map(
              (f) => directoryFolderPath(tree, f.parentId).length,
            ) ?? []),
          )}
        >
          {branch(null)}
        </PlaylistTree>
      </div>
    </div>
  )
}

const entryKey = (row: Entry) => row.origin + ':' + row.playlistId

export function playlistHierarchyGroups<T extends Entry>(
  tree: PlaylistFolderTree | undefined,
  entries: readonly T[],
  search = '',
  includeEmpty = false,
) {
  const parents = new Map(
    tree?.members.map((m) => [m.origin + ':' + m.playlistId, m.folderId]),
  )
  const groups = new Map<string | null, T[]>()
  const totals = new Map<string, number>()
  for (const row of entries) {
    const parent = parents.get(entryKey(row)) ?? null
    const group = groups.get(parent)
    if (group) group.push(row)
    else groups.set(parent, [row])
  }
  const needle = search.trim().toLowerCase()
  let depth = 1
  for (const folder of tree?.folders ?? []) {
    const count = groups.get(folder.id)?.length ?? 0
    if (
      !count &&
      (!includeEmpty ||
        !playlistFolderPath(tree, folder.id).toLowerCase().includes(needle))
    )
      continue
    const path = directoryFolderPath(tree, folder.id)
    depth = Math.max(depth, path.length)
    for (const ancestor of path)
      totals.set(ancestor.id, (totals.get(ancestor.id) ?? 0) + count)
  }
  return { groups, totals, depth, needle }
}

export function PlaylistHierarchy<T extends Entry>({
  library,
  entries,
  renderItem,
  onCreate,
  onNewFolder,
  createDisabled = false,
  showCounts = true,
  search = '',
  renderFolder,
  rootId = null,
  collapsed,
  onToggle,
}: {
  library: Library
  entries: readonly T[]
  renderItem: (entry: T) => ReactNode
  onCreate?: (folderId: string) => void
  onNewFolder?: (parentId: string) => void
  createDisabled?: boolean
  showCounts?: boolean
  search?: string
  renderFolder?: (folder: PlaylistFolder) => ReactNode
  rootId?: string | null
  collapsed?: ReadonlySet<string>
  onToggle?: (folderId: string) => void
}) {
  const read = usePlaylistFolders(library)
  const tree = read.data
  const { groups, totals, depth, needle } = playlistHierarchyGroups(
    tree,
    entries,
    search,
    Boolean(onCreate),
  )
  function branch(parentId: string | null): ReactNode {
    return (
      <>
        {tree?.folders
          .filter((f) => f.parentId === parentId && totals.has(f.id))
          .map((folder) => {
            const count = totals.get(folder.id) ?? 0
            const hasChildren =
              count > 0 ||
              tree.folders.some(
                (f) => f.parentId === folder.id && totals.has(f.id),
              )
            const content = (
              <>
                {folderLabel(folder.name)}
                {showCounts && (
                  <span className="ds-muted">
                    {formatItemCount(count, {
                      one: 'playlist',
                      other: 'playlists',
                    })}
                  </span>
                )}
              </>
            )
            return (
              <Branch
                key={folder.id}
                folder={folder}
                hasChildren={hasChildren}
                open={collapsed ? !collapsed.has(folder.id) : undefined}
                onToggle={onToggle ? () => onToggle(folder.id) : undefined}
                action={(toggle) =>
                  renderFolder ? (
                    renderFolder(folder)
                  ) : hasChildren ? (
                    <button
                      type="button"
                      className="ds-menu-item"
                      onClick={toggle}
                    >
                      {content}
                    </button>
                  ) : (
                    content
                  )
                }
                extra={
                  onCreate && (
                    <>
                      {onNewFolder && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          icon
                          hit="touch"
                          disabled={createDisabled}
                          aria-label={'New folder in ' + folder.name}
                          title={'New folder in ' + folder.name}
                          onClick={() => onNewFolder(folder.id)}
                        >
                          <FolderPlus className="ds-i" aria-hidden />
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        icon
                        hit="touch"
                        disabled={createDisabled}
                        aria-label={'New playlist in ' + folder.name}
                        title={'New playlist in ' + folder.name}
                        onClick={() => onCreate(folder.id)}
                      >
                        <Plus className="ds-i" aria-hidden />
                      </Button>
                    </>
                  )
                }
              >
                {branch(folder.id)}
              </Branch>
            )
          })}
        {groups.get(parentId)?.map((item) => (
          <div key={entryKey(item)} className="ds-playlist-leaf">
            {renderItem(item)}
          </div>
        ))}
      </>
    )
  }
  if (!tree?.folders.length)
    return (
      <>
        <FolderStatus read={read} />
        {entries.map((item) => (
          <Fragment key={entryKey(item)}>{renderItem(item)}</Fragment>
        ))}
      </>
    )
  return (
    <PlaylistTree key={library + ':' + needle} depth={depth}>
      {branch(rootId)}
    </PlaylistTree>
  )
}
