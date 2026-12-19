'use client'

import { useEffect, useRef } from 'react'
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import type { SoundchartsPlacementPage } from '@repo/schemas/soundcharts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import { z } from 'zod'
import { fetchApiData } from '@/utils/api'
import {
  detailNetwork,
  detailRequestSignal,
  isDetailTimeout,
} from '@/utils/detail-request'
import { JobStatusIndicator } from './job-indicator'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

type ReadState = Pick<SoundchartsPlacementPage, 'configured' | 'job' | 'stale'>
const apiFailure = z.object({ statusCode: z.number().int() })
const SOUNDCHARTS_REQUEST_TIMEOUT_MS = 120_000

function readError(error: unknown, fallback: string) {
  if (isDetailTimeout(error)) return 'The Soundcharts request timed out.'
  return apiFailure.safeParse(error).success
    ? errorMessage(error, fallback)
    : fallback
}

function isRunning(job: ReadState['job']) {
  return job?.status === 'queued' || job?.status === 'running'
}

function hasFailed(job: ReadState['job']) {
  return job?.status === 'failed' || job?.status === 'cancelled'
}

export function soundchartsReadKey(apiBaseUrl: string, path: string) {
  return ['soundcharts', apiBaseUrl, path]
}

export function soundchartsReadOptions<T>(
  apiBaseUrl: string,
  path: string,
  schema: z.ZodType<T>,
) {
  return queryOptions({
    ...detailNetwork,
    queryKey: soundchartsReadKey(apiBaseUrl, path),
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, path, schema, {
        signal: detailRequestSignal(signal),
      }),
  })
}

export function useSoundchartsRead<T extends ReadState>({
  path,
  schema,
  resume = false,
  onLoaded,
}: {
  path: string
  schema: z.ZodType<T>
  resume?: boolean
  onLoaded?: (data: T) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const {
    isPending,
    error,
    mutate,
    variables,
    data: submitted,
  } = useMutation({
    ...detailNetwork,
    retry: false,
    mutationFn: ({ path, explicit }: { path: string; explicit: boolean }) => {
      const url = explicit
        ? `${path}${path.includes('?') ? '&' : '?'}refresh=true`
        : path
      return fetchApiData(apiBaseUrl, url, schema, {
        method: 'POST',
        signal: detailRequestSignal(undefined, SOUNDCHARTS_REQUEST_TIMEOUT_MS),
      })
    },
    onSuccess: async (result, { path }) => {
      const key = soundchartsReadKey(apiBaseUrl, path)
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData<T>(key, (current) =>
        current?.job?.jobId === result.job?.jobId &&
        current?.job?.status === 'succeeded' &&
        isRunning(result.job)
          ? current
          : result,
      )
      // This callback runs even when the tab closed during the POST.
      if (!isRunning(result.job) && !hasFailed(result.job)) onLoaded?.(result)
    },
  })
  // Page metadata comes from the appearances read. Only a click can start
  // a provider request. Keep polling the submitted offset as the list updates.
  const resumeJob = resume && !variables
  const query = useQuery({
    ...soundchartsReadOptions(apiBaseUrl, variables?.path ?? path, schema),
    staleTime: 0,
    enabled: ({ state }) => resumeJob || isRunning(state.data?.job ?? null),
    refetchInterval: ({ state }) =>
      state.status === 'success' && isRunning(state.data?.job ?? null)
        ? 3000
        : false,
  })
  const job = query.data?.job ?? null
  const watching = useRef(false)
  useEffect(() => {
    if (isRunning(job) || (resumeJob && query.isFetching))
      watching.current = true
    else if (watching.current && query.data) {
      watching.current = false
      if (!hasFailed(job)) onLoaded?.(query.data)
    }
  }, [job, query.data, query.isFetching, resumeJob, onLoaded])
  return {
    query,
    requesting: isPending || isRunning(job) || (resumeJob && query.isFetching),
    failed: Boolean(error) || ((!!submitted || resumeJob) && hasFailed(job)),
    submitError: error,
    request: (explicit: boolean) => mutate({ path, explicit }),
    retry: () => mutate({ path: variables?.path ?? path, explicit: true }),
  }
}

export function SoundchartsFetchStatus({
  read,
  label,
}: {
  read: ReturnType<typeof useSoundchartsRead<ReadState>>
  label: string
}) {
  const { query, requesting, failed, submitError, retry } = read
  const job = query.data?.job
  const jobLink = job && (
    <JobStatusIndicator
      provider="soundcharts"
      job={job}
      name={`Check Soundcharts for ${label}`}
    />
  )
  if (query.isError)
    return (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={query.refetch}>
            Retry
          </ReadButton>
        }
      >
        {readError(query.error, `Could not read ${label}.`)}
      </Notice>
    )
  if (requesting)
    return (
      <Notice
        action={
          job?.status === 'queued' || job?.status === 'running'
            ? jobLink
            : undefined
        }
      >
        {job?.status === 'queued' || job?.status === 'running'
          ? `Soundcharts · ${label}`
          : `Checking Soundcharts for ${label}…`}
      </Notice>
    )
  if (failed)
    return (
      <Notice
        tone="attention"
        action={
          (submitError || query.data?.configured) && (
            <Button size="xs" onClick={retry}>
              Retry
            </Button>
          )
        }
      >
        {submitError ? (
          readError(submitError, `Could not refresh ${label}.`)
        ) : (
          <>
            {`Could not refresh ${label}.`} {job?.errorMessage} {jobLink}
          </>
        )}
      </Notice>
    )
  return null
}
