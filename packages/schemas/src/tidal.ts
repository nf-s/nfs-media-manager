import { z } from 'zod'
import {
  LASTFM_HOP_LIMIT,
  LASTFM_SIMILAR_LIMIT,
  SIMILAR_HOP_BRANCHES,
  SIMILAR_LOOKUP_ROW_LIMIT,
  TIDAL_HOP_LIMIT,
  TIDAL_SIMILAR_TRACK_LIMIT,
} from './tidal-limits'
export {
  EXPLORE_TRACKS_LIMIT,
  LASTFM_HOP_LIMIT,
  LASTFM_HOP_MIN_LISTS,
  LASTFM_SIMILAR_LIMIT,
  SIMILAR_HOP_BRANCHES,
  SIMILAR_LOOKUP_ROW_LIMIT,
  TIDAL_HOP_LIMIT,
  SIMILAR_TRACKS_LIMIT,
  TIDAL_SIMILAR_LIMIT,
  TIDAL_SIMILAR_TRACK_LIMIT,
  TIDAL_SIMILAR_TRACK_PAGES,
} from './tidal-limits'
import {
  BrowseEligibilityQuerySchema,
  CatalogScopeQuerySchema,
} from './catalog'
import { JobStatusSchema } from './job'
import { MusicBrainzIdSchema } from './musicbrainz-core'
import {
  MusicBrainzLocalLookupUnavailableReasonSchema,
  MusicBrainzLocalRecordingLookupMethodSchema,
} from './musicbrainz-local'
import {
  SpotifyInteractiveTrackSearchResultSchema,
  SpotifyTrackSearchMarketSchema,
  SpotifyTrackSearchQuerySchema,
} from './spotify-track-search'
import { normalizeTagName } from './tags'
import { TrackLastfmSourceSchema, TrackListItemSchema } from './tracks'

/** The task that matches one library track to TIDAL by its ISRC. */
export const TIDAL_TRACK_MATCH_TASK = 'tidal-track-match'
/** TIDAL accepts at most 20 values in one barcode or ISRC filter. */
export const TIDAL_FILTER_LIMIT = 20
/** The most candidates one ISRC lookup keeps for review. */
export const TIDAL_TRACK_CANDIDATE_LIMIT = 20

const id = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes('\0'))
const trackId = z.string().trim().pipe(id)
const name = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => !value.includes('\0'))
const dateTime = z.string().datetime()

/** A TIDAL catalogue ID: digits only. */
export const TidalIdSchema = z.string().regex(/^\d{1,20}$/)

export const TidalCountryCodeSchema = z
  .string()
  .regex(
    /^[A-Z]{2}$/,
    'TIDAL country must be a two-letter uppercase country code.',
  )

export const TidalKeySchema = z.enum([
  'UNKNOWN',
  'C',
  'CSharp',
  'D',
  'Eb',
  'E',
  'F',
  'FSharp',
  'G',
  'Ab',
  'A',
  'Bb',
  'B',
])
export const TidalKeyScaleSchema = z.enum([
  'UNKNOWN',
  'MAJOR',
  'MINOR',
  'AEOLIAN',
  'BLUES',
  'DORIAN',
  'HARMONIC_MINOR',
  'LOCRIAN',
  'LYDIAN',
  'MIXOLYDIAN',
  'PENTATONIC_MAJOR',
  'PHRYGIAN',
  'MELODIC_MINOR',
  'PENTATONIC_MINOR',
])

/**
 * What a library track keeps from its TIDAL track: the metadata of its
 * `tidal` `track` reference. BPM and key are present only when TIDAL returns
 * them (it returned neither to this app on 2026-11-22), and are left out
 * rather than stored as null.
 */
export const TidalTrackDataSchema = z.object({
  url: z.url({ protocol: /^https$/ }).max(2000),
  version: name.nullable(),
  durationSec: z.number().int().nonnegative().nullable(),
  bpm: z.number().positive().max(1000).optional(),
  key: TidalKeySchema.exclude(['UNKNOWN']).optional(),
  keyScale: TidalKeyScaleSchema.exclude(['UNKNOWN']).optional(),
  popularity: z.number().min(0).max(1).nullable(),
})
export type TidalTrackData = z.infer<typeof TidalTrackDataSchema>

export const TidalCatalogCreditsSchema = z
  .array(z.object({ id: TidalIdSchema, name }))
  .max(50)

/** One TIDAL track an ISRC lookup returned, as the review lists it. */
export const TidalTrackCandidateSchema = TidalTrackDataSchema.extend({
  artistCredits: TidalCatalogCreditsSchema.optional(),
  tidalTrackId: TidalIdSchema,
  title: name,
  isrc: z.string().max(40).nullable(),
  streamable: z.boolean(),
  albums: z
    .array(
      z.object({
        tidalAlbumId: TidalIdSchema,
        title: name,
        albumType: z.enum(['ALBUM', 'EP', 'SINGLE']).nullable(),
        barcodeId: z.string().max(40).nullable(),
        releaseDate: z.string().max(40).nullable(),
      }),
    )
    .max(20),
})
export type TidalTrackCandidate = z.infer<typeof TidalTrackCandidateSchema>

/**
 * Why a lookup chose a candidate, or why it left the choice to review;
 * `manual` when the owner chose it in review.
 */
export const TidalTrackMatchReasonSchema = z.enum([
  'single',
  'album-upc',
  'duration',
  'version',
  'streamable',
  'ambiguous',
  'none',
  'manual',
])

/** How an album job paired a TIDAL track with a library album track. */
export const TidalAlbumTrackAlignmentSchema = z.enum([
  'position-duration',
  'position-title',
  'title-duration',
])

