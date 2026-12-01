'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, type ComponentProps, type ReactNode } from 'react'
import {
  ProviderSearchOpenResultSchema,
  type ProviderSearchOpenInput,
  type ProviderSearchOpenResult,
} from '@repo/schemas/provider-search'
import { State } from '@repo/ui/components/ds/feedback'
import { useQueryFetching } from '@/hooks/useQueryFetching'
import { fetchApiData } from '@/utils/api'
import {
  detailPageHref,
  spotifySearchDetailTarget,
} from '@/utils/detail-inspector'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { CreatorDetailState } from './creator-detail-state'
import { useDetailInspector } from './detail-inspector-context'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

function queryKey({ kind, spotifyId, snapshotId }: ProviderSearchOpenInput) {
  return ['spotify-search-detail', kind, spotifyId, snapshotId]
}

export function SpotifySearchReference({
  reference,
  onResolved,
}: {
  reference: ProviderSearchOpenInput
  onResolved: (target: ProviderSearchOpenResult) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const opening = useQuery({
    queryKey: queryKey(reference),
    queryFn: async ({ signal }) => {
      const result = await fetchApiData(
        apiBaseUrl,
        '/api/v1/search/provider/open',
        ProviderSearchOpenResultSchema,
        { method: 'POST', body: JSON.stringify(reference), signal },
      )
      if (result.kind !== reference.kind)
        throw new Error('Unexpected Spotify result')
      void client.invalidateQueries({
        queryKey: [result.kind, result.id],
        exact: true,
      })
      void client.invalidateQueries({
        queryKey: [
          'catalog-discoveries',
          result.kind === 'album' ? 'media' : 'artist',
          result.id,
        ],
        exact: true,
      })
      return result
    },
    retry: false,
    gcTime: 0,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
  const resolved = opening.data
  useEffect(() => {
    if (resolved) onResolved(resolved)
  }, [onResolved, resolved])

  const retry = () => opening.refetch()
  const { kind } = reference
  if (opening.isError && !opening.isFetching)
    return (
      <State
        error
        title={errorMessage(
          opening.error,
          `Could not open the Spotify ${kind}`,
        )}
        action={<ReadButton read={retry}>Retry</ReadButton>}
      />
    )
  return (
    <CreatorDetailState
      pending
      pendingLabel={`Opening Spotify ${kind}`}
      subject={`${kind} from Spotify`}
      retry={retry}
    />
  )
}

type LinkProps = ProviderSearchOpenInput &
  Pick<
    ComponentProps<'a'>,
    'className' | 'title' | 'aria-label' | 'tabIndex'
  > & {
    children: ReactNode
    workspaceLabel?: string
  }

/** Resolve a search result only when its detail is opened. */
export function SpotifySearchDetailLink({
  kind,
  spotifyId,
  snapshotId,
  children,
  workspaceLabel,
  ...props
}: LinkProps) {
  const inspector = useDetailInspector()
  const reference = { kind, spotifyId, snapshotId }
  const target = spotifySearchDetailTarget(reference)
  const pageHref = detailPageHref(target)
  const opening = useQueryFetching(queryKey(reference))

  return (
    <a
      {...props}
      {...workspaceTabLinkProps(pageHref, workspaceLabel)}
      href={pageHref}
      aria-busy={opening || undefined}
      onClick={(event) => {
        if (
          !inspector ||
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.altKey ||
          event.ctrlKey ||
          event.shiftKey
        )
          return
        event.preventDefault()
        event.stopPropagation()
        inspector.open(target, event.currentTarget)
      }}
    >
      {children}
    </a>
  )
}
