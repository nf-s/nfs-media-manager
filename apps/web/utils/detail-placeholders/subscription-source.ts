import { z } from 'zod'
import {
  SubscriptionSourceSchema,
  SubscriptionTypeSchema,
  subscriptionLibraryOf,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import { subscriptionLibraryPages } from '../subscriptions'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/**
 * Fields a sources list counts in its library scope, while the detail reads
 * every stored item.
 */
const scopedFields = { storedItems: true, latestItemAt: true } as const
const [youtube, spotify, station] = SubscriptionSourceSchema.options

/** A channel, podcast or show row without the fields that depend on the request. */
const SubscriptionSourcePlaceholderSchema = z.discriminatedUnion('type', [
  youtube.omit(scopedFields),
  spotify.omit(scopedFields),
  station.omit(scopedFields),
])
export type SubscriptionSourcePlaceholder = z.infer<
  typeof SubscriptionSourcePlaceholderSchema
>

/**
 * Whether a raw row's `type` belongs to `library`: a show or mix is never a
 * channel or video, nor the reverse.
 */
export function inSubscriptionLibrary(
  raw: unknown,
  library: SubscriptionLibrary,
) {
  const type = SubscriptionTypeSchema.safeParse(property(raw, 'type'))
  return type.success && subscriptionLibraryOf(type.data) === library
}

function sourcePlaceholder(
  library: SubscriptionLibrary,
): PlaceholderKind<SubscriptionSourcePlaceholder> {
  const { collection } = subscriptionLibraryPages[library]
  return {
    resource: `${collection}-source`,
    schema: SubscriptionSourcePlaceholderSchema,
    usable: (raw) => inSubscriptionLibrary(raw, library),
    sources: [{ queryKey: [collection, 'sources'], rows: pageItems }],
  }
}

/** Where a channel's or podcast's row is cached: the Channels list. */
export const channelPlaceholder = sourcePlaceholder('subscriptions')

/** Where a station show's row is cached: the Shows list. */
export const showPlaceholder = sourcePlaceholder('mixes')
