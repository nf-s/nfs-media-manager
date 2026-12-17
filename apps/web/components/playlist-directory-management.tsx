'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderPlus,
  LayoutGrid,
  ListMusic,
  Pencil,
  X,
} from 'lucide-react'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import type {
  PlaylistFolder,
  PlaylistFolderChange,
  PlaylistFolderTree,
} from '@repo/schemas/playlist-folders'
import type { PlaylistSummary } from '@repo/schemas/tracks'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { clientQueryDefaults } from '@/utils/query-cache'
import { libraryPlaylistNouns } from '@/utils/library-playlists'
import { ActionMenu } from './action-menu'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import { errorMessage } from './lastfm-sync'
import {
  directoryFolderPath,
  PlaylistFolderCount,
  PlaylistFolderDisclosure,
  PlaylistFolderField,
  PlaylistHierarchy,
  playlistFolderHref,
  usePlaylistFolderMutation,
} from './playlist-folders'
import { playlistSourceLabel } from '@/utils/playlist-sync'
import {
  playlistDirectoryPage,
  type PlaylistDirectoryScope,
} from './playlist-directory-window'
import { useReportResult } from './result-line'

const noun = { one: 'playlist', other: 'playlists' }

type Target = {
  id: string
  name: string
  origin: 'folder' | 'library' | 'imported'
}

export type DirectoryFolderDialog =
  | { action: 'create'; parentId: string | null }
  | { action: 'rename' | 'remove' | 'fill'; folder: PlaylistFolder }
  | { action: 'move'; target: Target; parentId: string | null }
  | {
      action: 'move-selection'
      count: number
      resolve: () => Promise<string[]>
    }

export { directoryFolderPath }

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

function playlistIsAt(
  tree: PlaylistFolderTree | undefined,
  target: Target,
  folderId: string | null,
) {
  if (target.origin === 'folder')
    return (
      tree?.folders.find(({ id }) => id === target.id)?.parentId === folderId
    )
  return (
    (tree?.members.find(
      (member) =>
        member.origin === target.origin && member.playlistId === target.id,
    )?.folderId ?? null) === folderId
  )
}

export function DirectoryFolderHeading({
  folder,
  expanded,
  selected,
  showCount,
  playlistCount,
  onToggle,
  onLocate,
  onNewPlaylist,
  onDialog,
}: {
  folder: PlaylistFolder
  expanded: boolean
  selected?: boolean
  showCount: boolean
  playlistCount?: number
  onToggle: () => void
  onLocate: () => void
  onNewPlaylist: (anchor: HTMLElement) => void
  onDialog: (dialog: DirectoryFolderDialog) => void
}) {
  return (
    <div className="playlist-folder-heading" data-directory-folder={folder.id}>
      <PlaylistFolderDisclosure
        name={folder.name}
        expanded={expanded}
        onToggle={onToggle}
      />
      <Folder className="ds-i" aria-hidden="true" />
      <button
        className="ds-cell-title ds-truncate playlist-folder-label"
        type="button"
        title={folder.name}
        aria-current={selected || undefined}
        onClick={onLocate}
      >
        {folder.name}
      </button>
      {playlistCount !== undefined && (
        <span className="ds-muted playlist-folder-summary">
          {formatItemCount(playlistCount, noun)}
        </span>
      )}
      <span className="ds-spacer" />
      {showCount && (
        <PlaylistFolderCount library={folder.library} folderId={folder.id} />
      )}
      <ActionMenu
        label={`Manage ${folder.name}`}
        sheet
        items={[
          {
            label: `Browse ${libraryPlaylistNouns[folder.library].other}`,
            href: playlistFolderHref(folder.library, folder.id),
            icon: <LayoutGrid className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'Move to folder…',
            onSelect: () =>
              onDialog({
                action: 'move',
                target: { id: folder.id, name: folder.name, origin: 'folder' },
                parentId: folder.parentId,
              }),
            icon: <Folder className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'Rename',
            onSelect: () => onDialog({ action: 'rename', folder }),
            icon: <Pencil className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'New subfolder',
            onSelect: () => onDialog({ action: 'create', parentId: folder.id }),
            icon: <FolderPlus className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'New playlist',
            onSelect: onNewPlaylist,
            icon: <ListMusic className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'Move playlists here',
            onSelect: () => onDialog({ action: 'fill', folder }),
            icon: <Folder className="ds-i" aria-hidden="true" />,
          },
          {
            label: 'Remove folder…',
            onSelect: () => onDialog({ action: 'remove', folder }),
            icon: <X className="ds-i" aria-hidden="true" />,
          },
        ]}
        trigger={(props) => (
          <Button
            {...props}
            type="button"
            variant="ghost"
            size="xs"
            icon
            hit="touch"
            aria-label={`Manage ${folder.name}`}
          >
            <Ellipsis className="ds-i" aria-hidden="true" />
          </Button>
        )}
      />
    </div>
  )
}

