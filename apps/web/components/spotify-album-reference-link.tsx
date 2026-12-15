'use client'

import { ReadButton } from '@/components/read-button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { MouseEvent, ReactNode } from 'react'
import { SpotifyAlbumResolutionSchema } from '@repo/schemas/spotify-album-reference'
import { State } from '@repo/ui/components/ds/feedback'
import { useQueryFetching } from '@/hooks/useQueryFetching'
import { fetchApiData } from '@/utils/api'
import { detailPageHref, type DetailTarget } from '@/utils/detail-inspector'
import {
  conflictingSpotifyRelease,
  spotifyReleaseConflict,
} from '@/utils/spotify-release-review'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { CreatorDetailState } from './creator-detail-state'
import { useDetailInspector } from './detail-inspector-context'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { SpotifyReleaseReviewAction } from './spotify-release-review'

export function useSpotifyAlbumReference(
  trackId: string | null,
  spotifyAlbumId: string | null = null,
) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  async function resolve(read = false) {
    const result = await fetchApiData(
      apiBaseUrl,
      '/api/v1/catalog/spotify-album-reference',
      SpotifyAlbumResolutionSchema,
      {
        method: 'POST',
        errorData: spotifyReleaseConflict,
        body: JSON.stringify({
          trackId,
          spotifyAlbumId: spotifyAlbumId ?? undefined,
          read: read || undefined,
        }),
      },
    ).finally(() => {
      void client.invalidateQueries({ queryKey: ['history', trackId] })
      void client.invalidateQueries({
        queryKey: ['playback-catalog', 'playback'],
      })
    })
    if (!result.mediaItemId) return result
    if (!spotifyAlbumId)
      void client.invalidateQueries({
        queryKey: ['track', trackId],
        exact: true,
      })
    void client.invalidateQueries({
      queryKey: ['album', result.mediaItemId],
      exact: true,
    })
    void client.invalidateQueries({
      queryKey: ['history', result.mediaItemId],
    })
    void client.invalidateQueries({
      queryKey: ['catalog-discoveries', 'media', result.mediaItemId],
    })
    return result
  }
  const options = {
    queryKey: ['spotify-album-reference', trackId, spotifyAlbumId],
    queryFn: () => resolve(),
    enabled: Boolean(trackId),
    retry: false,
    gcTime: 0,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  }
  const album = useQuery(options)
  const read = useMutation({
    mutationFn: async () => {
      const result = await resolve(true)
      client.setQueryData(options.queryKey, result)
    },
    retry: false,
  })
  return { ...album, read }
}

export function SpotifyAlbumReferenceState({
  album,
}: {
  album: ReturnType<typeof useSpotifyAlbumReference>
}) {
  function retry() {
    return album.refetch()
  }
  const error = album.read.error ?? album.error
  const releaseId = conflictingSpotifyRelease(error)
  if (releaseId && !album.isFetching)
    return (
      <State
        title={errorMessage(
          error,
          'Multiple albums match this Spotify release.',
        )}
        action={
          <SpotifyReleaseReviewAction
            key={releaseId}
            spotifyAlbumId={releaseId}
            onSaved={() => {
              album.read.reset()
              void album.refetch()
            }}
          />
        }
      />
    )
  if (album.data?.mediaItemId === null)
    return (
      <State
        error={album.read.isError}
        title={
          album.read.isError
            ? errorMessage(
                album.read.error,
                'Could not read the Spotify release',
              )
            : 'Album not stored'
        }
        action={
          <ReadButton read={() => album.read.mutateAsync()}>
            Read from Spotify
          </ReadButton>
        }
      />
    )
  if (album.isError && !album.isFetching)
    return (
      <State
        error
        title={errorMessage(album.error, 'Could not open the Spotify release')}
        action={<ReadButton read={retry}>Retry</ReadButton>}
      />
    )
  return (
    <CreatorDetailState
      pending
      pendingLabel="Opening Spotify album"
      subject="album from Spotify"
      retry={retry}
    />
  )
}

/** A recorded parent can be opened without importing it or crawling related items. */
export function SpotifyAlbumReferenceLink({
  trackId,
  spotifyAlbumId,
  catalogId,
  children,
  className,
  workspaceLabel,
  onNavigate,
}: {
  trackId: string
  spotifyAlbumId?: string | null
  catalogId?: string | null
  children: ReactNode
  className?: string
  workspaceLabel?: string
  onNavigate?: () => void
}) {
  const inspector = useDetailInspector()
  const opening = useQueryFetching([
    'spotify-album-reference',
    trackId,
    spotifyAlbumId ?? null,
  ])
  const target: DetailTarget = {
    kind: 'spotify-album-reference',
    id: trackId,
    spotifyAlbumId: spotifyAlbumId ?? undefined,
  }
  const savedAlbum: DetailTarget | undefined = catalogId
    ? { kind: 'album', id: catalogId }
    : undefined
  const pageHref = detailPageHref(savedAlbum ?? target)

  function open(event: MouseEvent<HTMLElement>) {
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
    onNavigate?.()
    inspector.open(target, event.currentTarget)
  }

  return (
    <a
      {...workspaceTabLinkProps(pageHref, workspaceLabel)}
      href={(savedAlbum && inspector?.href(savedAlbum)) || pageHref}
      className={className}
      aria-busy={opening || undefined}
      onClick={open}
    >
      {children}
    </a>
  )
}
