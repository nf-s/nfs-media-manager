'use client'

import { invalidatePublicPlaylistRows } from '@/utils/library-playlists'
import { useId, useState } from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  LibraryPlaylistEligibleSchema,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/library-playlists'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Notice } from '@repo/ui/components/ds/feedback'
import { formatCount } from '@repo/ui/lib/format'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import { useRecentPlaylists } from '@/hooks/useRecentPlaylists'
import { fetchApiData } from '@/utils/api'
import {
  addLibraryPlaylistEntries,
  checkLibraryPlaylistEntries,
  createLibraryPlaylist,
  fetchLibraryPlaylistPage,
  invalidateLibraryPlaylists,
  libraryItemCount,
  libraryPlaylistNouns,
  notInAppReason,
  outsideLibraryReason,
} from '@/utils/library-playlists'
import {
  BrowseSelectionDialog,
  BrowseSelectionEvidence,
} from './browse-selection-dialog'
import { useConfig } from './providers'
import { errorMessage } from './lastfm-sync'

type Props = {
  selection: BrowseSelection
  library: LibraryPlaylistLibrary
  /** How many selected rows are records in the app, when some are not. */
  records?: number
}

export function BrowseAddToPlaylist({ selection, library, records }: Props) {
  const [open, setOpen] = useState(false)
  const blocked =
    selection.libraryScope === 'outside'
      ? outsideLibraryReason
      : records === 0
        ? notInAppReason
        : undefined
  return (
    <>
      <Button
        type="button"
        disabled={blocked !== undefined}
        title={blocked}
        onClick={() => setOpen(true)}
      >
        Add to playlist
      </Button>
      {open && (
        <DestinationDialog
          selection={selection}
          library={library}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

export function DestinationDialog({
  selection,
  library,
  onClose,
}: {
  library: LibraryPlaylistLibrary
  selection: Pick<
    BrowseSelection,
    'identity' | 'resolve' | 'count' | 'complete'
  >
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const instance = useId()
  const [chosen, setChosen] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const reviewed = useQuery({
    queryKey: ['playlist-selection', instance, selection.identity],
    queryFn: async ({ signal }) => {
      const ids = await selection.resolve()
      return fetchApiData(
        apiBaseUrl,
        '/api/v1/library-playlists/eligible',
        LibraryPlaylistEligibleSchema,
        {
          method: 'POST',
          body: JSON.stringify({ library, ids }),
          signal,
        },
      )
    },
    retry: false,
    gcTime: 0,
  })
  const eligible = reviewed.data?.ids
  const recent = useRecentPlaylists({ library, scope: 'library' }).flatMap(
    (row) => (row.source === 'library' ? [row.playlist] : []),
  )
  const options = useInfiniteQuery({
    queryKey: ['library-playlists', 'browse-destinations', library],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      fetchLibraryPlaylistPage(
        apiBaseUrl,
        { library, type: 'playlist', page: pageParam, size: 100 },
        signal,
      ),
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
  })
  const destinations = options.data?.pages.flatMap((page) => page.items) ?? []
  const remaining = destinations.filter(
    (row) => !recent.some((playlist) => playlist.id === row.id),
  )
  const destination =
    chosen === null
      ? destinations[0]
      : (recent.find((row) => row.id === chosen) ??
        destinations.find((row) => row.id === chosen))
  const newPlaylist = creating || (options.isSuccess && !destinations.length)
  const check = useQuery({
    queryKey: ['playlist-selection-check', instance, destination?.id],
    queryFn: ({ signal }) => {
      if (!destination || !eligible)
        throw new Error('Choose a destination playlist.')
      return checkLibraryPlaylistEntries(
        apiBaseUrl,
        destination.id,
        { ids: eligible },
        signal,
      )
    },
    enabled: Boolean(eligible?.length && destination && !newPlaylist),
    retry: false,
    gcTime: 0,
  })
  const add = useMutation({
    mutationFn: async () => {
      if (!eligible?.length) throw new Error(outsideLibraryReason)
      if (newPlaylist) {
        const result = await createLibraryPlaylist(apiBaseUrl, {
          library,
          type: 'playlist',
          name,
          selection: { ids: eligible },
        })
        return { playlist: result.playlist, ids: eligible }
      }
      if (!destination) throw new Error('Choose a destination playlist.')
      const result = await addLibraryPlaylistEntries(
        apiBaseUrl,
        destination.id,
        { ids: eligible },
        'skip',
        true,
      )
      if (!result.ids)
        throw new Error('The playlist addition could not be confirmed.')
      return { playlist: destination, ids: result.ids }
    },
    onSuccess: ({ playlist, ids }) => {
      void invalidateLibraryPlaylists(client, playlist.id)
      if (library === 'tracks') void invalidatePublicPlaylistRows(client)
      selection.complete({
        message: `Added ${libraryItemCount(library, ids.length)} to ${playlist.name}`,
        ids,
      })
      onClose()
    },
  })
  const present = check.data?.present ?? 0
  const failure =
    add.error ??
    reviewed.error ??
    options.error ??
    (!newPlaylist && check.error)
  return (
    <BrowseSelectionDialog
      title="Add to playlist"
      onClose={onClose}
      pending={add.isPending}
    >
      <p>{libraryItemCount(library, selection.count)} selected</p>
      <label>
        Playlist{' '}
        <Select
          aria-label="Destination playlist"
          disabled={add.isPending || options.isPending}
          value={newPlaylist ? '' : (destination?.id ?? '')}
          onChange={(event) => {
            setCreating(!event.target.value)
            setChosen(event.target.value || null)
          }}
        >
          {recent.length > 0 && (
            <optgroup label="Recently added to">
              {recent.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </optgroup>
          )}
          {remaining.map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
          <option value="">New playlist…</option>
        </Select>
      </label>
      {options.hasNextPage && (
        <Button
          size="xs"
          disabled={options.isFetchingNextPage || add.isPending}
          onClick={() => void options.fetchNextPage()}
        >
          More playlists
        </Button>
      )}
      {newPlaylist && (
        <label>
          Playlist name{' '}
          <Input
            value={name}
            maxLength={200}
            disabled={add.isPending}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      )}
      {eligible && eligible.length !== selection.count && (
        <p>
          {libraryItemCount(library, eligible.length)} in the library can be
          added.
        </p>
      )}
      {eligible && eligible.length > 0 && (newPlaylist || check.data) && (
        <p className="ds-muted">
          {present && !newPlaylist
            ? `${formatCount(present)} already in this playlist · ${formatCount(eligible.length - present)} to add`
            : `All selected ${libraryPlaylistNouns[library].other} will be added.`}
        </p>
      )}
      {eligible && (
        <BrowseSelectionEvidence
          label={
            eligible.length === selection.count
              ? 'Selected IDs'
              : 'Eligible IDs'
          }
          ids={eligible}
          table={library}
          identityLabel="Title"
        />
      )}
      {failure && (
        <Notice tone="danger">
          {errorMessage(failure, 'Could not update this playlist.')}
        </Notice>
      )}
      <div className="ds-actions">
        <Button onClick={onClose} disabled={add.isPending}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={
            add.isPending ||
            !eligible?.length ||
            (newPlaylist
              ? !name.trim()
              : !check.data || present === eligible.length)
          }
          onClick={() => add.mutate()}
        >
          Add to playlist
        </Button>
      </div>
    </BrowseSelectionDialog>
  )
}
