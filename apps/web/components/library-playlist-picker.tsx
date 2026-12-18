'use client'

import { shouldAutoFocusText } from '@repo/ui/lib/focus'
import {
  createContext,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  backgroundPopover,
  useBackgroundPopover,
} from '@/hooks/use-background-dialog'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  FolderPlus,
  ListMusic,
  Plus,
  Search,
} from 'lucide-react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import Link from 'next/link'
import type {
  LibraryPlaylistDuplicates,
  LibraryPlaylistEligible,
  LibraryPlaylistEntryCheck,
  LibraryPlaylistPage,
  LibraryPlaylistSummary,
  RecentPlaylists,
} from '@repo/schemas/library-playlists'
import type { PlaylistSummary, TrackDetail } from '@repo/schemas/tracks'
import {
  Button,
  ButtonFeedbackLabel,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { MoreRows } from './browse-items'
import { ReadButton } from './read-button'
import { PickerDuplicatesStep } from './playlist-duplicates-step'
import {
  PlaylistAdmissionConfirmation,
  PlaylistAdmissionError,
} from './playlist-library-admission'
import { useConfig } from './providers'
import { useAnchoredPopover } from './action-menu'
import { useReportResult, type ResultReport } from './result-line'
import { errorMessage } from './lastfm-sync'
import {
  BrowseSelectionEvidence,
  useBrowseSelectionIdentities,
} from './browse-selection-dialog'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import {
  RecentSpotifyPlaylistRow,
  SpotifyDuplicatesStep,
  type SpotifyDestination,
  type TrackPlayback,
  useAddToPlaylist,
  useImportedPlaylistMatches,
} from './playlist-addition-controls'
import {
  PlaylistFolderField,
  PlaylistHierarchy,
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
  usePlaylistFolderMutation,
} from './playlist-folders'
import {
  PENDING_ADDITION_TRACK_MAX,
  PendingAdditionUndoSchema,
} from '@repo/schemas/playlist-sync'
import { formatCount } from '@repo/ui/lib/format'
import { playlistHref } from '@/utils/playlist-links'
import { invalidatePlaylists } from '@/utils/playlist-sync'
import { fetchApiData } from '@/utils/api'
import { useRecentPlaylists } from '@/hooks/useRecentPlaylists'
import { trackDetailOptions } from '@/utils/detail-queries'
import { scopedHref } from '@/utils/media-scope'
import {
  addLibraryPlaylistEntries,
  additionResultText,
  checkLibraryPlaylistEntries,
  createButtonLabel,
  createdResultText,
  createLibraryPlaylist,
  deleteLibraryPlaylist,
  fetchLibraryPlaylistPage,
  invalidateLibraryPlaylists,
  invalidatePublicPlaylistRows,
  libraryDetailKinds,
  libraryItemCount,
  libraryPlaylistPickerKey,
  notInAppReason,
  outsideLibraryReason,
  pickerHeading,
  playlistNameTaken,
  selectionRejection,
  selectionSubject,
  singleItemId,
  singleTitle,
  subjectName,
  undoLibraryPlaylistAddition,
  type PlaylistSubject,
} from '@/utils/library-playlists'
import { playedSpotifyTrackId } from '@/utils/playback-catalog'
import { canMatchTrackToSpotify } from './track-spotify-match-action'

const PAGE_SIZE = 25

export type PlaylistDestination = RecentPlaylists['items'][number]

export type PlaylistPickerPlayback = Omit<TrackPlayback, 'spotifyTrackId'> & {
  /** Null when the loaded track has no Spotify recording its Play can use. */
  spotifyTrackId?: string | null
  onMatchSpotifyTrack?: () => void
}

/** Row menus and the selection bar share the current writable destination. */
export const FirstPlaylistContext = createContext<
  PlaylistDestination | undefined
>(undefined)

type PickerStep =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'folder'; parentId: string | null; back: 'new' | 'list' }
  | {
      kind: 'duplicates'
      playlist: LibraryPlaylistSummary
      /** Null for one item the list already shows as added. */
      check: LibraryPlaylistEntryCheck | null
    }

type Addition = {
  playlist: LibraryPlaylistSummary
  duplicates: LibraryPlaylistDuplicates
}

type DestinationWrite =
  | { kind: 'add'; addition: Addition }
  | { kind: 'create'; name: string; folderId: string | null }

type Step =
  | PickerStep
  | { kind: 'admission'; destination: DestinationWrite; previous: PickerStep }

/** A Browse range is resolved only while its picker is open. */
type BrowseSubject = Pick<PlaylistSubject, 'library' | 'count'> & {
  resolve: (signal: AbortSignal) => Promise<LibraryPlaylistEligible>
  complete: BrowseSelection['complete']
  admit?: (id: string) => Promise<string>
  admitted?: () => void
  matchTrack?: (track: TrackDetail) => void
}

/**
 * Add to playlist: the list of a library's playlists with New playlist…
 * first, the name of a new one, or what to do with items already there. For
 * tracks or one album it also lists the Spotify playlists that accept them, so
 * both kinds of destination are chosen in the same list. It is a popover on
 * the button that opened it: the selection bar's button, or the More button
 * of the row whose menu chose Add to playlist… (`sheet`, a sheet at the bottom
 * of a phone screen). With `id` the button opens it as its `popoverTarget`;
 * `showOnMount` opens it at once, as after a menu.
 */
