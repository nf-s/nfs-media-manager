'use client'

import { lazy, Suspense, useEffect, useMemo, useRef } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import {
  SoundchartsIdSchema,
  SoundchartsPlaylistSchema,
  type SoundchartsPlaylist,
  type SoundchartsPlaylistEntry,
} from '@repo/schemas/soundcharts'
import type { PlaylistBrowseItem } from '@repo/schemas/tidal'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { libraryTrackPlayable } from '@/utils/playback'
import {
  similarBrowseRow,
  similarPlaybackTrack,
} from '@/utils/similar-track-browse'
import type { DetailMenuItem } from './action-menu'
import { CatalogLibraryAction } from './catalog-detail'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { useConfig } from './providers'
import { soundchartsPlaylistPlatform } from './public-playlist-appearances'
import { ReadButton } from './read-button'
import {
  soundchartsReadKey,
  SoundchartsFetchStatus,
  useSoundchartsRead,
} from './soundcharts-refresh'

const SimilarTrack = lazy(async () => ({
  default: (await import('./similar-items')).SimilarTrack,
}))
const SimilarTrackBrowser = lazy(async () => ({
  default: (await import('./track-browser')).SimilarTrackBrowser,
}))

export function publicPlaylistSeed(params: URLSearchParams) {
  return SoundchartsIdSchema.safeParse(params.get('seedTrackId')).data
}

function browseItem(entry: SoundchartsPlaylistEntry): PlaylistBrowseItem {
  const { track } = entry
  return {
    playlistEntryKey: entry.key,
    title: track?.title ?? entry.title ?? 'Track unavailable',
    artists: track?.artists.length
      ? track.artists
      : entry.artist
        ? [entry.artist]
        : [],
    artworkUrl: track?.artworkUrl ?? entry.artworkUrl,
    durationSec: track?.durationSec ?? entry.durationSec,
    releaseDate: track?.releaseDate ?? null,
    version: null,
    code: track?.isrc ?? null,
    matchReview: entry.matchReview,
    track: track ?? undefined,
    playbackSpotifyTrackId: track?.playbackSpotifyTrackId,
    state: track?.inLibrary
      ? 'library'
      : track?.spotifyTrackId
        ? 'spotify'
        : 'unsearched',
    library: null,
    libraryMatch: null,
    spotify: null,
    genres: [],
    genreArtist: null,
    genreSource: null,
    genreEvidence: null,
  }
}

/** Only the first read can refresh a snapshot. Subsequent reads stay on its saved version. */
export function usePublicPlaylist(id: string, enabled: boolean) {
  const detail = useDetailView()
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const seed = publicPlaylistSeed(detail.params)
  const base = `/api/v1/soundcharts/playlists/${encodeURIComponent(id)}/snapshot`
  const path = seed
    ? `${base}?${new URLSearchParams({ seedTrackId: seed })}`
    : base
  const read = useSoundchartsRead({
    enabled,
    path,
    schema: SoundchartsPlaylistSchema,
  })
  const data = enabled ? read.query.data : undefined
  const first = data?.snapshot
  const version = first?.jobId
  const previous = useRef<{ id: string; version?: string } | null>(null)
  useEffect(() => {
    if (!data) return
    if (
      version &&
      previous.current?.id === id &&
      previous.current.version !== version
    ) {
      void client.invalidateQueries({ queryKey: ['playlist', id] })
    }
    previous.current = { id, version }
  }, [client, id, version, data])
  const rest = useInfiniteQuery({
    ...detailNetwork,
    queryKey: [...soundchartsReadKey(apiBaseUrl, path), 'entries', version],
    enabled: !!version && first?.nextOffset != null,
    initialPageParam: first?.nextOffset ?? 0,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      if (!version) throw new Error('Missing snapshot version')
      const params = new URLSearchParams({ version, offset: String(pageParam) })
      if (seed) params.set('seedTrackId', seed)
      const result = await fetchApiData(
        apiBaseUrl,
        `${base}?${params}`,
        SoundchartsPlaylistSchema,
        { signal: detailRequestSignal(signal) },
      )
      if (
        result.snapshot?.jobId !== version ||
        (result.snapshot.nextOffset != null &&
          result.snapshot.nextOffset <= pageParam)
      )
        throw new Error('Playlist version changed')
      return result.snapshot
    },
    getNextPageParam: (page) => page.nextOffset,
  })
  const { fetchNextPage, hasNextPage, isFetching, isError } = rest
  useEffect(() => {
    if (enabled && version && hasNextPage && !isFetching && !isError)
      void fetchNextPage()
  }, [enabled, version, hasNextPage, isFetching, isError, fetchNextPage])
  const items = useMemo(
    () =>
      first
        ? [
            ...first.entries,
            ...(rest.data?.pages.flatMap((page) => page.entries) ?? []),
          ].map(browseItem)
        : [],
    [first, rest.data],
  )
  const playable = useMemo(
    () =>
      items.map((item) =>
        libraryTrackPlayable(similarPlaybackTrack(similarBrowseRow(item))),
      ),
    [items],
  )
  const complete = !!first && items.length === first.total
  const subscribers =
    data?.source.subscriberCount ?? data?.placement?.subscriberCount
  return {
    data,
    items,
    playable,
    stats: [
      ...(subscribers != null
        ? [{ label: 'subscribers', value: formatCount(subscribers) }]
        : []),
      ...(complete
        ? [
            {
              label: 'in library',
              value: formatCount(
                items.filter((item) => item.track?.inLibrary).length,
              ),
            },
            {
              label: 'playable',
              value: formatCount(playable.filter(Boolean).length),
            },
          ]
        : []),
    ],
    status: enabled ? (
      <SoundchartsFetchStatus read={read} label="playlist snapshot" />
    ) : null,
    more: rest.isError ? (
      <Notice
        tone="danger"
        action={
          <ReadButton
            size="xs"
            read={() =>
              rest.isFetchNextPageError ? rest.fetchNextPage() : rest.refetch()
            }
          >
            Retry
          </ReadButton>
        }
      >
        Could not load the remaining tracks.
      </Notice>
    ) : null,
    loading: read.query.isPending,
  }
}

