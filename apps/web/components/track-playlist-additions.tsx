'use client'

import { ReadButton } from '@/components/read-button'
import type { ReactNode } from 'react'
import type { TrackListItem } from '@repo/schemas/tracks'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import {
  AdditionList,
  AdditionState,
  usePlaylistAdditions,
} from './playlist-addition-controls'

const TITLE = 'Playlists and collections'

function MatchedTrack({
  trackId,
  onResolved,
  children,
  more,
}: {
  trackId: string
  onResolved: (id: string) => void
  children: ReactNode
  more?: ReactNode
}) {
  const { additions, additionList, playlists } = usePlaylistAdditions(
    'track',
    trackId,
    onResolved,
  )
  const names = new Map(
    (playlists.data ?? []).map((playlist) => [playlist.id, playlist.name]),
  )
  return (
    <Section title={TITLE} aside={more}>
      {children}
      {additions.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => additions.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load playlist additions.
        </Notice>
      )}
      {additionList.length > 0 && (
        <AdditionList>
          {additionList.map((addition) => (
            <AdditionState
              key={addition.job.jobId}
              addition={addition}
              name={names.get(addition.playlistId) ?? 'Playlist'}
            />
          ))}
        </AdditionList>
      )}
    </Section>
  )
}

/**
 * The places that contain the track, then its additions to Spotify
 * playlists. Add to playlist in the header adds it to a playlist.
 */
export default function TrackAppearanceSection({
  track,
  onResolved,
  children,
  more,
}: {
  track: Pick<TrackListItem, 'id' | 'spotifyTrackId' | 'playbackSpotifyTrackId'>
  onResolved: (id: string) => void
  children: ReactNode
  more?: ReactNode
}) {
  // A track plays, and is added to Spotify playlists, as its own recording or
  // the stored recording outside the library tracks play through.
  if (!track.spotifyTrackId && !track.playbackSpotifyTrackId)
    return (
      <Section title={TITLE} aside={more}>
        {children}
        <p className="ds-help">
          Match this track to Spotify to add it to a Spotify playlist.
        </p>
      </Section>
    )
  return (
    <MatchedTrack
      key={track.id}
      trackId={track.id}
      onResolved={onResolved}
      more={more}
    >
      {children}
    </MatchedTrack>
  )
}
