'use client'

import { useEffect, useRef, useState } from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import {
  defaultSoundchartsPlacementSort,
  soundchartsPlatformLabels,
  SoundchartsPlacementPageSchema,
  type SoundchartsPlacementSort,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { Section } from '@repo/ui/components/ds/facts'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { Toolbar } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatDate } from '@repo/ui/lib/format'
import { itemAppearancesKey } from '@/utils/item-appearances'
import { useConfig } from './providers'
import {
  SoundchartsFetchStatus,
  soundchartsReadOptions,
  useSoundchartsRead,
} from './soundcharts-refresh'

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

/**
 * DETAIL-14: reads the track's Soundcharts placements, which uses provider
 * credits, so it starts only from Look up. Stored placements are already
 * rows of the Appears in table; the table reads again when a refresh
 * stores new ones.
 */
function PlacementLookup({ trackId }: { trackId: string }) {
  const client = useQueryClient()
  const [offsets, setOffsets] = useState(initialOffsets)
  const sort = defaultSoundchartsPlacementSort
  const spotify = usePlacementPages(trackId, 'spotify', sort, offsets.spotify)
  const appleMusic = usePlacementPages(
    trackId,
    'apple-music',
    sort,
    offsets['apple-music'],
  )
  const pages = [spotify, appleMusic]
  // The table already shows what was stored before Look up: read it again
  // only when a refresh changes when the placements were checked.
  // A platform whose read failed counts as empty, as before Look up.
  const observed = pages.every(({ read }) => !read.query.isPending)
    ? pages.map(({ read }) => read.query.data?.observedAt ?? '').join()
    : null
  const firstObserved = useRef<string | null>(null)
  useEffect(() => {
    if (observed === null) return
    if (firstObserved.current === null) {
      firstObserved.current = observed
      return
    }
    if (observed !== firstObserved.current)
      void client.invalidateQueries({
        queryKey: itemAppearancesKey('track', trackId),
      })
  }, [client, observed, trackId])
  const legacy = pages.some((page) => page.legacy)
  const settled = pages.every(
    ({ read }) => read.query.isSuccess && !read.requesting && !read.failed,
  )
  const disabled = pages.every(
    ({ read }) => read.query.isSuccess && !read.query.data.configured,
  )
  const checked = pages
    .map(({ read }) => read.query.data?.observedAt)
    .filter((value) => value != null)
    .sort()
    .at(-1)
  function more(platform: SoundchartsPlatform, next: number) {
    setOffsets((current) =>
      current[platform].includes(next)
        ? current
        : { ...current, [platform]: [...current[platform], next] },
    )
  }
  return (
    <>
      {pages.map(({ read, platform }) => (
        <SoundchartsFetchStatus
          key={platform}
          read={read}
          label={`${soundchartsPlatformLabels[platform]} playlists`}
        />
      ))}
      {pages.some(({ read }) => read.query.isPending) && <Skeleton />}
      {disabled ? (
        <p className="ds-help">Soundcharts refreshes are unavailable.</p>
      ) : legacy ? (
        <p className="ds-help">
          Saved placements may omit higher-ranked playlists.
        </p>
      ) : (
        settled &&
        checked && (
          <p className="ds-help">
            Public playlists checked {formatDate(checked)}.
          </p>
        )
      )}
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
    </>
  )
}

/**
 * Look up a track's public playlists; nothing is read from Soundcharts
 * before. `onLookUp` runs on the click.
 */
export function PublicPlaylistLookup({
  trackId,
  onLookUp,
}: {
  trackId: string
  onLookUp: () => void
}) {
  const [started, setStarted] = useState(false)
  return (
    <Section title="Public playlists">
      {started ? (
        <PlacementLookup key={trackId} trackId={trackId} />
      ) : (
        <>
          <p className="ds-help">Looking up uses Soundcharts credits.</p>
          <Toolbar>
            <Button
              type="button"
              onClick={() => {
                setStarted(true)
                onLookUp()
              }}
            >
              Look up public playlists
            </Button>
          </Toolbar>
        </>
      )}
    </Section>
  )
}
