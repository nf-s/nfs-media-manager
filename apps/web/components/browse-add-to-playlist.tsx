'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import {
  LibraryPlaylistEligibleSchema,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/library-playlists'
import type { TrackDetail } from '@repo/schemas/tracks'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import { fetchApiData } from '@/utils/api'
import { notInAppReason, outsideLibraryReason } from '@/utils/library-playlists'
import { AddToPlaylistButton } from './library-playlist-picker'
import { useConfig } from './providers'
import { SpotifyTrackSearchReview } from './spotify-track-search'

type Props = {
  selection: BrowseSelection
  library: LibraryPlaylistLibrary
  suggestedName?: string
  /** How many selected rows are records in the app, when some are not. */
  records?: number
}

export function BrowseAddToPlaylist({
  selection,
  library,
  records,
  suggestedName,
}: Props) {
  const { apiBaseUrl } = useConfig()
  const [matchTrack, setMatchTrack] = useState<TrackDetail | null>(null)
  const blocked =
    selection.libraryScope === 'outside'
      ? outsideLibraryReason
      : records === 0
        ? notInAppReason
        : undefined

  return (
    <>
      <AddToPlaylistButton
        blocked={blocked}
        suggestedName={suggestedName}
        subject={{
          library,
          count: selection.count,
          resolve: async (signal) => {
            const ids = await selection.resolve()
            if (!ids.length) return []
            const eligible = await fetchApiData(
              apiBaseUrl,
              '/api/v1/library-playlists/eligible',
              LibraryPlaylistEligibleSchema,
              {
                method: 'POST',
                body: JSON.stringify({ library, ids }),
                signal,
              },
            )
            return eligible.ids
          },
          complete: selection.complete,
          matchTrack: setMatchTrack,
        }}
        onAdded={() => selection.complete(null)}
      />
      {matchTrack &&
        createPortal(
          <SpotifyTrackSearchReview
            track={matchTrack}
            searchMode="edit-query"
            onClose={() => setMatchTrack(null)}
            onMatched={(id) => {
              if (id !== matchTrack.id) selection.replace([id])
            }}
          />,
          document.body,
        )}
    </>
  )
}
