'use client'

import Link from 'next/link'
import { useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  type AlbumCollectionSpotifyJobQuery,
  type QueueAlbumCollectionSpotifyJobs,
} from '@repo/schemas/album-collections'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { Notice } from '@repo/ui/components/ds/feedback'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { scopedHref } from '@/utils/media-scope'
import { ConfirmAction } from './confirm-action'
import { errorMessage } from './lastfm-sync'
import { SelectionBar, type RowSelection } from './merge-bar'
import { useConfig } from './providers'

export function CollectionSpotifyLookup({
  path,
  query,
  selection,
}: {
  path: string
  query: AlbumCollectionSpotifyJobQuery
  selection: RowSelection
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const previous = useRef<{ key: string; batchId: string } | null>(null)
  const target: QueueAlbumCollectionSpotifyJobs['selection'] =
    selection.matching
      ? { kind: 'matching', excludedIds: selection.excludeIds }
      : { kind: 'explicit', ids: selection.ids }
  const key = JSON.stringify([target, selection.count])
  const broad = selection.count > 5
  const albums = formatItemCount(selection.count, {
    one: 'album',
    other: 'albums',
  })
  const queue = useMutation({
    mutationFn: (submittedKey: string) => {
      // Retrying an interrupted submission must identify the same batch.
      if (previous.current?.key !== submittedKey)
        previous.current = { key: submittedKey, batchId: crypto.randomUUID() }
      return fetchApiData(
        apiBaseUrl,
        `${path}/spotify-jobs`,
        EnrichmentResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({
            query,
            selection: target,
            expectedCount: selection.count,
            confirmBroadRun: broad,
            batchId: previous.current.batchId,
          } satisfies QueueAlbumCollectionSpotifyJobs),
        },
      )
    },
    onSuccess: (_receipt, submittedKey) => {
      previous.current = null
      if (submittedKey === key) selection.clear()
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
    },
  })
  return (
    <>
      <SelectionBar
        selection={selection}
        total={selection.total}
        actions={
          <ConfirmAction
            key={key}
            variant="primary"
            confirm={broad}
            question={`Look up ${albums} on Spotify?`}
            details="Each selected album can queue one Spotify job. Provider rate limits apply."
            confirmLabel="Queue lookups"
            onConfirm={() => queue.mutate(key)}
            disabled={queue.isPending}
            feedback={
              queue.isPending
                ? { phase: 'pending', label: 'Queueing lookups…' }
                : undefined
            }
          >
            Look up on Spotify
          </ConfirmAction>
        }
      />
      {queue.isError && (
        <Notice tone="danger">
          {errorMessage(queue.error, 'Could not queue Spotify lookups.')}
        </Notice>
      )}
      {queue.data && (
        <Notice
          action={
            queue.data.queued > 0 && (
              <Link
                href={scopedHref(
                  `/jobs?batchId=${encodeURIComponent(queue.data.batchId)}`,
                  'album',
                )}
              >
                View lookup jobs
              </Link>
            )
          }
        >
          Spotify album lookups: {formatCount(queue.data.queued)} queued ·{' '}
          {formatCount(queue.data.skipped)} skipped.
          {queue.data.warnings.map((warning) => (
            <span className="block" key={warning}>
              {warning}
            </span>
          ))}
        </Notice>
      )}
    </>
  )
}
