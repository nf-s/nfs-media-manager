'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useId, useRef, useState } from 'react'
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import type { z } from 'zod'
import {
  SpotifyAccountStatusSchema,
  SpotifyDisconnectResultSchema,
  SpotifySavedAlbumJobStateSchema,
  SpotifySavedAlbumStatusSchema,
  SpotifySavedAlbumSyncSchema,
  SpotifySavedAlbumsInputSchema,
} from '@repo/schemas/spotify'
import {
  PlaylistSyncScheduleSchema,
  PlaylistSyncSettingsSchema,
  type PlaylistSyncSchedule,
} from '@repo/schemas/tracks'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { formatDateTime } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import {
  PLAYLIST_SYNC_POLL_MS,
  playlistJobActive,
  playlistJobActivityLabel,
} from '@/utils/playlist-sync'
import { runStatusLabel, runStatusStates } from '@/utils/run-status'
import { spotifyAuthorizationUrl } from '@/utils/spotify-authorize'
import { spotifyCallbackSetup } from '@/utils/spotify-setup'
import { youtubeScheduleLabels } from '@/utils/youtube'
import { ConfirmAction } from './confirm-action'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SpotifySavedAlbumsTable,
  spotifySavedAlbumsKey,
  spotifySavedAlbumRowsKey,
  spotifySavedAlbumsPath,
} from './spotify-saved-albums-table'

const accountKey = ['spotify-account']
const statusKey = [...spotifySavedAlbumsKey, 'status']
type SavedAlbumStatus = z.infer<typeof SpotifySavedAlbumStatusSchema>

function SpotifyAlbumAccount({
  account,
  busy,
}: {
  account: UseQueryResult<z.infer<typeof SpotifyAccountStatusSchema>>
  busy: boolean
}) {
  const { apiBaseUrl, appUrl } = useConfig()
  const client = useQueryClient()
  const outcome = useSearchParams().get('spotify')
  const connect = useMutation({
    mutationFn: () => spotifyAuthorizationUrl(apiBaseUrl, {}),
    onSuccess: (url) => window.location.assign(url),
  })
  const disconnect = useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/account',
        SpotifyDisconnectResultSchema,
        {
          method: 'DELETE',
        },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: accountKey }),
  })
  const status = account.data
  const setup = spotifyCallbackSetup(
    apiBaseUrl,
    appUrl,
    status?.redirectUri ?? null,
  )
  const accountBusy = busy || connect.isPending || disconnect.isPending
  return (
    <>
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
      {account.isPending && <Skeleton width="50%" height={16} />}
      {status && (
        <>
          <KeyValues
            items={[
              {
                label: 'Spotify',
                value: status.connected ? (
                  <Status state="done">Connected</Status>
                ) : (
                  <Status state="attention">Needs sign-in</Status>
                ),
              },
            ]}
          />
          {!status.configured && (
            <Notice tone="attention">
              Configure Client ID and Redirect URI in{' '}
              <Link href="/providers/spotify">Spotify provider settings</Link>.
            </Notice>
          )}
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
          <span className="ds-actions">
            <Button
              size="md"
              variant={status.connected ? 'default' : 'primary'}
              disabled={accountBusy || !status.configured}
              feedback={
                connect.isSuccess
                  ? { phase: 'waiting', label: 'Waiting for authorization' }
                  : mutationFeedback(connect, {
                      pending: 'Opening Spotify…',
                      success: 'Waiting for authorization',
                      error: 'Connection failed',
                    })
              }
              onClick={() => connect.mutate()}
            >
              {status.connected ? 'Reconnect Spotify' : 'Connect Spotify'}
            </Button>
            {status.connected && (
              <ConfirmAction
                size="md"
                confirmVariant="danger"
                question="Disconnect Spotify?"
                details="Reconnect to scan again. Previously scanned albums stay available."
                confirmLabel="Disconnect"
                disabled={accountBusy}
                feedback={mutationFeedback(disconnect, {
                  pending: 'Disconnecting…',
                  success: 'Disconnected',
                  error: 'Disconnect unconfirmed',
                })}
                onConfirm={() => disconnect.mutate()}
              >
                Disconnect
              </ConfirmAction>
            )}
          </span>
        </>
      )}
      {!status?.connected && disconnect.isSuccess && (
        <Notice>Disconnected from Spotify.</Notice>
      )}
      {(connect.isError || disconnect.isError) && (
        <Notice tone="danger">
          {errorMessage(
            connect.error ?? disconnect.error,
            'Could not update the Spotify connection.',
          )}
        </Notice>
      )}
    </>
  )
}