export function LibraryPlaylistPicker({
  id,
  subject,
  anchor,
  sheet = false,
  showOnMount = false,
  suggestedName = '',
  excludePlaylistId,
  prepare,
  onOpenChange,
  onAdded,
  playlistEntryKey,
  spotifyItemId,
  spotifyTrackId,
  similar,
  onMatchSpotifyTrack,
}: PlaylistPickerPlayback & {
  id?: string
  subject: PlaylistSubject | BrowseSubject
  /**
   * Runs before the items are added and gives the subject to add, as when an
   * item outside the library is added to the library first.
   */
  prepare?: () => Promise<PlaylistSubject>
  anchor: RefObject<HTMLElement | null>
  sheet?: boolean
  showOnMount?: boolean
  /** The name New playlist… suggests when there is no search text. */
  suggestedName?: string
  /** The playlist being viewed, which is left out. */
  excludePlaylistId?: string
  onOpenChange?: (open: boolean) => void
  /** After the items were added, as when a selection is cleared. */
  onAdded?: () => void
  playlistEntryKey?: string
  /**
   * The stored track or album a Spotify playlist receives in place of the
   * subject's library ID, as for an item outside the library or the track
   * playback stored the playing recording as. Adding it to a Spotify playlist
   * leaves it outside the library.
   */
  spotifyItemId?: string
}) {
  const ownId = useId()
  const panelId = id ?? ownId
  const headingId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => setHost(document.body), [])
  useEffect(() => {
    if (host && showOnMount) panel.current?.showPopover()
  }, [host, showOnMount])
  useAnchoredPopover(anchor, panel, open, sheet)
  function close() {
    if (panel.current && backgroundPopover(panel.current)) {
      setOpen(false)
      onOpenChange?.(false)
      return
    }
    // A quick reopen can coalesce the two native toggle events.
    setOpen(false)
    panel.current?.hidePopover()
    if (anchor.current?.isConnected)
      anchor.current.focus({ preventScroll: true })
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Keys typed here never reach the row, the card or the page behind.
    event.stopPropagation()
    if (event.key !== 'Escape') return
    event.preventDefault()
    close()
  }
  if (!host) return null
  const content = {
    panel,
    headingId,
    suggestedName,
    excludePlaylistId,
    prepare,
    close,
    onAdded,
  }
  return createPortal(
    <div
      id={panelId}
      ref={panel}
      popover="auto"
      role="dialog"
      tabIndex={-1}
      aria-labelledby={headingId}
      className="ds-pop ds-pop-dialog"
      data-sheet={sheet ? '' : undefined}
      onToggle={(event) => {
        if (backgroundPopover(event.currentTarget)) return
        const next = event.newState === 'open'
        setOpen(next)
        onOpenChange?.(next)
      }}
      onKeyDown={onKeyDown}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {open &&
        ('resolve' in subject ? (
          <BrowsePickerContent {...content} browse={subject} />
        ) : (
          <ResolvedPickerContent
            {...content}
            subject={subject}
            spotifyItemId={spotifyItemId}
            playlistEntryKey={playlistEntryKey}
            spotifyTrackId={spotifyTrackId}
            similar={similar}
            onMatchSpotifyTrack={onMatchSpotifyTrack}
          />
        ))}
    </div>,
    host,
  )
}

/**
 * The selection bar's Add to playlist, which opens the picker for the
 * selection. `primary` where the bar has no Merge. With none of the ticked
 * rows in the library (PL-02), or a `blocked` reason, it is disabled and its
 * title says why. It is disabled while the selection's count is `counting`.
 */
export function AddToPlaylistButton({
  subject,
  suggestedName,
  primary = false,
  counting = false,
  blocked = null,
  onAdded,
}: {
  subject: PlaylistSubject | BrowseSubject
  suggestedName?: string
  primary?: boolean
  counting?: boolean
  blocked?: string | null
  onAdded?: () => void
}) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const reason =
    blocked ?? (!counting && subject.count === 0 ? outsideLibraryReason : null)
  return (
    <>
      <Button
        ref={button}
        variant={primary ? 'primary' : 'default'}
        disabled={reason !== null || counting}
        title={reason ?? undefined}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
      >
        Add to playlist
        <ChevronDown className="ds-i" data-size="sm" aria-hidden />
      </Button>
      <LibraryPlaylistPicker
        id={id}
        subject={subject}
        anchor={button}
        suggestedName={suggestedName}
        onOpenChange={setOpen}
        onAdded={onAdded}
      />
    </>
  )
}

type PickerContentProps = {
  subject: PlaylistSubject
  browse?: BrowseSubject
  eligibleIds?: readonly string[]
  outsideIds?: readonly string[]
  panel: RefObject<HTMLDivElement | null>
  headingId: string
  suggestedName: string
  excludePlaylistId?: string
  prepare?: () => Promise<PlaylistSubject>
  close: () => void
  onAdded?: () => void
}

