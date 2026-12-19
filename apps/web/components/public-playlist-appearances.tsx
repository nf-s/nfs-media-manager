'use client'

import type { ItemAppearancePage } from '@repo/schemas/appearances'
import {
  defaultSoundchartsPlacementSort,
  soundchartsPlatformLabels,
  SoundchartsPlacementPageSchema,
  type SoundchartsPlacementPage,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { Button } from '@repo/ui/components/ui/button'
import {
  formatCount,
  formatDateTime,
  formatItemCount,
} from '@repo/ui/lib/format'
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

type LookupProps = {
  trackId: string
  saved: ItemAppearancePage['playlistLookups']
  active: ItemAppearancePage['activePlaylistLookups']
  ready: boolean
  onLookUp: () => void
  onLoaded: (page: SoundchartsPlacementPage) => void
}

function PlacementLookup({
  trackId,
  platform,
  saved,
  active,
  ready,
  onLookUp,
  onLoaded,
}: LookupProps & { platform: SoundchartsPlatform }) {
  const state = saved?.find((entry) => entry.platform === platform)
  const pending = active?.find((entry) => entry.platform === platform)
  const offset = state?.legacyOrder ? 0 : (state?.nextOffset ?? 0)
  const refresh = !!state && !offset
  const action = offset ? 'More' : refresh ? 'Refresh' : 'Look up'
  const read = useSoundchartsRead({
    path: placementsPath(trackId, platform, pending?.offset ?? offset),
    resume: !!pending,
    schema: SoundchartsPlacementPageSchema,
    onLoaded,
  })
  const data = read.query.data
  const label = soundchartsPlatformLabels[platform] + ' playlists'
  const busy = read.requesting && !read.query.isError
  return (
    <div>
      <Button
        type="button"
        disabled={!ready || busy || read.failed || read.query.isError}
        feedback={
          busy ? { phase: 'pending', label: `Checking ${label}…` } : undefined
        }
        onClick={() => {
          onLookUp()
          // More points at the first missing page. An older page at that
          // offset can predate a first-page refresh and cannot fill the gap.
          read.request(!!state)
        }}
      >
        {action} {label}
      </Button>
      {state && (
        <p className="ds-help" role="status">
          {state.nextOffset === null
            ? formatItemCount(state.total, {
                one: 'playlist',
                other: 'playlists',
              })
            : `${formatCount(state.nextOffset)} of ${formatCount(state.total)}`}{' '}
          · {formatDateTime(state.observedAt)}
        </p>
      )}
      {(read.failed || read.query.isError || (busy && data?.job)) && (
        <SoundchartsFetchStatus read={read} label={label} />
      )}
      {data && !data.configured && (
        <p className="ds-help">
          {label} cannot be refreshed through Soundcharts.
        </p>
      )}
      {state?.legacyOrder && (
        <p className="ds-help">
          Saved {label} may omit higher-ranked playlists.
        </p>
      )}
    </div>
  )
}

export function PublicPlaylistLookup(props: LookupProps) {
  return (
    <>
      <div className="ds-section-head">
        <h3>Public playlists</h3>
        <span className="ds-muted">Uses Soundcharts credits</span>
      </div>
      <div className="ds-actions dtl-wrap" key={props.trackId}>
        <PlacementLookup {...props} platform="spotify" />
        <PlacementLookup {...props} platform="apple-music" />
      </div>
    </>
  )
}
