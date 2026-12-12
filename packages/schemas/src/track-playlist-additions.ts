import { z } from 'zod'
import { spotifyIdPattern } from './playback'
import { LastfmSuggestionPathSchema } from './tidal'
import { PlaylistDuplicatesSchema, SpotifyPlaylistJobSchema } from './tracks'

export const SPOTIFY_PLAYLIST_ADD_TRACK_TASK = 'spotify-playlist-add-track'

/** The Similar row a track was played from, so the server can read it again. */
export const TrackPlaybackSimilarSchema = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('tidal'),
      seedId: z.string().min(1).max(200),
      key: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      source: z.literal('lastfm'),
      seedId: z.string().min(1).max(200),
      key: LastfmSuggestionPathSchema,
    })
    .strict(),
])
export type TrackPlaybackSimilar = z.infer<typeof TrackPlaybackSimilarSchema>

export const TrackPlaylistAdditionInputSchema = z
  .object({
    playlistId: z.string().min(1).max(200),
    duplicates: PlaylistDuplicatesSchema.optional(),
    playlistEntryKey: z.string().min(1).max(200).optional(),
    /**
     * The Spotify recording the player plays for this track. The server adds
     * it only when stored evidence links it to the track.
     */
    spotifyTrackId: z.string().regex(spotifyIdPattern).optional(),
    similar: TrackPlaybackSimilarSchema.optional(),
  })
  .strict()

/** The latest job adding one library track to an imported Spotify playlist. */
export const TrackPlaylistAdditionSchema = z.object({
  trackId: z.string(),
  /** Current library identity after a follow-on import may replace a Last.fm row. */
  resolvedTrackId: z.string().nullable(),
  playlistId: z.string(),
  job: SpotifyPlaylistJobSchema,
})
export type TrackPlaylistAddition = z.infer<typeof TrackPlaylistAdditionSchema>

export const TrackPlaylistAdditionsSchema = z.object({
  additions: z.array(TrackPlaylistAdditionSchema),
})