function BrowsePickerContent({
  browse,
  ...content
}: Omit<PickerContentProps, 'subject'> & { browse: BrowseSubject }) {
  const { apiBaseUrl } = useConfig()
  const instance = useId()
  const admission = useRef({
    active: false,
    committed: new Map<string, string>(),
    refresh: browse.admitted,
  })
  useEffect(() => {
    const state = admission.current
    state.active = true
    return () => {
      state.active = false
      if (state.committed.size) state.refresh?.()
    }
  }, [])
  const reviewed = useQuery({
    queryKey: ['playlist-selection', instance],
    queryFn: ({ signal }) => browse.resolve(signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const ids = reviewed.data?.ids
  const outsideIds = reviewed.data?.outsideIds ?? []
  const selectedIds = reviewed.data?.selectedIds ?? ids ?? []
  const trackId =
    browse.library === 'tracks' && ids?.length === 1 ? ids[0] : undefined
  const track = useQuery({
    ...trackDetailOptions(apiBaseUrl, trackId ?? ''),
    enabled: trackId !== undefined,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const single = useBrowseSelectionIdentities(
    browse.library,
    selectedIds.length === 1 ? selectedIds : [],
    selectedIds.length === 1 && (trackId === undefined || track.isError),
  )
  if (!ids || !selectedIds.length)
    return (
      <>
        <div className="ds-pop-head" id={content.headingId}>
          Add to playlist
        </div>
        {reviewed.isPending ? (
          <div role="status" className="ds-pop-form">
            Checking selection…
          </div>
        ) : reviewed.isError ? (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={() => reviewed.refetch()}>
                Retry
              </ReadButton>
            }
          >
            {errorMessage(reviewed.error, 'Could not check the selection.')}
          </Notice>
        ) : (
          <Notice>
            {reviewed.data?.selectedIds ? notInAppReason : outsideLibraryReason}
          </Notice>
        )}
      </>
    )
  const loadedTrack = trackId ? track.data : undefined
  const spotifySubject = selectionSubject(
    browse.library,
    ids,
    trackId && loadedTrack
      ? [{ id: trackId, title: loadedTrack.title }]
      : (single.data?.items ?? []),
  )
  const subject = outsideIds.length
    ? {
        ...spotifySubject,
        count: selectedIds.length,
        title:
          selectedIds.length === 1
            ? (single.data?.items[0]?.title ?? null)
            : null,
      }
    : spotifySubject
  const admit = browse.admit
  async function prepare(): Promise<PlaylistSubject> {
    if (!admit) return subject
    const state = admission.current
    const failures: { id: string; message: string }[] = []
    for (const id of outsideIds) {
      if (!state.active) break
      if (state.committed.has(id)) continue
      try {
        state.committed.set(id, await admit(id))
        if (!state.active) state.refresh?.()
      } catch (error) {
        failures.push({
          id,
          message: errorMessage(error, 'Could not add to the library.'),
        })
      }
    }
    if (!state.active) throw new Error('The playlist picker was closed.')
    if (failures.length)
      throw new PlaylistAdmissionError(failures, state.committed.size)
    const preparedIds = [
      ...new Set(selectedIds.map((id) => state.committed.get(id) ?? id)),
    ]
    return {
      ...subject,
      selection: { ids: preparedIds },
      count: preparedIds.length,
    }
  }
  const admissionProps = outsideIds.length ? { outsideIds, prepare } : undefined
  if (trackId && (track.isFetching || track.isPending || track.isError))
    return (
      <PickerContent
        {...content}
        {...admissionProps}
        browse={browse}
        eligibleIds={reviewed.data?.selectedIds}
        subject={subject}
        spotifyCount={spotifySubject.count}
        recordingNotice={
          track.isError && !track.isFetching ? (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={() => track.refetch()}>
                  Retry
                </ReadButton>
              }
            >
              Could not check this track’s Spotify recording.
            </Notice>
          ) : (
            <Notice>Checking Spotify recording…</Notice>
          )
        }
      />
    )
  const matchTrack = browse.matchTrack
  return (
    <ResolvedPickerContent
      {...content}
      {...admissionProps}
      browse={browse}
      eligibleIds={reviewed.data?.selectedIds}
      subject={subject}
      spotifySubject={spotifySubject}
      spotifyTrackId={
        loadedTrack ? (playedSpotifyTrackId(loadedTrack) ?? null) : undefined
      }
      onMatchSpotifyTrack={
        loadedTrack &&
        matchTrack &&
        canMatchTrackToSpotify(
          loadedTrack,
          Boolean(loadedTrack.spotifyAlternate),
        )
          ? () => matchTrack(loadedTrack)
          : undefined
      }
    />
  )
}

function ResolvedPickerContent({
  spotifyItemId,
  playlistEntryKey,
  spotifyTrackId,
  similar,
  onMatchSpotifyTrack,
  spotifySubject,
  ...content
}: PickerContentProps &
  PlaylistPickerPlayback & {
    spotifyItemId?: string
    playlistEntryKey?: string
    spotifySubject?: PlaylistSubject
  }) {
  const { subject } = content
  const destinationSubject = spotifySubject ?? subject
  const itemId = singleItemId(destinationSubject)
  const mediaType = libraryDetailKinds[subject.library]
  if (spotifyTrackId === null)
    return (
      <PickerContent
        {...content}
        spotifyCount={destinationSubject.count}
        recordingNotice={
          <Notice
            action={
              onMatchSpotifyTrack && (
                <Button
                  size="xs"
                  aria-haspopup="dialog"
                  onClick={() => {
                    content.close()
                    onMatchSpotifyTrack()
                  }}
                >
                  Match to Spotify
                </Button>
              )
            }
          >
            This track has no Spotify recording to add.
          </Notice>
        }
      />
    )
  const destinationItem = spotifyItemId ?? itemId ?? playlistEntryKey
  const tracks =
    mediaType === 'track' &&
    'ids' in destinationSubject.selection &&
    destinationSubject.selection.ids.length > 1 &&
    destinationSubject.selection.ids.length <= PENDING_ADDITION_TRACK_MAX
      ? destinationSubject.selection.ids
      : undefined
  const target = destinationItem ?? tracks
  if (target && (mediaType === 'track' || mediaType === 'album'))
    return (
      <MusicPickerContent
        {...content}
        mediaType={mediaType}
        itemId={target}
        playlistEntryKey={playlistEntryKey}
        spotifyTrackId={spotifyTrackId}
        similar={similar}
        spotifySubject={destinationSubject}
        spotifyOnly={!itemId && !tracks && !content.prepare}
      />
    )
  return <PickerContent {...content} spotifyCount={destinationSubject.count} />
}

/** Library playlists and the Spotify playlists that accept the selection. */
export function MusicPickerContent({
  itemId,
  mediaType,
  playlistEntryKey,
  spotifyTrackId,
  similar,
  spotifyOnly,
  spotifySubject,
  ...content
}: PickerContentProps &
  TrackPlayback & {
    mediaType: 'album' | 'track'
    itemId: string | string[]
    playlistEntryKey?: string
    spotifyOnly: boolean
    spotifySubject: PlaylistSubject
  }) {
  const report = useReportResult()
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const spotify = useAddToPlaylist(mediaType, itemId, playlistEntryKey, {
    spotifyTrackId,
    similar,
  })
  return (
    <PickerContent
      {...content}
      spotifyOnly={spotifyOnly}
      spotifyCount={spotifySubject.count}
      spotify={{
        mediaType,
        control: spotify,
        choose: (playlist) =>
          spotify.destinations?.onChoose(playlist, (addition) => {
            const subject: PlaylistSubject =
              mediaType === 'album' && !addition.unlistedAlbum
                ? {
                    ...spotifySubject,
                    library: 'tracks',
                    title: null,
                    count: addition.added + addition.skipped,
                  }
                : spotifySubject
            const text =
              addition.added === 0
                ? `${subjectName(subject)} already in “${playlist.name}”. Skipped ${formatCount(addition.skipped)}.`
                : [
                    additionResultText(subject, playlist.name, {
                      ...addition,
                      repeated: 0,
                    }),
                    addition.repeated
                      ? `Repeated ${formatCount(addition.repeated)}.`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' ')
            report({
              text,
              action: {
                label: 'Open playlist',
                href: playlistHref(playlist.id),
              },
              undo:
                addition.added === 0
                  ? undefined
                  : async () => {
                      const result = await fetchApiData(
                        apiBaseUrl,
                        `/api/v1/playlists/${encodeURIComponent(playlist.id)}/pending-additions/batches/${encodeURIComponent(addition.batchId)}`,
                        PendingAdditionUndoSchema,
                        { method: 'DELETE' },
                      )
                      await invalidatePlaylists(client)
                      if (result.kept)
                        return `Removed ${formatCount(result.removed)}. Sync already processed ${formatCount(result.kept)}.`
                    },
            })
            content.close()
            content.onAdded?.()
          }),
      }}
    />
  )
}

function PickerContent({
  subject,
  browse,
  eligibleIds,
  outsideIds = [],
  panel,
  headingId,
  suggestedName,
  excludePlaylistId,
  prepare,
  close,
  onAdded,
  spotify,
  spotifyOnly = false,
  spotifyCount = subject.count,
  recordingNotice,
}: PickerContentProps & {
  spotifyOnly?: boolean
  spotifyCount?: number
  recordingNotice?: ReactNode
  spotify?: {
    mediaType: 'album' | 'track'
    control: ReturnType<typeof useAddToPlaylist>
    choose: (playlist: SpotifyDestination) => void
  }
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const report = useReportResult()
  const [step, setStep] = useState<Step>({ kind: 'list' })
  const [search, setSearch] = useState('')
  const [name, setName] = useState('')
  const [folderName, setFolderName] = useState('')
  const createFolder = usePlaylistFolderMutation(subject.library)
  const [folderId, setFolderId] = useState<string | null>(null)
  const [takenName, setTakenName] = useState<string | null>(null)
  const [browseCollapsed, setBrowseCollapsed] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const scroller = useRef<HTMLDivElement>(null)
  const scrollTop = useRef(0)
  const q = useDeferredValue(search.trim())
  const itemId = singleItemId(subject)
  const single = singleTitle(subject) !== null
  const destinations = spotify?.control.destinations
  const first = useContext(FirstPlaylistContext)
  const folders = usePlaylistFolders(subject.library)
  const recent = useRecentPlaylists({
    library: subject.library,
    scope: spotifyOnly ? 'spotify' : destinations ? 'both' : 'library',
    itemId,
    excludePlaylistId,
    enabled: !spotify || Boolean(destinations || spotify.control.notice),
  })
  const choices = useInfiniteQuery({
    queryKey: [
      ...libraryPlaylistPickerKey(subject.library, q, itemId),
      'hierarchy',
    ],
    enabled: !spotifyOnly,
    retry: false,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      fetchLibraryPlaylistPage(
        apiBaseUrl,
        {
          library: subject.library,
          type: 'playlist',
          q,
          page: pageParam,
          size: PAGE_SIZE,
          itemId,
        },
        signal,
      ),
    getNextPageParam: (page: LibraryPlaylistPage, _, pageNumber) =>
      page.hasMore ? pageNumber + 1 : undefined,
  })
  const imported = useImportedPlaylistMatches({
    library: subject.library,
    name: q,
    writable: true,
    enabled: Boolean(destinations),
  })

  const review = spotify?.control.review
  // Keep Escape inside the picker without opening a phone keyboard.
  useEffect(() => {
    const field = panel.current?.querySelector('input')
    const target = field
      ? shouldAutoFocusText()
        ? field
        : panel.current
      : panel.current?.querySelector<HTMLButtonElement>(
          'button:not([disabled])',
        )
    target?.focus({ preventScroll: true })
    if (step.kind === 'new' && target instanceof HTMLInputElement)
      target.select()
    if (scroller.current) scroller.current.scrollTop = scrollTop.current
  }, [panel, step.kind, review])

  function finish(result: ResultReport, ids?: string[]) {
    if (browse && ids && result.playlist && result.undo) {
      browse.complete({
        ids,
        message: result.text,
        playlist: { id: result.playlist.id, undo: result.undo },
      })
    } else {
      report(result)
      onAdded?.()
    }
    close()
  }

  const add = useMutation({
    mutationFn: async ({ playlist, duplicates }: Addition) => {
      const prepared = prepare ? await prepare() : subject
      const addition = await addLibraryPlaylistEntries(
        apiBaseUrl,
        playlist.id,
        prepared.selection,
        duplicates,
        browse ? true : undefined,
      )
      if (browse && !addition.ids)
        throw new Error('The playlist addition could not be confirmed.')
      return { addition, prepared }
    },
    onSuccess: ({ addition, prepared }, { playlist }) => {
      void invalidateLibraryPlaylists(client, playlist.id)
      if (subject.library === 'tracks')
        void invalidatePublicPlaylistRows(client)
      finish(
        {
          text: additionResultText(prepared, playlist.name, addition),
          playlist: { id: playlist.id, library: subject.library },
          undo: async () => {
            await undoLibraryPlaylistAddition(
              apiBaseUrl,
              playlist.id,
              addition.batchId,
            )
            await invalidateLibraryPlaylists(client, playlist.id)
          },
        },
        addition.ids,
      )
    },
  })
  const check = useMutation({
    mutationFn: (playlist: LibraryPlaylistSummary) =>
      checkLibraryPlaylistEntries(apiBaseUrl, playlist.id, subject.selection),
    onSuccess: (result, playlist) => {
      if (result.present === 0)
        submit({ kind: 'add', addition: { playlist, duplicates: 'skip' } })
      else
        setStep({
          kind: 'duplicates',
          playlist,
          check: outsideIds.length
            ? { ...result, total: subject.count }
            : result,
        })
    },
  })
  const create = useMutation({
    mutationFn: async ({
      name: playlistName,
      folderId,
    }: Extract<DestinationWrite, { kind: 'create' }>) => {
      const prepared = prepare ? await prepare() : subject
      const result = await createLibraryPlaylist(apiBaseUrl, {
        type: 'playlist',
        library: subject.library,
        name: playlistName,
        ...(folderId ? { folderId } : {}),
        selection: prepared.selection,
      })
      return { result, prepared }
    },
    onSuccess: ({ result: { playlist, addition }, prepared }) => {
      void invalidateLibraryPlaylists(client, playlist.id)
      if (subject.library === 'tracks')
        void invalidatePublicPlaylistRows(client)
      finish(
        {
          text: createdResultText(
            prepared,
            playlist.name,
            addition?.added ?? prepared.count,
          ),
          playlist: { id: playlist.id, library: subject.library },
          undo: async () => {
            await deleteLibraryPlaylist(apiBaseUrl, playlist.id)
            await invalidateLibraryPlaylists(client, playlist.id)
          },
        },
        'ids' in prepared.selection ? prepared.selection.ids : undefined,
      )
    },
    onError: (error, destination) => {
      if (playlistNameTaken(error)) setTakenName(destination.name.toLowerCase())
    },
  })
  const busy =
    createFolder.isPending ||
    add.isPending ||
    check.isPending ||
    create.isPending ||
    Boolean(spotify?.control.pendingDestination)

  useBackgroundPopover(
    panel,
    busy,
    createFolder.isPending
      ? 'Creating folder…'
      : create.isPending
        ? 'Creating playlist…'
        : check.isPending
          ? 'Checking playlist…'
          : (spotify?.control.pendingLabel ?? 'Adding to playlist…'),
  )

  function write(destination: DestinationWrite) {
    if (destination.kind === 'add') add.mutate(destination.addition)
    else create.mutate(destination)
  }

  function submit(destination: DestinationWrite) {
    if (outsideIds.length && step.kind !== 'admission')
      setStep({ kind: 'admission', destination, previous: step })
    else write(destination)
  }

  function choose(playlist: LibraryPlaylistSummary) {
    if (busy) return
    if (single && playlist.containsItem)
      setStep({ kind: 'duplicates', playlist, check: null })
    else if (
      single ||
      ('ids' in subject.selection && !subject.selection.ids.length)
    )
      submit({ kind: 'add', addition: { playlist, duplicates: 'skip' } })
    else check.mutate(playlist)
  }
  /** The phase of the request a playlist's row started. */
  function rowFeedback(id: string): ButtonFeedback | undefined {
    if (check.variables?.id === id) {
      if (check.isPending) return { phase: 'pending', label: 'Checking…' }
      if (check.isError)
        return {
          phase: 'failed',
          label: selectionRejection(check.error) ?? 'Could not check · retry',
        }
    }
    if (step.kind === 'list' && add.variables?.playlist.id === id) {
      if (add.isPending) return { phase: 'pending', label: 'Adding…' }
      if (add.isError)
        return {
          phase: 'failed',
          label: selectionRejection(add.error) ?? 'Could not add · retry',
        }
    }
    return undefined
  }

  const trimmed = name.trim()
  const known = choices.data?.pages.some((page) =>
    page.items.some(
      (item) => item.name.toLowerCase() === trimmed.toLowerCase(),
    ),
  )
  const taken =
    Boolean(trimmed) && (known || takenName === trimmed.toLowerCase())

  if (review)
    return (
      <SpotifyDuplicatesStep
        headingId={headingId}
        review={review}
        onBack={review.onCancel}
        onCancel={() => {
          review.onCancel()
          close()
        }}
      />
    )

  if (step.kind === 'admission') {
    const destination = step.destination
    const mutation = destination.kind === 'add' ? add : create
    return (
      <PlaylistAdmissionConfirmation
        headingId={headingId}
        library={subject.library}
        ids={outsideIds}
        destination={
          destination.kind === 'create'
            ? `Create “${destination.name}” in ${playlistFolderPath(folders.data, destination.folderId)}.`
            : `Add to “${destination.addition.playlist.name}”.`
        }
        action={
          destination.kind === 'create'
            ? 'Add to library and create playlist'
            : 'Add to library and playlist'
        }
        error={mutation.error}
        feedback={
          mutation.error instanceof PlaylistAdmissionError
            ? undefined
            : mutationFeedback(mutation, {
                pending: 'Adding…',
                success: 'Added',
                error: errorMessage(mutation.error, 'Could not add · retry'),
              })
        }
        busy={busy}
        onCancel={() => {
          mutation.reset()
          setStep(step.previous)
        }}
        onConfirm={() => {
          if (!busy) write(destination)
        }}
      />
    )
  }

  function newFolder(parentId: string | null) {
    createFolder.reset()
    setFolderName('')
    setStep({
      kind: 'folder',
      parentId,
      back: step.kind === 'new' ? 'new' : 'list',
    })
  }

  if (step.kind === 'folder') {
    const trimmedFolder = folderName.trim()
    const duplicate = Boolean(
      folders.data?.folders.some(
        (folder) => folder.name.toLowerCase() === trimmedFolder.toLowerCase(),
      ),
    )
    return (
      <PickerNewStep
        headingId={headingId}
        subject={subject}
        creatingFolder
        name={folderName}
        taken={duplicate}
        folder={
          <>
            <PlaylistFolderField
              library={subject.library}
              value={step.parentId}
              onChange={(parentId) => setStep({ ...step, parentId })}
            />
            {createFolder.isError && (
              <Notice tone="danger">
                {errorMessage(
                  createFolder.error,
                  'Could not create the folder.',
                )}
              </Notice>
            )}
          </>
        }
        onName={setFolderName}
        onBack={() => setStep({ kind: step.back })}
        onSubmit={() => {
          if (busy || duplicate || !trimmedFolder) return
          createFolder.mutate(
            { action: 'create', name: trimmedFolder, parentId: step.parentId },
            {
              onSuccess: ({ tree }) => {
                const created = tree.folders.find(
                  (folder) =>
                    folder.name === trimmedFolder &&
                    folder.parentId === step.parentId,
                )
                if (!created) return
                if (step.back === 'new') {
                  setFolderId(created.id)
                  setStep({ kind: 'new' })
                } else startCreate(created.id)
              },
            },
          )
        }}
      />
    )
  }

  if (step.kind === 'new')
    return (
      <PickerNewStep
        headingId={headingId}
        subject={subject}
        name={name}
        taken={taken}
        folder={
          <PlaylistFolderField
            library={subject.library}
            value={folderId}
            onChange={setFolderId}
            onNewFolder={newFolder}
            disabled={create.isPending}
          />
        }
        feedback={
          create.isError && playlistNameTaken(create.error)
            ? undefined
            : mutationFeedback(create, {
                pending: 'Creating…',
                success: 'Created',
                error:
                  selectionRejection(create.error) ??
                  errorMessage(create.error, 'Could not create · retry'),
              })
        }
        onName={setName}
        onBack={() => {
          create.reset()
          setStep({ kind: 'list' })
        }}
        onSubmit={() => {
          if (!trimmed || taken || create.isPending) return
          submit({ kind: 'create', name: trimmed, folderId })
        }}
      />
    )

  if (step.kind === 'duplicates')
    return (
      <PickerDuplicatesStep
        headingId={headingId}
        subject={subject}
        playlistName={step.playlist.name}
        check={step.check}
        feedback={(duplicates) =>
          add.variables?.duplicates === duplicates
            ? mutationFeedback(add, {
                pending: 'Adding…',
                success: 'Added',
                error: selectionRejection(add.error) ?? 'Could not add · retry',
              })
            : undefined
        }
        busy={add.isPending}
        onBack={() => {
          add.reset()
          setStep({ kind: 'list' })
        }}
        onCancel={close}
        onAdd={(duplicates) =>
          submit({
            kind: 'add',
            addition: { playlist: step.playlist, duplicates },
          })
        }
      />
    )

  const preferred =
    !q &&
    first &&
    first.playlist.id !== excludePlaylistId &&
    (first.source === 'library'
      ? !spotifyOnly && first.playlist.library === subject.library
      : Boolean(destinations))
      ? first
      : undefined
  const shortcuts = q
    ? []
    : recent.filter(
        (row) =>
          !preferred ||
          row.source !== preferred.source ||
          row.playlist.id !== preferred.playlist.id,
      )
  const pinned = preferred ? [preferred, ...shortcuts] : shortcuts
  type DestinationEntry =
    | {
        playlistId: string
        origin: 'library'
        name: string
        playlist: LibraryPlaylistSummary
      }
    | {
        playlistId: string
        origin: 'imported'
        name: string
        playlist: PlaylistSummary
      }
  const eligible = (id: string, source: PlaylistDestination['source']) =>
    id !== excludePlaylistId &&
    !pinned.some((row) => row.source === source && row.playlist.id === id)
  const rows: DestinationEntry[] = []
  for (const page of choices.data?.pages ?? []) {
    if (spotifyOnly) break
    for (const playlist of page.items) {
      if (eligible(playlist.id, 'library'))
        rows.push({
          playlistId: playlist.id,
          origin: 'library',
          name: playlist.name,
          playlist,
        })
    }
  }
  for (const page of imported.data?.pages ?? []) {
    if (!destinations) break
    for (const playlist of page.items) {
      if (eligible(playlist.id, 'spotify'))
        rows.push({
          playlistId: playlist.id,
          origin: 'imported',
          name: playlist.name,
          playlist,
        })
    }
  }
  rows.sort((left, right) => left.name.localeCompare(right.name))
  function startCreate(destination: string | null) {
    setFolderId(destination)
    setName(destination ? suggestedName : search.trim() || suggestedName)
    setTakenName(null)
    setStep({ kind: 'new' })
  }
  function libraryRow(playlist: LibraryPlaylistSummary, path?: string) {
    return (
      <PickerPlaylistRow
        key={`library:${playlist.id}`}
        subject={subject}
        playlist={playlist}
        folderPath={path}
        feedback={rowFeedback(playlist.id)}
        disabled={busy}
        onChoose={() => choose(playlist)}
      />
    )
  }
  function spotifyRow(
    playlist: SpotifyDestination,
    path?: string,
    trackCount?: number,
  ) {
    return (
      spotify &&
      destinations && (
        <RecentSpotifyPlaylistRow
          key={`imported:${playlist.id}`}
          playlist={playlist}
          folderPath={path}
          trackCount={trackCount}
          disabled={busy || destinations.busy(playlist.id)}
          pending={
            spotify.control.pendingDestination === playlist.id
              ? spotify.control.pendingLabel
              : undefined
          }
          onChoose={spotify.choose}
        />
      )
    )
  }
  function shortcut({ source, playlist }: PlaylistDestination) {
    const parent = playlistParent(
      folders.data,
      source === 'library' ? 'library' : 'imported',
      playlist.id,
    )
    const path = parent ? playlistFolderPath(folders.data, parent) : undefined
    return source === 'library'
      ? libraryRow(playlist, path)
      : spotifyRow(playlist, path)
  }
  return (
    <PickerListStep
      headingId={headingId}
      subject={subject}
      search={search}
      onSearch={(value) => {
        scrollTop.current = 0
        if (scroller.current) scroller.current.scrollTop = 0
        setSearchCollapsed(new Set())
        setSearch(value)
      }}
    >
      {recordingNotice}
      {browse &&
        browse.count !== subject.count &&
        'ids' in subject.selection && (
          <div className="ds-pop-form">
            <span>
              {libraryItemCount(subject.library, subject.count, browse.count)}{' '}
              {eligibleIds ? 'can be added.' : 'in the library can be added.'}
            </span>
            <BrowseSelectionEvidence
              label="Eligible IDs"
              ids={eligibleIds ?? subject.selection.ids}
              table={subject.library}
              identityLabel="Title"
            />
          </div>
        )}
      {subject.library === 'tracks' &&
        spotifyCount > PENDING_ADDITION_TRACK_MAX && (
          <Notice>
            Select up to {formatCount(PENDING_ADDITION_TRACK_MAX)} tracks to add
            to a Spotify playlist.
          </Notice>
        )}
      {destinations && outsideIds.length > 0 && (
        <Notice>
          Spotify playlists use the{' '}
          {libraryItemCount(subject.library, spotifyCount)} already in the
          library.
        </Notice>
      )}
      {spotify?.control.notice}
      <div
        className="ds-pop-list"
        ref={scroller}
        onScroll={(event) => {
          scrollTop.current = event.currentTarget.scrollTop
        }}
        role="region"
        aria-label="Playlists"
        aria-busy={
          (!spotifyOnly && choices.isFetching) ||
          (Boolean(destinations) && imported.isFetching)
        }
      >
        {preferred && (
          <div role="group" aria-label="Current playlist">
            <div className="ds-pop-head">Current playlist</div>
            {shortcut(preferred)}
          </div>
        )}
        {shortcuts.length > 0 && (
          <div role="group" aria-label="Recently added to">
            <div className="ds-pop-head">Recently added to</div>
            {shortcuts.map(shortcut)}
          </div>
        )}
        <div className="ds-pop-head">Playlists</div>
        {!spotifyOnly && (
          <PickerMenuItem
            icon={<Plus className="ds-i" data-size="sm" aria-hidden />}
            label="New playlist…"
            disabled={busy}
            onSelect={() => startCreate(null)}
          />
        )}
        {!spotifyOnly && (
          <PickerMenuItem
            icon={<FolderPlus className="ds-i" data-size="sm" aria-hidden />}
            label="New folder…"
            disabled={busy}
            onSelect={() => newFolder(null)}
          />
        )}
        <PlaylistHierarchy
          library={subject.library}
          entries={rows}
          renderItem={(row) =>
            row.origin === 'library'
              ? libraryRow(row.playlist)
              : spotifyRow(row.playlist, undefined, row.playlist.trackCount)
          }
          onCreate={spotifyOnly ? undefined : startCreate}
          onNewFolder={spotifyOnly ? undefined : newFolder}
          createDisabled={busy}
          showCounts={
            (spotifyOnly || (choices.isSuccess && !choices.hasNextPage)) &&
            (!destinations || (imported.isSuccess && !imported.hasNextPage))
          }
          search={q}
          collapsed={q ? searchCollapsed : browseCollapsed}
          onToggle={(id) =>
            (q ? setSearchCollapsed : setBrowseCollapsed)((current) => {
              const next = new Set(current)
              if (next.has(id)) next.delete(id)
              else next.add(id)
              return next
            })
          }
        />
        {((!spotifyOnly && choices.isPending) ||
          (destinations && imported.isPending) ||
          (spotify && !destinations && !spotify.control.notice)) && (
          <Skeleton width="70%" height={12} />
        )}
        {!spotifyOnly && choices.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton
                size="xs"
                read={() =>
                  choices.isFetchNextPageError
                    ? choices.fetchNextPage()
                    : choices.refetch()
                }
              >
                Retry
              </ReadButton>
            }
          >
            Could not load library playlists.
          </Notice>
        )}
        {destinations && imported.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton
                size="xs"
                read={() =>
                  imported.isFetchNextPageError
                    ? imported.fetchNextPage()
                    : imported.refetch()
                }
              >
                Retry
              </ReadButton>
            }
          >
            Could not load Spotify playlists.
          </Notice>
        )}
        {q &&
          !rows.length &&
          !choices.isError &&
          !imported.isError &&
          (spotifyOnly || choices.isSuccess) &&
          (!destinations || imported.isSuccess) && (
            <p className="ds-sortpop-none">No editable playlists match.</p>
          )}
        {!q &&
          spotify &&
          destinations &&
          imported.isSuccess &&
          imported.data.pages.every((page) => !page.items.length) && (
            <p className="ds-help">
              No imported playlist accepts{' '}
              {spotify.mediaType === 'album' ? 'albums' : 'tracks'}.{' '}
              <Link
                href={scopedHref(
                  '/imports/spotify-playlists',
                  spotify.mediaType,
                )}
              >
                Import a playlist you own or collaborate on
              </Link>
            </p>
          )}
        {((!spotifyOnly && choices.hasNextPage && !choices.isError) ||
          (destinations && imported.hasNextPage && !imported.isError)) && (
          <MoreRows
            count={1}
            loading={choices.isFetching || imported.isFetching}
            onVisible={() => {
              if (!spotifyOnly && choices.hasNextPage && !choices.isError)
                void choices.fetchNextPage()
              if (destinations && imported.hasNextPage && !imported.isError)
                void imported.fetchNextPage()
            }}
          />
        )}
      </div>
      <div className="ds-pop-form">
        {destinations && (
          <span className="ds-help">Only editable playlists appear here.</span>
        )}
        <span className="ds-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
        </span>
      </div>
    </PickerListStep>
  )
}

