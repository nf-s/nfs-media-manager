'use client'

import Link from 'next/link'
import type { MouseEventHandler } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Job } from '@repo/schemas/job'
import {
  JobIndicator,
  type JobIndicatorState,
} from '@repo/ui/components/ds/job-indicator'
import { formatUntil } from '@repo/ui/lib/format'
import { jobDetailOptions } from '@/utils/job-data'
import { jobStatus } from '@/utils/job-entries'
import { scopedHref, type Library } from '@/utils/media-scope'
import { providerOverviewOptions } from '@/utils/provider-health'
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

/** Close a modal review only when the job opens in the current tab. */
export function closeReviewOnJobOpen(
  close: () => void,
): MouseEventHandler<HTMLAnchorElement> {
  return (event) => {
    if (
      event.button === 0 &&
      !event.metaKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey
    )
      close()
  }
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
  count,
  state,
  label,
  reason,
  onClick,
  provider,
}: {
  job: IndicatedJob | null
  count?: string
  /** A list row knows its provider but may not have the queue's wait details. */
  provider?: string
  onClick?: MouseEventHandler<HTMLAnchorElement>
  name: string
  state?: JobIndicatorState
  label?: string
  /** Why it failed, stopped or waits, where the job itself does not say. */
  reason?: string | null
}) {
  if (!job) return <JobIndicator state="never" name={name} label={label} />
  if (
    provider &&
    job.status === 'queued' &&
    job.waiting === undefined &&
    !state
  )
    return (
      <QueuedJob
        job={job}
        provider={provider}
        name={name}
        count={count}
        onClick={onClick}
      />
    )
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
      count={count}
      label={label ?? (state ? undefined : jobIndicatorLabel(job))}
      name={name}
      title={why ?? undefined}
    >
      <DetailLink kind="job" id={job.jobId} onClick={onClick} />
    </JobIndicator>
  )
}

/** Queued rows share the provider overview, with no job reads or row timers. */
function QueuedJob({
  job,
  provider,
  name,
  count,
  onClick,
}: {
  job: IndicatedJob
  provider: string
  count?: string
  name: string
  onClick?: MouseEventHandler<HTMLAnchorElement>
}) {
  const { apiBaseUrl } = useConfig()
  const overview = useQuery({
    ...providerOverviewOptions(apiBaseUrl),
    refetchInterval: false,
    staleTime: 60000,
  })
  const queue = overview.data?.providers.find(
    (item) => item.id === provider,
  )?.queue
  const waiting =
    queue?.reason && queue.detail
      ? { reason: queue.reason, until: queue.until, detail: queue.detail }
      : null
  return (
    <JobStatusIndicator
      job={{ ...job, waiting }}
      name={name}
      count={count}
      onClick={onClick}
    />
  )
}

/** Read one submitted job by its receipt. Table rows use their existing data. */
export function useSubmittedJob(jobId?: string | null) {
  const { apiBaseUrl } = useConfig()
  const current = useQuery({
    ...jobDetailOptions(apiBaseUrl, jobId ?? ''),
    enabled: Boolean(jobId),
  })
  const job = current.data && jobId ? { ...current.data, jobId } : undefined
  return {
    jobId,
    job,
    active: Boolean(
      jobId &&
      (current.isPending ||
        job?.status === 'queued' ||
        job?.status === 'running'),
    ),
  }
}

/** The action returned an ID without a status. Keep its link while loading. */
export function SubmittedJobIndicator({
  receipt,
  name,
  onClick,
}: {
  onClick?: MouseEventHandler<HTMLAnchorElement>
  receipt: ReturnType<typeof useSubmittedJob>
  name: string
}) {
  const { job, jobId } = receipt
  if (!jobId) return null
  return job ? (
    <JobStatusIndicator job={job} name={name} onClick={onClick} />
  ) : (
    <DetailLink kind="job" id={jobId} onClick={onClick}>
      {name}
    </DetailLink>
  )
}

export function batchJobsHref(batchId: string, mediaType?: Library) {
  const href = `/jobs?${new URLSearchParams({ batchId })}`
  return mediaType ? scopedHref(href, mediaType) : href
}

/**
 * A batch's indicator. The inspector has no batch kind, so it opens Jobs
 * filtered to the batch.
 */
export function BatchIndicator({
  batchId,
  mediaType,
  state,
  name,
  label,
  count,
  title,
}: {
  batchId: string
  mediaType?: Library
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
      <Link href={batchJobsHref(batchId, mediaType)} prefetch={false} />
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
