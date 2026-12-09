'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import type { Job } from '@repo/schemas/job'
import {
  JobIndicator,
  type JobIndicatorState,
} from '@repo/ui/components/ds/job-indicator'
import { formatUntil } from '@repo/ui/lib/format'
import { jobDetailOptions } from '@/utils/job-data'
import { jobStatus } from '@/utils/job-entries'
import { syncStatusStates, type SyncState } from '@/utils/run-status'
import { DetailLink } from './detail-link'
import { useConfig } from './providers'

/** What a place needs to know about a job to show its indicator. */
export type IndicatedJob = {
  jobId: string
  status: Job['status']
  waiting?: Pick<
    NonNullable<Job['waiting']>,
    'reason' | 'until' | 'detail'
  > | null
  errorMessage?: string | null
}

/** The indicator's word: a blocked job says until when it waits. */
export function jobIndicatorLabel(job: IndicatedJob, now: Date = new Date()) {
  return jobStatus(job) === 'waiting' && job.waiting?.until
    ? `Until ${formatUntil(job.waiting.until, now)}`
    : undefined
}

/**
 * The one job indicator for the app: the job's state in the shared
 * vocabulary (`jobStatus`), opening the job in the job details inspector.
 * `state` replaces the job's own state where a sync or schedule decides it,
 * such as a paused sync whose last job finished.
 */
export function JobStatusIndicator({
  job,
  name,
  state,
  label,
  reason,
}: {
  job: IndicatedJob | null
  name: string
  state?: JobIndicatorState
  label?: string
  /** Why it failed, stopped or waits, where the job itself does not say. */
  reason?: string | null
}) {
  if (!job) return <JobIndicator state="never" name={name} label={label} />
  const why =
    reason ??
    (job.status === 'failed' || job.status === 'cancelled'
      ? job.errorMessage
      : jobStatus(job) === 'waiting'
        ? job.waiting?.detail
        : null)
  return (
    <JobIndicator
      asChild
      state={state ?? jobStatus(job)}
      label={label ?? (state ? undefined : jobIndicatorLabel(job))}
      name={name}
      title={why ?? undefined}
    >
      <DetailLink kind="job" id={job.jobId} />
    </JobIndicator>
  )
}

/**
 * A batch's indicator. The inspector has no batch kind, so it opens Jobs
 * filtered to the batch.
 */
export function BatchIndicator({
  batchId,
  state,
  name,
  label,
  count,
  title,
}: {
  batchId: string
  state: JobIndicatorState
  name: string
  label?: string
  count?: string
  title?: string
}) {
  return (
    <JobIndicator
      asChild
      batch
      state={state}
      name={name}
      label={label}
      count={count}
      title={title}
    >
      <Link
        href={`/jobs?${new URLSearchParams({ batchId })}`}
        prefetch={false}
      />
    </JobIndicator>
  )
}

/**
 * A Last.fm or subscription sync's indicator: its current or last job. While
 * the sync runs, the job decides the state, so a queued job held back by its
 * provider shows Waiting; otherwise the sync's own state does (Paused between
 * runs, Done, Failed, Cancelled when stopped).
 */
export function SyncIndicator({
  sync,
  name,
  reason,
}: {
  sync: { state: SyncState; job: Pick<Job, 'id' | 'status'> | null }
  name: string
  /** Why the sync failed or is paused, for the tooltip. */
  reason?: string | null
}) {
  const { apiBaseUrl } = useConfig()
  const queued = sync.state === 'running' && sync.job?.status === 'queued'
  const current = useQuery({
    ...jobDetailOptions(apiBaseUrl, sync.job?.id ?? ''),
    enabled: queued,
  })
  if (!sync.job) return <JobStatusIndicator job={null} name={name} />
  const job: IndicatedJob =
    queued && current.data
      ? { ...current.data, jobId: current.data.id }
      : { jobId: sync.job.id, status: sync.job.status }
  return (
    <JobStatusIndicator
      job={job}
      name={name}
      state={
        sync.state === 'running' ? undefined : syncStatusStates[sync.state]
      }
      reason={reason}
    />
  )
}
