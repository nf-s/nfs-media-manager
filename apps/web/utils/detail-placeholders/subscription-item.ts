import {
  SubscriptionItemSchema,
  type SubscriptionItem,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import { libraryPlaylistsKey } from '../library-playlists'
import { subscriptionLibraryPages } from '../subscriptions'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'
import { inSubscriptionLibrary } from './subscription-source'

/**
 * A video, episode or mix row, as Browse and playlist entry pages hold it.
 * A page holds no mix's library artists (always empty) or tracklist (always
 * absent): they are read with one mix, so a placeholder never shows them.
 */
export type SubscriptionItemPlaceholder = SubscriptionItem

function itemPlaceholder(
  library: SubscriptionLibrary,
): PlaceholderKind<SubscriptionItemPlaceholder> {
  const { collection } = subscriptionLibraryPages[library]
  return {
    resource: `${collection}-item`,
    schema: SubscriptionItemSchema,
    usable: (raw) => inSubscriptionLibrary(raw, library),
    sources: [
      { queryKey: [collection, 'browse'], rows: pageItems },
      {
        queryKey: [...libraryPlaylistsKey, 'entries'],
        rows: (data) =>
          property(data, 'library') === library
            ? pageItems(data).map((entry) => property(entry, 'item'))
            : [],
      },
    ],
  }
}

/**
 * Where a video's or episode's row is cached: Subscriptions Browse pages
 * (also a channel's list) and library playlist entry pages.
 */
export const subscriptionItemPlaceholder = itemPlaceholder('subscriptions')

/** Where a mix's row is cached: Mixes Browse pages (also a show's list) and library playlist entry pages. */
export const mixPlaceholder = itemPlaceholder('mixes')
