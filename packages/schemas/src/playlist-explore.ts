import { z } from 'zod'
import { ProviderRequestBudgetSchema } from './provider'
import {
  LastfmSimilarItemSchema,
  SimilarLookupPlanSchema,
  SimilarProviderSchema,
  SIMILAR_LOOKUP_ROW_LIMIT,
  TIDAL_SIMILAR_LIMIT,
  TidalSimilarItemSchema,
  TidalSimilarJobSchema,
  TidalSimilarQuerySchema,
} from './tidal'

/** The task that reads the TIDAL lists of a playlist's tracks (SIMILAR-26). */
export const TIDAL_PLAYLIST_EXPLORE_TASK = 'tidal-playlist-explore'
/** The task that reads the Last.fm lists of a playlist's tracks. */
export const LASTFM_PLAYLIST_EXPLORE_TASK = 'lastfm-playlist-explore'

/**
 * Lists one job invocation reads before it returns to the queue under the
 * same job. TIDAL's jobs share the default queue, where a job takes seconds,
 * so a TIDAL invocation reads as many lists as two hops reads in one request;
 * Last.fm has a queue of its own.
 */
export const PLAYLIST_EXPLORE_CHUNK = { tidal: 20, lastfm: 100 } as const

/** The most tracks of one playlist whose lists Explore reads. */
export const PLAYLIST_EXPLORE_TRACK_LIMIT = 2000

/**
 * The playlist Explore reads: an imported or public playlist (`playlist`,
 * the Playlists library) or a playlist made in the app (`library-playlist`).
 */
export const PlaylistExploreKindSchema = z.enum([
  'playlist',
  'library-playlist',
])
export type PlaylistExploreKind = z.infer<typeof PlaylistExploreKindSchema>

export const PlaylistExploreParamsSchema = z.object({
  kind: PlaylistExploreKindSchema,
  id: z.string().trim().min(1).max(200),
})
export type PlaylistExploreParams = z.infer<typeof PlaylistExploreParamsSchema>

/** Identifies one confirmed match and its batches, without storing the quote. */
export const PlaylistMatchScopeSchema = PlaylistExploreParamsSchema.extend({
  receipt: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string().max(500),
})
export type PlaylistMatchScope = z.infer<typeof PlaylistMatchScopeSchema>

export const PlaylistExploreQuerySchema = TidalSimilarQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(50),
})
export type PlaylistExploreQuery = z.infer<typeof PlaylistExploreQuerySchema>

export const PlaylistExploreReadQuerySchema = z.object({
  provider: SimilarProviderSchema.optional(),
})

/**
 * Where one playlist track stands with one provider: its list is stored
 * (`read`), a read would ask for it (`missing`), or it cannot be asked for
 * (`skipped`: no TIDAL ID, or no artist and title for Last.fm).
 */
export const PlaylistExploreListStateSchema = z.enum([
  'read',
  'missing',
  'skipped',
])

/** One track of the playlist, once, whose lists Explore reads. */
export const PlaylistExploreTrackSchema = z.object({
  /** The library track, or null for a public entry known by name only. */
  trackId: z.string().nullable(),
  title: z.string(),
  artists: z.array(z.string()),
  /** The track's first place in the playlist. */
  position: z.number().int().nonnegative(),
  tidal: PlaylistExploreListStateSchema,
  lastfm: PlaylistExploreListStateSchema,
})
export type PlaylistExploreTrack = z.infer<typeof PlaylistExploreTrackSchema>

const count = z.number().int().nonnegative()

/** One provider's lists for the playlist and its latest read. */
export const PlaylistExploreSourceSchema = z.object({
  /** Tracks whose list is stored. */
  read: count,
  /** Requests a read would make now: one per missing list. */
  missing: count,
  /** Tracks that cannot be asked for. */
  skipped: count,
  job: TidalSimilarJobSchema.nullable(),
  /** The running read's lists so far, of the lists it set out to read. */
  progress: z.object({ done: count, total: count }).nullable(),
})
export type PlaylistExploreSource = z.infer<typeof PlaylistExploreSourceSchema>

