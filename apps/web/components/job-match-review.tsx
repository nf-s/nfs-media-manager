'use client'

import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArtistProfileProviderSchema } from '@repo/schemas/artist-profiles'
import type { NeedsMatchQuery } from '@repo/schemas/find-match'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { ReadButton } from './read-button'
import {
  FindMatch,
  useUnresolvedMatches,
  type FindMatchContext,
} from './find-match'
import { MediaFindMatch, queueMediaRefresh } from './provider-identifiers'
import { queueArtistRefresh } from '@/utils/artist-providers'
import { matchDiagnosticsKey } from '@/utils/match-diagnostics'
import { useSourceCatalog, useSourceAvailability } from './provider-sources'
import { useConfig } from './providers'
import { SubmittedJobIndicator, useSubmittedJob } from './job-indicator'

/** Pin the candidates to the opened attempt, even if another lookup has run since. */
export function JobMatchReview({
  scope,
  provider,
  jobId,
  onDone,
  onClose,
  onPendingChange,
}: {
  scope: { kind: NeedsMatchQuery['kind']; id: string }
  provider: string
  jobId: string
  onDone?: () => void
  onClose?: () => void
  onPendingChange?: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [closed, setClosed] = useState(false)
  const [refreshId, setRefreshId] = useState<string>()
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const receipt = useSubmittedJob(refreshId)
  const catalog = useSourceCatalog()
  const source = catalog.data?.find((entry) => entry.id === provider)
  const unavailable = useSourceAvailability(source ? [source] : [])(source)
  const query = useUnresolvedMatches(scope, !closed, jobId)
  const lookup = query.data?.items.find((entry) => entry.provider === provider)
  if (refreshId)
    return <SubmittedJobIndicator receipt={receipt} name="Match refresh" />
  if (closed) return null
  if (query.isError)
    return (
      <Notice
        tone="danger"
        action={<ReadButton read={query.refetch}>Retry</ReadButton>}
      >
        Could not load saved candidates.
      </Notice>
    )
  if (query.isPending) return <Skeleton height={48} />
  if (!lookup || scope.kind === 'track')
    return onClose ? (
      <Notice>This lookup is no longer unresolved.</Notice>
    ) : null
  const label = source?.displayName ?? provider
  const context: FindMatchContext = {
    canRefresh: !unavailable,
    canSearch:
      scope.kind === 'artist'
        ? ArtistProfileProviderSchema.safeParse(provider).success
        : Boolean(source?.supportsMatchSearch),
    lookup,
    stored: lookup.candidates,
    storedOrigin: { origin: 'job-candidates', jobId },
    query: query.data.query ?? undefined,
    cancel: onClose ?? (() => setClosed(true)),
    chosen: () => {
      if (!active.current) return
      setClosed(true)
      onDone?.()
    },
    onJob: (job) => setRefreshId(job.id),
    onPendingChange,
  }
  if (scope.kind === 'artist')
    return (
      <FindMatch
        scope={scope}
        provider={provider}
        label={label}
        context={context}
        chooseUnavailable={unavailable}
        choosePending="Requesting refresh…"
        onChoose={async (candidate, match) => ({
          job: await queueArtistRefresh(
            apiBaseUrl,
            scope.id,
            provider,
            candidate.externalId,
            match,
          ),
        })}
      />
    )
  return (
    <MediaFindMatch
      item={{ mediaType: scope.kind, id: scope.id }}
      provider={provider}
      label={label}
      context={context}
      onSaved={async () => {
        await Promise.all([
          client.invalidateQueries({ queryKey: [scope.kind, scope.id] }),
          client.invalidateQueries({ queryKey: ['history', scope.id] }),
          client.invalidateQueries({
            queryKey: matchDiagnosticsKey(scope.kind),
          }),
        ])
      }}
      onRefresh={
        source?.supportsScrape && !unavailable
          ? () => queueMediaRefresh(apiBaseUrl, scope.id, provider)
          : undefined
      }
    />
  )
}