const pickerPageSize = 40

function MovePlaylistsHere({
  scope,
  folder,
  tree,
  chosen,
  onChoose,
}: {
  scope: PlaylistDirectoryScope
  folder: PlaylistFolder
  tree: PlaylistFolderTree | undefined
  chosen: ReadonlyMap<string, Target>
  onChoose: (target: Target) => void
}) {
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const result = useQuery({
    queryKey: [
      'playlists',
      'folder-move-picker',
      folder.library,
      search.trim(),
      page,
    ],
    queryFn: ({ signal }) =>
      playlistDirectoryPage(
        {
          ...scope,
          filters: {
            library: folder.library,
            q: search.trim(),
            playlistFolderLibrary: folder.library,
          },
          sortBy: 'name',
          direction: 'asc',
        },
        page,
        pickerPageSize,
        signal,
      ),
    ...clientQueryDefaults,
  })
  const entries = (result.data?.items ?? []).flatMap((row) => {
    const target = directoryPlaylistTarget(row)
    if (
      !target ||
      target.origin === 'folder' ||
      playlistIsAt(tree, target, folder.id)
    )
      return []
    return [
      {
        ...target,
        origin: target.origin,
        playlistId: target.id,
        source: playlistSourceLabel(row.source),
      },
    ]
  })
  return (
    <>
      <Input
        type="search"
        aria-label="Find a playlist or folder"
        placeholder="Find a playlist or folder"
        maxLength={200}
        value={search}
        onChange={(event) => {
          setSearch(event.target.value)
          setPage(1)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.preventDefault()
        }}
      />
      {result.isError ? (
        <Notice
          tone="danger"
          action={
            <Button size="xs" onClick={() => void result.refetch()}>
              Retry
            </Button>
          }
        >
          Could not load playlists.
        </Notice>
      ) : result.isPending ? (
        <State size="sm" title="Loading playlists…" />
      ) : entries.length ? (
        <PlaylistHierarchy
          library={folder.library}
          entries={entries}
          renderItem={(entry) => (
            <label className="ds-menu-item">
              <ListMusic className="ds-i" aria-hidden="true" />
              <span className="ds-truncate">{entry.name}</span>
              <span className="ds-muted">{entry.source}</span>
              <BrowseSelectionCheckbox
                checked={chosen.has(entry.id)}
                onChange={() => onChoose(entry)}
                aria-label={`Select ${entry.name}`}
              />
            </label>
          )}
        />
      ) : (
        <State size="sm" title="No playlists to move." />
      )}
      {(page > 1 || result.data?.hasMore) && (
        <div className="ds-actions">
          <Button
            type="button"
            size="xs"
            icon
            disabled={page === 1}
            aria-label="Previous page"
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft className="ds-i" aria-hidden="true" />
          </Button>
          <span className="ds-muted">Page {formatCount(page)}</span>
          <Button
            type="button"
            size="xs"
            icon
            disabled={!result.data?.hasMore}
            aria-label="Next page"
            onClick={() => setPage(page + 1)}
          >
            <ChevronRight className="ds-i" aria-hidden="true" />
          </Button>
        </div>
      )}
    </>
  )
}

async function resolveMoveTargets(
  ids: string[],
  scope: PlaylistDirectoryScope,
  signal: AbortSignal,
) {
  const targets: Target[] = []
  for (let offset = 0; offset < ids.length; offset += 100) {
    const results = await playlistDirectoryPage(scope, 1, 100, signal, {
      ids: JSON.stringify(ids.slice(offset, offset + 100)),
    })
    for (const playlist of results.items) {
      const target = directoryPlaylistTarget(playlist)
      if (target) targets.push(target)
    }
  }
  if (targets.length !== ids.length)
    throw new Error(
      'The selection changed. Close this dialog and select the playlists again.',
    )
  return targets
}

