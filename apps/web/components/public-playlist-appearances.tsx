'use client'

import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  defaultSoundchartsPlacementSort,
  soundchartsPlatformLabels,
  SoundchartsPlacementPageSchema,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { Section } from '@repo/ui/components/ds/facts'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { Toolbar } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatDate } from '@repo/ui/lib/format'
import { itemAppearancesKey } from '@/utils/item-appearances'
import {
  SoundchartsFetchStatus,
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
) {
  const params = new URLSearchParams({
    platform,
    offset: String(offset),
    ...defaultSoundchartsPlacementSort,
  })
  return `/api/v1/soundcharts/tracks/${encodeURIComponent(trackId)}/placements?${params}`
}

/** Each platform starts only from its own button. */
function PlacementLookup({
  trackId,
  platform,
  onLookUp,
}: {
  trackId: string
  platform: SoundchartsPlatform
  onLookUp: () => void
}) {
  const [started, setStarted] = useState(false)
  if (started) return <PlacementStatus trackId={trackId} platform={platform} />
  return (
    <Button
      type="button"
      onClick={() => {
        setStarted(true)
        onLookUp()
      }}
    >
      Look up {soundchartsPlatformLabels[platform]} playlists
    </Button>
  )
}

function PlacementStatus({
  trackId,
  platform,
}: {
  trackId: string
  platform: SoundchartsPlatform
}) {
  const client = useQueryClient()
  const [offset, setOffset] = useState(0)
  const read = useSoundchartsRead({
    path: placementsPath(trackId, platform, offset),
    schema: SoundchartsPlacementPageSchema,
  })
  const { data } = read.query
  const nextOffset = data?.nextOffset
  const label = soundchartsPlatformLabels[platform] + ' playlists'
  // The table already includes stored placements. Refresh it when a read
  // publishes new ones, including a continuation served from the cache.
  const observed = data?.observedAt
  useEffect(() => {
    if (observed)
      void client.invalidateQueries({
        queryKey: itemAppearancesKey('track', trackId),
      })
  }, [client, observed, offset, trackId])
  return (
    <>
      <SoundchartsFetchStatus read={read} label={label} />
      {read.query.isPending && <Skeleton />}
      {data && !data.configured ? (
        <p className="ds-help">
          {label} cannot be refreshed through Soundcharts.
        </p>
      ) : data?.legacyOrder ? (
        <p className="ds-help">
          Saved {label} may omit higher-ranked playlists.
        </p>
      ) : (
        !read.requesting &&
        !read.failed &&
        observed && (
          <p className="ds-help">
            {label} checked {formatDate(observed)}.
          </p>
        )
      )}
      {nextOffset != null &&
        nextOffset > offset &&
        !(data?.legacyOrder && data.configured) &&
        !read.requesting &&
        !read.failed && (
          <Button
            variant="link"
            size="sm"
            onClick={() => setOffset(nextOffset)}
          >
            More {label}
          </Button>
        )}
    </>
  )
}

export function PublicPlaylistLookup({
  trackId,
  onLookUp,
}: {
  trackId: string
  onLookUp: () => void
}) {
  return (
    <Section title="Public playlists">
      <p className="ds-help">Looking up uses Soundcharts credits.</p>
      <Toolbar key={trackId}>
        <PlacementLookup
          trackId={trackId}
          platform="spotify"
          onLookUp={onLookUp}
        />
        <PlacementLookup
          trackId={trackId}
          platform="apple-music"
          onLookUp={onLookUp}
        />
      </Toolbar>
    </Section>
  )
}
