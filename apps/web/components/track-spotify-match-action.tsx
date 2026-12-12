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
      allowShadow?: boolean
      onMatched?: (id: string, automatic?: boolean) => void
    }
  | { suggestion: SpotifySearchSuggestion }

/** Keep the manual search and its dialog together when the trigger moves. */
export function TrackSpotifyMatchAction(
  props: TrackMatchTarget & { children?: ReactNode },
) {
  const [open, setOpen] = useState(false)
  if (
    'track' in props &&
    ((props.track.inLibrary === false && !props.allowShadow) ||
      props.track.spotifyTrackId ||
      props.track.spotifyMatch !== 'unmatched' ||
      props.hasAlternate)
  )
    return props.children ?? null
  const title = 'track' in props ? props.track.title : props.suggestion.title
  const label = `Match ${title} to Spotify`
  const close = () => setOpen(false)
  return (
    <>
      {props.children ? (
        <RowMenuActions
          items={[
            {
              label: 'Find on Spotify',
              icon: <Search className="ds-i" data-size="sm" aria-hidden />,
              onSelect: () => setOpen(true),
            },
          ]}
        >
          {props.children}
        </RowMenuActions>
      ) : (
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
      )}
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

/** A row shows the search beside its title or inside its play group's menu. */
export function trackRowMatch(
  target: TrackMatchTarget | undefined,
  phone: boolean,
  play: ReactNode,
) {
  return target && phone && play
    ? {
        icon: null,
        play: (
          <TrackSpotifyMatchAction {...target}>{play}</TrackSpotifyMatchAction>
        ),
      }
    : { icon: target && <TrackSpotifyMatchAction {...target} />, play }
}
