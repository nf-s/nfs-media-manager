'use client'

import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { ListMusic } from 'lucide-react'
import {
  soundchartsPlatformLabels,
  SoundchartsPlacementPageSchema,
  type SoundchartsPlacementPage,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { Thumb } from '@repo/ui/components/ds/artwork'
import { Section } from '@repo/ui/components/ds/facts'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatDate } from '@repo/ui/lib/format'
import { DetailLink } from './detail-link'
import { useConfig } from './providers'
import ServiceIconLinks from './service-icon-links'
import {
  SoundchartsFetchStatus,
  soundchartsReadOptions,
  useSoundchartsRead,
} from './soundcharts-refresh'

const platforms: readonly SoundchartsPlatform[] = ['spotify', 'apple-music']
export { soundchartsPlatformLabels }

export function soundchartsPlaylistPlatform(
  platform: SoundchartsPlatform,
  storefront: string | null,
) {
  return [soundchartsPlatformLabels[platform], storefront?.toUpperCase()]
    .filter(Boolean)
    .join(' · ')
}

function placementsPath(
  trackId: string,
  platform: SoundchartsPlatform,
  offset: number,
) {
  const params = new URLSearchParams({ platform, offset: String(offset) })
  return `/api/v1/soundcharts/tracks/${encodeURIComponent(trackId)}/placements?${params}`
}

function PlaylistAppearanceRows({
  items,
  trackId,
}: {
  items: SoundchartsPlacementPage['items']
  trackId: string
}) {
  return (
    <List compact>
      {items.map((item) => (
        <ListRow
          key={item.playlistId}
          thumb={
            <Thumb size={40}>
              {item.artworkUrl ? (
                <img
                  className="ds-artimg"
                  src={item.artworkUrl}
                  alt=""
                  loading="lazy"
                />
              ) : (
                <ListMusic className="ds-i" aria-hidden="true" />
              )}
            </Thumb>
          }
          title={
            <RowTitle>
              <DetailLink
                kind="public-playlist"
                id={item.playlistId}
                view={{ seedTrackId: trackId }}
              >
                {item.name}
              </DetailLink>
            </RowTitle>
          }
          by={[
            item.subscriberCount != null &&
              `${formatCount(item.subscriberCount)} ${item.subscriberCount === 1 ? 'subscriber' : 'subscribers'}`,
            item.curator,
            soundchartsPlaylistPlatform(item.platform, item.storefront),
          ]
            .filter(Boolean)
            .join(' · ')}
          play={
            item.platform === 'spotify' &&
            item.sourceUrl && (
              <ServiceIconLinks
                itemTitle={item.name}
                links={[
                  {
                    provider: 'spotify',
                    label: 'Spotify',
                    url: item.sourceUrl,
                  },
                ]}
              />
            )
          }
          action={
            <span className="ds-cell-two">
              {item.position !== null && (
                <span className="ds-num">
                  #{formatCount(item.position)}
                  {item.reportedCount !== null &&
                    ` of ${formatCount(item.reportedCount)}`}
                </span>
              )}
              <span className="ds-muted">{formatDate(item.observedAt)}</span>
            </span>
          }
        />
      ))}
    </List>
  )
}

/** The Overview shows two stored placements without requesting a refresh. */
export function usePublicPlaylistPreview(trackId: string) {
  const { apiBaseUrl } = useConfig()
  const pages = useQueries({
    queries: platforms.map((platform) =>
      soundchartsReadOptions(
        apiBaseUrl,
        placementsPath(trackId, platform, 0),
        SoundchartsPlacementPageSchema,
      ),
    ),
  })
  const items = pages
    .flatMap((page) => page.data?.items ?? [])
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
    .slice(0, 2)
  return {
    pending: pages.some((page) => page.isPending),
    rows: items.length ? (
      <PlaylistAppearanceRows trackId={trackId} items={items} />
    ) : null,
  }
}

