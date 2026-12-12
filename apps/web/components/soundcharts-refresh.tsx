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
  return job?.status === 'running'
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
  enabled = true,
  path,
  schema,
}: {
  path: string
  schema: z.ZodType<T>
  enabled?: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const query = useQuery({
    ...soundchartsReadOptions(apiBaseUrl, path, schema),
    enabled,
    refetchInterval: ({ state }) =>
      state.status === 'success' && isRunning(state.data?.job ?? null)
        ? 3000
        : false,
  })
  const { isPending, error, mutate, variables } = useMutation({
    ...detailNetwork,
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
        current?.job?.finishedAt &&
        isRunning(result.job)
          ? current
          : result,
      )
    },
  })
  const attempted = useRef(new Set<string>())
  const { data } = query
  useEffect(() => {
    if (
      !enabled ||
      !data?.configured ||
      (!data.stale && data.job?.status !== 'queued') ||
      !query.isSuccess ||
      attempted.current.has(path) ||
      isRunning(data.job) ||
      hasFailed(data.job)
    )
      return
    attempted.current.add(path)
    mutate({ path, explicit: false })
  }, [data, enabled, query.isSuccess, path, mutate])

  const currentRequest = variables?.path === path
  const submitError = currentRequest ? error : null
  return {
    query,
    requesting: (currentRequest && isPending) || isRunning(data?.job ?? null),
    failed: Boolean(submitError) || hasFailed(data?.job ?? null),
    submitError,
    retry: () => {
      attempted.current.add(path)
      mutate({ path, explicit: true })
    },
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
          query.data?.configured && (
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
