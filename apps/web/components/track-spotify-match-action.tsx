'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Search } from 'lucide-react'
import type { TrackListItem } from '@repo/schemas/tracks'
import { Button } from '@repo/ui/components/ui/button'
import {
  SpotifyTrackSearchReview,
  type SearchTrack,
  type SpotifySearchSuggestion,
} from './spotify-track-search'

/**
 * The search icon beside a title that opens manual Spotify search: for an
 * unmatched library track, or for a Last.fm suggestion that cannot play,
 * which its caller shows it for.
 */
export function TrackSpotifyMatchAction(
  props:
    | {
        track: SearchTrack &
          Pick<TrackListItem, 'inLibrary' | 'spotifyTrackId' | 'spotifyMatch'>
        hasAlternate?: boolean
        allowShadow?: boolean
        onMatched?: (id: string, automatic?: boolean) => void
      }
    | { suggestion: SpotifySearchSuggestion },
) {
  const [open, setOpen] = useState(false)
  if (
    'track' in props &&
    ((props.track.inLibrary === false && !props.allowShadow) ||
      props.track.spotifyTrackId ||
      props.track.spotifyMatch !== 'unmatched' ||
      props.hasAlternate)
  )
    return null
  const title = 'track' in props ? props.track.title : props.suggestion.title
  const label = `Match ${title} to Spotify`
  const close = () => setOpen(false)
  return (
    <>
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
      {open &&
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
        )}
    </>
  )
}
