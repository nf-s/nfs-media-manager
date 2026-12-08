'use client'

import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ListMusic } from 'lucide-react'
import {
  defaultSoundchartsPlacementSort,
  rankSoundchartsPlacements,
  soundchartsPlatformLabels,
  SoundchartsPlacementPageSchema,
  type SoundchartsPlacementPage,
  type SoundchartsPlacementSort,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { Thumb } from '@repo/ui/components/ds/artwork'
import { Section } from '@repo/ui/components/ds/facts'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { SortPicker, type SortOption } from '@repo/ui/components/ds/sort-picker'
import { Toolbar } from '@repo/ui/components/ds/toolbar'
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
const sortOptions: SortOption<SoundchartsPlacementSort['sortBy']>[] = [
  { key: 'subscriberCount', label: 'Subscribers' },
  { key: 'position', label: 'Position' },
  { key: 'entryDate', label: 'Date added' },
  { key: 'positionDate', label: 'Position date' },
]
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
  sort: SoundchartsPlacementSort = defaultSoundchartsPlacementSort,
) {
  const params = new URLSearchParams({
    platform,
    offset: String(offset),
    ...sort,
  })
  return `/api/v1/soundcharts/tracks/${encodeURIComponent(trackId)}/placements?${params}`
}

function PlaylistAppearanceRows({
  items,
  trackId,
  sortBy,
}: {
  items: SoundchartsPlacementPage['items']
  trackId: string
  sortBy?: SoundchartsPlacementSort['sortBy']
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
              <span className="ds-muted">
                {formatDate(
                  sortBy === 'entryDate'
                    ? (item.enteredAt ?? null)
                    : sortBy === 'positionDate'
                      ? (item.positionAt ?? null)
                      : item.observedAt,
                )}
              </span>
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

function usePlacementPages(
  trackId: string,
  platform: SoundchartsPlatform,
  sort: SoundchartsPlacementSort,
  offsets: number[],
) {
  const { apiBaseUrl } = useConfig()
  const offset = offsets.at(-1) ?? 0
  const previous = useQueries({
    queries: offsets.slice(0, -1).map((previousOffset) => ({
      ...soundchartsReadOptions(
        apiBaseUrl,
        placementsPath(trackId, platform, previousOffset, sort),
        SoundchartsPlacementPageSchema,
      ),
      enabled: false,
    })),
  })
  const read = useSoundchartsRead({
    path: placementsPath(trackId, platform, offset, sort),
    schema: SoundchartsPlacementPageSchema,
  })
  const { data } = read.query
  const pages = [...previous.map((page) => page.data), data]
  const first = pages[0]
  // Legacy offsets refer to a different provider ordering.
  const visible = pages.filter(
    (page) => page?.observedAt && page.legacyOrder === first?.legacyOrder,
  )
  const contiguous = visible.length === pages.length
  const nextOffset = contiguous ? data?.nextOffset : null
  const canContinue =
    nextOffset != null &&
    nextOffset > offset &&
    !(data?.legacyOrder && data.configured)
  return {
    read,
    platform,
    rows: visible.flatMap((page) => page?.items ?? []),
    complete: contiguous && nextOffset === null && !first?.legacyOrder,
    legacy: first?.legacyOrder === true,
    nextOffset: canContinue ? nextOffset : null,
  }
}

const initialOffsets = { spotify: [0], 'apple-music': [0] }

function PlaylistAppearanceView({ trackId }: { trackId: string }) {
  const [sort, setSort] = useState<SoundchartsPlacementSort>(
    defaultSoundchartsPlacementSort,
  )
  const [offsets, setOffsets] = useState(initialOffsets)
  const spotify = usePlacementPages(trackId, 'spotify', sort, offsets.spotify)
  const appleMusic = usePlacementPages(
    trackId,
    'apple-music',
    sort,
    offsets['apple-music'],
  )
  const pages = [spotify, appleMusic]
  const items = rankSoundchartsPlacements(
    pages.flatMap((page) => page.rows),
    sort,
  )
  const complete = pages.every((page) => page.complete)
  const legacy = pages.some((page) => page.legacy)
  const disabled = pages.every(
    ({ read }) => read.query.isSuccess && !read.query.data.configured,
  )
  const nextDirection = sort.sortOrder === 'asc' ? 'desc' : 'asc'
  const directionLabel =
    nextDirection === 'asc' ? 'Sort ascending' : 'Sort descending'
  const DirectionIcon = sort.sortOrder === 'asc' ? ArrowUp : ArrowDown
  function changeSort(next: SoundchartsPlacementSort) {
    setOffsets(initialOffsets)
    setSort(next)
  }
  function more(platform: SoundchartsPlatform, next: number) {
    setOffsets((current) =>
      current[platform].includes(next)
        ? current
        : { ...current, [platform]: [...current[platform], next] },
    )
  }
  return (
    <Section
      title="Public playlists"
      note={complete && formatCount(items.length)}
      flush
    >
      <Toolbar>
        <SortPicker
          value={sort.sortBy}
          options={sortOptions}
          onChange={(sortBy) =>
            changeSort({
              sortBy,
              sortOrder: sortBy === 'position' ? 'asc' : 'desc',
            })
          }
        />
        <Button
          type="button"
          icon
          aria-label={directionLabel}
          title={directionLabel}
          onClick={() => changeSort({ ...sort, sortOrder: nextDirection })}
        >
          <DirectionIcon className="ds-i" data-size="sm" aria-hidden />
        </Button>
      </Toolbar>
      {pages.map(({ read, platform }) => (
        <SoundchartsFetchStatus
          key={platform}
          read={read}
          label={`${soundchartsPlatformLabels[platform]} playlists`}
        />
      ))}
      {legacy ? (
        <p className="ds-help">
          Saved placements may omit higher-ranked playlists.
        </p>
      ) : !complete && items.length > 0 ? (
        <p className="ds-help">
          Showing loaded playlists. More placements may be available.
        </p>
      ) : null}
      {items.length > 0 && (
        <PlaylistAppearanceRows
          trackId={trackId}
          items={items}
          sortBy={sort.sortBy}
        />
      )}
      {pages.some(({ read }) => read.query.isPending) && <Skeleton />}
      {pages.map(
        ({ platform, nextOffset }) =>
          nextOffset !== null && (
            <Button
              key={platform}
              variant="link"
              size="sm"
              onClick={() => more(platform, nextOffset)}
            >
              More {soundchartsPlatformLabels[platform]} playlists
            </Button>
          ),
      )}
      {complete && !items.length && (
        <p className="ds-help">
          No monitored playlist contains this recording.
        </p>
      )}
      {disabled && !complete && (
        <p className="ds-help">Soundcharts refreshes are unavailable.</p>
      )}
    </Section>
  )
}

export function PublicPlaylistAppearances({ trackId }: { trackId: string }) {
  return <PlaylistAppearanceView key={trackId} trackId={trackId} />
}
