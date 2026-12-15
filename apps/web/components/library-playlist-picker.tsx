'use client'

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
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ListMusic, Plus, Search } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  LibraryPlaylistDuplicates,
  LibraryPlaylistEntryCheck,
  LibraryPlaylistSummary,
  RecentPlaylists,
} from '@repo/schemas/library-playlists'
import type { TrackDetail } from '@repo/schemas/tracks'
import {
  Button,
  ButtonFeedbackLabel,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { ReadButton } from './read-button'
import { PickerDuplicatesStep } from './playlist-duplicates-step'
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
  ImportedPlaylistResults,
  RecentSpotifyPlaylistRow,
  SpotifyDuplicatesStep,
  type SpotifyDestination,
  type TrackPlayback,
  useAddToPlaylist,
} from './playlist-addition-controls'
import {
  PENDING_ADDITION_TRACK_MAX,
  PendingAdditionUndoSchema,
} from '@repo/schemas/playlist-sync'
import { formatCount } from '@repo/ui/lib/format'
import { playlistHref } from '@/utils/playlist-links'
import { invalidatePlaylists } from '@/utils/playlist-sync'
import { fetchApiData } from '@/utils/api'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { useRecentPlaylists } from '@/hooks/useRecentPlaylists'
import { trackDetailOptions } from '@/utils/detail-queries'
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
/** Row heights of the list: a menu item, and a sheet's touch-height item. */
const ROW_HEIGHT = 32
const TOUCH_ROW_HEIGHT = 40
const phone = '(max-width: 700px)'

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

type Step =
  | { kind: 'list' }
  | { kind: 'new' }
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