export const TidalSimilarEditionSchema = z.object({
  tidalTrackId: TidalIdSchema,
  url: TidalTrackDataSchema.shape.url,
  sourceItemId: trackId,
  jobId: id.optional(),
  responseId: id.optional(),
  code: z.string().max(40).nullish(),
})
export type TidalSimilarEdition = z.infer<typeof TidalSimilarEditionSchema>

/**
 * A library track's current TIDAL track: its `tidal` `track` reference,
 * written by an album job or a track match.
 */
export const TidalTrackMatchSchema = TidalTrackDataSchema.extend({
  tidalTrackId: TidalIdSchema,
  source: z.enum(['tidal-album', 'tidal-track-match', 'tidal-similar']),
  matchReason: TidalTrackMatchReasonSchema.nullable(),
  alignment: TidalAlbumTrackAlignmentSchema.nullable(),
  recommendation: TidalSimilarEditionSchema.optional(),
})
export type TidalTrackMatch = z.infer<typeof TidalTrackMatchSchema>

export const TidalTrackMatchParamsSchema = z.object({ trackId })
/**
 * Tracks matched in one request. Each match runs in the request, one TIDAL
 * request at least 1.5 seconds after the last.
 */
export const TIDAL_TRACK_MATCH_REQUEST_LIMIT = 10

export const TidalTrackMatchInputSchema = z
  .object({
    catalogScope: CatalogScopeQuerySchema.optional(),
    trackIds: z.array(trackId).min(1).max(TIDAL_TRACK_MATCH_REQUEST_LIMIT),
    batchId: id.optional(),
    confirmBroadRun: z.boolean().default(false),
  })
  .strict()
  .refine((input) => input.trackIds.length <= 5 || input.confirmBroadRun, {
    message: 'Confirm matching more than five tracks',
    path: ['confirmBroadRun'],
  })
export type TidalTrackMatchInput = z.input<typeof TidalTrackMatchInputSchema>

export const TidalTrackMatchAcceptInputSchema = z
  .object({ jobId: id, tidalTrackId: TidalIdSchema })
  .strict()

export const TidalTrackMatchJobSchema = z.object({
  jobId: z.string(),
  status: JobStatusSchema,
  isrc: z.string().max(40).nullable(),
  reason: TidalTrackMatchReasonSchema.nullable(),
  acceptedTidalTrackId: TidalIdSchema.nullable(),
  candidateCount: z
    .number()
    .int()
    .min(0)
    .max(TIDAL_TRACK_CANDIDATE_LIMIT)
    .nullable(),
  errorMessage: z.string().nullable(),
  createdAt: dateTime,
  finishedAt: dateTime.nullable(),
})
export type TidalTrackMatchJob = z.infer<typeof TidalTrackMatchJobSchema>

/**
 * A library track's current TIDAL track, its latest TIDAL lookup and that
 * lookup's candidates: all of an unresolved ambiguous lookup, or the one it
 * settled on. Status lists leave the candidates out.
 */
export const TidalTrackMatchReviewSchema = z.object({
  trackId,
  match: TidalTrackMatchSchema.nullable(),
  similarEditions: z.array(TidalSimilarEditionSchema).optional(),
  job: TidalTrackMatchJobSchema.nullable(),
  candidates: z
    .array(TidalTrackCandidateSchema)
    .max(TIDAL_TRACK_CANDIDATE_LIMIT),
})
export type TidalTrackMatchReview = z.infer<typeof TidalTrackMatchReviewSchema>

/**
 * The matches run in one request, in the order asked. Tracks that were
 * missing, had no ISRC or were already being matched are skipped. A cooldown
 * or busy provider stops the rest, which the warnings say.
 */
export const TidalTrackMatchRunSchema = z.object({
  batchId: z.string(),
  items: z
    .array(TidalTrackMatchReviewSchema)
    .max(TIDAL_TRACK_MATCH_REQUEST_LIMIT),
  skipped: z.number().int().nonnegative(),
  notRun: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
})
export type TidalTrackMatchRun = z.infer<typeof TidalTrackMatchRunSchema>

export const TidalTrackMatchStatusInputSchema = z
  .object({ trackIds: z.array(trackId).min(1).max(100) })
  .strict()
export const TidalTrackMatchStatusSchema = z.object({
  items: z.array(TidalTrackMatchReviewSchema).max(100),
})
export type TidalTrackMatchStatus = z.infer<typeof TidalTrackMatchStatusSchema>

/** The task that reads one album's or track's similar items from TIDAL. */
export const TIDAL_SIMILAR_TASK = 'tidal-similar'
/**
 * The Spotify task that looks up, by ISRC or UPC, the similar items of one
 * album or track that are not in the library.
 */
export const SPOTIFY_SIMILAR_LOOKUP_TASK = 'spotify-similar-lookup'

export const TidalSimilarKindSchema = z.enum(['album', 'track'])
export type TidalSimilarKind = z.infer<typeof TidalSimilarKindSchema>

export const TidalSimilarParamsSchema = z.object({
  kind: z.enum(['albums', 'tracks']),
  id: trackId,
})
export const TidalSimilarQuerySchema = z.object({
  ...BrowseEligibilityQuerySchema.shape,
  browse: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
})

const SIMILAR_GENRE_LIMIT = 100
export const SimilarGenreNamesSchema = z.array(name).max(SIMILAR_GENRE_LIMIT)