export function PublicPlaylistTracks({
  playlist,
  name,
}: {
  playlist: ReturnType<typeof usePublicPlaylist>
  name: string
}) {
  const detail = useDetailView()
  const { items, data } = playlist
  const snapshot = data?.snapshot
  if (!data) return playlist.loading ? <Skeleton /> : null
  if (!snapshot)
    return (
      <State title="No stored snapshot">
        {!data.configured && 'Soundcharts is unavailable.'}
      </State>
    )
  const id = data.source.playlistId
  return (
    <Section title="Tracks" flush>
      <Suspense fallback={<Skeleton />}>
        <SimilarTrackBrowser
          playlist={{ name, href: detail.workspaceHref(detail.params) }}
          seedId={id}
          items={items}
          readAt={null}
          count={(visible) => (
            <>
              {visible !== snapshot.total && `${formatCount(visible)} of `}
              {formatItemCount(snapshot.total, {
                one: 'track',
                other: 'tracks',
              })}
            </>
          )}
          end={null}
        >
          {(options) => {
            const { detailId, track } = options.row
            const evidence: DetailMenuItem[] = []
            if (detailId)
              evidence.push({
                label: 'Appears in',
                detail: { kind: 'track', id: detailId, tab: 'appearances' },
              })
            evidence.push({
              label: 'View source',
              detail: {
                kind: 'job',
                id: snapshot.jobId,
                tab: 'data',
                view: { jobResponse: snapshot.responseId },
              },
            })
            return (
              <SimilarTrack
                {...options}
                seedId={id}
                detailId={detailId}
                inLibrary={!!track.inLibrary}
                libraryAction={
                  detailId && (
                    <CatalogLibraryAction
                      kind="track"
                      id={detailId}
                      title={track.title}
                      inLibrary={!!track.inLibrary}
                      inline
                    />
                  )
                }
                evidence={evidence}
              />
            )
          }}
        </SimilarTrackBrowser>
      </Suspense>
      {playlist.more}
    </Section>
  )
}

type Receipt = Pick<
  NonNullable<SoundchartsPlaylist['snapshot']>,
  'jobId' | 'responseId' | 'observedAt'
>
function DateEvidence({ receipt }: { receipt: Receipt }) {
  return (
    <>
      {formatDate(receipt.observedAt)} ·{' '}
      <DetailLink
        kind="job"
        id={receipt.jobId}
        tab="data"
        view={{ jobResponse: receipt.responseId }}
      >
        Open response
      </DetailLink>
    </>
  )
}

export function PublicPlaylistSources({ data }: { data: SoundchartsPlaylist }) {
  const { source, snapshot, placement } = data
  const subscribers = source.subscriberCount ?? placement?.subscriberCount
  const facts = [
    [
      'Platform',
      soundchartsPlaylistPlatform(source.platform, source.storefront),
    ],
    ['Curator', source.curator],
    ['Type', source.playlistType],
    ['Country', source.countryCode],
    ['Last checked', source.lastCrawledAt && formatDate(source.lastCrawledAt)],
    ['Subscribers', subscribers != null ? formatCount(subscribers) : null],
    ['Genres', source.genres?.join(', ')],
    ['Entered', placement?.enteredAt && formatDate(placement.enteredAt)],
    ['Exited', placement?.exitedAt && formatDate(placement.exitedAt)],
  ]
  return (
    <Section title="Soundcharts">
      <KeyValues
        items={[
          ...facts.flatMap(([label, value]) =>
            label && value ? [{ label, value }] : [],
          ),
          ...(snapshot
            ? [
                {
                  label: 'Snapshot',
                  value: <DateEvidence receipt={snapshot} />,
                },
              ]
            : []),
          ...(source.metadataReceipt
            ? [
                {
                  label: 'Metadata',
                  value: <DateEvidence receipt={source.metadataReceipt} />,
                },
              ]
            : []),
          ...(placement
            ? [
                {
                  label: 'Placement',
                  value: <DateEvidence receipt={placement} />,
                },
              ]
            : []),
        ]}
      />
    </Section>
  )
}