function PickerMenuItem({
  icon,
  label,
  hint,
  folderPath,
  disabled,
  onSelect,
}: {
  icon: ReactNode
  label: string
  hint?: ReactNode
  folderPath?: string
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      className="ds-menu-item"
      title={folderPath ? `${folderPath} / ${label}` : label}
      disabled={disabled}
      onClick={onSelect}
    >
      {icon}
      {folderPath ? (
        <span className="ds-row-main">
          <span className="ds-truncate">{label}</span>
          <span className="ds-row-by">{folderPath}</span>
        </span>
      ) : (
        <span className="ds-truncate">{label}</span>
      )}
      {hint !== undefined && <span className="ds-muted">{hint}</span>}
    </button>
  )
}

/** The list step: heading, search, then the list it is given. */
export function PickerListStep({
  headingId,
  subject,
  search,
  onSearch,
  children,
}: {
  headingId: string
  subject: PlaylistSubject
  search: string
  onSearch: (search: string) => void
  children: ReactNode
}) {
  return (
    <>
      <div className="ds-pop-head" id={headingId}>
        {pickerHeading(subject)}
      </div>
      <label className="ds-search">
        <Search className="ds-i" data-size="sm" aria-hidden />
        <input
          type="search"
          placeholder="Find a playlist or folder"
          aria-label="Find a playlist or folder"
          value={search}
          maxLength={200}
          autoComplete="off"
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>
      {children}
    </>
  )
}

