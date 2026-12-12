import { useQuery } from '@tanstack/react-query'
import { JobEntryPageSchema, type Job, type JobEntry } from '@repo/schemas/job'
import type { ButtonFeedback } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { batchDone, batchStatus, jobStatus } from '@/utils/job-entries'

export function queueReceipt(queued: number, skipped: number): ButtonFeedback {
  if (!queued)
    return {
      phase: 'done',
      label: skipped ? 'No eligible jobs' : 'No jobs queued',
    }
  return {
    phase: 'queued',
    label: skipped
      ? `${formatCount(queued)} queued · ${formatCount(skipped)} skipped`
      : `${formatCount(queued)} queued`,
  }
}

export function submissionFeedback(receipt?: ButtonFeedback): ButtonFeedback {
  return receipt && receipt.phase !== 'unconfirmed'
    ? { phase: 'partial', label: `${receipt.label} · submission unconfirmed` }
    : { phase: 'unconfirmed', label: 'Submission unconfirmed' }
}

export function jobButtonFeedback(
  job: Pick<Job, 'status'> & Partial<Pick<Job, 'waiting'>>,
  completed = 'Completed',
): ButtonFeedback {
  const state = jobStatus({ status: job.status, waiting: job.waiting })
  switch (state) {
    case 'queued':
      return { phase: state, label: 'Queued' }
    case 'running':
      return { phase: state, label: 'Running…' }
    case 'waiting':
      return { phase: state, label: 'Waiting' }
    case 'done':
      return { phase: state, label: completed }
    case 'cancelled':
      return { phase: state, label: 'Cancelled' }
    default:
      return { phase: 'failed', label: 'Failed' }
  }
}

export function jobBatchFeedback(entry: JobEntry): ButtonFeedback {
  if (entry.kind === 'job') return jobButtonFeedback(entry.job)
  const state = batchStatus(entry)
  const done = batchDone(entry)
  if (state === 'waiting') return { phase: state, label: 'Waiting' }
  if (state === 'queued')
    return { phase: state, label: `${formatCount(entry.queued)} queued` }
  if (state === 'running')
    return {
      phase: state,
      label: `${formatCount(done)}/${formatCount(entry.total)} finished`,
    }
  const results = [
    entry.succeeded && `${formatCount(entry.succeeded)} completed`,
    entry.failed && `${formatCount(entry.failed)} failed`,
    entry.cancelled && `${formatCount(entry.cancelled)} cancelled`,
  ]
    .filter(Boolean)
    .join(' · ')
  const outcomes =
    Number(entry.succeeded > 0) +
    Number(entry.failed > 0) +
    Number(entry.cancelled > 0)
  const phase = outcomes > 1 ? 'partial' : state
  return {
    phase:
      phase === 'done' || phase === 'partial' || phase === 'cancelled'
        ? phase
        : 'failed',
    label: results,
  }
}

export function jobBatchPollInterval(entry?: JobEntry) {
  const phase = entry && jobBatchFeedback(entry).phase
  return !phase ||
    phase === 'queued' ||
    phase === 'running' ||
    phase === 'waiting'
    ? 3000
    : false
}

/**
 * Read the aggregate for the exact accepted batch, including one-job batches.
 * `feedback` is set only when the status could not be confirmed.
 */
export function useJobBatch(apiBaseUrl: string, batchId?: string) {
  const result = useQuery({
    queryKey: ['jobs', 'button-batch', batchId],
    enabled: Boolean(batchId),
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/scrape/jobs/entries?${new URLSearchParams({ batchId: batchId ?? '', size: '1' })}`,
        JobEntryPageSchema,
        { signal },
      ),
    refetchInterval: (query) =>
      jobBatchPollInterval(query.state.data?.items[0]),
  })
  const entry = result.data?.items[0]
  if (!batchId) return undefined
  const feedback: ButtonFeedback | undefined =
    result.isError && jobBatchPollInterval(entry)
      ? { phase: 'unconfirmed', label: 'Job status unconfirmed' }
      : undefined
  return {
    entry,
    feedback,
    batchId,
    active: entry ? jobEntryActive(entry) : result.isPending,
  }
}

/** An interrupted selection can have a batch ID before any jobs are confirmed.
 * Keep its check link, but only poll batches with accepted work. */
export function useSelectionBatch(
  apiBaseUrl: string,
  batchId: string | undefined,
  receipt?: { queued: number; interrupted?: boolean },
): ReturnType<typeof useJobBatch> {
  const batch = useJobBatch(apiBaseUrl, receipt?.queued ? batchId : undefined)
  if (!batch && receipt?.interrupted && batchId)
    return { batchId, active: false, entry: undefined, feedback: undefined }
  return batch
}

/** Whether a job or batch still has work queued, running or waiting. */
export function jobEntryActive(entry?: JobEntry) {
  if (!entry) return false
  const state = entry.kind === 'job' ? jobStatus(entry.job) : batchStatus(entry)
  return state === 'queued' || state === 'running' || state === 'waiting'
}
