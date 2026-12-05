'use client'

import { useEffect, useRef } from 'react'
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { JobSchema } from '@repo/schemas/job'
import type { SoundchartsPlacementPage } from '@repo/schemas/soundcharts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'
import { Button } from '@repo/ui/components/ui/button'
import { z } from 'zod'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

type ReadState = Pick<SoundchartsPlacementPage, 'configured' | 'job' | 'stale'>
const apiFailure = z.object({ statusCode: z.number().int() })

function readError(error: unknown, fallback: string) {
  return apiFailure.safeParse(error).success
    ? errorMessage(error, fallback)
    : fallback
}

function isActive(job: ReadState['job']) {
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
  refreshPath = path,
}: {
  path: string
  schema: z.ZodType<T>
  refreshPath?: string
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const queryKey = soundchartsReadKey(apiBaseUrl, path)
  const query = useQuery({
    ...soundchartsReadOptions(apiBaseUrl, path, schema),
    refetchInterval: ({ state }) =>
      state.status === 'success' && isActive(state.data?.job ?? null)
        ? 3000
        : false,
  })
  const { isPending, error, mutate } = useMutation({
    ...detailNetwork,
    mutationFn: (explicit: boolean) => {
      const url = explicit
        ? `${refreshPath}${refreshPath.includes('?') ? '&' : '?'}refresh=true`
        : refreshPath
      return fetchApiData(apiBaseUrl, url, JobSchema, {
        method: 'POST',
        signal: detailRequestSignal(),
      })
    },
    onSuccess: (receipt) => {
      // Keep the saved result visible and start polling immediately after acceptance.
      client.setQueryData<T>(queryKey, (data) => {
        if (!data || data.job?.jobId === receipt.id) return data
        return {
          ...data,
          job: {
            jobId: receipt.id,
            status: receipt.status,
            errorMessage: receipt.errorMessage,
            createdAt: receipt.createdAt,
            finishedAt: receipt.finishedAt,
          },
        }
      })
      return client.invalidateQueries({ queryKey, exact: true })
    },
  })
  const attempted = useRef(new Set<string>())
  const { data } = query
  useEffect(() => {
    if (
      !data?.configured ||
      !data.stale ||
      !query.isSuccess ||
      attempted.current.has(path) ||
      isActive(data.job) ||
      hasFailed(data.job)
    )
      return
    attempted.current.add(path)
    mutate(false)
  }, [data, query.isSuccess, path, mutate])

  const active = isActive(data?.job ?? null)
  return {
    query,
    requesting: isPending || active,
    failed: Boolean(error) || hasFailed(data?.job ?? null),
    submitError: error,
    retry: () => {
      attempted.current.add(path)
      mutate(true)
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
    <DetailLink kind="job" id={job.jobId}>
      View job
    </DetailLink>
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
      <Notice action={jobLink}>
        <Status state={job?.status === 'queued' ? 'queued' : 'running'}>
          {job?.status === 'queued'
            ? `Waiting for ${label}`
            : `Checking ${label}…`}
        </Status>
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
