'use client'

import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Search } from 'lucide-react'
import type { TrackListItem } from '@repo/schemas/tracks'
import { Button } from '@repo/ui/components/ui/button'
import { RowMenuActions } from './action-menu'
import {
  SpotifyTrackSearchReview,
  type SearchTrack,
  type SpotifySearchSuggestion,
} from './spotify-track-search'

export type TrackMatchTarget =
  | {
      track: SearchTrack &
        Pick<TrackListItem, 'inLibrary' | 'spotifyTrackId' | 'spotifyMatch'>
      hasAlternate?: boolean
      /** Keep the title shortcut outside the library, as in track details. */
      allowShadow?: boolean
      onMatched?: (id: string, automatic?: boolean) => void
    }
  | { suggestion: SpotifySearchSuggestion }

/** The title shortcut and More open the same search for this recording. */
export function useTrackSpotifyMatch(props: TrackMatchTarget | undefined) {
  const [open, setOpen] = useState(false)
  if (
    !props ||
    ('track' in props &&
      (props.track.spotifyTrackId ||
        props.track.spotifyMatch !== 'unmatched' ||
        props.hasAlternate))
  )
    return null
  const title = 'track' in props ? props.track.title : props.suggestion.title
  const label = `Match ${title} to Spotify`
  const close = () => setOpen(false)
  return {
    menuItem: {
      label: 'Match to Spotify',
      icon: <Search className="ds-i" data-size="sm" aria-hidden />,
      onSelect: () => setOpen(true),
    },
    icon:
      'track' in props &&
      props.track.inLibrary === false &&
      !props.allowShadow ? null : (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          icon
          title={label}
          aria-label={label}
          aria-haspopup="dialog"
          onClick={(event) => {
            event.stopPropagation()
            setOpen(true)
          }}
        >
          <Search className="ds-i" aria-hidden />
        </Button>
      ),
    dialog:
      open &&
      createPortal(
        'track' in props ? (
          <SpotifyTrackSearchReview
            track={props.track}
            searchMode="edit-query"
            onClose={close}
            onMatched={(id, automatic) => props.onMatched?.(id, automatic)}
          />
        ) : (
          <SpotifyTrackSearchReview
            suggestion={props.suggestion}
            searchMode="edit-query"
            onClose={close}
          />
        ),
        document.body,
      ),
  }
}

export function TrackSpotifyMatchAction(props: TrackMatchTarget) {
  const match = useTrackSpotifyMatch(props)
  return (
    <>
      {match?.icon}
      {match?.dialog}
    </>
  )
}

/** Keep manual search in More, with the title shortcut on wider rows and cards. */
export function useTrackRowMatch(
  target: TrackMatchTarget | undefined,
  phoneRow: boolean,
  play: ReactNode,
) {
  const match = useTrackSpotifyMatch(target)
  if (!match) return { icon: null, play }
  return {
    icon: phoneRow && play ? null : match.icon,
    play: (
      <>
        {play && (
          <RowMenuActions items={[match.menuItem]}>{play}</RowMenuActions>
        )}
        {match.dialog}
      </>
    ),
  }
}
