'use client'

import type {
  LibraryPlaylistLibrary,
  LibraryPlaylistView,
} from '@repo/schemas/library-playlists'
import { useEmbeddedBrowse } from '@/hooks/useBrowseHost'
import { libraryDetailKinds } from '@/utils/library-playlists'
import { defaultBrowseView } from '@/utils/media-grid'
import { MediaBrowse } from './media-browser'
import { SubscriptionBrowse } from './subscription-browser'
import { TrackBrowse } from './track-browser'

/** The saved query is the starting view of this detail only. */
export default function SmartPlaylistResults({
  library,
  view,
}: {
  library: LibraryPlaylistLibrary
  view: LibraryPlaylistView
}) {
  const kind = libraryDetailKinds[library]
  const host = useEmbeddedBrowse(
    library,
    {
      scope: {},
      storage: `smart-playlist-${library}`,
      mediaType: kind === 'film' || kind === 'subscription' ? kind : 'album',
      playlist: { library, view },
    },
    defaultBrowseView(kind),
  )
  switch (library) {
    case 'albums':
    case 'films':
      return (
        <MediaBrowse
          mediaType={library === 'albums' ? 'album' : 'film'}
          host={host}
        />
      )
    case 'tracks':
      return <TrackBrowse host={host} />
    case 'subscriptions':
    case 'mixes':
      return <SubscriptionBrowse library={library} host={host} />
  }
}
