import { z } from 'zod'
import { TrackPlaylistAdditionInputSchema } from './track-playlist-additions'
import {
  PlaylistAlbumCheckSchema,
  PlaylistDuplicatePolicySchema,
  PlaylistDuplicatesSchema,
} from './tracks'

export {
  PlaylistDuplicatePolicySchema,
  type PlaylistDuplicatePolicy,
} from './tracks'

/** SYNC-10: `PUT /api/v1/playlists/:id/duplicate-policy`. */
export const PlaylistDuplicateSettingsSchema = z
  .object({ duplicatePolicy: PlaylistDuplicatePolicySchema })
  .strict()
export type PlaylistDuplicateSettings = z.infer<
  typeof PlaylistDuplicateSettingsSchema
>

/** SYNC-03: a pending addition's state. */
export const PendingAdditionStateSchema = z.enum([
  'pending',
  'sent',
  'skipped',
  'not-sent',
])
export type PendingAdditionState = z.infer<typeof PendingAdditionStateSchema>

/** A track or album added in the app to an imported Spotify playlist. */
export const PendingAdditionSchema = z.object({
  id: z.string(),
  playlistId: z.string(),
  batchId: z.string(),
  state: PendingAdditionStateSchema,
  /** The Duplicates choice in force when it was added. */
  duplicates: PlaylistDuplicatesSchema,
  /** The library recording; null for a track outside it or an album not yet listed. */
  trackId: z.string().nullable(),
  /** Null only for an album whose tracks the sync has not listed yet. */
  spotifyTrackId: z.string().nullable(),
  albumId: z.string().nullable(),
  spotifyAlbumId: z.string().nullable(),
  title: z.string().nullable(),
  creator: z.string().nullable(),
  addedAt: z.string().datetime(),
  attemptedAt: z.string().datetime().nullable(),
  canRemove: z.boolean(),
  sentAt: z.string().datetime().nullable(),
  /** Why the row was skipped or not sent, or the error of a failed attempt. */
  error: z.string().nullable(),
})
export type PendingAddition = z.infer<typeof PendingAdditionSchema>

export const PendingAdditionsSchema = z.object({
  additions: z.array(PendingAdditionSchema),
})
export type PendingAdditions = z.infer<typeof PendingAdditionsSchema>

const ItemIdSchema = z.string().min(1).max(200)

/** One track to add; `playlistEntryKey` names an entry of a public playlist. */
export const PendingTrackSchema = TrackPlaylistAdditionInputSchema.omit({
  playlistId: true,
  duplicates: true,
}).extend({ trackId: ItemIdSchema })
export type PendingTrack = z.infer<typeof PendingTrackSchema>

/** At most this many tracks in one addition. */
export const PENDING_ADDITION_TRACK_MAX = 500

/** What an addition holds: tracks in order, or one album. */
export const PendingAdditionSelectionSchema = z.union([
  z
    .object({
      tracks: z
        .array(PendingTrackSchema)
        .min(1)
        .max(PENDING_ADDITION_TRACK_MAX),
    })
    .strict(),
  z.object({ albumId: ItemIdSchema }).strict(),
])
export type PendingAdditionSelection = z.infer<
  typeof PendingAdditionSelectionSchema
>

/**
 * SYNC-05: an addition and the Duplicates choice. Without `duplicates` the
 * playlist's setting applies.
 */
export const PendingAdditionInputSchema = z.union([
  z
    .object({
      tracks: z
        .array(PendingTrackSchema)
        .min(1)
        .max(PENDING_ADDITION_TRACK_MAX),
      duplicates: PlaylistDuplicatesSchema.optional(),
    })
    .strict(),
  z
    .object({
      albumId: ItemIdSchema,
      duplicates: PlaylistDuplicatesSchema.optional(),
    })
    .strict(),
])
export type PendingAdditionInput = z.infer<typeof PendingAdditionInputSchema>

/**
 * SYNC-07: how much of an addition the stored copy holds. `total` is null for
 * an album whose track list is not stored.
 */
export const PendingAdditionCheckSchema = PlaylistAlbumCheckSchema
export type PendingAdditionCheck = z.infer<typeof PendingAdditionCheckSchema>

/** PL-14's result: what was added, left out and added again. */
export const PendingAdditionAddedSchema = z.object({
  outcome: z.literal('added'),
  /** One unresolved album, whose tracks will be listed during sync. */
  unlistedAlbum: z.boolean().optional(),
  /** Rows written: tracks, or one for an album not yet listed. */
  added: z.number().int().nonnegative(),
  /** Held tracks left out with `skip`. */
  skipped: z.number().int().nonnegative(),
  /** Held tracks added again with `again`. */
  repeated: z.number().int().nonnegative(),
  /** Undoes the addition. */
  batchId: z.string(),
})

/** With Ask each time and no choice, nothing is added and the check returns. */
export const PendingAdditionAskSchema = z.object({
  outcome: z.literal('ask'),
  check: PendingAdditionCheckSchema,
})

export const PendingAdditionResultSchema = z.discriminatedUnion('outcome', [
  PendingAdditionAddedSchema,
  PendingAdditionAskSchema,
])
export type PendingAdditionResult = z.infer<typeof PendingAdditionResultSchema>

/** SYNC-08: Undo or cancel. Rows already sent or attempted stay. */
export const PendingAdditionUndoSchema = z.object({
  removed: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
})
export type PendingAdditionUndo = z.infer<typeof PendingAdditionUndoSchema>
