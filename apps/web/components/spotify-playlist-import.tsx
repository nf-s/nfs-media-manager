'use client'

import { ReadButton } from '@/components/read-button'
import Link from 'next/link'
import { DetailLink } from './detail-link'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { SpotifyAccountStatusSchema } from '@repo/schemas/spotify'
import {
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
  SpotifyPlaylistImportInputSchema,
  SpotifyPlaylistImportsSchema,
  SpotifyPlaylistListSchema,
  type SpotifyPlaylist,
  type SpotifyPlaylistImportInput,
  type SpotifyPlaylistJob,
  type SpotifyPlaylistStoredMetadata,
} from '@repo/schemas/tracks'
import {
  Button,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { useJobBatch } from './job-button-feedback'
import { JobBatchReceipt } from './job-bulk-actions'
import { JobStatusIndicator } from './job-indicator'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { Status } from '@repo/ui/components/ds/status'
import {
  Toolbar,
  ToolbarCount,
  ToolbarEnd,
} from '@repo/ui/components/ds/toolbar'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatDateTime,
  formatItemCount,
  formatRuntime,
} from '@repo/ui/lib/format'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { useConfig } from './providers'
import { useLibraryView } from './media-scope'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryTableFrame,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableSelectionBar,
  useTableColumns,
  type TableColumn,
} from './secondary-table'
import {
  PlaylistImportButton,
  ImportedPlaylistLocation,
} from './playlist-folder-actions'
import {
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
  playlistHierarchyGroups,
  PlaylistFolderDisclosure,
} from './playlist-folders'
import type { PlaylistFolderTree } from '@repo/schemas/playlist-folders'
import { Folder } from 'lucide-react'
import { sortTableRows } from '@/utils/secondary-table'
import { MediaThumb } from './media-artwork'
import { errorMessage } from './lastfm-sync'
import AllowPlaylistChanges from './spotify-playlist-changes'
import { fetchApiData } from '@/utils/api'
import { scopedHref } from '@/utils/media-scope'
import {
  invalidatePlaylists,
  playlistJobActive,
  playlistJobActivityLabel,
} from '@/utils/playlist-sync'
import { runStatusLabel } from '@/utils/run-status'
import { spotifyAuthorizationUrl } from '@/utils/spotify-authorize'
import { spotifyCallbackSetup } from '@/utils/spotify-setup'
import { youtubeScheduleLabels } from '@/utils/youtube'

const spotifyListingKey = ['playlists', 'spotify-listing']
/** Width of the selection column; the playlist name is pinned after it. */
const CHECK_WIDTH = 36
const NUMERIC = new Set<string>([
  'tracks',
  'storedTracks',
  'linkedTracks',
  'albums',
  'duration',
])
const spotifyImportsKey = ['playlists', 'spotify-imports']

export type ImportPlaylistSortKey =
  | 'name'
  | 'owner'
  | 'tracks'
  | 'status'
  | 'schedule'
  | 'checked'
  | 'added'
  | 'imported'
  | 'storedTracks'
  | 'linkedTracks'
  | 'albums'
  | 'duration'
  | 'current'
  | 'importable'
  | 'nextSync'
  | 'description'

type ImportColumn = TableColumn &
  (
    | { key: ImportPlaylistSortKey; sortable: true }
    | { key: 'selection'; sortable: false }
  )

const importColumns: readonly ImportColumn[] = [
  { key: 'selection', sortable: false, label: 'Selection', required: true },
  {
    key: 'name',
    sortable: true,
    label: 'Playlist',
    width: 300,
    fill: true,
    required: true,
  },
  { key: 'owner', sortable: true, label: 'Owner', width: 160 },
  { key: 'tracks', sortable: true, label: 'Tracks', width: 80 },
  { key: 'status', sortable: true, label: 'Import', width: 150 },
  { key: 'schedule', sortable: true, label: 'Schedule', width: 120 },
  { key: 'checked', sortable: true, label: 'Last checked', width: 110 },
  { key: 'added', sortable: true, label: 'Added to library', width: 130 },
  {
    key: 'imported',
    sortable: true,
    label: 'Last imported',
    width: 120,
    defaultVisible: false,
  },
  {
    key: 'storedTracks',
    sortable: true,
    label: 'Imported tracks',
    width: 120,
    defaultVisible: false,
  },
  {
    key: 'linkedTracks',
    sortable: true,
    label: 'In album library',
    width: 130,
    defaultVisible: false,
  },
  {
    key: 'albums',
    sortable: true,
    label: 'Albums',
    width: 80,
    defaultVisible: false,
  },
  {
    key: 'duration',
    sortable: true,
    label: 'Duration',
    width: 90,
    defaultVisible: false,
  },
  {
    key: 'current',
    sortable: true,
    label: 'Up to date',
    width: 100,
    defaultVisible: false,
  },
  {
    key: 'importable',
    sortable: true,
    label: 'Importable',
    width: 100,
    defaultVisible: false,
  },
  {
    key: 'nextSync',
    sortable: true,
    label: 'Next import',
    width: 150,
    defaultVisible: false,
  },
  {
    key: 'description',
    sortable: true,
    label: 'Description',
    width: 240,
    defaultVisible: false,
  },
]