/** Keep the spelling and order from the source, with one entry per name. */
export function normalizeSimilarGenres(values: readonly string[]): string[] {
  const genres = new Map<string, string>()
  for (const value of values) {
    const genre = name.safeParse(value)
    if (!genre.success) continue
    const key = normalizeTagName(genre.data)
    if (!genres.has(key)) genres.set(key, genre.data)
    if (genres.size === SIMILAR_GENRE_LIMIT) break
  }
  return [...genres.values()]
}

/** One similar album or track as TIDAL returned it, in TIDAL's order. */
export const TidalSuggestionSchema = z.object({
  artistCredits: TidalCatalogCreditsSchema.optional(),
  linkedAlbums: z
    .array(
      z.object({
        id: TidalIdSchema,
        title: name,
        releaseDate: z.string().max(40).nullable(),
        artistCredits: TidalCatalogCreditsSchema.optional(),
      }),
    )
    .max(20)
    .optional(),
  tidalId: TidalIdSchema,
  catalogMediaItemId: id.optional(),
  /** A stored catalog pointer that depends on an accepted Core association. */
  catalogCoreMatched: z.literal(true).optional(),
  catalogPosition: z.number().int().positive().optional(),
  title: name,
  /** A track's version label, such as a remix name. */
  version: name.nullable(),
  artists: z.array(name).max(20),
  /** The track's ISRC or the album's barcode, as TIDAL wrote it. */
  code: z.string().max(40).nullable(),
  durationSec: z.number().int().nonnegative().nullable(),
  /** Albums only. */
  releaseDate: z.string().max(40).nullable(),
  url: z.url({ protocol: /^https$/ }).max(2000),
  /** The genres included in TIDAL's response, when available. */
  genres: SimilarGenreNamesSchema.optional(),
})
export type TidalSuggestion = z.infer<typeof TidalSuggestionSchema>

/** What a Spotify `isrc:` or `upc:` search found for one code. */
export const SpotifyCodeMatchSchema = z.object({
  spotifyId: z.string().regex(/^[A-Za-z0-9]{22}$/),
  url: z.url({ protocol: /^https$/ }).max(2000),
  title: name,
  artists: z.array(name).max(50),
  artistCredits: z
    .array(z.object({ id: z.string().regex(/^[A-Za-z0-9]{22}$/), name }))
    .max(50)
    .optional(),
  albumName: name.nullable(),
  spotifyAlbumId: z
    .string()
    .regex(/^[A-Za-z0-9]{22}$/)
    .nullable(),
  artworkUrl: z
    .url({ protocol: /^https$/ })
    .max(2000)
    .nullable(),
  durationSec: z.number().int().nonnegative().nullable(),
  /** Albums only. */
  trackCount: z.number().int().nonnegative().nullable(),
  /** Album genres in Spotify's catalogue response, when available. */
  genres: SimilarGenreNamesSchema.optional(),
})
export type SpotifyCodeMatch = z.infer<typeof SpotifyCodeMatchSchema>

/**
 * Who answered a stored Spotify lookup: a Spotify `isrc:` or `upc:` search,
 * or a text search for a Last.fm suggestion; for tracks, Sonovault's bulk
 * resolve by ISRC (SONO-26); or the owner, who chose a Last.fm suggestion's
 * Spotify track by hand (`manual`, never replaced by a lookup).
 */
export const SpotifyCodeLookupSourceSchema = z.enum([
  'spotify',
  'sonovault',
  'manual',
])
export type SpotifyCodeLookupSource = z.infer<
  typeof SpotifyCodeLookupSourceSchema
>

/**
 * How a suggestion can be played: `library` opens the library item;
 * `spotify` plays it on Spotify; `none` was searched on Spotify and not
 * found; `unsearched` has not been searched on Spotify yet.
 */
export const TidalSuggestionStateSchema = z.enum([
  'library',
  'spotify',
  'none',
  'unsearched',
])
export type TidalSuggestionState = z.infer<typeof TidalSuggestionStateSchema>

export const SimilarGenreSourceSchema = z.enum([
  'library',
  'sonovault',
  'sonovault-album-tracks',
  'tidal',
  'spotify',
  'album-tracks',
  'track-album',
  'artist',
])
export type SimilarGenreSource = z.infer<typeof SimilarGenreSourceSchema>

/** Fields supplied by the opt-in Browse read for an existing recommendation. */
export const TidalSimilarBrowseMetadataSchema = z.object({
  browseMetadata: z.literal(true).optional(),
  versionGroupId: z.string().nullable().optional(),
  albumTags: TrackListItemSchema.shape.albumTags.optional(),
  artistTags: TrackListItemSchema.shape.artistTags.optional(),
  trackTags: TrackListItemSchema.shape.trackTags.optional(),
  bpm: TrackListItemSchema.shape.bpm.optional(),
  discoverySources: z.array(z.string()).optional(),
  isrc: TrackListItemSchema.shape.isrc.optional(),
  lastListenedAt: TrackListItemSchema.shape.lastListenedAt.optional(),
  lastfmListeners: TrackListItemSchema.shape.lastfmListeners.optional(),
  lastfmScrobbles: TrackListItemSchema.shape.lastfmScrobbles.optional(),
  libraryPlaylistIds: z.array(z.string()).optional(),
  links: TrackListItemSchema.shape.links,
  /** Linked scrobble times in Unix milliseconds for listening periods in this list. */
  listeningTimes: z.array(z.number().finite()).optional(),
  musicalKey: TrackListItemSchema.shape.musicalKey.optional(),
  providers: TrackListItemSchema.shape.providers.optional(),
  sources: TrackListItemSchema.shape.sources.optional(),
  /** Parent and alias names for the tags carried by this recommendation. */
  tagFilterNames: z
    .record(
      z.string(),
      z.object({
        matches: z.array(z.string()),
        suggestedParents: z.array(z.string()),
      }),
    )
    .optional(),
})

