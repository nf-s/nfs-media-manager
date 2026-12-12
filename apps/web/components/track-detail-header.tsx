'use client'

import type { ReactNode } from 'react'
import { AudioLines } from 'lucide-react'
import type { AlbumListItem } from '@repo/schemas/media'
import type { TrackListItem } from '@repo/schemas/tracks'
import { DetailHeader } from '@repo/ui/components/ds/detail-header'
import type { StatItem } from '@repo/ui/components/ds/facts'
import { formatTrackLength } from '@repo/ui/lib/format'
import type { LibraryTrackSource, PlaybackSource } from '@/utils/playback'
import { TrackArtistLinks } from './creator-links'
import { DetailArt } from './detail-frame'
import { DetailLink } from './detail-link'
import { TrackHeaderPlay } from './detail-play'
import ServiceIconLinks, { serviceLinks } from './service-icon-links'

/** The same recording header in a track inspector and a list of recommendations. */
export function TrackDetailHeader({
  track,
  detailId,
  titleAction,
  album,
  artistHref,
  links,
  figures,
  actions,
  playbackSource,
  withPlay = true,
}: {
  track: LibraryTrackSource &
    Pick<
      TrackListItem,
      'artistCredits' | 'durationSec' | 'releaseDate' | 'inLibrary'
    >
  detailId?: string
  titleAction?: ReactNode
  album?: ReactNode
  artistHref?: (name: string) => string
  links: AlbumListItem['links']
  /** Headline figures after the facts: scrobbles, last played, added. */
  figures?: readonly StatItem[]
  actions: ReactNode
  playbackSource?: PlaybackSource
  /** False before the API's record arrives: a placeholder header has no play pair. */
  withPlay?: boolean
}) {
  const destinations = serviceLinks(links)
  const art = (
    <DetailArt
      src={track.artworkUrl}
      fallback={<AudioLines className="ds-i" aria-hidden="true" />}
    />
  )
  return (
    <DetailHeader
      art={
        detailId ? (
          <DetailLink
            kind="track"
            id={detailId}
            aria-label={`Open details for ${track.title}`}
          >
            {art}
          </DetailLink>
        ) : (
          art
        )
      }
      kind="Track"
      title={
        <>
          {detailId ? (
            <DetailLink kind="track" id={detailId} title={track.title}>
              {track.title}
            </DetailLink>
          ) : (
            track.title
          )}
          {titleAction && <> {titleAction}</>}
        </>
      }
      by={
        <>
          {track.artists.length > 0 && (
            <>
              by <TrackArtistLinks track={track} fallbackHref={artistHref} />
            </>
          )}
          {album && (
            <>
              {track.artists.length > 0 ? ' · on ' : 'on '}
              {album}
            </>
          )}
        </>
      }
      facts={[
        track.inLibrary === false ? 'Outside library' : null,
        track.durationSec === null
          ? null
          : formatTrackLength(track.durationSec * 1000),
        track.releaseDate?.slice(0, 4),
      ]}
      figures={figures}
      play={
        withPlay && <TrackHeaderPlay track={track} source={playbackSource} />
      }
      links={
        destinations.length > 0 && (
          <ServiceIconLinks links={destinations} itemTitle={track.title} />
        )
      }
      actions={actions}
    />
  )
}
