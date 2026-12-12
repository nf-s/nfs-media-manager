'use client'

import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { LastfmTrackStatsInputSchema } from '@repo/schemas/lastfm'
import type { ButtonFeedback } from '@repo/ui/components/ui/button'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { dispatchFilmSelection } from '@/utils/film-selection'
import { ConfirmAction } from './confirm-action'
import { useSelectionBatch } from './job-button-feedback'
import { JobBatchReceipt } from './job-bulk-actions'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'

const TRACKS = { one: 'track', other: 'tracks' }
const lastfmTrackStatsPath = '/api/v1/lastfm/track-stats'

/**
 * Metadata selection: queue Last.fm listener and scrobble counts for the
 * selected tracks. The server skips tracks read in the last 30 days.
 */
export function useLastfmTrackStatsSelection({
  onSelect,
  onPendingChange,
  catalogScope,
}: {
  onSelect: (ids: string[]) => void
  onPendingChange: (pending: boolean) => void
  catalogScope?: CatalogScopeQuery
}) {
  const { apiBaseUrl } = useConfig()
  const [batchId, setBatchId] = useState('')
  const [progress, setProgress] = useState(0)
  const queue = useMutation({
    retry: false,
    mutationFn: (ids: string[]) => {
      const batch = crypto.randomUUID()
      setBatchId(batch)
      return dispatchFilmSelection(
        ids,
        (chunk) =>
          fetchApiData(
            apiBaseUrl,
            lastfmTrackStatsPath,
            EnrichmentResultSchema,
            {
              method: 'POST',
              body: JSON.stringify(
                LastfmTrackStatsInputSchema.parse({
                  trackIds: chunk,
                  batchId: batch,
                  catalogScope,
                }),
              ),
            },
          ),
        setProgress,
      )
    },
    onMutate: () => {
      setProgress(0)
      onPendingChange(true)
    },
    onSuccess: (result, ids) => {
      const completed = new Set(result.completed)
      onSelect(ids.filter((id) => !completed.has(id)))
    },
    onSettled: () => onPendingChange(false),
  })
  const jobs = useSelectionBatch(apiBaseUrl, batchId, queue.data)
  const status = queue.isPending ? (
    <></>
  ) : queue.isError ? (
    <span role="alert">
      {errorMessage(queue.error, 'Could not queue Last.fm counts.')}
    </span>
  ) : queue.data ? (
    <span>
      <JobBatchReceipt
        mediaType="track"
        batch={jobs}
        name="Read Last.fm counts"
      />
      {queue.data.skipped > 0 && ` ${formatCount(queue.data.skipped)} skipped`}
      {queue.data.interrupted && ' Submission unconfirmed.'}
      {queue.data.warnings.map((warning) => (
        <span key={warning} className="block">
          {warning}
        </span>
      ))}
    </span>
  ) : null
  const feedback: ButtonFeedback | undefined = queue.isPending
    ? {
        phase: 'pending',
        label: `Submitting · ${formatCount(progress)} confirmed`,
      }
    : queue.isError
      ? { phase: 'failed', label: 'Could not submit' }
      : undefined
  return {
    status,
    pending: queue.isPending,
    action: (selectedIds: string[], disabled: boolean) =>
      selectedIds.length || feedback || queue.data ? (
        <ConfirmAction
          confirm={selectedIds.length > 5}
          question={`Read Last.fm counts for ${formatItemCount(selectedIds.length, TRACKS)}?`}
          details="One Last.fm request a second for each track. Tracks read in the last 30 days are skipped."
          confirmLabel="Read Last.fm counts"
          disabled={
            disabled || queue.isPending || jobs?.active || !selectedIds.length
          }
          feedback={feedback}
          onConfirm={() => queue.mutate(selectedIds)}
        >
          Read Last.fm counts
        </ConfirmAction>
      ) : null,
  }
}