export const TidalSimilarTrackSchema = TrackListItemSchema.pick({
  id: true,
  title: true,
  artistCredits: true,
  album: true,
  albumName: true,
  artworkUrl: true,
  spotifyTrackId: true,
}).extend({
  ...TidalSimilarBrowseMetadataSchema.shape,
  inLibrary: z.boolean(),
  spotifyAlbumId: z.string().nullable(),
  albumLinkStrategy: TrackListItemSchema.shape.albumLinkStrategy.optional(),
  dateAdded: TrackListItemSchema.shape.dateAdded.optional(),
  durationSec: TrackListItemSchema.shape.durationSec.optional(),
  playlists: TrackListItemSchema.shape.playlists.optional(),
  releaseDate: TrackListItemSchema.shape.releaseDate.optional(),
  scrobbles: TrackListItemSchema.shape.scrobbles.optional(),
  spotifyMatch: TrackListItemSchema.shape.spotifyMatch.optional(),
  spotifyUrl: TrackListItemSchema.shape.spotifyUrl.optional(),
  lastfmSource: TrackLastfmSourceSchema.pick({
    artistName: true,
    trackName: true,
  })
    .nullable()
    .optional(),
})

/** A library edition that a listener can play or explicitly match to a recommendation. */
export const SimilarMatchCandidateSchema = z.object({
  id: trackId,
  title: z.string(),
  artist: z.string(),
  albumName: z.string().nullable(),
  releaseDate: z.string().nullable(),
  durationSec: TrackListItemSchema.shape.durationSec,
  scrobbles: TrackListItemSchema.shape.scrobbles,
  spotifyTrackId: TrackListItemSchema.shape.spotifyTrackId,
  artworkUrl: TrackListItemSchema.shape.artworkUrl,
  isrc: z.string().nullable(),
  preferred: z.boolean(),
})
export type SimilarMatchCandidate = z.infer<typeof SimilarMatchCandidateSchema>

export const SimilarMatchReviewSchema = z.object({
  candidates: z.array(SimilarMatchCandidateSchema),
  targetId: trackId,
  basis: z.enum([
    'tidal-id',
    'isrc',
    'lastfm-scrobble',
    'track-name',
    'version-group',
  ]),
  value: z.string().min(1),
  decision: z
    .object({
      targetId: trackId,
      trackIds: z.array(trackId),
      changeId: id.nullable(),
      scrobbles: z.number().int().nonnegative().optional(),
    })
    .nullable(),
})
export type SimilarMatchReview = z.infer<typeof SimilarMatchReviewSchema>

export const SimilarMatchSourceSchema = z.enum([
  'tidal',
  'lastfm',
  'soundcharts',
])
export type SimilarMatchSource = z.infer<typeof SimilarMatchSourceSchema>

const similarMatchIdentity = z.object({
  source: SimilarMatchSourceSchema,
  key: z
    .string()
    .min(1)
    .max(1000)
    .refine((value) => !value.includes('\0')),
})
export const SimilarMatchRequestSchema = similarMatchIdentity
  .extend({
    targetId: trackId,
    trackIds: z.array(trackId).min(1).max(100),
    expectedChangeId: id.nullable(),
  })
  .refine(
    ({ targetId, trackIds }) =>
      new Set(trackIds).size === trackIds.length && trackIds.includes(targetId),
    'Choose distinct entries and a kept entry from the selection.',
  )
export type SimilarMatchRequest = z.infer<typeof SimilarMatchRequestSchema>
export const SimilarMatchUndoSchema = similarMatchIdentity.extend({
  expectedChangeId: id,
})
export type SimilarMatchUndo = z.infer<typeof SimilarMatchUndoSchema>
export const SimilarMatchResultSchema = z.object({ updated: z.literal(true) })
export const SimilarMatchPlanSchema = z.object({
  scrobbles: z.number().int().nonnegative(),
})

