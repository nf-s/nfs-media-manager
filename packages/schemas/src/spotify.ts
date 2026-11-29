import { z } from 'zod'
import {
  DirectionSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
} from './common'
import { PlaylistSyncScheduleSchema, SpotifyPlaylistJobSchema } from './tracks'

export const SPOTIFY_SAVED_ALBUM_TASK = 'spotify-saved-album-scan'
const SavedAlbumIdSchema = z.string().regex(/^[A-Za-z0-9]{22}$/)

export const SpotifySavedAlbumJobStateSchema = z.object({
  job: SpotifyPlaylistJobSchema.nullable(),
})
export const SpotifySavedAlbumSyncSchema = z.object({
  schedule: PlaylistSyncScheduleSchema,
  enabledAt: z.string().datetime().nullable(),
  checkedAt: z.string().datetime().nullable(),
  nextScheduledAt: z.string().datetime().nullable(),
})
export const SpotifySavedAlbumStatusSchema =
  SpotifySavedAlbumJobStateSchema.extend({
    sync: SpotifySavedAlbumSyncSchema,
  })
export const SpotifySavedAlbumListQuerySchema = PaginationQuerySchema.extend({
  size: PaginationQuerySchema.shape.size.default(50),
  q: z.string().trim().max(500).default(''),
  membership: z.enum(['all', 'outside', 'library']).default('all'),
  sort: z
    .enum(['dateAdded', 'title', 'artists', 'inLibrary'])
    .default('dateAdded'),
  direction: DirectionSchema.default('desc'),
})
export const SpotifySavedAlbumListingSchema = PaginatedDataSchema(
  z.object({
    spotifyId: SavedAlbumIdSchema,
    mediaItemId: z.string().min(1),
    title: z.string(),
    artists: z.array(z.string()),
    dateAdded: z.string().datetime(),
    inLibrary: z.boolean(),
  }),
).extend(SpotifySavedAlbumStatusSchema.shape)
export const SpotifySavedAlbumSelectionSchema = z
  .object({
    spotifyIds: z.array(SavedAlbumIdSchema).min(1).max(10000),
    providers: z.array(z.string().min(1)).max(20).default([]),
    confirmBroadRun: z.boolean().default(false),
  })
  .strict()

export const SpotifyAccountStatusSchema = z.object({
  configured: z.boolean(),
  connected: z.boolean(),
  expiresAt: z.string().datetime().nullable(),
  scope: z.string().nullable(),
  redirectUri: z.string().nullable(),
  playback: z.boolean(),
  /**
   * Whether the playback connection may also read what the account played
   * lately, which moves the queue on past what played while the app was closed.
   */
  playbackHistory: z.boolean().default(false),
  /** Whether the connection includes playlist read access. */
  playlists: z.boolean(),
  /** Whether the connection may add items to the account's playlists. */
  playlistChanges: z.boolean().default(false),
})
export const SpotifyAuthorizeInputSchema = z
  .object({
    playback: z.boolean().optional(),
    /**
     * Request (true) or drop (false) playlist change access. Omitted, a
     * reconnect keeps whatever the current connection has.
     */
    playlistChanges: z.boolean().optional(),
    /** Return to the playlist import page once connected. */
    playlists: z.boolean().optional(),
    /** Keep the originating library when returning to playlist imports. */
    playlistLibrary: z.enum(['album', 'track']).optional(),
    /** Return to the podcast import page once connected. */
    podcasts: z.boolean().optional(),
  })
  .strict()
  .refine(
    (input) => input.playlistLibrary === undefined || input.playlists === true,
    {
      message: 'A playlist library requires a playlist connection',
      path: ['playlistLibrary'],
    },
  )
export const SpotifyAuthorizeResultSchema = z.object({
  url: z.string().url(),
  expiresAt: z.string().datetime(),
})
export const SpotifyCallbackSchema = z
  .object({
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    code: z.string().min(1).max(4096).optional(),
    error: z.string().max(256).optional(),
  })
  .refine((value) => Boolean(value.code) !== Boolean(value.error), {
    message: 'Expected an authorization code or denial',
  })
export const SpotifySavedAlbumsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(500).default(20),
    offset: z.number().int().min(0).max(10000).default(0),
    confirmBroadRun: z.boolean().default(false),
    scanAll: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.limit <= 50 || value.confirmBroadRun, {
    message: 'Confirm discovery of more than 50 saved albums',
    path: ['confirmBroadRun'],
  })
  .refine((value) => !value.scanAll || value.confirmBroadRun, {
    message: 'Confirm reading the saved library to find newest additions',
    path: ['confirmBroadRun'],
  })
  .refine((value) => !value.scanAll || value.offset === 0, {
    message:
      'Newest-added discovery must start at the beginning of the library',
    path: ['offset'],
  })
/** The token endpoint's message when playback access has not been granted. */
export const SPOTIFY_PLAYBACK_UNAVAILABLE =
  'Connect Spotify playback in the player first'
export const SpotifyPlaybackTokenSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.string().datetime(),
})
export const SpotifyDisconnectResultSchema = z.object({
  disconnected: z.literal(true),
})