export default function SpotifySavedAlbumsImport() {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const account = useQuery({
    queryKey: accountKey,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/status',
        SpotifyAccountStatusSchema,
        { signal },
      ),
  })
  const limitId = useId()
  const scheduleId = useId()
  const [limit, setLimit] = useState('20')
  const [scanAll, setScanAll] = useState(false)
  const listing = useQuery<SavedAlbumStatus>({
    queryKey: statusKey,
    refetchInterval: (query) => {
      if (playlistJobActive(query.state.data?.job)) return PLAYLIST_SYNC_POLL_MS
      return query.state.data && query.state.data.sync.schedule !== 'off'
        ? 30_000
        : false
    },
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${spotifySavedAlbumsPath}/status`,
        SpotifySavedAlbumStatusSchema,
        { signal },
      ),
  })
  const scan = useMutation({
    mutationFn: () =>
      fetchApiData(
        apiBaseUrl,
        `${spotifySavedAlbumsPath}/scan`,
        SpotifySavedAlbumJobStateSchema,
        {
          method: 'POST',
          body: JSON.stringify(
            SpotifySavedAlbumsInputSchema.parse({
              ...(scanAll ? {} : { limit: Number(limit) }),
              scanAll,
              confirmBroadRun: scanAll,
            }),
          ),
        },
      ),
    onSuccess: async ({ job }) => {
      await client.cancelQueries({ queryKey: statusKey })
      client.setQueryData<SavedAlbumStatus>(
        statusKey,
        (previous) => previous && { ...previous, job },
      )
      setScanAll(false)
      await Promise.all([
        client.invalidateQueries({ queryKey: statusKey }),
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
    },
  })
  const schedule = useMutation({
    mutationFn: (value: PlaylistSyncSchedule) =>
      fetchApiData(
        apiBaseUrl,
        `${spotifySavedAlbumsPath}/schedule`,
        SpotifySavedAlbumSyncSchema,
        {
          method: 'PUT',
          body: JSON.stringify(
            PlaylistSyncSettingsSchema.parse({ schedule: value }),
          ),
        },
      ),
    onSuccess: async (sync) => {
      await client.cancelQueries({ queryKey: statusKey })
      client.setQueryData<SavedAlbumStatus>(
        statusKey,
        (previous) => previous && { ...previous, sync },
      )
      await client.invalidateQueries({ queryKey: statusKey })
    },
  })
  const job = listing.data?.job
  const sync = listing.data?.sync
  const scanActive = playlistJobActive(job)
  const scanBusy = scan.isPending || scanActive
  const change = job
    ? JSON.stringify([job.jobId, job.status, job.progress?.pagesRead])
    : null
  const priorJob = useRef(change)
  useEffect(() => {
    if (change !== priorJob.current) {
      void client.invalidateQueries({ queryKey: spotifySavedAlbumRowsKey })
      if (!scanActive && change) {
        void Promise.all([
          client.invalidateQueries({ queryKey: ['jobs'] }),
          client.invalidateQueries({ queryKey: ['job-activity'] }),
          client.invalidateQueries({ queryKey: ['albums'] }),
        ])
      }
    }
    priorJob.current = change
  }, [change, client, scanActive])
  const activity = job ? playlistJobActivityLabel(job) : null
  const scheduleFeedback = mutationFeedback(schedule, {
    pending: 'Saving schedule…',
    success: 'Schedule saved',
    error: 'Schedule save failed',
  })
  const connected = account.data?.connected === true
  return (
    <div className="sec-fill">
      <div className="ds-panelpad sec-form">
        <SpotifyAlbumAccount account={account} busy={scanBusy} />
        {connected && (
          <form
            className="sec-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (!scanBusy) scan.mutate()
            }}
          >
            <div className="sec-form-row">
              <div className="ds-field">
                <Label htmlFor={limitId}>Albums to scan</Label>
                <Input
                  id={limitId}
                  controlSize="md"
                  type="number"
                  min={1}
                  max={50}
                  required
                  disabled={scanBusy || scanAll}
                  value={limit}
                  onChange={(event) => setLimit(event.target.value)}
                />
              </div>
              <Button
                size="md"
                variant={job ? 'default' : 'primary'}
                type="submit"
                disabled={scanBusy}
                feedback={
                  !scan.isSuccess
                    ? mutationFeedback(scan, {
                        pending: 'Queueing scan…',
                        success: 'Scan queued',
                        error: 'Scan could not be queued',
                      })
                    : undefined
                }
              >
                Scan saved albums
              </Button>
            </div>
            <label className="ds-checkrow">
              <input
                type="checkbox"
                className="ds-check"
                checked={scanAll}
                disabled={scanBusy}
                onChange={(event) => setScanAll(event.target.checked)}
              />
              Scan all saved albums
            </label>
            <p className="ds-help">
              {scanAll
                ? 'A full scan can take several minutes. You can leave this page while it runs.'
                : 'Scanned albums are saved outside your library for you to review and add.'}
            </p>
          </form>
        )}
        {sync && (
          <div className="sec-form">
            <div className="ds-field">
              <Label htmlFor={scheduleId}>Automatically add new albums</Label>
              <Select
                id={scheduleId}
                controlSize="md"
                title={scheduleFeedback?.label}
                value={
                  schedule.isPending
                    ? (schedule.variables ?? sync.schedule)
                    : sync.schedule
                }
                disabled={
                  schedule.isPending || (!connected && sync.schedule === 'off')
                }
                aria-busy={schedule.isPending || undefined}
                aria-invalid={schedule.isError || undefined}
                onChange={(event) => {
                  const parsed = PlaylistSyncScheduleSchema.safeParse(
                    event.target.value,
                  )
                  if (parsed.success) schedule.mutate(parsed.data)
                }}
              >
                {PlaylistSyncScheduleSchema.options.map((value) => (
                  <option
                    key={value}
                    value={value}
                    disabled={!connected && value !== 'off'}
                  >
                    {youtubeScheduleLabels[value]}
                  </option>
                ))}
              </Select>
              <span className="sr-only" role="status">
                {scheduleFeedback?.label}
              </span>
              <p className="ds-help">
                Checks all Spotify saves and adds albums saved after you enable
                the schedule. Automatic additions use Spotify data without
                fetching extra metadata.
              </p>
              {sync.schedule !== 'off' && (
                <p className="ds-help">
                  {connected
                    ? sync.nextScheduledAt &&
                      `Next check ${formatDateTime(sync.nextScheduledAt)}.`
                    : 'Reconnect Spotify to resume automatic additions.'}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      <div className="sec-notices">
        {job && (
          <Notice tone={job.status === 'failed' ? 'danger' : undefined}>
            <span className="sec-line">
              <DetailLink kind="job" id={job.jobId}>
                <Status state={runStatusStates[job.status]}>
                  {runStatusLabel(job.status)}
                </Status>{' '}
                Saved album scan
              </DetailLink>
              {activity && <span>{activity}</span>}
              {job.errorMessage && <span>{job.errorMessage}</span>}
            </span>
          </Notice>
        )}
        {scan.isError && (
          <Notice tone="danger">
            {errorMessage(scan.error, 'Could not queue the saved album scan.')}
          </Notice>
        )}
        {schedule.isError && (
          <Notice tone="danger">
            {errorMessage(schedule.error, 'Could not save the schedule.')}
          </Notice>
        )}
        {listing.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={() => listing.refetch()}>
                Retry
              </ReadButton>
            }
          >
            Could not load the saved album scan status and schedule.
          </Notice>
        )}
      </div>
      <SpotifySavedAlbumsTable />
    </div>
  )
}
