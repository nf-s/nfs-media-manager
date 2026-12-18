'use client'

import { useState, type ReactNode } from 'react'
import { Folder } from 'lucide-react'
import type { LibraryPlaylistLibrary } from '@repo/schemas/browse'
import type { SpotifyPlaylistImportDestination } from '@repo/schemas/tracks'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { Notice } from '@repo/ui/components/ds/feedback'
import { errorMessage } from './lastfm-sync'
import { useLibraryView } from './media-scope'
import { PlaylistDirectoryFolderDialog } from './playlist-directory-management'
import {
  playlistFolderPath,
  playlistParent,
  PlaylistFolderField,
  usePlaylistFolders,
} from './playlist-folders'
import { useConfig } from './providers'

export function PlaylistLocation({
  library,
  playlist,
  origin,
}: {
  library: LibraryPlaylistLibrary
  playlist: { id: string; name: string }
  origin: 'library' | 'imported'
}) {
  const { apiBaseUrl } = useConfig()
  const folders = usePlaylistFolders(library)
  const parentId = playlistParent(folders.data, origin, playlist.id)
  const [moving, setMoving] = useState(false)
  const close = () => setMoving(false)
  return (
    <>
      <Button
        type="button"
        size="md"
        onClick={() => setMoving(true)}
        title={playlistFolderPath(folders.data, parentId)}
      >
        <Folder className="ds-i" aria-hidden />
        Move to folder
      </Button>
      {moving && (
        <PlaylistDirectoryFolderDialog
          library={library}
          tree={folders.data}
          scope={{
            apiBaseUrl,
            filters: { library },
            sortBy: 'name',
            direction: 'asc',
          }}
          dialog={{
            action: 'move',
            target: { id: playlist.id, name: playlist.name, origin },
            parentId,
          }}
          onClose={close}
          onSuccess={close}
        />
      )}
    </>
  )
}

export function ImportedPlaylistLocation({
  playlist,
}: {
  playlist: { id: string; name: string }
}) {
  const library = useLibraryView() === 'album' ? 'albums' : 'tracks'
  return (
    <PlaylistLocation library={library} playlist={playlist} origin="imported" />
  )
}

export function PlaylistImportButton({
  children,
  description,
  disabled,
  feedback,
  onImport,
  primary = false,
  title,
  pending,
}: {
  children: string
  description: ReactNode
  disabled?: boolean
  feedback?: ButtonFeedback
  primary?: boolean
  title?: string
  pending: boolean
  onImport: (
    destination: SpotifyPlaylistImportDestination | undefined,
  ) => Promise<unknown>
}) {
  const library = useLibraryView() === 'album' ? 'albums' : 'tracks'
  const [choosing, setChoosing] = useState(false)
  const [folderId, setFolderId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState('')
  const tree = usePlaylistFolders(library, choosing)
  const available =
    folderId === null ||
    tree.data?.folders.some((folder) => folder.id === folderId)
  const close = () => setChoosing(false)
  async function submit() {
    if (submitting || pending) return
    setSubmitting(true)
    setFailure('')
    try {
      await onImport(folderId ? { library, folderId } : undefined)
      close()
    } catch (error) {
      setFailure(errorMessage(error, 'Could not queue the import. Try again.'))
      void tree.refetch()
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <>
      <Button
        type="button"
        variant={primary ? 'primary' : 'default'}
        disabled={disabled || submitting}
        feedback={feedback}
        title={title}
        aria-label={children}
        onClick={() => {
          setFailure('')
          setFolderId(null)
          setChoosing(true)
        }}
      >
        {children}
      </Button>
      {choosing && (
        <BrowseSelectionDialog
          title={children}
          onClose={close}
          pending={submitting}
          progress={feedback?.phase === 'pending' ? '' : 'Queuing import…'}
        >
          {description}
          <PlaylistFolderField
            library={library}
            value={folderId}
            disabled={pending}
            onChange={(id) => {
              setFolderId(id)
              setFailure('')
            }}
          />
          {!available ? (
            <Notice tone="danger">
              That folder is no longer available. Choose another folder or
              Playlists.
            </Notice>
          ) : (
            failure && <Notice tone="danger">{failure}</Notice>
          )}
          <div className="ds-selection-form-actions">
            <Button type="button" onClick={close}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={disabled || !available || pending}
              onClick={() => void submit()}
            >
              Import
            </Button>
          </div>
        </BrowseSelectionDialog>
      )}
    </>
  )
}
