import type { z } from 'zod'
import { DeviceArtistItemSchema } from '@repo/schemas/device'
import { pageItems, type PlaceholderKind } from '../detail-placeholder'

/** An artist's list row without the fields that depend on the request. */
export type ArtistPlaceholder = z.infer<typeof DeviceArtistItemSchema>

/** Where an artist's list row is cached: Artists Browse pages. */
export const artistPlaceholder: PlaceholderKind<ArtistPlaceholder> = {
  resource: 'artist',
  schema: DeviceArtistItemSchema,
  entity: 'artist',
  sources: [{ queryKey: ['artists', 'browse'], rows: pageItems }],
}