function usePlacementPage(
  trackId: string,
  platform: SoundchartsPlatform,
  offset: number,
) {
  return useSoundchartsRead({
    path: placementsPath(trackId, platform, offset),
    schema: SoundchartsPlacementPageSchema,
  })
}

type PlacementPage = ReturnType<typeof usePlacementPage>

function PlaylistAppearancePage({
  trackId,
  platform,
  offset,
  read,
  last,
  onNext,
}: {
  trackId: string
  platform: SoundchartsPlatform
  offset: number
  read: PlacementPage
  last: boolean
  onNext: (offset: number) => void
}) {
  const label = soundchartsPlatformLabels[platform]
  const { data, isPending } = read.query
  const nextOffset = data?.nextOffset
  return (
    <>
      <SoundchartsFetchStatus read={read} label={`${label} playlists`} />
      {isPending && <Skeleton />}
      {data?.items.length ? (
        <PlaylistAppearanceRows trackId={trackId} items={data.items} />
      ) : null}
      {last && nextOffset != null && nextOffset > offset && (
        <Button variant="link" size="sm" onClick={() => onNext(nextOffset)}>
          More {label} playlists
        </Button>
      )}
    </>
  )
}

function MoreAppearancePage(
  props: Omit<Parameters<typeof PlaylistAppearancePage>[0], 'read'>,
) {
  const { trackId, platform, offset } = props
  const read = usePlacementPage(trackId, platform, offset)
  return <PlaylistAppearancePage {...props} read={read} />
}

function PlaylistAppearancePlatform({
  trackId,
  platform,
  firstPage,
}: {
  trackId: string
  platform: SoundchartsPlatform
  firstPage: PlacementPage
}) {
  const [offsets, setOffsets] = useState<number[]>([])
  function onNext(next: number) {
    setOffsets((current) =>
      current.includes(next) ? current : [...current, next],
    )
  }
  return (
    <>
      <PlaylistAppearancePage
        trackId={trackId}
        platform={platform}
        offset={0}
        read={firstPage}
        last={!offsets.length}
        onNext={onNext}
      />
      {offsets.map((offset, index) => (
        <MoreAppearancePage
          key={offset}
          trackId={trackId}
          platform={platform}
          offset={offset}
          last={index === offsets.length - 1}
          onNext={onNext}
        />
      ))}
    </>
  )
}

export function PublicPlaylistAppearances({ trackId }: { trackId: string }) {
  const spotify = usePlacementPage(trackId, 'spotify', 0)
  const appleMusic = usePlacementPage(trackId, 'apple-music', 0)
  const firstPages = [spotify, appleMusic]
  const disabled = firstPages.every(
    ({ query }) => query.isSuccess && !query.data.configured,
  )
  const empty = firstPages.every(
    ({ query }) =>
      query.isSuccess &&
      query.data.observedAt &&
      !query.data.items.length &&
      query.data.nextOffset === null,
  )
  const singlePage = firstPages.every(
    ({ query }) =>
      query.isSuccess &&
      query.data.observedAt &&
      query.data.nextOffset === null,
  )
  const count = singlePage
    ? formatCount(
        firstPages.reduce(
          (total, { query }) => total + (query.data?.items.length ?? 0),
          0,
        ),
      )
    : undefined
  return (
    <Section title="Public playlists" note={count} flush>
      <PlaylistAppearancePlatform
        key={`${trackId}:spotify`}
        trackId={trackId}
        platform="spotify"
        firstPage={spotify}
      />
      <PlaylistAppearancePlatform
        key={`${trackId}:apple-music`}
        trackId={trackId}
        platform="apple-music"
        firstPage={appleMusic}
      />
      {empty && (
        <p className="ds-help">
          No monitored playlist contains this recording.
        </p>
      )}
      {disabled && !singlePage && (
        <p className="ds-help">Soundcharts refreshes are unavailable.</p>
      )}
    </Section>
  )
}
