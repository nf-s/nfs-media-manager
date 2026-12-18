'use client'

import { useDeferredValue, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Folder, ListMusic } from 'lucide-react'
import { BrowseCountSchema } from '@repo/schemas/browse'
import type {
  PlaylistFolder,
  PlaylistFolderTree,
} from '@repo/schemas/playlist-folders'
import type { PlaylistSummary } from '@repo/schemas/tracks'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { PlaylistTree } from '@repo/ui/components/ds/playlist-folder'
import { Input } from '@repo/ui/components/ui/input'
import { listRowHeight, useCountedVirtualTable } from '@/hooks/useVirtualTable'
import { browseCountOptions } from '@/hooks/useVirtualBrowse'
import { fetchApiData } from '@/utils/api'
import { playlistSourceLabel } from '@/utils/playlist-sync'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import {
  directoryFolderPath,
  directoryPlaylistTarget,
  FolderStatus,
  playlistFolderPath,
  playlistParent,
  PlaylistFolderDisclosure,
  usePlaylistFolders,
  type Target,
} from './playlist-folders'
import {
  playlistDirectoryPage,
  usePlaylistDirectoryWindow,
  type PlaylistDirectoryScope,
} from './playlist-directory-window'
import { ReadButton } from './read-button'

const rowStyle = { height: 'var(--ds-row-media)' }

