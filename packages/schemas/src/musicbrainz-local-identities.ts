import { z } from 'zod'
import { MusicBrainzIdPassStepSchema } from './musicbrainz-id-pass'

/** The MusicBrainz entity that carries an external ID, with the relationship. */
export const MusicBrainzLocalIdentitySourceSchema = z.object({
  /** `release-group`, `release`, `recording` or `artist`. */
  entityType: z.string(),
  mbid: z.string(),
  /** The relationship type; null for an MBID, ISRC or barcode. */
  linkType: z.string().nullable(),
  ended: z.boolean(),
  /** The MusicBrainz export the local database was built from. */
  exportName: z.string(),
})
export type MusicBrainzLocalIdentitySource = z.infer<
  typeof MusicBrainzLocalIdentitySourceSchema
>

/**
 * The value the library uses for the pair. `library`: the library held it
 * before the pass. `pass`: the ID pass wrote it, decided at `decidedBy`.
 */
export const MusicBrainzLocalWorkingIdSchema = z.object({
  origin: z.enum(['library', 'pass']),
  decidedBy: MusicBrainzIdPassStepSchema.nullable(),
  /** The entity the pass took the value from. */
  sourceMbid: z.string().nullable(),
})
export type MusicBrainzLocalWorkingId = z.infer<
  typeof MusicBrainzLocalWorkingIdSchema
>

/** One external ID the local MusicBrainz database holds for an item. */
export const MusicBrainzLocalIdentityValueSchema = z.object({
  service: z.string(),
  kind: z.string(),
  value: z.string(),
  url: z.string().nullable(),
  sources: z.array(MusicBrainzLocalIdentitySourceSchema).min(1),
  workingId: MusicBrainzLocalWorkingIdSchema.nullable(),
  /** An album with the same Spotify claim or retained release evidence. */
  competingAlbumId: z.string().optional(),
})
export type MusicBrainzLocalIdentityValue = z.infer<
  typeof MusicBrainzLocalIdentityValueSchema
>

/** A MusicBrainz ID of an album, for its header link. */
export const MusicBrainzLocalAlbumMbidSchema = z.object({
  entityType: z.enum(['release-group', 'release']),
  mbid: z.string(),
})

/** What the ID pass stored for an album, track or artist. */
export const MusicBrainzLocalIdentitiesSchema = z.object({
  /** The entity the item was identified with; null before the pass reached it. */
  identified: z
    .object({
      entityType: z.string(),
      mbid: z.string(),
      matchMethod: z.string(),
      basis: z.string(),
    })
    .nullable(),
  /** The album's MusicBrainz ID from any store, release group first. */
  musicBrainz: MusicBrainzLocalAlbumMbidSchema.nullable(),
  ids: z.array(MusicBrainzLocalIdentityValueSchema),
})
export type MusicBrainzLocalIdentities = z.infer<
  typeof MusicBrainzLocalIdentitiesSchema
>