export const TidalSimilarItemSchema = TidalSuggestionSchema.extend({
  matchReview: SimilarMatchReviewSchema.optional(),
  /** The current track and its credits when the suggestion has a catalog item. */
  track: TidalSimilarTrackSchema.optional(),
  genres: SimilarGenreNamesSchema.default([]),
  genreSource: SimilarGenreSourceSchema.nullable().default(null),
  genreArtist: z.object({ id, name }).nullable().default(null),
  genreEvidence: z
    .object({ jobId: id, responseId: id })
    .nullable()
    .default(null),
  state: TidalSuggestionStateSchema,
  /** The library album or track, for `library`. */
  library: z
    .object({
      id: z.string(),
      title: name,
      artworkUrl: z.string().url().nullable(),
      spotifyId: z
        .string()
        .regex(/^[A-Za-z0-9]{22}$/)
        .nullable(),
      /** A library track's linked library album. */
      album: TrackListItemSchema.shape.album
        .unwrap()
        .pick({ id: true, title: true })
        .nullable(),
      albumName: name.nullable(),
      trackCount: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
  /** The reference that linked this suggestion to its library item. */
  libraryMatch: z
    .object({
      basis: z.enum([
        'tidal-id',
        'isrc',
        'upc',
        'spotify-id',
        'musicbrainz-core',
        // Last.fm suggestions (SIMILAR-08): a recorded scrobble name, or the
        // normalized artist and title keys.
        'lastfm-scrobble',
        'track-name',
      ]),
      value: z.string().min(1),
    })
    .nullable()
    .default(null),
  hiddenLibraryMatch: z.literal(true).optional(),
  /** The Spotify album or track, for `spotify` (and `library` when known). */
  spotify: SpotifyCodeMatchSchema.nullable(),
})
export type TidalSimilarItem = z.infer<typeof TidalSimilarItemSchema>

/** A step a similar read runs in its request, as its job records it. */
export const SimilarReadStepSchema = z.enum([
  'tidal',
  'lastfm',
  'musicbrainz',
  'sonovault',
])
export type SimilarReadStep = z.infer<typeof SimilarReadStepSchema>

export const TidalSimilarJobSchema = z.object({
  jobId: z.string(),
  status: JobStatusSchema,
  errorMessage: z.string().nullable(),
  createdAt: dateTime,
  finishedAt: dateTime.nullable(),
  /**
   * For a TIDAL or Last.fm read: the steps its record shows it ran or is
   * running, the provider's own first.
   */
  steps: z.array(SimilarReadStepSchema).max(4).optional(),
})
export type TidalSimilarJob = z.infer<typeof TidalSimilarJobSchema>

/**
 * The lookups a similar read queued, by task: the Sonovault and the Spotify
 * job of the item, each the one still queued or running, else the latest.
 */
export const SimilarLookupJobsSchema = z.object({
  sonovault: TidalSimilarJobSchema.nullable(),
  spotify: TidalSimilarJobSchema.nullable(),
})
export type SimilarLookupJobs = z.infer<typeof SimilarLookupJobsSchema>
const noLookupJobs: SimilarLookupJobs = { sonovault: null, spotify: null }

/**
 * Where the TIDAL ID of a read came from: TIDAL's own match or album job, or
 * a verified Sonovault record's TIDAL link (SONO-27). `jobId` is the job that
 * recorded the ID, when known.
 */
export const TidalSimilarSourceSchema = z.object({
  kind: z.enum(['tidal', 'sonovault']),
  tidalId: TidalIdSchema,
  jobId: z.string().nullable(),
})
export type TidalSimilarSource = z.infer<typeof TidalSimilarSourceSchema>

/**
 * Why a track is not matched on TIDAL: its latest track match left
 * `candidateCount` TIDAL tracks for the owner to choose from (`review`), the
 * track has no ISRC to match by (`no-isrc`), or TIDAL has no track with the
 * ISRC the latest match used (`not-found`).
 */
export const TidalSimilarUnmatchedSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('review'),
    candidateCount: z
      .number()
      .int()
      .positive()
      .max(TIDAL_TRACK_CANDIDATE_LIMIT),
  }),
  z.object({ reason: z.literal('no-isrc') }),
  z.object({ reason: z.literal('not-found'), isrc: z.string().max(40) }),
])
export type TidalSimilarUnmatched = z.infer<typeof TidalSimilarUnmatchedSchema>

/**
 * The Similar tab of one library album or track. `matched` is false until a
 * TIDAL album job or track match has linked the item to TIDAL; `matchJob` is
 * the latest of those, and `unmatched` says why a track is not matched when
 * it is known. `job` is the latest TIDAL similar read and `lookupJob` the
 * Spotify or Sonovault lookup, one still queued or running first;
 * `lookupJobs` has each of the two.
 * `readAt` is null until a read has succeeded, and
 * `source` says where the TIDAL ID of that read came from.
 */
export const TidalSimilarSchema = z.object({
  kind: TidalSimilarKindSchema,
  itemId: z.string(),
  itemTitle: z.string().optional(),
  itemVersionGroupId: z.string().nullable().optional(),
  matched: z.boolean(),
  matchJob: TidalSimilarJobSchema.nullable(),
  unmatched: TidalSimilarUnmatchedSchema.nullable(),
  job: TidalSimilarJobSchema.nullable(),
  lookupJob: TidalSimilarJobSchema.nullable(),
  lookupJobs: SimilarLookupJobsSchema.default(noLookupJobs),
  savedReadCreatedAt: dateTime.optional(),
  readAt: dateTime.nullable(),
  source: TidalSimilarSourceSchema.nullable(),
  items: z.array(TidalSimilarItemSchema).max(TIDAL_SIMILAR_TRACK_LIMIT),
})
export type TidalSimilar = z.infer<typeof TidalSimilarSchema>

/** The displayed title of a suggestion, including its version once. */
export function tidalSuggestionTitle({
  title,
  version,
}: Pick<TidalSuggestion, 'title' | 'version'>): string {
  return version && !title.includes(version) ? `${title} (${version})` : title
}

export const TidalSimilarAddParamsSchema = TidalSimilarParamsSchema.extend({
  tidalId: TidalIdSchema,
})

export const TidalSimilarAddResultSchema = z.object({ id: trackId })

/** Where a Similar list comes from (SIMILAR-07). */
export const SimilarProviderSchema = z.enum(['tidal', 'lastfm'])
export type SimilarProvider = z.infer<typeof SimilarProviderSchema>

/** The task that reads one library track's similar tracks from Last.fm. */
export const LASTFM_SIMILAR_TASK = 'lastfm-similar'
/**
 * The task that records which track each row of stored Last.fm Similar
 * lists opens (SIMILAR-27), for one seed track or every stored list. It
 * sends no provider request.
 */
export const LASTFM_SIMILAR_MATCHES_TASK = 'lastfm-similar-matches'
/**
 * A Last.fm read matches this many of its first positions with paid lookups
 * (Sonovault, then Spotify search); later rows are matched only by what is
 * free: the library and the local MusicBrainz database.
 */
export const LASTFM_SIMILAR_MATCH_LIMIT = 100