export function PlaylistDirectoryFolderDialog({
  dialog,
  library,
  tree,
  scope,
  onClose,
  onSuccess,
}: {
  dialog: DirectoryFolderDialog
  library: LibraryPlaylistLibrary
  tree: PlaylistFolderTree | undefined
  scope: PlaylistDirectoryScope
  onClose: () => void
  onSuccess: (parentId: string | null) => void
}) {
  const id = useId()
  const nameInput = useRef<HTMLInputElement>(null)
  const mutation = usePlaylistFolderMutation(library)
  const report = useReportResult()
  const [error, setError] = useState<string>()
  const [name, setName] = useState(
    dialog.action === 'rename' ? dialog.folder.name : '',
  )
  const [parentId, setParentId] = useState(
    dialog.action === 'create' || dialog.action === 'move'
      ? dialog.parentId
      : null,
  )
  const [chosen, setChosen] = useState(new Map<string, Target>())
  const [showTargets, setShowTargets] = useState(false)
  const bulk = useQuery({
    queryKey: ['playlists', 'move-selection', id],
    queryFn: async ({ signal }) =>
      dialog.action === 'move-selection'
        ? resolveMoveTargets(await dialog.resolve(), scope, signal)
        : [],
    enabled: dialog.action === 'move-selection',
    retry: false,
  })
  const targets =
    dialog.action === 'move'
      ? [dialog.target]
      : dialog.action === 'move-selection'
        ? (bulk.data ?? [])
        : [...chosen.values()]
  const movingTo = dialog.action === 'fill' ? dialog.folder.id : parentId
  const moving =
    dialog.action === 'move' ||
    dialog.action === 'move-selection' ||
    dialog.action === 'fill'
  const naming = dialog.action === 'create' || dialog.action === 'rename'
  const taken =
    naming &&
    Boolean(
      tree?.folders.some(
        (folder) =>
          folder.name.toLowerCase() === name.trim().toLowerCase() &&
          (dialog.action !== 'rename' || dialog.folder.id !== folder.id),
      ),
    )
  const invalidTarget =
    moving &&
    targets.length > 0 &&
    targets.every((target) => playlistIsAt(tree, target, movingTo))
  const folderName = (folderId: string | null) =>
    tree?.folders.find((folder) => folder.id === folderId)?.name ?? 'Playlists'
  const title =
    dialog.action === 'create'
      ? 'New folder'
      : dialog.action === 'rename'
        ? 'Rename'
        : dialog.action === 'remove'
          ? 'Remove folder?'
          : dialog.action === 'fill'
            ? `Move playlists to ${dialog.folder.name}`
            : 'Move to folder'
  const submit =
    dialog.action === 'create'
      ? 'Create'
      : dialog.action === 'rename'
        ? 'Rename'
        : dialog.action === 'remove'
          ? 'Remove folder'
          : 'Move'
  useEffect(() => {
    nameInput.current?.focus({ preventScroll: true })
    nameInput.current?.select()
  }, [])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      mutation.isPending ||
      (naming && (!name.trim() || taken)) ||
      (moving && (!targets.length || invalidTarget))
    )
      return
    let next: PlaylistFolderChange
    let message: string
    let reveal: string | null
    if (dialog.action === 'create') {
      next = { action: 'create', name: name.trim(), parentId }
      message = `Created “${next.name}” in ${folderName(parentId)}.`
      reveal = parentId
    } else if (dialog.action === 'rename') {
      next = { action: 'rename', id: dialog.folder.id, name: name.trim() }
      message = `Renamed “${dialog.folder.name}” to “${next.name}”.`
      reveal = dialog.folder.parentId
    } else if (dialog.action === 'remove') {
      next = { action: 'remove', id: dialog.folder.id }
      message = 'Folder removed. Playlists kept.'
      reveal = dialog.folder.parentId
    } else {
      const changed = targets.filter(
        (target) => !playlistIsAt(tree, target, movingTo),
      )
      const folders = changed.flatMap((target) =>
        target.origin === 'folder' ? [target.id] : [],
      )
      const playlists = changed.flatMap((target) =>
        target.origin === 'folder'
          ? []
          : [{ playlistId: target.id, origin: target.origin }],
      )
      next = { action: 'move', folders, playlists, parentId: movingTo }
      const moved = folders.length
        ? `“${changed[0]?.name}”`
        : formatItemCount(playlists.length, noun)
      message = `Moved ${moved} to ${folderName(movingTo)}.`
      reveal = movingTo
    }
    setError(undefined)
    try {
      const { undo } = await mutation.mutateAsync(next)
      report({
        text: message,
        undo: undo
          ? async () => {
              await mutation.mutateAsync(undo)
            }
          : undefined,
      })
      onSuccess(reveal)
    } catch (failure) {
      setError(errorMessage(failure, 'Could not save the folder change.'))
    }
  }

  return (
    <BrowseSelectionDialog
      title={title}
      onClose={onClose}
      pending={mutation.isPending}
    >
      <form
        className="ds-pop-form playlist-folder-form"
        onSubmit={(event) => void save(event)}
      >
        {naming && (
          <div className="ds-field">
            <Label htmlFor={id}>Name</Label>
            <Input
              id={id}
              ref={nameInput}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
              aria-invalid={taken || undefined}
            />
            {taken && (
              <span className="ds-help" role="alert">
                A folder with this name exists.
              </span>
            )}
          </div>
        )}
        {dialog.action === 'remove' && (
          <p>
            Move the contents of “{dialog.folder.name}” to{' '}
            {folderName(dialog.folder.parentId)}. All playlists will be kept.
          </p>
        )}
        {dialog.action === 'move' && <p>{dialog.target.name}</p>}
        {dialog.action === 'move-selection' &&
          (bulk.isError ? (
            <Notice
              tone="danger"
              action={
                <Button size="xs" onClick={() => void bulk.refetch()}>
                  Retry
                </Button>
              }
            >
              {errorMessage(
                bulk.error,
                'Could not load the selected playlists.',
              )}
            </Notice>
          ) : bulk.isPending ? (
            <State size="sm" title="Loading selected playlists…" />
          ) : (
            <details
              onToggle={(event) => setShowTargets(event.currentTarget.open)}
            >
              <summary>{formatItemCount(dialog.count, noun)} selected</summary>
              {showTargets && (
                <PlaylistHierarchy
                  library={library}
                  entries={targets.flatMap((target) =>
                    target.origin === 'folder'
                      ? []
                      : [
                          {
                            playlistId: target.id,
                            origin: target.origin,
                            name: target.name,
                          },
                        ],
                  )}
                  renderItem={(target) => (
                    <span className="ds-menu-item">
                      <ListMusic className="ds-i" aria-hidden="true" />
                      {target.name}
                    </span>
                  )}
                />
              )}
            </details>
          ))}
        {(dialog.action === 'create' ||
          dialog.action === 'move' ||
          dialog.action === 'move-selection') && (
          <PlaylistFolderField
            library={library}
            value={parentId}
            onChange={setParentId}
            exclude={targets.flatMap((target) =>
              target.origin === 'folder' ? [target.id] : [],
            )}
          />
        )}
        {dialog.action === 'fill' && (
          <MovePlaylistsHere
            scope={scope}
            folder={dialog.folder}
            tree={tree}
            chosen={chosen}
            onChoose={(target) => {
              setChosen((previous) => {
                const next = new Map(previous)
                if (next.has(target.id)) next.delete(target.id)
                else next.set(target.id, target)
                return next
              })
            }}
          />
        )}
        {invalidTarget && (
          <Notice tone="attention">
            Already in this folder. Choose a different folder.
          </Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="ds-actions">
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant={dialog.action === 'remove' ? 'danger' : 'primary'}
            disabled={
              mutation.isPending ||
              (naming && (!name.trim() || taken)) ||
              (moving && (!targets.length || invalidTarget))
            }
          >
            {mutation.isPending ? 'Saving…' : submit}
          </Button>
        </div>
      </form>
    </BrowseSelectionDialog>
  )
}