/** A Browse range is resolved only while its picker is open. */
type BrowseSubject = Pick<PlaylistSubject, 'library' | 'count'> & {
  resolve: (signal: AbortSignal) => Promise<string[]>
  complete: BrowseSelection['complete']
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
    touch: sheet,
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
      aria-labelledby={headingId}
      className="ds-pop ds-pop-dialog"
      data-sheet={sheet ? '' : undefined}
      onToggle={(event) => {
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
  panel: RefObject<HTMLDivElement | null>
  headingId: string
  touch: boolean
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
  const reviewed = useQuery({
    queryKey: ['playlist-selection', instance],
    queryFn: ({ signal }) => browse.resolve(signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const ids = reviewed.data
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
    ids?.length === 1 ? ids : [],
    ids?.length === 1 && (trackId === undefined || track.isError),
  )
  if (!ids?.length)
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
          <Notice>{outsideLibraryReason}</Notice>
        )}
      </>
    )
  const loadedTrack = trackId ? track.data : undefined
  const subject = selectionSubject(
    browse.library,
    ids,
    trackId && loadedTrack
      ? [{ id: trackId, title: loadedTrack.title }]
      : (single.data?.items ?? []),
  )
  if (trackId && (track.isFetching || track.isPending || track.isError))
    return (
      <PickerContent
        {...content}
        browse={browse}
        subject={subject}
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
      browse={browse}
      subject={subject}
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
  ...content
}: PickerContentProps &
  PlaylistPickerPlayback & {
    spotifyItemId?: string
    playlistEntryKey?: string
  }) {
  const { subject } = content
  const itemId = singleItemId(subject)
  const mediaType = libraryDetailKinds[subject.library]
  if (spotifyTrackId === null)
    return (
      <PickerContent
        {...content}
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
    'ids' in subject.selection &&
    subject.selection.ids.length > 1 &&
    subject.selection.ids.length <= PENDING_ADDITION_TRACK_MAX
      ? subject.selection.ids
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
        spotifyOnly={!itemId && !tracks && !content.prepare}
      />
    )
  return <PickerContent {...content} />
}

/** Library playlists and the Spotify playlists that accept the selection. */
function MusicPickerContent({
  itemId,
  mediaType,
  playlistEntryKey,
  spotifyTrackId,
  similar,
  spotifyOnly,
  ...content
}: PickerContentProps &
  TrackPlayback & {
    mediaType: 'album' | 'track'
    itemId: string | string[]
    playlistEntryKey?: string
    spotifyOnly: boolean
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
      spotify={{
        mediaType,
        control: spotify,
        choose: (playlist) =>
          spotify.destinations?.onChoose(playlist, (addition) => {
            const subject: PlaylistSubject =
              mediaType === 'album' && !addition.unlistedAlbum
                ? {
                    ...content.subject,
                    library: 'tracks',
                    title: null,
                    count: addition.added + addition.skipped,
                  }
                : content.subject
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
  panel,
  headingId,
  touch,
  suggestedName,
  excludePlaylistId,
  prepare,
  close,
  onAdded,
  spotify,
  spotifyOnly = false,
  recordingNotice,
}: PickerContentProps & {
  spotifyOnly?: boolean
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
  const [takenName, setTakenName] = useState<string | null>(null)
  const q = useDeferredValue(search.trim())
  const itemId = singleItemId(subject)
  const single = singleTitle(subject) !== null
  const destinations = spotify?.control.destinations
  const first = useContext(FirstPlaylistContext)
  const recent = useRecentPlaylists({
    library: subject.library,
    scope: spotifyOnly ? 'spotify' : destinations ? 'both' : 'library',
    itemId,
    excludePlaylistId,
    enabled: !spotify || Boolean(destinations || spotify.control.notice),
  })
  const [rowHeight] = useState(() =>
    touch && window.matchMedia(phone).matches ? TOUCH_ROW_HEIGHT : ROW_HEIGHT,
  )
  const choices = useVirtualTable({
    queryKey: libraryPlaylistPickerKey(subject.library, q, itemId),
    enabled: !spotifyOnly,
    pageSize: PAGE_SIZE,
    rowHeight,
    // New playlist… sits above the rows in the same scrolling list.
    headerHeight: rowHeight,
    loadPage: async (page, size, signal) => {
      const result = await fetchLibraryPlaylistPage(
        apiBaseUrl,
        { library: subject.library, type: 'playlist', q, page, size, itemId },
        signal,
      )
      return {
        ...result,
        totalCount:
          page === 1 && !result.hasMore ? result.items.length : undefined,
      }
    },
  })

  const review = spotify?.control.review
  // Focus moves into each step: its field, else its first button.
  useEffect(() => {
    const target =
      panel.current?.querySelector<HTMLInputElement>('input') ??
      panel.current?.querySelector<HTMLButtonElement>('button')
    target?.focus({ preventScroll: true })
    if (step.kind === 'new' && target instanceof HTMLInputElement)
      target.select()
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
      const addition = await addLibraryPlaylistEntries(
        apiBaseUrl,
        playlist.id,
        (prepare ? await prepare() : subject).selection,
        duplicates,
        browse ? true : undefined,
      )
      if (browse && !addition.ids)
        throw new Error('The playlist addition could not be confirmed.')
      return addition
    },
    onSuccess: (addition, { playlist }) => {
      void invalidateLibraryPlaylists(client, playlist.id)
      if (subject.library === 'tracks')
        void invalidatePublicPlaylistRows(client)
      finish(
        {
          text: additionResultText(subject, playlist.name, addition),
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
      if (result.present === 0) add.mutate({ playlist, duplicates: 'skip' })
      else setStep({ kind: 'duplicates', playlist, check: result })
    },
  })
  const create = useMutation({
    mutationFn: async (playlistName: string) =>
      createLibraryPlaylist(apiBaseUrl, {
        type: 'playlist',
        library: subject.library,
        name: playlistName,
        selection: (prepare ? await prepare() : subject).selection,
      }),
    onSuccess: ({ playlist, addition }) => {
      void invalidateLibraryPlaylists(client, playlist.id)
      if (subject.library === 'tracks')
        void invalidatePublicPlaylistRows(client)
      finish(
        {
          text: createdResultText(
            subject,
            playlist.name,
            addition?.added ?? subject.count,
          ),
          playlist: { id: playlist.id, library: subject.library },
          undo: async () => {
            await deleteLibraryPlaylist(apiBaseUrl, playlist.id)
            await invalidateLibraryPlaylists(client, playlist.id)
          },
        },
        'ids' in subject.selection ? subject.selection.ids : undefined,
      )
    },
    onError: (error, playlistName) => {
      if (playlistNameTaken(error)) setTakenName(playlistName.toLowerCase())
    },
  })
  const busy =
    add.isPending ||
    check.isPending ||
    create.isPending ||
    Boolean(spotify?.control.pendingDestination)

  function choose(playlist: LibraryPlaylistSummary) {
    if (busy) return
    if (single && playlist.containsItem)
      setStep({ kind: 'duplicates', playlist, check: null })
    else if (single) add.mutate({ playlist, duplicates: 'skip' })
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
  const known = choices.loadedSlots.some(
    ({ item }) => item.name.toLowerCase() === trimmed.toLowerCase(),
  )
  const taken =
    Boolean(trimmed) && (known || takenName === trimmed.toLowerCase())

  if (review)
    return (
      <SpotifyDuplicatesStep
        headingId={headingId}
        review={review}
        onCancel={() => {
          review.onCancel()
          close()
        }}
      />
    )

  if (step.kind === 'new')
    return (
      <PickerNewStep
        headingId={headingId}
        subject={subject}
        name={name}
        taken={taken}
        feedback={
          create.isError && playlistNameTaken(create.error)
            ? undefined
            : mutationFeedback(create, {
                pending: 'Creating…',
                success: 'Created',
                error:
                  selectionRejection(create.error) ??
                  'Could not create · retry',
              })
        }
        onName={setName}
        onBack={() => {
          create.reset()
          setStep({ kind: 'list' })
        }}
        onSubmit={() => {
          if (!trimmed || taken || create.isPending) return
          create.mutate(trimmed)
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
        onCancel={close}
        onAdd={(duplicates) =>
          add.mutate({ playlist: step.playlist, duplicates })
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
  const rows = choices.slots.filter(
    ({ item }) =>
      !item ||
      (item.id !== excludePlaylistId &&
        !pinned.some(
          (row) => row.source === 'library' && row.playlist.id === item.id,
        )),
  )
  function libraryRow(playlist: LibraryPlaylistSummary) {
    return (
      <PickerPlaylistRow
        key={playlist.id}
        subject={subject}
        playlist={playlist}
        feedback={rowFeedback(playlist.id)}
        disabled={busy}
        onChoose={() => choose(playlist)}
      />
    )
  }
  function shortcut({ source, playlist }: PlaylistDestination) {
    return source === 'library'
      ? libraryRow(playlist)
      : spotify && destinations && (
          <RecentSpotifyPlaylistRow
            key={playlist.id}
            playlist={playlist}
            disabled={busy || destinations.busy(playlist.id)}
            pending={
              spotify.control.pendingDestination === playlist.id
                ? spotify.control.pendingLabel
                : undefined
            }
            onChoose={spotify.choose}
          />
        )
  }
  return (
    <PickerListStep
      headingId={headingId}
      subject={subject}
      search={search}
      onSearch={setSearch}
    >
      {recordingNotice}
      {browse &&
        browse.count !== subject.count &&
        'ids' in subject.selection && (
          <div className="ds-pop-form">
            <span>
              {libraryItemCount(subject.library, subject.count, browse.count)}{' '}
              in the library can be added.
            </span>
            <BrowseSelectionEvidence
              label="Eligible IDs"
              ids={subject.selection.ids}
              table={subject.library}
              identityLabel="Title"
            />
          </div>
        )}
      {subject.library === 'tracks' &&
        subject.count > PENDING_ADDITION_TRACK_MAX && (
          <Notice>
            Select up to {formatCount(PENDING_ADDITION_TRACK_MAX)} tracks to add
            to a Spotify playlist.
          </Notice>
        )}
      {preferred && (
        <div role="group" aria-label="Current playlist" className="ds-pop-list">
          <div className="ds-pop-head">Current playlist</div>
          {shortcut(preferred)}
        </div>
      )}
      {shortcuts.length > 0 && (
        <div
          role="group"
          aria-label="Recently added to"
          className="ds-pop-list"
        >
          <div className="ds-pop-head">Recently added to</div>
          {shortcuts.map(shortcut)}
        </div>
      )}
      {spotify && !spotifyOnly && (
        <div className="ds-pop-head">Library playlists</div>
      )}
      {choices.isError ? (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => choices.retry()}>
              Retry
            </ReadButton>
          }
        >
          Could not load playlists.
        </Notice>
      ) : null}
      {!spotifyOnly && (
        <div
          className="ds-pop-list"
          ref={choices.scroller}
          onScroll={choices.onScroll}
          aria-busy={!choices.hasTotal || choices.isFetching}
        >
          <PickerMenuItem
            icon={<Plus className="ds-i" data-size="sm" aria-hidden />}
            label="New playlist…"
            disabled={busy}
            onSelect={() => {
              setName(search.trim() || suggestedName)
              setTakenName(null)
              setStep({ kind: 'new' })
            }}
          />
          {choices.padTop > 0 && (
            <div aria-hidden="true" style={{ height: choices.padTop }} />
          )}
          {rows.map(({ index, item: playlist }) =>
            playlist ? (
              libraryRow(playlist)
            ) : (
              <div
                key={`slot-${index}`}
                className="ds-pop-slot"
                aria-hidden="true"
                style={{ height: choices.rowHeight }}
              >
                <Skeleton width="70%" height={12} />
              </div>
            ),
          )}
          {choices.padBottom > 0 && (
            <div aria-hidden="true" style={{ height: choices.padBottom }} />
          )}
          {q && choices.hasTotal && choices.total === 0 && (
            <p className="ds-sortpop-none">
              {spotify
                ? 'No matching library playlists.'
                : 'No playlist matches'}
            </p>
          )}
        </div>
      )}
      {spotify && (
        <>
          {spotify.control.notice}
          {!destinations && !spotify.control.notice && <Skeleton />}
          {destinations && (
            <ImportedPlaylistResults
              mediaType={spotify.mediaType}
              excludePlaylistId={excludePlaylistId}
              recentIds={pinned.flatMap((row) =>
                row.source === 'spotify' ? [row.playlist.id] : [],
              )}
              name={q}
              rowHeight={rowHeight}
              pendingDestination={spotify.control.pendingDestination}
              pendingLabel={spotify.control.pendingLabel}
              busy={(id) => busy || destinations.busy(id)}
              onChoose={spotify.choose}
            />
          )}
        </>
      )}
    </PickerListStep>
  )
}

function PickerMenuItem({
  icon,
  label,
  hint,
  disabled,
  onSelect,
}: {
  icon: ReactNode
  label: string
  hint?: ReactNode
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      className="ds-menu-item"
      title={label}
      disabled={disabled}
      onClick={onSelect}
    >
      {icon}
      <span className="ds-truncate">{label}</span>
      {hint !== undefined && <span className="ds-muted">{hint}</span>}
    </button>
  )
}

/** The list step: heading, Find a playlist, then the list it is given. */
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
          placeholder="Find a playlist"
          aria-label="Find a playlist"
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
  disabled = false,
  onChoose,
}: {
  subject: PlaylistSubject
  playlist: LibraryPlaylistSummary
  feedback?: ButtonFeedback
  disabled?: boolean
  onChoose: () => void
}) {
  const added = singleTitle(subject) !== null && playlist.containsItem === true
  const Icon = added ? Check : ListMusic
  return (
    <PickerMenuItem
      icon={<Icon className="ds-i" data-size="sm" aria-hidden />}
      label={playlist.name}
      hint={
        feedback ? (
          <ButtonFeedbackLabel feedback={feedback} />
        ) : added ? (
          'Already added'
        ) : (
          libraryItemCount(subject.library, playlist.entryCount ?? 0)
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
  feedback,
  onName,
  onBack,
  onSubmit,
}: {
  headingId: string
  subject: PlaylistSubject
  name: string
  taken: boolean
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
        New playlist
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
        {taken && (
          <span className="ds-help" role="alert">
            A playlist with this name exists.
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
            {createButtonLabel(subject)}
          </Button>
        </span>
      </form>
    </>
  )
}
