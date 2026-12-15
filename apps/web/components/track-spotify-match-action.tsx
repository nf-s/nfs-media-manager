'use client'

import { createContext, useContext, useState, type ReactNode } from 'react'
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

type SpotifyMatchTrack = Pick<TrackListItem, 'spotifyTrackId' | 'spotifyMatch'>

export function canMatchTrackToSpotify(
  track: SpotifyMatchTrack,
  hasAlternate?: boolean,
) {
  return (
    !track.spotifyTrackId && track.spotifyMatch === 'unmatched' && !hasAlternate
  )
}

const RowSpotifyTrackMatch = createContext<
  ((origin: HTMLElement) => void) | undefined
>(undefined)

export function useRowSpotifyTrackMatch() {
  return useContext(RowSpotifyTrackMatch)
}

export type TrackMatchTarget =
  | {
      track: SearchTrack & SpotifyMatchTrack & Pick<TrackListItem, 'inLibrary'>
      hasAlternate?: boolean
      /** Keep the title shortcut outside the library, as in track details. */
      allowShadow?: boolean
      onMatched?: (id: string, automatic?: boolean) => void
    }
  | { suggestion: SpotifySearchSuggestion }

/** The title shortcut and More open the same search for this recording. */
export function useTrackSpotifyMatch(props: TrackMatchTarget | undefined) {
  const [open, setOpen] = useState<{ focusOrigin?: HTMLElement } | null>(null)
  if (
    !props ||
    ('track' in props &&
      !canMatchTrackToSpotify(props.track, props.hasAlternate))
  )
    return null
  const title = 'track' in props ? props.track.title : props.suggestion.title
  const label = `Match ${title} to Spotify`
  const close = () => setOpen(null)
  return {
    openFromRow: (focusOrigin: HTMLElement) => setOpen({ focusOrigin }),
    menuItem: {
      label: 'Match to Spotify',
      icon: <Search className="ds-i" data-size="sm" aria-hidden />,
      onSelect: () => setOpen({}),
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
            setOpen({})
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
            focusOrigin={open.focusOrigin}
            onClose={close}
            onMatched={(id, automatic) => props.onMatched?.(id, automatic)}
          />
        ) : (
          <SpotifyTrackSearchReview
            suggestion={props.suggestion}
            searchMode="edit-query"
            focusOrigin={open.focusOrigin}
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
  if (!target) return { icon: null, play }
  return {
    icon: phoneRow && play ? null : match?.icon,
    play: (
      <>
        {play && (
          // Keep the More trigger mounted when a confirmed match removes its menu action.
          <RowSpotifyTrackMatch.Provider value={match?.openFromRow}>
            <RowMenuActions items={match ? [match.menuItem] : []}>
              {play}
            </RowMenuActions>
          </RowSpotifyTrackMatch.Provider>
        )}
        {match?.dialog}
      </>
    ),
  }
}
