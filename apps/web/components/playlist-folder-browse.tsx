'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import { Folder, ListMusic, Sparkles } from 'lucide-react'
import {
  PLAYLIST_FOLDER_FILTER_FIELD,
  type LibraryPlaylistLibrary,
  type BrowseFilter,
} from '@repo/schemas/browse'
import type { PlaylistFolderEvidence } from '@repo/schemas/playlist-folders'
import { Button } from '@repo/ui/components/ui/button'
import { Notice } from '@repo/ui/components/ds/feedback'
import type { PillMode } from '@repo/ui/components/ds/pill'
import { formatItemCount } from '@repo/ui/lib/format'
import {
  libraryPlaylistOptions,
  libraryItemCount,
  playlistLibraryForView,
  smartPlaylistHref,
} from '@/utils/library-playlists'
import { detailPageHref } from '@/utils/detail-inspector'
import { useDetailInspector } from './detail-inspector-context'
import { useLibraryView } from './media-scope'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import { FilterPanelSection } from './browse-filter-panel'
import { BrowseFilterPill } from './browse-controls'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import {
  FolderModes,
  PlaylistHierarchy,
  usePlaylistFolders,
  playlistFolderPath,
  usePlaylistFolderEvidence,
} from './playlist-folders'

export function PlaylistFolderFilters({
  library,
  filters,
  onChange,
}: {
  library: LibraryPlaylistLibrary
  filters: BrowseFilter[]
  onChange: (filters: BrowseFilter[]) => void
}) {
  const [shown, setShown] = useState(false)
  return (
    <FilterPanelSection
      title="Folders"
      icon={<Folder className="ds-i" aria-hidden />}
      count={
        filters.filter((f) => f.field === PLAYLIST_FOLDER_FILTER_FIELD).length
      }
      onToggle={setShown}
    >
      {shown && (
        <FolderModes library={library} filters={filters} onChange={onChange} />
      )}
    </FilterPanelSection>
  )
}

function FolderEvidence({
  library,
  folderId,
  name,
  close,
}: {
  library: LibraryPlaylistLibrary
  folderId: string
  name: string
  close: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const router = useRouter()
  const inspector = useDetailInspector()
  const query = usePlaylistFolderEvidence(library, folderId)
  const [failed, setFailed] = useState<string>()
  const data = query.data
  async function open(
    row: PlaylistFolderEvidence['playlists'][number],
    trigger: HTMLButtonElement,
  ) {
    if (row.type === 'smart') {
      try {
        const playlist = await client.fetchQuery(
          libraryPlaylistOptions(apiBaseUrl, row.playlistId),
        )
        if (playlist.view) {
          close()
          router.push(smartPlaylistHref(library, row.playlistId, playlist.view))
        }
      } catch {
        setFailed(row.name)
      }
    } else {
      const kind = row.origin === 'library' ? 'library-playlist' : 'playlist'
      close()
      if (inspector) inspector.open({ kind, id: row.playlistId }, trigger)
      else router.push(detailPageHref({ kind, id: row.playlistId }))
    }
  }
  return (
    <BrowseSelectionDialog title={name} onClose={close}>
      {query.isError ? (
        <Notice
          tone="danger"
          action={<ReadButton read={() => query.refetch()}>Retry</ReadButton>}
        >
          Could not load this folder.
        </Notice>
      ) : data ? (
        <>
          <p>
            {formatItemCount(data.entryCount, {
              one: 'entry',
              other: 'entries',
            })}{' '}
            across{' '}
            {formatItemCount(data.playlists.length, {
              one: 'playlist',
              other: 'playlists',
            })}
            .{' '}
            {formatItemCount(data.entryCount - data.itemCount, {
              one: 'repeated entry',
              other: 'repeated entries',
            })}{' '}
            removed. {libraryItemCount(library, data.itemCount)} total.
          </p>
          {failed && (
            <Notice tone="danger">
              Could not open “{failed}”. Select it to try again.
            </Notice>
          )}
          <PlaylistHierarchy
            library={library}
            rootId={folderId}
            entries={data.playlists}
            renderItem={(row) => (
              <button
                className="ds-menu-item"
                type="button"
                onClick={(event) => void open(row, event.currentTarget)}
              >
                {row.type === 'smart' ? (
                  <Sparkles className="ds-i" aria-hidden />
                ) : (
                  <ListMusic className="ds-i" aria-hidden />
                )}
                <span className="ds-truncate">{row.name}</span>
                <span className="ds-muted">
                  {row.type === 'smart'
                    ? 'Smart'
                    : row.origin === 'imported'
                      ? 'Imported'
                      : 'Playlist'}{' '}
                  · {libraryItemCount(library, row.itemCount)}
                </span>
              </button>
            )}
          />
        </>
      ) : (
        <span role="status">Loading playlists…</span>
      )}
      <div className="ds-selection-form-actions">
        <Button type="button" onClick={close}>
          Close
        </Button>
      </div>
    </BrowseSelectionDialog>
  )
}

export function PlaylistFolderChip({
  id,
  mode,
  label,
  onCycle,
  onRemove,
}: {
  id: string
  mode?: PillMode
  label: string
  onCycle: () => void
  onRemove: () => void
}) {
  const library = playlistLibraryForView(useLibraryView())
  const read = usePlaylistFolders(library)
  const [show, setShow] = useState(false)
  const name = read.data?.folders.some((f) => f.id === id)
    ? playlistFolderPath(read.data, id)
    : read.isPending
      ? '…'
      : 'Unavailable folder'
  return (
    <>
      <BrowseFilterPill
        mode={mode}
        title="Cycle Any / Required / Excluded"
        onActivate={onCycle}
        onRemove={onRemove}
        removeLabel={'Remove ' + name + ' filter'}
      >
        {label} · Folder: {name}
      </BrowseFilterPill>
      <Button
        size="xs"
        variant="ghost"
        type="button"
        aria-label={'Show playlists in ' + name}
        onClick={() => setShow(true)}
      >
        <ListMusic className="ds-i" aria-hidden />
        Show playlists
      </Button>
      {show && library && (
        <FolderEvidence
          library={library}
          folderId={id}
          name={name}
          close={() => setShow(false)}
        />
      )}
    </>
  )
}