export const LastfmSimilarParamsSchema = z.object({ id: trackId })

/** A suggestion's identity: the normalized artist/track path of its Last.fm URL. */
export const LastfmSuggestionPathSchema = z.string().min(3).max(1000)

const spotifyTrackIdSchema = z.string().regex(/^[A-Za-z0-9]{22}$/)

/**
 * What the owner's local MusicBrainz database said about a Last.fm suggestion
 * when it was read (SIMILAR-14), and when. `matched` names the recording, how
 * it was found, its length, one ISRC and one Spotify track ID when it has
 * them; `unmatched` found none; `ambiguous` found several it could not choose
 * between; `skipped` ran out of time before its name was tried; `unavailable`
 * could not be asked, for `reason`. Only `unavailable` and `skipped` are
 * looked up again.
 */
export const LastfmMusicBrainzOutcomeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('matched'),
    at: dateTime,
    recordingMbid: MusicBrainzIdSchema,
    method: MusicBrainzLocalRecordingLookupMethodSchema,
    lengthMs: z.number().int().nonnegative().nullable(),
    isrc: z
      .string()
      .regex(/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/)
      .nullable(),
    spotifyTrackId: spotifyTrackIdSchema.nullable(),
  }),
  z.object({
    status: z.enum(['unmatched', 'ambiguous', 'skipped']),
    at: dateTime,
  }),
  z.object({
    status: z.literal('unavailable'),
    at: dateTime,
    reason: MusicBrainzLocalLookupUnavailableReasonSchema,
  }),
])
export type LastfmMusicBrainzOutcome = z.infer<
  typeof LastfmMusicBrainzOutcomeSchema
>

/**
 * One similar track as Last.fm returned it, in Last.fm's order. Its identity
 * is `lastfmPath`, the normalized artist/track path of its Last.fm URL. It
 * has no album, ISRC or Spotify ID; `durationSec` is often another edit's.
 * `musicbrainz` is what the local MusicBrainz lookup of the read said.
 */
export const LastfmSuggestionSchema = TidalSuggestionSchema.pick({
  title: true,
  artists: true,
  durationSec: true,
  url: true,
}).extend({
  provider: z.literal('lastfm'),
  lastfmPath: LastfmSuggestionPathSchema,
  /** Last.fm's MusicBrainz ID: a recording or a release track. */
  mbid: z.uuid().optional(),
  /** Last.fm's similarity, 0 to 1. */
  match: z.number().min(0).max(1),
  /** Scrobbles of the track across Last.fm. */
  playcount: z.number().int().nonnegative().optional(),
  musicbrainz: LastfmMusicBrainzOutcomeSchema.optional(),
})
export type LastfmSuggestion = z.infer<typeof LastfmSuggestionSchema>

/**
 * Where a Last.fm suggestion's Spotify track came from (SIMILAR-17): the
 * owner's choice, Sonovault or a Spotify search by its ISRC, its MusicBrainz
 * recording, or a Spotify search by its name.
 */
export const LastfmSpotifySourceSchema = z.enum([
  'manual',
  'sonovault',
  'spotify',
  'musicbrainz',
])
export type LastfmSpotifySource = z.infer<typeof LastfmSpotifySourceSchema>

/**
 * A Last.fm suggestion with what it maps to now. `library` when it maps to
 * one library track; `spotify` when it plays on Spotify: a track in the app
 * with a Spotify ID (`track`), or a Spotify track found for it (`spotify`,
 * from `spotifySource`); `none` when it was searched for on Spotify and not
 * found; otherwise `unsearched`. `track` is the mapped track, in or outside
 * the library. A library track keeps `library` and carries `spotify` when one
 * was found for it.
 */
export const LastfmSimilarItemSchema = LastfmSuggestionSchema.extend({
  matchReview: SimilarMatchReviewSchema.optional(),
  track: TidalSimilarTrackSchema.optional(),
  state: TidalSuggestionStateSchema,
  library: TidalSimilarItemSchema.shape.library,
  libraryMatch: TidalSimilarItemSchema.shape.libraryMatch,
  spotify: SpotifyCodeMatchSchema.nullable().default(null),
  spotifySource: LastfmSpotifySourceSchema.nullable().default(null),
})
export type LastfmSimilarItem = z.infer<typeof LastfmSimilarItemSchema>

/**
 * The Last.fm source of a track's Similar tab. `job` is the read that stored
 * the list, or the read just made; `response` is its stored Last.fm
 * response, the evidence for the list. `lookupJob` is the Sonovault or
 * Spotify lookup the reads queued: one still queued or running, else the
 * latest; `lookupJobs` has one of each. While a read runs, `job` is that
 * read. `readAt` is null until a read has succeeded; an empty list is a
 * result.
 */
export const LastfmSimilarSchema = z.object({
  provider: z.literal('lastfm'),
  kind: z.literal('track'),
  itemId: z.string(),
  job: TidalSimilarJobSchema.nullable(),
  lookupJob: TidalSimilarJobSchema.nullable().default(null),
  lookupJobs: SimilarLookupJobsSchema.default(noLookupJobs),
  savedReadCreatedAt: dateTime.optional(),
  readAt: dateTime.nullable(),
  response: z.object({ jobId: id, responseId: id }).nullable(),
  items: z.array(LastfmSimilarItemSchema).max(LASTFM_SIMILAR_LIMIT),
})
export type LastfmSimilar = z.infer<typeof LastfmSimilarSchema>

/**
 * Searches Spotify in the request for one stored Last.fm suggestion of the
 * track (`POST /lastfm/similar/tracks/{id}/spotify-search`). `query` defaults
 * to the suggestion's title and first artist.
 */