/**
 * One playlist in the list with its count, or for one item already in it a
 * tick and "Already added". `feedback` is the phase of the request it started.
 */
export function PickerPlaylistRow({
  subject,
  playlist,
  feedback,
  folderPath,
  disabled = false,
  onChoose,
}: {
  subject: PlaylistSubject
  playlist: LibraryPlaylistSummary
  feedback?: ButtonFeedback
  folderPath?: string
  disabled?: boolean
  onChoose: () => void
}) {
  const added = singleTitle(subject) !== null && playlist.containsItem === true
  const Icon = added ? Check : ListMusic
  return (
    <PickerMenuItem
      icon={<Icon className="ds-i" data-size="sm" aria-hidden />}
      label={playlist.name}
      folderPath={folderPath}
      hint={
        feedback ? (
          <ButtonFeedbackLabel feedback={feedback} />
        ) : added ? (
          'Already added'
        ) : (
          `Library · ${libraryItemCount(subject.library, playlist.entryCount ?? 0)}`
        )
      }
      disabled={disabled && !feedback}
      onSelect={onChoose}
    />
  )
}

/** The New playlist step: Name, then Back and Create and add. */
export function PickerNewStep({
  headingId,
  subject,
  name,
  taken,
  creatingFolder = false,
  folder,
  feedback,
  onName,
  onBack,
  onSubmit,
}: {
  headingId: string
  subject: PlaylistSubject
  name: string
  taken: boolean
  creatingFolder?: boolean
  folder?: ReactNode
  feedback?: ButtonFeedback
  onName: (name: string) => void
  onBack: () => void
  onSubmit: () => void
}) {
  const fieldId = useId()
  const pending = feedback?.phase === 'pending'
  return (
    <>
      <div className="ds-pop-head" id={headingId}>
        {creatingFolder ? 'New folder' : 'New playlist'}
      </div>
      <form
        className="ds-pop-form"
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <div className="ds-field">
          <Label htmlFor={fieldId}>Name</Label>
          <Input
            id={fieldId}
            controlSize="md"
            value={name}
            maxLength={200}
            autoComplete="off"
            aria-invalid={taken || undefined}
            onChange={(event) => onName(event.target.value)}
          />
        </div>
        {folder}
        {taken && (
          <span className="ds-help" role="alert">
            {creatingFolder
              ? 'A folder with this name exists.'
              : 'A playlist with this name exists.'}
          </span>
        )}
        <span className="ds-actions">
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={onBack}
          >
            Back
          </Button>
          <Button
            type="submit"
            variant="primary"
            feedback={feedback}
            disabled={!name.trim() || taken || pending}
          >
            {creatingFolder ? 'Create' : createButtonLabel(subject)}
          </Button>
        </span>
      </form>
    </>
  )
}