/** A provider's monthly request budget and what is left of it now. */
export const PlaylistExploreBudgetSchema = z.object({
  budget: ProviderRequestBudgetSchema,
  used: count,
  remaining: count,
  resetsAt: z.string().datetime(),
})
export type PlaylistExploreBudget = z.infer<typeof PlaylistExploreBudgetSchema>

/** A playlist track's list that names a suggestion, and where. */
export const PlaylistExploreLinkSchema = z.object({
  /** The track's index in `PlaylistExplore.tracks`. */
  track: count,
  position: z.number().int().positive(),
})
export type PlaylistExploreLink = z.infer<typeof PlaylistExploreLinkSchema>

/**
 * One suggested track (SIMILAR-26): the same recording once across every
 * list, with the lists that name it. `primary` says which item the row plays
 * and opens.
 */
export const PlaylistExploreRowSchema = z.object({
  primary: z.enum(['tidal', 'lastfm']),
  tidal: TidalSimilarItemSchema.nullable(),
  lastfm: LastfmSimilarItemSchema.nullable(),
  evidence: z.object({
    /** Playlist tracks whose lists name it. */
    tracks: count,
    /** Providers whose lists name it. */
    sources: count,
    /** Lists that name it, both providers. */
    links: count,
    tidal: z.array(PlaylistExploreLinkSchema),
    lastfm: z.array(PlaylistExploreLinkSchema),
  }),
})
export type PlaylistExploreRow = z.infer<typeof PlaylistExploreRowSchema>

/** One confirmation covers at most one lookup per ranked suggestion, including fallback. */
export const PLAYLIST_MATCH_REQUEST_LIMIT =
  SIMILAR_LOOKUP_ROW_LIMIT +
  Math.ceil(SIMILAR_LOOKUP_ROW_LIMIT / TIDAL_SIMILAR_LIMIT)

export const PlaylistMatchQuoteSchema = SimilarLookupPlanSchema.extend({
  rows: count.max(SIMILAR_LOOKUP_ROW_LIMIT),
  skipped: count.max(SIMILAR_LOOKUP_ROW_LIMIT),
  sonovault: count.max(SIMILAR_LOOKUP_ROW_LIMIT),
  spotify: count.max(SIMILAR_LOOKUP_ROW_LIMIT),
  spotifyMax: count.max(SIMILAR_LOOKUP_ROW_LIMIT),
  skips: z.strictObject({
    matched: count,
    pending: count,
    core: count,
    recent: count,
    ambiguous: count,
    unavailable: count,
    duplicate: count,
  }),
  catalogueMax: count.max(PLAYLIST_MATCH_REQUEST_LIMIT),
  issuedAt: count,
  signature: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type PlaylistMatchQuote = z.infer<typeof PlaylistMatchQuoteSchema>

export const PlaylistMatchJobSchema = TidalSimilarJobSchema.extend({
  provider: z.enum(['sonovault', 'spotify']),
  progress: PlaylistExploreSourceSchema.shape.progress,
})
export const PlaylistMatchJobsSchema = z.array(PlaylistMatchJobSchema)
export type PlaylistMatchJob = z.infer<typeof PlaylistMatchJobSchema>

/**
 * A playlist's Explore (`GET /playlist-explore/{kind}/{id}`), from stored
 * lists only: the playlist's tracks, each provider's lists and latest read,
 * Last.fm's budget, and one page of ranked suggestions.
 */
export const PlaylistExploreSchema = z.object({
  kind: PlaylistExploreKindSchema,
  playlistId: z.string(),
  matchJobs: PlaylistMatchJobsSchema.optional(),
  tracks: z.array(PlaylistExploreTrackSchema),
  tidal: PlaylistExploreSourceSchema,
  lastfm: PlaylistExploreSourceSchema.extend({
    budget: PlaylistExploreBudgetSchema.nullable(),
  }),
  rows: z.array(PlaylistExploreRowSchema),
  total: count,
  page: z.number().int().positive(),
  size: z.number().int().positive(),
})
export type PlaylistExplore = z.infer<typeof PlaylistExploreSchema>