export function MovePlaylistsHere({
  scope,
  folder,
  tree: savedTree,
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
  const query = useDeferredValue(search.trim())
  const [expanded, setExpanded] = useState(new Set<string>())
  const folders = usePlaylistFolders(folder.library, !savedTree)
  const tree = savedTree ?? folders.data
  const request: PlaylistDirectoryScope = {
    ...scope,
    filters: {
      library: folder.library,
      q: query,
      playlistFolderLibrary: folder.library,
    },
    sortBy: 'name',
    direction: 'asc',
  }
  const params = new URLSearchParams(request.filters)
  const countOptions = browseCountOptions({
    apiBaseUrl: scope.apiBaseUrl,
    collection: 'playlists',
    params,
  })
  const count = useQuery({ ...countOptions, enabled: !query })
  const {
    window: searchWindow,
    countError,
    retryCount,
  } = useCountedVirtualTable({
    enabled: Boolean(query),
    deferCount: true,
    rowHeight: listRowHeight,
    headerHeight: 0,
    queryKey: ['playlists', 'browse', request.filters, 'name', 'asc'],
    countKey: countOptions.queryKey,
    loadCount: (signal) =>
      fetchApiData(
        scope.apiBaseUrl,
        `/api/v1/playlists/browse-count?${params}`,
        BrowseCountSchema,
        { signal },
      ),
    loadPage: (page, size, signal) =>
      playlistDirectoryPage(request, page, size, signal),
  })
  const directory = usePlaylistDirectoryWindow(
    query ? undefined : tree,
    expanded,
    count.data?.totalCount,
    request,
    'list',
    searchWindow,
    folder.id,
  )
  const groups = directory.groups
  const retries = query
    ? [
        ...(searchWindow.isError ? [searchWindow.retry] : []),
        ...(countError ? [retryCount] : []),
      ]
    : [
        ...(count.isError ? [count.refetch] : []),
        ...groups.flatMap((group) =>
          group.kind === 'items' ? group.retry : [],
        ),
      ]
  const busy = query
    ? searchWindow.isFetching
    : !tree || groups.some((group) => group.kind === 'items' && group.busy)
  const empty = query
    ? searchWindow.hasTotal && searchWindow.total === 0
    : Boolean(tree) &&
      groups.every((group) => group.kind === 'items' && group.known === 0)
  const depth = Math.max(
    1,
    ...(tree?.folders.map(
      (item) => directoryFolderPath(tree, item.id).length,
    ) ?? []),
  )
  function toggle(id: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function row(item: PlaylistSummary | undefined, index: number) {
    const target = item && directoryPlaylistTarget(item)
    if (!item || !target || target.origin === 'folder')
      return (
        <div key={index} className="ds-pop-slot" style={rowStyle}>
          <Skeleton width="100%" height="var(--ds-5)" />
        </div>
      )
    const parent = playlistParent(tree, target.origin, target.id)
    const unavailable = parent === folder.id
    const path = query ? playlistFolderPath(tree, parent) : undefined
    const Row = unavailable ? 'div' : 'label'
    return (
      <Row
        key={index}
        className="ds-menu-item"
        style={rowStyle}
        aria-disabled={unavailable || undefined}
        title={path ? `${path} / ${target.name}` : target.name}
      >
        <ListMusic className="ds-i" aria-hidden="true" />
        <span className="ds-row-main">
          <span className="ds-truncate" style={{ whiteSpace: 'nowrap' }}>
            {target.name}
          </span>
          {path && <span className="ds-row-by">{path}</span>}
        </span>
        <span className="ds-muted">
          {unavailable ? 'Already here' : playlistSourceLabel(item.source)}
        </span>
        {!unavailable && (
          <BrowseSelectionCheckbox
            checked={chosen.has(target.id)}
            onChange={() => onChoose(target)}
            aria-label={`Select ${target.name}`}
          />
        )}
      </Row>
    )
  }
  function indent(level: number) {
    return {
      paddingInlineStart: `calc(${level} * clamp(0%, (100cqi - var(--ds-rail) - var(--ds-8)) / var(--ds-folder-levels), var(--ds-folder-step)))`,
    }
  }
  return (
    <>
      <Input
        type="search"
        aria-label="Find a playlist or folder"
        placeholder="Find a playlist or folder"
        maxLength={200}
        value={search}
        disabled={!tree}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.preventDefault()
        }}
      />
      {!tree && <FolderStatus read={folders} />}
      {retries.length > 0 && (
        <Notice
          tone="danger"
          action={
            <ReadButton
              size="xs"
              read={() => Promise.all(retries.map((retry) => retry()))}
            >
              Retry
            </ReadButton>
          }
        >
          Could not load playlists.
        </Notice>
      )}
      <div
        className="ds-pop-list"
        ref={searchWindow.scroller}
        onScroll={searchWindow.onScroll}
        role="region"
        aria-label="Playlists to move"
        aria-busy={busy}
        tabIndex={0}
      >
        {empty ? (
          <State size="sm" title="No playlists to move." />
        ) : query ? (
          <>
            <div aria-hidden style={{ height: searchWindow.padTop }} />
            {searchWindow.slots.map(({ item, index }) => row(item, index))}
            <div aria-hidden style={{ height: searchWindow.padBottom }} />
          </>
        ) : (
          <PlaylistTree depth={depth}>
            {groups.map((group) => {
              if (group.kind === 'folder') {
                const item = group.folder
                const hasChildren =
                  group.playlistCount > 0 ||
                  tree?.folders.some((child) => child.parentId === item.id)
                return (
                  <div
                    key={`folder-${item.id}`}
                    className="ds-playlist-line"
                    style={{ ...rowStyle, ...indent(group.depth) }}
                  >
                    {hasChildren ? (
                      <PlaylistFolderDisclosure
                        name={item.name}
                        expanded={expanded.has(item.id)}
                        onToggle={() => toggle(item.id)}
                      />
                    ) : (
                      <span className="ds-playlist-spacer" aria-hidden />
                    )}
                    <button
                      type="button"
                      className="ds-menu-item"
                      disabled={!hasChildren}
                      onClick={() => toggle(item.id)}
                    >
                      <Folder className="ds-i" aria-hidden="true" />
                      <span
                        className="ds-truncate"
                        style={{ whiteSpace: 'nowrap' }}
                      >
                        {item.name}
                      </span>
                    </button>
                  </div>
                )
              }
              return (
                <div
                  key={`contents-${group.parentId ?? 'root'}`}
                  style={indent(group.depth)}
                >
                  <div aria-hidden style={{ height: group.padTop }} />
                  {group.emptyFolder ? (
                    <div className="ds-pop-slot ds-muted" style={rowStyle}>
                      No playlists in this folder.
                    </div>
                  ) : (
                    group.slots.map(({ item, index }) => row(item, index))
                  )}
                  <div aria-hidden style={{ height: group.padBottom }} />
                </div>
              )
            })}
          </PlaylistTree>
        )}
      </div>
    </>
  )
}
