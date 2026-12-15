'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  LibraryPlaylistEligibleSchema,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/library-playlists'
import type { TrackDetail } from '@repo/schemas/tracks'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import { saveLibraryAddition } from '@/hooks/use-library-addition'
import { fetchApiData } from '@/utils/api'
import { addCatalogMedia } from '@/utils/catalog-api'
import {
  invalidatePublicPlaylistRows,
  libraryDetailKinds,
  notInAppReason,
  outsideLibraryReason,
} from '@/utils/library-playlists'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { AddToPlaylistButton } from './library-playlist-picker'
import { useConfig } from './providers'
import { SpotifyTrackSearchReview } from './spotify-track-search'

type Props = {
  selection: BrowseSelection
  library: LibraryPlaylistLibrary
  suggestedName?: string
  /** How many selected rows are records in the app, when some are not. */
  records?: number
  allowOutside?: boolean
}

export function BrowseAddToPlaylist(props: Props) {
  const { selection, library, records, suggestedName } = props
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [matchTrack, setMatchTrack] = useState<TrackDetail | null>(null)
  const kind = libraryDetailKinds[library]
  const mediaType = kind === 'subscription' || kind === 'mix' ? null : kind
  const receiptKind = mediaType ?? 'subscription-item'
  const blocked =
    !props.allowOutside && selection.libraryScope === 'outside'
      ? outsideLibraryReason
      : records === 0
        ? notInAppReason
        : undefined

  async function review(signal: AbortSignal) {
    const ids = await selection.resolve()
    if (!ids.length) return { ids: [] }
    return fetchApiData(
      apiBaseUrl,
      '/api/v1/library-playlists/eligible',
      LibraryPlaylistEligibleSchema,
      {
        method: 'POST',
        body: JSON.stringify({
          library,
          ids,
          ...(props.allowOutside && { includeOutside: true }),
        }),
        signal,
      },
    )
  }

  return (
    <>
      <AddToPlaylistButton
        blocked={blocked}
        suggestedName={suggestedName}
        subject={{
          library,
          count: selection.count,
          resolve: review,
          admit: props.allowOutside
            ? (id) =>
                saveLibraryAddition(
                  client,
                  { kind: receiptKind, catalogId: id },
                  async () =>
                    (
                      await addCatalogMedia(
                        apiBaseUrl,
                        id,
                        mediaType ? 'media' : 'subscription-item',
                      )
                    ).mediaItemId,
                )
            : undefined,
          admitted: props.allowOutside
            ? () => {
                if (mediaType)
                  void invalidateManualMediaAddition(client, mediaType)
                else void client.invalidateQueries({ queryKey: [library] })
                if (mediaType === 'track')
                  void invalidatePublicPlaylistRows(client)
              }
            : undefined,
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