export const LastfmSimilarSpotifySearchInputSchema = z.strictObject({
  lastfmPath: LastfmSuggestionPathSchema,
  query: SpotifyTrackSearchQuerySchema.optional(),
  market: SpotifyTrackSearchMarketSchema.optional(),
})
export type LastfmSimilarSpotifySearchInput = z.infer<
  typeof LastfmSimilarSpotifySearchInputSchema
>

/** The search's candidates, as the Spotify search dialog reads them, and its ID. */
export const LastfmSimilarSpotifySearchResultSchema =
  SpotifyInteractiveTrackSearchResultSchema.extend({
    lastfmPath: LastfmSuggestionPathSchema,
  })
export type LastfmSimilarSpotifySearchResult = z.infer<
  typeof LastfmSimilarSpotifySearchResultSchema
>

/**
 * Saves the owner's choice of Spotify track for one Last.fm suggestion
 * (`POST /lastfm/similar/tracks/{id}/spotify-match`). The track must be a
 * candidate of that search. Answers the track's Last.fm similar list.
 */
export const LastfmSimilarSpotifyMatchInputSchema = z.strictObject({
  lastfmPath: LastfmSuggestionPathSchema,
  searchId: id,
  spotifyTrackId: spotifyTrackIdSchema,
})
export type LastfmSimilarSpotifyMatchInput = z.infer<
  typeof LastfmSimilarSpotifyMatchInputSchema
>

/** The task that reads the TIDAL lists of a track's first TIDAL results. */
export const TIDAL_SIMILAR_HOPS_TASK = 'tidal-similar-hops'
/** The task that reads the Last.fm lists of a track's strongest Last.fm results. */
export const LASTFM_SIMILAR_HOPS_TASK = 'lastfm-similar-hops'

/**
 * One first-hop track whose own list Two hops reads (SIMILAR-23): a TIDAL
 * result by its TIDAL ID or a Last.fm result by its path (`key`), its
 * position in the seed's list, and, once read, the tracks its list names by
 * their keys in `SimilarHops.tidalItems` or `lastfmItems`, at their
 * positions. Links only: no paid lookup was made for them.
 */
export const SimilarHopBranchSchema = z.object({
  key: z.string().min(1).max(1000),
  title: name,
  artists: z.array(name).max(20),
  position: z.number().int().positive(),
  readAt: dateTime.nullable(),
  rows: z
    .array(
      z.object({
        key: z.string().min(1).max(1000),
        position: z.number().int().positive(),
      }),
    )
    .max(Math.max(TIDAL_HOP_LIMIT, LASTFM_HOP_LIMIT)),
})
export type SimilarHopBranch = z.infer<typeof SimilarHopBranchSchema>

const similarBranchQueryKey = SimilarHopBranchSchema.shape.key.refine(
  (value) => !value.includes('\0'),
)
/** The recommendation's key and where it appeared when traversing a saved list. */
export const SimilarBranchQuerySchema = z
  .strictObject({
    key: similarBranchQueryKey,
    from: similarBranchQueryKey.optional(),
    fromTrack: similarBranchQueryKey.max(200).optional(),
  })
  .refine(
    ({ from, fromTrack }) => fromTrack === undefined || from !== undefined,
    {
      path: ['fromTrack'],
      message: 'A parent branch key is required with a parent track.',
    },
  )
export type SimilarBranchQuery = z.infer<typeof SimilarBranchQuerySchema>

/** One provider's saved recommendations for an Explore seed with no track record. */
export const SimilarBranchResultSchema = z.object({
  readAt: dateTime.nullable(),
  /** The saved track's own list was used instead of a cached provider branch. */
  trackId: id.optional(),
  tidalItems: z.array(TidalSimilarItemSchema).max(TIDAL_HOP_LIMIT),
  lastfmItems: z.array(LastfmSimilarItemSchema).max(LASTFM_HOP_LIMIT),
})
export type SimilarBranchResult = z.infer<typeof SimilarBranchResultSchema>

/** One provider's branches and its latest Two hops read. */
export const SimilarHopsSourceSchema = z.object({
  branches: z.array(SimilarHopBranchSchema).max(SIMILAR_HOP_BRANCHES),
  job: TidalSimilarJobSchema.nullable(),
})
export type SimilarHopsSource = z.infer<typeof SimilarHopsSourceSchema>

/**
 * One Explore row a Match click looks up (SIMILAR-24): a TIDAL suggestion by
 * its TIDAL ID or a Last.fm suggestion by its path, as the seed's own lists
 * or its Two hops lists name it.
 */
export const SimilarLookupRowSchema = z.object({
  provider: SimilarProviderSchema,
  key: z.string().min(1).max(1000),
})
export type SimilarLookupRow = z.infer<typeof SimilarLookupRowSchema>

/**
 * The rows of a Match click (`POST /tidal/similar/tracks/{id}/lookup`, and
 * `.../lookup/plan` for its cost), each once.
 */
export const SimilarLookupInputSchema = z.strictObject({
  rows: z
    .array(SimilarLookupRowSchema)
    .min(1)
    .max(SIMILAR_LOOKUP_ROW_LIMIT)
    .refine(
      (rows) =>
        new Set(rows.map(({ provider, key }) => `${provider}:${key}`)).size ===
        rows.length,
      'Choose each row once.',
    ),
})
export type SimilarLookupInput = z.infer<typeof SimilarLookupInputSchema>