type ImportPlaylistFilter = 'not-imported' | 'imported' | 'needs-update'
const importStatusOptions: readonly {
  value: ImportPlaylistFilter
  label: string
}[] = [
  { value: 'not-imported', label: 'Not imported' },
  { value: 'imported', label: 'Imported' },
  { value: 'needs-update', label: 'Needs update' },
]

export function filterImportPlaylists(
  playlists: readonly SpotifyPlaylist[],
  search: string,
  status: readonly ImportPlaylistFilter[],
  owners: readonly string[] = [],
  tree?: PlaylistFolderTree,
): SpotifyPlaylist[] {
  const term = search.trim().toLocaleLowerCase()
  return playlists.filter((playlist) => {
    if (
      term &&
      ![
        playlist.name,
        playlist.ownerName,
        playlist.stored && tree
          ? playlistFolderPath(
              tree,
              playlistParent(tree, 'imported', playlist.stored.playlistId),
            )
          : '',
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(term)
    )
      return false
    if (owners.length && !owners.includes(playlist.ownerName ?? ''))
      return false
    return (
      !status.length ||
      status.some((value) => {
        if (value === 'not-imported') return playlist.stored === null
        if (value === 'needs-update')
          return playlist.stored !== null && !playlist.current
        return playlist.stored !== null
      })
    )
  })
}

export function importPlaylistSortValue(
  playlist: SpotifyPlaylist,
  key: ImportPlaylistSortKey,
) {
  const summary = playlist.stored?.summary
  switch (key) {
    case 'name':
      return playlist.name
    case 'owner':
      return playlist.ownerName
    case 'tracks':
      return playlist.trackTotal
    case 'status':
      return playlist.job && playlist.job.status !== 'succeeded'
        ? runStatusLabel(playlist.job.status)
        : playlist.stored
          ? playlist.current
            ? 'Imported'
            : 'Needs update'
          : 'Not imported'
    case 'schedule':
      return summary?.sync.syncable
        ? youtubeScheduleLabels[summary.sync.schedule]
        : null
    case 'checked':
      return summary?.sync.lastCheckedAt
        ? Date.parse(summary?.sync.lastCheckedAt)
        : null
    case 'added':
      return summary?.createdAt ? Date.parse(summary?.createdAt) : null
    case 'imported':
      return playlist.stored?.importedAt
        ? Date.parse(playlist.stored?.importedAt)
        : null
    case 'storedTracks':
      return playlist.stored?.trackCount
    case 'linkedTracks':
      return summary?.linkedTrackCount
    case 'albums':
      return summary?.albumCount
    case 'duration':
      return summary?.durationSec
    case 'current':
      return playlist.stored ? playlist.current : null
    case 'importable':
      return playlist.importable && cannotImportReason(playlist) === null
    case 'nextSync':
      return summary?.sync.nextScheduledAt
        ? Date.parse(summary?.sync.nextScheduledAt)
        : null
    case 'description':
      return summary?.description
    default:
      return null
  }
}

const TRACKS = { one: 'track', other: 'tracks' }
const PLAYLISTS = { one: 'playlist', other: 'playlists' }

/** Stage and failure context for a playlist job. */
function JobDetails({ job }: { job: SpotifyPlaylistJob }) {
  const progress = playlistJobActivityLabel(job)
  return (
    <>
      {progress && <span className="ds-muted"> {progress}</span>}
      {(job.status === 'failed' || job.status === 'cancelled') &&
        job.errorMessage && (
          <span className="block whitespace-normal">{job.errorMessage}</span>
        )}
    </>
  )
}

function storedLabel(stored: NonNullable<SpotifyPlaylist['stored']>) {
  return `Imported ${formatDateTime(stored.importedAt)} · ${formatItemCount(stored.trackCount, TRACKS)}`
}

/** The stored state of a playlist without a job in progress. */
function StoredStatus({ playlist }: { playlist: SpotifyPlaylist }) {
  return playlist.stored ? (
    playlist.current ? (
      <Status state="done">Imported</Status>
    ) : (
      <Status state="attention">Needs update</Status>
    )
  ) : (
    <Status state="never">Not imported</Status>
  )
}

function ImportState({ playlist }: { playlist: SpotifyPlaylist }) {
  const { job, stored } = playlist
  const showJob = job && job.status !== 'succeeded'
  const reason = cannotImportReason(playlist)
  const hasJobDetails =
    showJob &&
    (playlistJobActivityLabel(job) ||
      (job.status === 'failed' && job.errorMessage))
  const label = showJob
    ? runStatusLabel(job.status)
    : stored
      ? playlist.current
        ? 'Imported'
        : 'Needs update'
      : 'Not imported'
  return (
    <SecondaryCell
      text={label}
      label={`Import details for ${playlist.name}`}
      details={
        stored || reason || hasJobDetails || job?.status === 'succeeded' ? (
          <>
            {job?.status === 'succeeded' && (
              <JobStatusIndicator job={job} name={`Import ${playlist.name}`} />
            )}
            {hasJobDetails && (
              <p>
                <JobDetails job={job} />
              </p>
            )}
            {stored && (
              <p>
                {storedLabel(stored)}
                {!playlist.current && ' · Changed on Spotify'}
              </p>
            )}
            {reason && <p>{reason}</p>}
          </>
        ) : undefined
      }
    >
      {showJob ? (
        <JobStatusIndicator
          provider={job.provider}
          job={job}
          name={`Import ${playlist.name}`}
        />
      ) : (
        <StoredStatus playlist={playlist} />
      )}
    </SecondaryCell>
  )
}

function ScheduleCell({
  summary,
}: {
  summary: SpotifyPlaylistStoredMetadata | undefined
}) {
  if (!summary?.sync.syncable) return <EmptyValue />
  const { schedule, nextScheduledAt } = summary.sync
  return (
    <DetailLink
      kind="playlist"
      id={summary.id}
      tab="sync"
      title={
        nextScheduledAt
          ? `Next import ${formatDateTime(nextScheduledAt)}`
          : undefined
      }
    >
      {youtubeScheduleLabels[schedule]}
    </DetailLink>
  )
}

function DateCell({ value }: { value: string | null | undefined }) {
  return value ? (
    <time dateTime={value} title={formatDateTime(value)}>
      {formatDate(value)}
    </time>
  ) : (
    <EmptyValue />
  )
}

function overItemLimit(playlist: SpotifyPlaylist) {
  return playlist.trackTotal > SPOTIFY_PLAYLIST_ITEM_LIMIT
}

function cannotImportReason(playlist: SpotifyPlaylist) {
  if (playlist.notImportableReason) return playlist.notImportableReason
  if (overItemLimit(playlist))
    return `Over ${formatCount(SPOTIFY_PLAYLIST_ITEM_LIMIT)} tracks, cannot be imported.`
  return null
}

function importsActive(
  imports: z.infer<typeof SpotifyPlaylistImportsSchema> | undefined,
) {
  return imports
    ? playlistJobActive(imports.likedSongs.job) ||
        Object.values(imports.jobs).some(playlistJobActive)
    : false
}

/** Playlists Spotify returns tracks for, within the item limit, with no import in progress. */
function selectable(playlist: SpotifyPlaylist) {
  return (
    playlist.importable &&
    cannotImportReason(playlist) === null &&
    !playlistJobActive(playlist.job)
  )
}

export function importPlaylistRows(
  visible: SpotifyPlaylist[],
  tree: PlaylistFolderTree | undefined,
  collapsed: ReadonlySet<string>,
) {
  const { groups, totals } = playlistHierarchyGroups(
    tree,
    visible.map((playlist) => ({
      playlist,
      playlistId: playlist.stored?.playlistId ?? '',
      origin: 'imported',
    })),
  )
  type Row =
    | { depth: number; folder: PlaylistFolderTree['folders'][number] }
    | { depth: number; playlist: SpotifyPlaylist }
  const rows: Row[] = []
  function branch(parent: string | null, depth: number) {
    for (const folder of tree?.folders ?? []) {
      if (folder.parentId !== parent || !totals.has(folder.id)) continue
      rows.push({ depth, folder })
      if (!collapsed.has(folder.id)) branch(folder.id, depth + 1)
    }
    for (const { playlist } of groups.get(parent) ?? [])
      rows.push({ depth, playlist })
  }
  branch(null, 0)
  return rows
}

export default function SpotifyPlaylistImport() {
  const { apiBaseUrl, appUrl } = useConfig()
  const client = useQueryClient()
  const trackLibrary = useLibraryView() === 'track'
  const folderTree = usePlaylistFolders(trackLibrary ? 'tracks' : 'albums').data
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const outcome = useSearchParams().get('spotify')
  const [search, setSearch] = useState('')
  const [importStatus, setImportStatus] = useState<ImportPlaylistFilter[]>([])
  const [owners, setOwners] = useState<string[]>([])
  const selectAll = useRef<HTMLInputElement>(null)
  const [sortBy, setSortBy] = useState<ImportPlaylistSortKey>('name')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const columns = useTableColumns('spotify-playlist-import', importColumns)
  function onSort(key: ImportPlaylistSortKey) {
    if (key === sortBy) setDirection(direction === 'asc' ? 'desc' : 'asc')
    else {
      setSortBy(key)
      setDirection('asc')
    }
  }
  const sorting = { sortBy, direction, onSort }
  const [selected, setSelected] = useState<string[]>([])
  const account = useQuery({
    queryKey: ['spotify-account'],
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/status',
        SpotifyAccountStatusSchema,
        { signal },
      ),
  })
  const status = account.data
  const ready = Boolean(status?.connected && status.playlists)
  const imports = useQuery({
    queryKey: spotifyImportsKey,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/playlists/imports',
        SpotifyPlaylistImportsSchema,
        { signal },
      ),
    refetchInterval: (query) =>
      importsActive(query.state.data) ? 2000 : false,
  })
  // The stored list; reading it makes no Spotify request.
  const listing = useQuery({
    queryKey: spotifyListingKey,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/playlists',
        SpotifyPlaylistListSchema,
        { signal },
      ),
    enabled: ready,
    refetchInterval: (query) =>
      playlistJobActive(query.state.data?.job) ? 2000 : false,
  })
  const authorize = useMutation({
    mutationFn: () =>
      spotifyAuthorizationUrl(apiBaseUrl, {
        playlists: true,
        playlistLibrary: trackLibrary ? 'track' : 'album',
      }),
    onSuccess: (url) => window.location.assign(url),
  })
  const list = useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/playlists',
        SpotifyPlaylistListSchema,
        { method: 'POST', body: '{}' },
      ),
    onSuccess: (data) => client.setQueryData(spotifyListingKey, data),
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
    },
  })
  const queue = useMutation({
    mutationFn: (request: SpotifyPlaylistImportInput) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/playlists/import',
        EnrichmentResultSchema,
        {
          method: 'POST',
          body: JSON.stringify(SpotifyPlaylistImportInputSchema.parse(request)),
        },
      ),
    onSuccess: (_result, request) => {
      if (!request.likedSongs) {
        setSelected([])
      }
    },
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: spotifyImportsKey }),
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
    },
  })

  const active = importsActive(imports.data)
  const wasActive = useRef(active)
  useEffect(() => {
    if (wasActive.current && !active) void invalidatePlaylists(client)
    wasActive.current = active
  }, [active, client])

  const listingJob = listing.data?.job ?? null
  const listingActive = playlistJobActive(listingJob)
  const wasListing = useRef(listingActive)
  useEffect(() => {
    if (wasListing.current && !listingActive)
      void Promise.all([
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
    wasListing.current = listingActive
  }, [listingActive, client])

  const setup = spotifyCallbackSetup(
    apiBaseUrl,
    appUrl,
    status?.redirectUri ?? null,
  )
  const playlists = (listing.data?.playlists ?? []).map((playlist) => ({
    ...playlist,
    job: imports.data?.jobs[playlist.spotifyId] ?? playlist.job,
  }))
  const ownerOptions = [
    ...new Set(playlists.map((playlist) => playlist.ownerName ?? '')),
  ]
    .sort((left, right) => left.localeCompare(right))
    .map((value) => ({ value, label: value || 'Unknown owner' }))
  const filtered = filterImportPlaylists(
    playlists,
    search,
    importStatus,
    owners,
    folderTree,
  )
  const visible = sortTableRows(
    filtered,
    { key: sortBy, direction },
    importPlaylistSortValue,
  )
  const targets = visible.filter(
    (playlist) => selected.includes(playlist.spotifyId) && selectable(playlist),
  )
  const selectableIds = visible
    .filter(selectable)
    .map((playlist) => playlist.spotifyId)
  const allSelected =
    selectableIds.length > 0 &&
    selectableIds.every((id) => selected.includes(id))
  useEffect(() => {
    if (selectAll.current)
      selectAll.current.indeterminate = !allSelected && targets.length > 0
  }, [allSelected, targets.length])
  const broad = targets.length > 5
  const tooMany = targets.length > 100
  const liked = imports.data?.likedSongs
  const likedSummary = liked?.stored?.summary
  const likedResult = queue.variables?.likedSongs === true
  const listedAt = listing.data?.listedAt ?? null
  const importJobs = useJobBatch(
    apiBaseUrl,
    queue.data?.queued ? queue.data.batchId : undefined,
  )
  const importFeedback: ButtonFeedback | undefined = queue.isPending
    ? { phase: 'pending', label: 'Requesting import…' }
    : queue.isError
      ? { phase: 'unconfirmed', label: 'Import request unconfirmed' }
      : undefined
  const listingFeedback: ButtonFeedback | undefined = list.isPending
    ? { phase: 'pending', label: 'Requesting playlist list…' }
    : list.isError
      ? { phase: 'unconfirmed', label: 'Listing request unconfirmed' }
      : undefined
  const likedJob =
    likedResult && importJobs?.entry?.kind === 'job'
      ? { ...importJobs.entry.job, jobId: importJobs.entry.job.id }
      : liked?.job
  const result =
    queue.data &&
    ((!likedResult && importJobs) ||
      queue.data.skipped ||
      queue.data.warnings.length) ? (
      <Notice>
        {!likedResult && (
          <JobBatchReceipt
            mediaType="album"
            batch={importJobs}
            name="Import playlists"
          />
        )}
        {queue.data.skipped > 0 &&
          ` ${formatCount(queue.data.skipped)} skipped. `}
        {queue.data.warnings.map((warning) => (
          <span key={warning} className="block">
            {warning}
          </span>
        ))}
      </Notice>
    ) : null
  const queueError = queue.isError && (
    <Notice tone="danger">
      {errorMessage(queue.error, 'Could not queue the import.')}
      {queue.variables?.batchId && (
        <>
          {' '}
          <Link
            href={scopedHref(
              `/jobs?batchId=${encodeURIComponent(queue.variables.batchId)}`,
              'album',
            )}
          >
            Check import jobs
          </Link>
        </>
      )}
    </Notice>
  )
  const shown = importColumns.filter((column) => columns.visible(column.key))
  const layout = columns.layout(
    shown.map((column) =>
      column.key === 'selection' ? CHECK_WIDTH : column.key,
    ),
  )

  return (
    <div className="sec-fill sec-review">
      <div className="sec-notices">
        {account.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={() => account.refetch()}>
                Retry
              </ReadButton>
            }
          >
            Could not load Spotify connection.
          </Notice>
        )}
        {outcome === 'error' && (
          <Notice tone="danger">
            Spotify connection was not completed. Try connecting again.
          </Notice>
        )}
        {outcome === 'connected' && ready && (
          <Notice>Spotify connected.</Notice>
        )}
        {status && !status.configured && (
          <Notice tone="attention">
            Configure Client ID and Redirect URI in{' '}
            <Link href="/providers/spotify">
              {trackLibrary
                ? 'Spotify provider settings in Albums'
                : 'Spotify provider settings'}
            </Link>
            .
          </Notice>
        )}
        {ready && !status?.playlistChanges && (
          <Notice
            action={
              <AllowPlaylistChanges
                playlistLibrary={trackLibrary ? 'track' : 'album'}
              />
            }
          >
            Adding albums to playlists needs playlist change access.
          </Notice>
        )}
      </div>
      {account.isPending && (
        <div className="ds-panelpad">
          <Skeleton width="50%" height={16} />
        </div>
      )}
      {status && !ready && (
        <div className="ds-panelpad sec-form">
          {setup && (
            <details>
              <summary>Spotify connection setup</summary>
              <p>
                Register this exact Redirect URI in your{' '}
                <a
                  href="https://developer.spotify.com/dashboard"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Spotify developer app
                </a>
                :
              </p>
              <code className="ds-mono block break-all">
                {setup.callbackUrl}
              </code>
              <p className="ds-help">
                Keep using this app address. The callback returns to your
                signed-in session automatically.
              </p>
            </details>
          )}
          {status.configured && (
            <p className="ds-help">
              {status.connected
                ? 'The Spotify connection does not include playlist access. Reconnect to grant it.'
                : 'Playlist import needs a Spotify connection with playlist access.'}
            </p>
          )}
          <span className="ds-actions">
            <Button
              size="md"
              variant="primary"
              disabled={!status.configured || authorize.isPending}
              feedback={
                authorize.isSuccess
                  ? { phase: 'waiting', label: 'Waiting for authorization' }
                  : mutationFeedback(authorize, {
                      pending: 'Opening Spotify…',
                      success: 'Connected',
                      error: 'Could not open sign-in',
                    })
              }
              onClick={() => authorize.mutate()}
            >
              {status.connected ? 'Reconnect Spotify' : 'Connect Spotify'}
            </Button>
          </span>
          {authorize.isError && (
            <Notice tone="danger">
              {errorMessage(authorize.error, 'Could not start the connection.')}
            </Notice>
          )}
        </div>
      )}
      {ready && (
        <div className="ds-panelpad">
          <Section
            title="Liked Songs"
            flush
            aside={
              liked !== undefined && (
                <PlaylistImportButton
                  pending={queue.isPending}
                  description="Liked Songs"
                  disabled={
                    queue.isPending ||
                    playlistJobActive(liked.job) ||
                    (likedResult && importJobs?.active)
                  }
                  feedback={likedResult ? importFeedback : undefined}
                  onImport={(destination) =>
                    queue.mutateAsync({
                      destination,
                      playlists: [],
                      batchId: crypto.randomUUID(),
                      likedSongs: true,
                      confirmBroadRun: false,
                    })
                  }
                >
                  {liked.stored ? 'Import again' : 'Import'}
                </PlaylistImportButton>
              )
            }
          >
            {imports.isPending && <Skeleton width="40%" height={16} />}
            {imports.isError && (
              <Notice
                tone="danger"
                action={
                  <ReadButton size="xs" read={() => imports.refetch()}>
                    Retry
                  </ReadButton>
                }
              >
                Could not load import state.
              </Notice>
            )}
            {liked !== undefined && (
              <span className="sec-line">
                {likedJob && (
                  <span>
                    <JobStatusIndicator
                      provider="spotify"
                      job={likedJob}
                      name="Import Liked Songs"
                    />
                    {liked.job && liked.job.jobId === likedJob.jobId && (
                      <JobDetails job={liked.job} />
                    )}
                  </span>
                )}
                {!playlistJobActive(liked.job) && (
                  <span>
                    {liked.stored ? (
                      storedLabel(liked.stored)
                    ) : (
                      <Status state="never">Not imported</Status>
                    )}
                  </span>
                )}
                {liked.stored && (
                  <ImportedPlaylistLocation
                    playlist={{
                      id: liked.stored.playlistId,
                      name: 'Liked Songs',
                    }}
                  />
                )}
                {likedSummary?.sync.syncable && (
                  <span>
                    Schedule: <ScheduleCell summary={likedSummary} />
                    {likedSummary.sync.lastCheckedAt &&
                      ` · Last checked ${formatDateTime(likedSummary.sync.lastCheckedAt)}`}
                  </span>
                )}
              </span>
            )}
            {likedResult && result}
            {likedResult && queueError}
          </Section>
        </div>
      )}
      {ready && (
        <>
          <div className="ds-section-head sec-pad">
            <h3>Playlists</h3>
          </div>
          <div className="sec-notices">
            {list.isError && (
              <Notice tone="danger">
                {errorMessage(list.error, 'Could not list playlists.')}
              </Notice>
            )}
            {listingJob?.errorMessage &&
              (listingJob.status === 'failed' ||
                listingJob.status === 'cancelled') && (
                <Notice tone="danger">{listingJob.errorMessage}</Notice>
              )}
          </div>
          <Toolbar>
            <Button
              variant={listedAt ? 'default' : 'primary'}
              disabled={listingActive || list.isPending || listing.isPending}
              feedback={listingFeedback}
              onClick={() => list.mutate()}
            >
              {listedAt ? 'List again' : 'List playlists'}
            </Button>
            {listingJob && (
              <JobStatusIndicator
                provider="spotify"
                job={listingJob}
                name="List Spotify playlists"
              />
            )}
            {listingJob && listingActive ? (
              <JobDetails job={listingJob} />
            ) : (
              listing.data && (
                <span className="ds-muted">
                  {listedAt
                    ? `Listed ${formatDateTime(listedAt)}`
                    : 'Reads the playlist list from Spotify; nothing is imported.'}
                </span>
              )
            )}
            <SecondaryTableSearch
              label="Search playlists"
              placeholder="Search playlists or owners"
              value={search}
              disabled={queue.isPending}
              onChange={(value) => {
                setSearch(value)
                setSelected([])
              }}
            />
            <ToolbarCount>
              {formatItemCount(visible.length, PLAYLISTS, playlists.length)}
            </ToolbarCount>
            {columns.controls && <ToolbarEnd>{columns.controls}</ToolbarEnd>}
          </Toolbar>
          <SecondaryTableFrame>
            <SecondaryTableScroll
              role="region"
              aria-label="Spotify playlists"
              aria-busy={listing.isFetching}
            >
              <table
                className="ds-table"
                aria-label="Spotify playlists"
                {...layout.table}
              >
                {layout.colgroup}
                <TableHeader>
                  <TableRow>
                    {shown.map((column) =>
                      !column.sortable ? (
                        <TableHead key={column.key} sticky={0}>
                          <input
                            ref={selectAll}
                            type="checkbox"
                            className="ds-check"
                            aria-label="Select all importable playlists"
                            checked={allSelected}
                            disabled={queue.isPending || !selectableIds.length}
                            onChange={(event) =>
                              setSelected(
                                event.target.checked ? selectableIds : [],
                              )
                            }
                          />
                        </TableHead>
                      ) : (
                        <SecondaryTableHead
                          key={column.key}
                          sortKey={column.key}
                          label={column.label}
                          align={NUMERIC.has(column.key) ? 'end' : undefined}
                          sticky={
                            column.key === 'name' ? CHECK_WIDTH : undefined
                          }
                          stickyEdge={column.key === 'name'}
                          resizer={columns.resizer(column.key)}
                          filter={
                            column.key === 'status' ? (
                              <SecondaryColumnFilter
                                label="Import status"
                                options={importStatusOptions}
                                value={importStatus}
                                disabled={queue.isPending}
                                onChange={(value) => {
                                  setImportStatus(value)
                                  setSelected([])
                                }}
                              />
                            ) : column.key === 'owner' ? (
                              <SecondaryColumnFilter
                                label="Owner"
                                options={ownerOptions}
                                value={owners}
                                disabled={queue.isPending}
                                onChange={(value) => {
                                  setOwners(value)
                                  setSelected([])
                                }}
                              />
                            ) : undefined
                          }
                          {...sorting}
                        />
                      ),
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {!visible.length && (
                    <TableState colSpan={columns.count} error={listing.isError}>
                      {listing.isPending ? (
                        <Skeleton width="40%" height={12} />
                      ) : listing.isError ? (
                        <>
                          Could not load playlists.{' '}
                          <ReadButton size="xs" read={() => listing.refetch()}>
                            Retry
                          </ReadButton>
                        </>
                      ) : playlists.length ? (
                        'No playlists match this filter.'
                      ) : listingActive ? (
                        <Skeleton width="40%" height={12} />
                      ) : listedAt ? (
                        'No playlists in this Spotify account.'
                      ) : (
                        'No stored playlist list.'
                      )}
                    </TableState>
                  )}
                  {importPlaylistRows(visible, folderTree, collapsed).map(
                    (row) => {
                      if ('folder' in row) {
                        const { folder } = row
                        return (
                          <TableRow
                            key={'folder:' + folder.id}
                            group
                            depth={row.depth}
                          >
                            <TableCell colSpan={columns.count}>
                              <span className="ds-cell-id">
                                <PlaylistFolderDisclosure
                                  name={folder.name}
                                  expanded={!collapsed.has(folder.id)}
                                  onToggle={() =>
                                    setCollapsed((previous) => {
                                      const next = new Set(previous)
                                      if (next.has(folder.id))
                                        next.delete(folder.id)
                                      else next.add(folder.id)
                                      return next
                                    })
                                  }
                                />
                                <Folder className="ds-i" aria-hidden />
                                {folder.name}
                              </span>
                            </TableCell>
                          </TableRow>
                        )
                      }
                      const { playlist } = row
                      const checked =
                        selected.includes(playlist.spotifyId) &&
                        selectable(playlist)
                      const summary = playlist.stored?.summary
                      return (
                        <TableRow
                          key={playlist.spotifyId}
                          selected={checked}
                          depth={row.depth}
                        >
                          {columns.visible('selection') && (
                            <TableCell sticky={0}>
                              <input
                                type="checkbox"
                                className="ds-check"
                                aria-label={`Select ${playlist.name}`}
                                checked={checked}
                                disabled={
                                  queue.isPending || !selectable(playlist)
                                }
                                onChange={(event) =>
                                  setSelected(
                                    event.target.checked
                                      ? [...selected, playlist.spotifyId]
                                      : selected.filter(
                                          (id) => id !== playlist.spotifyId,
                                        ),
                                  )
                                }
                              />
                            </TableCell>
                          )}
                          {columns.visible('name') && (
                            <TableCell sticky={CHECK_WIDTH} stickyEdge>
                              <span className="ds-cell-id">
                                <MediaThumb
                                  kind="playlist"
                                  src={playlist.artworkUrl}
                                />
                                <SecondaryCell text={playlist.name}>
                                  {playlist.stored?.playlistId ||
                                  playlist.catalogId ? (
                                    <DetailLink
                                      className="ds-cell-title"
                                      kind={
                                        playlist.requiresPublicSource &&
                                        !playlist.stored
                                          ? 'public-playlist'
                                          : 'playlist'
                                      }
                                      id={
                                        playlist.stored?.playlistId ??
                                        playlist.catalogId ??
                                        ''
                                      }
                                    >
                                      {playlist.name}
                                    </DetailLink>
                                  ) : (
                                    playlist.name
                                  )}
                                </SecondaryCell>
                              </span>
                            </TableCell>
                          )}
                          {columns.visible('owner') && (
                            <TableCell>
                              <SecondaryCell>
                                {playlist.ownerName ?? EMPTY_VALUE}
                              </SecondaryCell>
                            </TableCell>
                          )}
                          {columns.visible('tracks') && (
                            <TableCell align="end">
                              {formatCount(playlist.trackTotal)}
                            </TableCell>
                          )}
                          {columns.visible('status') && (
                            <TableCell>
                              <ImportState playlist={playlist} />
                              {playlist.stored && (
                                <ImportedPlaylistLocation
                                  playlist={{
                                    id: playlist.stored.playlistId,
                                    name: playlist.name,
                                  }}
                                />
                              )}
                            </TableCell>
                          )}
                          {columns.visible('schedule') && (
                            <TableCell>
                              <ScheduleCell summary={summary} />
                            </TableCell>
                          )}
                          {columns.visible('checked') && (
                            <TableCell>
                              <DateCell value={summary?.sync.lastCheckedAt} />
                            </TableCell>
                          )}
                          {columns.visible('added') && (
                            <TableCell title="When the playlist was added to this library. Spotify does not provide the date a playlist was saved.">
                              <DateCell value={summary?.createdAt} />
                            </TableCell>
                          )}
                          {columns.visible('imported') && (
                            <TableCell>
                              <DateCell value={playlist.stored?.importedAt} />
                            </TableCell>
                          )}
                          {columns.visible('storedTracks') && (
                            <TableCell align="end">
                              {playlist.stored
                                ? formatCount(playlist.stored.trackCount)
                                : EMPTY_VALUE}
                            </TableCell>
                          )}
                          {columns.visible('linkedTracks') && (
                            <TableCell align="end">
                              {summary
                                ? formatCount(summary.linkedTrackCount)
                                : EMPTY_VALUE}
                            </TableCell>
                          )}
                          {columns.visible('albums') && (
                            <TableCell align="end">
                              {summary
                                ? formatCount(summary.albumCount)
                                : EMPTY_VALUE}
                            </TableCell>
                          )}
                          {columns.visible('duration') && (
                            <TableCell align="end">
                              {summary
                                ? formatRuntime(summary.durationSec / 60)
                                : EMPTY_VALUE}
                            </TableCell>
                          )}
                          {columns.visible('current') && (
                            <TableCell>
                              {playlist.stored
                                ? playlist.current
                                  ? 'Yes'
                                  : 'No'
                                : EMPTY_VALUE}
                            </TableCell>
                          )}
                          {columns.visible('importable') && (
                            <TableCell>
                              {playlist.importable &&
                              cannotImportReason(playlist) === null
                                ? 'Yes'
                                : 'No'}
                            </TableCell>
                          )}
                          {columns.visible('nextSync') && (
                            <TableCell>
                              {formatDateTime(summary?.sync.nextScheduledAt)}
                            </TableCell>
                          )}
                          {columns.visible('description') && (
                            <TableCell>
                              <SecondaryCell>
                                {summary?.description ?? EMPTY_VALUE}
                              </SecondaryCell>
                            </TableCell>
                          )}
                        </TableRow>
                      )
                    },
                  )}
                </TableBody>
              </table>
            </SecondaryTableScroll>
            <SecondaryTableSelectionBar
              selectedCount={targets.length}
              total={selectableIds.length}
            >
              {tooMany && (
                <span role="alert">Import up to 100 playlists at a time.</span>
              )}
              <span className="ds-actions ds-toolbar-end">
                <PlaylistImportButton
                  pending={queue.isPending}
                  primary
                  description={
                    <p>
                      Import {formatItemCount(targets.length, PLAYLISTS)}? Each
                      playlist is read from Spotify and its tracks are imported.
                    </p>
                  }
                  disabled={
                    queue.isPending ||
                    (!likedResult && importJobs?.active) ||
                    !targets.length ||
                    tooMany
                  }
                  feedback={
                    !likedResult &&
                    (!targets.length || queue.isPending || queue.isError)
                      ? importFeedback
                      : undefined
                  }
                  onImport={(destination) =>
                    queue.mutateAsync({
                      destination,
                      playlists: targets.map(({ spotifyId, name }) => ({
                        spotifyId,
                        name,
                      })),
                      batchId: crypto.randomUUID(),
                      likedSongs: false,
                      confirmBroadRun: broad,
                    })
                  }
                >
                  Import selected
                </PlaylistImportButton>
              </span>
            </SecondaryTableSelectionBar>
            {!likedResult && (result || queueError) && (
              <div className="sec-notices">
                {result}
                {queueError}
              </div>
            )}
          </SecondaryTableFrame>
        </>
      )}
    </div>
  )
}