/**
 * What a Match click would spend now (SIMILAR-24), counting only rows that
 * still need each lookup: `sonovault` credits, one per ISRC sent, and Spotify
 * searches, `spotify` for rows with no ISRC (by name) plus, up to
 * `spotifyMax`, one for each ISRC Sonovault does not map. `rows` is how many
 * rows it looks up; `skipped` the rest (they play already, have nothing to
 * look up by, or were looked up recently).
 */
export const SimilarLookupPlanSchema = z.object({
  rows: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  sonovault: z.number().int().nonnegative(),
  spotify: z.number().int().nonnegative(),
  spotifyMax: z.number().int().nonnegative(),
})
export type SimilarLookupPlan = z.infer<typeof SimilarLookupPlanSchema>

/**
 * A Match click's plan and the lookup jobs it queued. `rows` counts the rows
 * whose lookups were queued. `refused` is Spotify's refusal of the click's
 * Spotify job when its Sonovault jobs were queued without it: the rows that
 * job held are not counted and hold no job. Null when nothing was refused.
 */
export const SimilarLookupResultSchema = SimilarLookupPlanSchema.extend({
  jobs: z.array(TidalSimilarJobSchema),
  refused: z.string().nullable(),
})
export type SimilarLookupResult = z.infer<typeof SimilarLookupResultSchema>

const lookupKeys = z.object({
  isrcs: z.array(z.string().min(1).max(40)),
  paths: z.array(LastfmSuggestionPathSchema),
})

/**
 * The seed's lookups as Explore shows them on its rows: `job`, the latest
 * Match click lookup job, one queued or running first; the ISRCs and Last.fm
 * paths any queued or running Sonovault or Spotify lookup of the seed holds,
 * a read's or a click's (`pending`); and those whose newest Match lookup in
 * the last day failed (`failed`), with its error.
 */
export const SimilarLookupStateSchema = z.object({
  job: TidalSimilarJobSchema.nullable(),
  pending: lookupKeys,
  failed: lookupKeys.extend({ error: z.string().nullable() }),
})
export type SimilarLookupState = z.infer<typeof SimilarLookupStateSchema>

/**
 * A track's second hop (`GET /tidal/similar/tracks/{id}/hops`): the stored
 * lists of its first TIDAL and Last.fm results, each track they name once,
 * with what the library and stored lookups say of it, the seed left out.
 * `versionGroups` gives the version group of each library track of these
 * and the seed's own lists, by track ID.
 */
export const SimilarHopsSchema = z.object({
  itemId: z.string(),
  tidal: SimilarHopsSourceSchema,
  lastfm: SimilarHopsSourceSchema,
  tidalItems: z
    .array(TidalSimilarItemSchema)
    .max(SIMILAR_HOP_BRANCHES * TIDAL_HOP_LIMIT),
  lastfmItems: z
    .array(LastfmSimilarItemSchema)
    .max(SIMILAR_HOP_BRANCHES * LASTFM_HOP_LIMIT),
  versionGroups: z.record(z.string(), z.string()),
  lookups: SimilarLookupStateSchema,
})
export type SimilarHops = z.infer<typeof SimilarHopsSchema>

/**
 * The second hop as the server sends it: an item may leave out the keys
 * whose default gives the same value back, and a Last.fm item its
 * `playcount` and `mbid`. `SimilarHopsSchema` parses it.
 */
export const SimilarHopsResponseSchema = SimilarHopsSchema.extend({
  tidalItems: z
    .array(
      TidalSimilarItemSchema.partial({
        genres: true,
        genreSource: true,
        genreArtist: true,
        genreEvidence: true,
        libraryMatch: true,
      }),
    )
    .max(SIMILAR_HOP_BRANCHES * TIDAL_HOP_LIMIT),
  lastfmItems: z
    .array(
      LastfmSimilarItemSchema.partial({
        libraryMatch: true,
        spotify: true,
        spotifySource: true,
      }),
    )
    .max(SIMILAR_HOP_BRANCHES * LASTFM_HOP_LIMIT),
})
export type SimilarHopsResponse = z.infer<typeof SimilarHopsResponseSchema>

/** Two hops reads one provider's branch lists (`POST .../hops/{provider}`). */
export const SimilarHopsParamsSchema = z.object({
  id: z.string().trim().min(1).max(200),
  provider: SimilarProviderSchema,
})

/** Lower case, accents and punctuation removed, spaces collapsed. */
function normalizeSimilarName(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * A track's first artist and title as Explore compares them across lists
 * (SIMILAR-21); null when either is empty.
 */
export function similarNameKey(artist: string | undefined, title: string) {
  const artistKey = normalizeSimilarName(artist ?? '')
  const titleKey = normalizeSimilarName(title)
  return artistKey && titleKey ? `${artistKey}\u0000${titleKey}` : null
}

/** Either source's suggestion as the Similar tab lists it. */
export type SimilarItem = TidalSimilarItem | LastfmSimilarItem

/** A snapshot uses the same recording data but has its own occurrence identity. */
export type PlaylistBrowseItem = Omit<TidalSimilarItem, 'tidalId' | 'url'> & {
  playlistEntryKey: string
  playbackSpotifyTrackId?: string
  artworkUrl: string | null
}
export type BrowsableTrackItem = SimilarItem | PlaylistBrowseItem

export function isLastfmSimilarItem(
  item: BrowsableTrackItem,
): item is LastfmSimilarItem {
  return 'lastfmPath' in item
}

/** The key of a suggestion within its list. */
export function similarItemKey(item: BrowsableTrackItem): string {
  if ('playlistEntryKey' in item) return item.playlistEntryKey
  return isLastfmSimilarItem(item) ? item.lastfmPath : item.tidalId
}
