import { z } from 'zod'
import {
  BrowseEligibilityQuerySchema,
  CatalogScopeQuerySchema,
} from './catalog'
import { musicDisplayTags } from './music-tags'
import {
  CollectionBrowseFiltersSchema,
  CollectionSummarySchema,
} from './collections'
import { CamelotKeySchema, KeyNotationSchema } from './musical-keys'
import { spotifyIdPattern } from './playback'
import {
  BrowseFilterSchema,
  BrowseKeySchema,
  BrowsePageSliceSchema,
  BrowseRangesParamSchema,
  LibraryPlaylistLibrarySchema,
  LibraryPlaylistTypeSchema,
  LibraryPlaylistViewSchema,
  TagLevelsParamSchema,
  yesOrNo,
  type BrowseValues,
} from './browse'
import {
  CreatorIdSchema,
  DirectionSchema,
  ExternalLinkSchema,
  PaginatedDataSchema,
  PaginationQuerySchema,
  readJsonQuery,
} from './common'
import {
  JobActivityStageSchema,
  JobProgressSchema,
  JobStatusSchema,
  LIBRARY_JOB_PROVIDER,
} from './job'
import { ListeningMonthSchema } from './lastfm'
import {
  ListeningFilterParamSchema,
  ListeningHistogramPeriodParamSchema,
  ListeningPeriodParamSchema,
} from './listening'
import { YoutubeSyncScheduleSchema } from './youtube'

/** `scrape_job.options.task` of the job that imports one Spotify playlist. */
export const SPOTIFY_PLAYLIST_IMPORT_TASK = 'spotify-playlist-import'

/** Local album and listening links for a published Spotify playlist capture. */
export const SPOTIFY_PLAYLIST_RECONCILIATION_TASK =
  'spotify-playlist-reconciliation'

/** `scrape_job.options.task` of the job that reads the account's playlist list. */
export const SPOTIFY_PLAYLIST_LISTING_TASK = 'spotify-playlist-listing'

/** `scrape_job.options.task` of the job that adds one album to one Spotify playlist. */
export const SPOTIFY_PLAYLIST_ADD_ALBUM_TASK = 'spotify-playlist-add-album'

/** Spotify returns at most this many items for one playlist. */
export const SPOTIFY_PLAYLIST_ITEM_LIMIT = 10000

/** Entries per page when the playlist list or a playlist's tracks are read. */
export const SPOTIFY_PLAYLIST_PAGE_SIZE = 50

/** The YouTube and Last.fm schedule options; a playlist's schedule defaults to off. */
export const PlaylistSyncScheduleSchema = YoutubeSyncScheduleSchema
export type PlaylistSyncSchedule = z.infer<typeof PlaylistSyncScheduleSchema>
export const PlaylistSyncSettingsSchema = z
  .object({ schedule: PlaylistSyncScheduleSchema })
  .strict()

/** The latest job of a playlist task, with its stored stage and page progress. */
export const SpotifyPlaylistJobSchema = z.object({
  jobId: z.string(),
  /** Queued imports use the provider to show waits. Public snapshot imports run locally. */
  provider: z.enum(['spotify', LIBRARY_JOB_PROVIDER]).optional(),
  status: JobStatusSchema,
  errorMessage: z.string().nullable(),
  finishedAt: z.string().nullable(),
  progress: JobProgressSchema.nullable().default(null),
  activity: JobActivityStageSchema.nullable().optional(),
})
export type SpotifyPlaylistJob = z.infer<typeof SpotifyPlaylistJobSchema>

/**
 * What adding to a Spotify playlist does with a track its stored copy already
 * holds: leave it out, add it again, or ask each time.
 */
export const PlaylistDuplicatePolicySchema = z.enum(['skip', 'again', 'ask'])
export type PlaylistDuplicatePolicy = z.infer<
  typeof PlaylistDuplicatePolicySchema
>

/** An entry added in the app that the playlist's sync has not sent. */
export const PlaylistEntryPendingStateSchema = z.enum(['pending', 'not-sent'])
export type PlaylistEntryPendingState = z.infer<
  typeof PlaylistEntryPendingStateSchema
>

/** A playlist's scheduled import. */
export const PlaylistSyncSchema = z.object({
  /** Imported Spotify playlists and Liked Songs can be synced; legacy-only playlists cannot. */
  syncable: z.boolean(),
  /** Imported, or importable, through the playlist's selected public source instead of the Spotify account; never scheduled. */
  publicImport: z.boolean().default(false),
  schedule: PlaylistSyncScheduleSchema,
  /** The last completed import, including one that found the playlist unchanged. */
  lastCheckedAt: z.string().datetime().nullable(),
  /** When the schedule will next queue an import; null when off, active, or after a failed or cancelled import. */
  nextScheduledAt: z.string().datetime().nullable(),
  /** The latest import job, whatever its status. */
  job: SpotifyPlaylistJobSchema.nullable(),
  /** The stored playlist's Duplicates setting on detail and settings reads. */
  duplicatePolicy: PlaylistDuplicatePolicySchema.optional(),
  /** Additions waiting for the next sync on detail and settings reads. */
  pendingAdditions: z.number().int().nonnegative().optional(),
})
export type PlaylistSync = z.infer<typeof PlaylistSyncSchema>

/**
 * How a track was linked to a library album, strictest first.
 * `spotify-album`: the album has the track's Spotify album ID.
 * `spotify-track`: the album's track list has the track's Spotify ID.
 * `album-title`: same album title and a credited artist.
 * `artist-title`: a credited artist's album lists a track with the same title.
 * `lastfm`: the scrobbled album names consistently link to this library album.
 * `album-track-list`: the track is on the album's stored track list.
 */
export const TrackAlbumLinkStrategySchema = z.enum([
  'album-track-list',
  'lastfm',
  'spotify-album',
  'spotify-track',
  'album-title',
  'artist-title',
])
export type TrackAlbumLinkStrategy = z.infer<
  typeof TrackAlbumLinkStrategySchema
>

/**
 * The rule that counted a scrobbled name towards a track, strictest first.
 * `exact`: same title and credited artist. `normalized`: ignoring accents,
 * punctuation and a leading "The". `version`: ignoring featured credits,
 * remaster notes and "Original Mix". `album`: the scrobble's linked album is
 * the track's album and the titles match without qualifiers. `manual`: an
 * explicit identity choice overrides automatic attribution for those names.
 * `record`: the name is owned by another version of the track's record.
 */
export const TrackScrobbleLinkStrategySchema = z.enum([
  'manual',
  'exact',
  'normalized',
  'version',
  'album',
  'record',
])
export type TrackScrobbleLinkStrategy = z.infer<
  typeof TrackScrobbleLinkStrategySchema
>

export const TrackPlaylistSchema = z.object({
  id: z.string(),
  name: z.string(),
})

export const TrackSourceSchema = z.enum([
  'album',
  'lastfm',
  'spotify',
  'spotify-liked',
  'spotify-search',
])
export type TrackSource = z.infer<typeof TrackSourceSchema>
export const trackSourceLabels: Record<TrackSource, string> = {
  album: 'Album track list',
  lastfm: 'Last.fm',
  spotify: 'Spotify playlists',
  'spotify-liked': 'Liked Songs',
  'spotify-search': 'Spotify track search',
}

/** Where the current Spotify identity comes from, independent of membership. */
export const TrackSpotifyMatchSchema = z.enum([
  'spotify-import',
  'spotify-search',
  'album-track-list',
  'unmatched',
])
export type TrackSpotifyMatch = z.infer<typeof TrackSpotifyMatchSchema>
export const trackSpotifyMatchLabels: Record<TrackSpotifyMatch, string> = {
  'spotify-import': 'Spotify playlist / Liked Songs',
  'spotify-search': 'Spotify track search',
  'album-track-list': 'Album track list',
  unmatched: 'Unmatched',
}

export function isImportedSpotifyMatch(match: TrackSpotifyMatch) {
  return match === 'spotify-import' || match === 'spotify-search'
}

export const TrackListItemSchema = z.object({
  inLibrary: z.boolean().optional(),
  id: z.string(),
  mediaType: z.literal('track'),
  title: z.string(),
  artworkUrl: z.string().url().nullable(),
  releaseDate: z.string().nullable(),
  artists: z.array(z.string()),
  artistCredits: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .default([]),
  /** The reported album name, whether or not it is in the library. */
  albumName: z.string().nullable(),
  /** The linked album, including a known release outside the library. */
  album: z
    .object({
      id: z.string(),
      title: z.string(),
      inLibrary: z.boolean().optional(),
    })
    .nullable(),
  albumLinkStrategy: TrackAlbumLinkStrategySchema.nullable(),
  /** The track's own tags in Browse: Sonovault's verified ones and the owner's. */
  trackTags: z.array(z.string()).default([]),
  /** Tags of the linked library album. */
  albumTags: z.array(z.string()),
  artistTags: z.array(z.string()).default([]),
  playlists: z.array(TrackPlaylistSchema),
  sources: z.array(TrackSourceSchema).default([]),
  durationSec: z.number().int().nonnegative().nullable(),
  /** Tempo in BPM from a verified provider record. */
  bpm: z.number().positive().nullable().default(null),
  /** Key from a verified provider record, as a Camelot key. */
  musicalKey: CamelotKeySchema.nullable().default(null),
  /** People who scrobbled the track on Last.fm, from a verified Last.fm record. */
  lastfmListeners: z.number().int().nonnegative().nullable().default(null),
  /** The track's scrobbles from all Last.fm users, from a verified Last.fm record. */
  lastfmScrobbles: z.number().int().nonnegative().nullable().default(null),
  dateAdded: z.string().nullable(),
  spotifyTrackId: z.string().nullable(),
  /** A cached recording for playback when this edition has no native Spotify ID. */
  playbackSpotifyTrackId: z.string().regex(spotifyIdPattern).optional(),
  playbackMatch: z
    .object({
      isrc: z.string(),
      source: z.enum(['spotify', 'sonovault']),
      jobId: z.string().optional(),
      responseId: z.string().optional(),
    })
    .optional(),
  /** The recorded Spotify release, including releases outside the library. */
  spotifyAlbumId: z.string().nullable().default(null),
  /** Required evidence for the effective ID; never inferred from listening links. */
  spotifyMatch: TrackSpotifyMatchSchema,
  /** Providers with an ID for the track, Spotify among them when it has one. */
  providers: z.array(z.string()).default([]),
  /** Item destinations for the active Provider filters in Browse. */
  links: z.array(ExternalLinkSchema).optional(),
  spotifyUrl: z.string().url().nullable(),
  isrc: z.string().nullable(),
  scrobbles: z.number().int().nonnegative(),
  /** Scrobbles in the requested sort period; only when one was asked for. */
  listeningScrobbles: z.number().int().nonnegative().optional(),
  lastListenedAt: z.string().nullable(),
  /** Matching release versions represented by this grouped Browse row. */
  recordingGroup: z
    .object({ versionCount: z.number().int().min(2) })
    .optional(),
})
export type TrackListItem = z.infer<typeof TrackListItemSchema>

export const TrackSpotifyAlternateSchema = z.object({
  trackId: z.string(),
  name: z.string(),
  albumName: z.string().nullable(),
  album: TrackListItemSchema.shape.album.optional(),
  artworkUrl: TrackListItemSchema.shape.artworkUrl.optional(),
  identifier: z.string(),
})
export type TrackSpotifyAlternate = z.infer<typeof TrackSpotifyAlternateSchema>

const RecordedScrobbleKeySchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (key) => key === key.trim() && !key.includes('\0'),
    'Invalid recorded name key',
  )

export const TrackScrobbleNameKeySchema = z
  .object({
    artistKey: RecordedScrobbleKeySchema,
    trackKey: RecordedScrobbleKeySchema,
  })
  .strict()
export type TrackScrobbleNameKey = z.infer<typeof TrackScrobbleNameKeySchema>

// Stored name keys can predate the mutation input limits.
const TrackScrobbleNameSchema = z.object({
  artistKey: z.string(),
  trackKey: z.string(),
  artistName: z.string(),
  trackName: z.string(),
  count: z.number().int().positive(),
})

export const TrackScrobbleSourceSchema = TrackScrobbleNameSchema.extend({
  strategy: TrackScrobbleLinkStrategySchema,
})

export const TrackLastfmSourceSchema = TrackScrobbleNameSchema.extend({
  /** Distinct recorded album names; empty when no album name was supplied. */
  albumNames: z.array(z.string()),
  /** Includes an explicit owner choice for this library identity. */
  manuallyMatched: z.boolean(),
  /** The owner chose to keep this recorded name on its own Last.fm track. */
  keptSeparate: z.boolean(),
})

export const TrackScrobbleNamesQuerySchema = PaginationQuerySchema.extend({
  q: z
    .string()
    .trim()
    .max(200)
    .refine((query) => !query.includes('\0'), 'Invalid search')
    .optional(),
  size: PaginationQuerySchema.shape.size.default(25),
})
export type TrackScrobbleNamesQuery = z.infer<
  typeof TrackScrobbleNamesQuerySchema
>
const TrackScrobbledNameSchema = TrackLastfmSourceSchema.extend({
  trackId: z.string(),
})
export type TrackScrobbledName = z.infer<typeof TrackScrobbledNameSchema>
export const TrackScrobbleNamesPageSchema = PaginatedDataSchema(
  TrackScrobbledNameSchema,
)
export type TrackScrobbleNamesPage = z.infer<
  typeof TrackScrobbleNamesPageSchema
>

export const TrackMatchIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((id) => !id.includes('\0'), 'Invalid track ID')

export const TrackMergeInputSchema = z
  .object({ targetId: TrackMatchIdSchema, namesOnly: z.boolean().optional() })
  .strict()
export type TrackMergeInput = z.infer<typeof TrackMergeInputSchema>
export const TrackMergeResultSchema = z.object({
  targetId: z.string().min(1),
  /** The source track was removed after its Last.fm names were moved. */
  sourceRemoved: z.literal(true).optional(),
  /** The recorded library change, when the action moved a name. */
  changeId: z.string().optional(),
})
export type TrackMergeResult = z.infer<typeof TrackMergeResultSchema>

export const TrackScrobbleMatchInputSchema = TrackScrobbleNameKeySchema.extend({
  targetId: TrackMatchIdSchema,
})
export type TrackScrobbleMatchInput = z.infer<
  typeof TrackScrobbleMatchInputSchema
>

export const TrackScrobbleRemoveInputSchema = TrackScrobbleNameKeySchema.extend(
  {
    mode: z.enum(['separate', 'automatic']).default('separate'),
  },
)
export type TrackScrobbleRemoveInput = z.infer<
  typeof TrackScrobbleRemoveInputSchema
>

/** An ISRC recorded for a track and the services that reported it. */
export const TrackIsrcSchema = z.object({
  isrc: z.string(),
  providers: z.array(z.string()),
})
export type TrackIsrc = z.infer<typeof TrackIsrcSchema>

/** Tempo, key, listeners and scrobbles one provider reported for a track. */
export const TrackFactSchema = z.object({
  provider: z.string(),
  bpm: z.number().positive().nullable(),
  keyCamelot: z.string().nullable(),
  keyMusical: z.string().nullable(),
  keyOpen: z.string().nullable(),
  /** Last.fm: people who scrobbled the track. */
  listeners: z.number().int().nonnegative().nullable().default(null),
  /** Last.fm: the track's scrobbles from all its users. */
  playcount: z.number().int().nonnegative().nullable().default(null),
  /** False when the record's title or duration did not agree with the track: it may describe another version. */
  verified: z.boolean(),
  fetchedAt: z.string().datetime(),
})
export type TrackFact = z.infer<typeof TrackFactSchema>

export const TrackTagSchema = z.object({
  id: z.string(),
  name: z.string(),
})
export type TrackTag = z.infer<typeof TrackTagSchema>

/** A track's own tags as track details list them, by state (TTAG-11). */
export const TrackTagGroupsSchema = z.object({
  /** In Browse: verified Sonovault tags and the owner's additions. */
  own: z.array(
    TrackTagSchema.extend({
      /** The owner added it. */
      added: z.boolean(),
      /** Sonovault reported it. */
      sonovault: z.boolean(),
    }),
  ),
  /** From a Sonovault record that may be another version; not in Browse. */
  unverified: z.array(TrackTagSchema),
  /** Removed by the owner; a Sonovault refresh does not bring them back. */
  removed: z.array(TrackTagSchema),
})
export type TrackTagGroups = z.infer<typeof TrackTagGroupsSchema>

export const TrackTagInputSchema = z
  .object({ tagId: z.string().trim().min(1).max(200) })
  .strict()
export type TrackTagInput = z.infer<typeof TrackTagInputSchema>
export const TrackTagChangeSchema = z.object({
  /** The tag the edit applied to, after merges. */
  tagId: z.string(),
  changed: z.boolean(),
})
export const TrackTagResetSchema = z.object({
  changed: z.number().int().nonnegative(),
})

export const TrackDetailSchema = TrackListItemSchema.extend({
  tags: TrackTagGroupsSchema.default({ own: [], unverified: [], removed: [] }),
  /** Playback coverage from a confirmed version when this entry has no usable Spotify ID. */
  spotifyAlternate: TrackSpotifyAlternateSchema.optional(),
  /** Recorded names with strict Last.fm membership, most played first, up to 50. */
  lastfmSources: z.array(TrackLastfmSourceSchema),
  /**
   * Library albums that scrobbles counted towards the track are linked to but
   * that hold neither the track nor a version of it, most scrobbles first, up to 5.
   */
  scrobbledAlbums: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      scrobbles: z.number().int().positive(),
    }),
  ),
  /** Every ISRC recorded for the track, in code order. */
  isrcs: z.array(TrackIsrcSchema),
  /** PL-02: Tracks Browse at the In library scope lists the track. */
  listedInLibrary: z.boolean(),
  /** Tempo and key by provider, verified records first. */
  facts: z.array(TrackFactSchema).default([]),
  listening: z.object({
    total: z.number().int().nonnegative(),
    firstListenedAt: z.string().datetime().nullable(),
    lastListenedAt: z.string().datetime().nullable(),
    /** UTC months with at least one scrobble, oldest first. */
    months: z.array(ListeningMonthSchema),
    /** Scrobbled names counted towards the track, most played first. */
    sources: z.array(TrackScrobbleSourceSchema),
  }),
})
export type TrackDetail = z.infer<typeof TrackDetailSchema>

const TrackFiltersParamSchema = z.preprocess(
  (value) => {
    if (Array.isArray(value)) return value
    if (typeof value !== 'string' || value.length === 0) return []
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  },
  z
    .array(BrowseFilterSchema)
    .max(100)
    .transform((filters) =>
      filters.map((filter) =>
        filter.field === 'spotifyMatch' &&
        filter.value.toLowerCase() === 'spotify import'
          ? { ...filter, value: trackSpotifyMatchLabels['spotify-import'] }
          : filter,
      ),
    ),
)

export const TrackQuerySchema = PaginationQuerySchema.extend({
  ...CatalogScopeQuerySchema.shape,
  ...BrowseEligibilityQuerySchema.shape,
  creatorId: CreatorIdSchema.optional(),
  groupRecordings: z
    .union([
      z.boolean(),
      z.enum(['true', 'false']).transform((value) => value === 'true'),
    ])
    .optional(),
  limitResults: z.coerce.number().int().min(1).max(10000).optional(),
  q: z.string().optional(),
  filters: TrackFiltersParamSchema,
  ranges: BrowseRangesParamSchema,
  /** Where Tags filters and the Tags sort read tags; Auto when left out. */
  tagLevels: TagLevelsParamSchema,
  listening: ListeningFilterParamSchema,
  listeningSort: ListeningPeriodParamSchema,
  sortBy: BrowseKeySchema.default('dateAdded'),
  direction: DirectionSchema.default('desc'),
})
export type TrackQuery = z.infer<typeof TrackQuerySchema>

/** A track browse query and the period its listening histogram counts over. */
export const TrackListeningHistogramQuerySchema = TrackQuerySchema.extend({
  period: ListeningHistogramPeriodParamSchema,
})
export type TrackListeningHistogramQuery = z.infer<
  typeof TrackListeningHistogramQuerySchema
>

export const TRACK_POSITIONS_MAX = 50
/**
 * Zero-based positions in a track query's order, comma-separated. Shuffled
 * playback reads tracks spread over a list this way instead of a page each.
 */
export const TrackPositionsQuerySchema = TrackQuerySchema.extend({
  positions: z
    .string()
    .regex(/^\d{1,7}(,\d{1,7})*$/)
    .transform((value) => [...new Set(value.split(',').map(Number))])
    .pipe(z.array(z.number().int().nonnegative()).max(TRACK_POSITIONS_MAX)),
})
export type TrackPositionsQuery = z.infer<typeof TrackPositionsQuerySchema>

export const TrackPositionsSchema = z.object({
  items: z.array(
    z.object({
      position: z.number().int().nonnegative(),
      item: TrackListItemSchema,
    }),
  ),
})

export const TrackFilterOptionSchema = BrowseFilterSchema.extend({
  label: z.string(),
  count: z.number().int().positive(),
  // Visible tags beneath a tag value; the count covers them too.
  subtags: z.number().int().positive().optional(),
})

export const trackAlbumLinkLabels = {
  linked: 'In library',
  unlinked: 'Not in library',
}

export function getTrackBrowseValues(item: TrackListItem): BrowseValues {
  const genre = musicDisplayTags(
    item.albumTags,
    item.artistTags,
    item.trackTags,
  ).map((tag) => tag.name)
  return {
    title: item.title,
    artist: item.artists,
    album: item.albumName,
    playlist: item.playlists.map((playlist) => playlist.name),
    source: item.sources.map((source) => trackSourceLabels[source]),
    spotifyMatch: trackSpotifyMatchLabels[item.spotifyMatch],
    provider: item.providers,
    genre,
    trackTag: item.trackTags,
    albumTag: item.albumTags,
    artistTag: item.artistTags,
    albumLink: item.album
      ? trackAlbumLinkLabels.linked
      : trackAlbumLinkLabels.unlinked,
    // Has tags at Auto, as the Tags column shows the track's tags.
    hasTags: yesOrNo(genre.length > 0),
    hasTrackTags: item.trackTags.length ? 'Yes' : 'No',
    hasAlbumTags: yesOrNo(item.albumTags.length > 0),
    hasArtistTags: yesOrNo(item.artistTags.length > 0),
    releaseDate: item.releaseDate ? Date.parse(item.releaseDate) : null,
    dateAdded: item.dateAdded ? Date.parse(item.dateAdded) : null,
    durationSec: item.durationSec,
    bpm: item.bpm,
    musicalKey: item.musicalKey,
    scrobbles: item.scrobbles,
    lastfmListeners: item.lastfmListeners,
    lastfmScrobbles: item.lastfmScrobbles,
    listeningScrobbles: item.listeningScrobbles ?? null,
    lastListenedAt: item.lastListenedAt
      ? Date.parse(item.lastListenedAt)
      : null,
  }
}

export const PlaylistSourceSchema = z.enum(['spotify', 'spotify-liked'])
export type PlaylistSource = z.infer<typeof PlaylistSourceSchema>

export const PlaylistPresentationSchema = z.enum(['albums', 'tracks'])
export type PlaylistPresentation = z.infer<typeof PlaylistPresentationSchema>

export const UpdatePlaylistPresentationSchema = z
  .object({ presentation: PlaylistPresentationSchema.nullable() })
  .strict()

export const PlaylistDirectoryTypeSchema = z.enum([
  ...LibraryPlaylistTypeSchema.options,
  'collection',
  'series',
])
export const PlaylistListeningQuerySchema = z.object({
  origin: z.enum(['library', 'collection']).optional(),
})
export const PlaylistDirectoryFilterSchema = BrowseFilterSchema.extend({
  field: z.enum([
    'name',
    'owner',
    'description',
    'type',
    'source',
    'seriesType',
  ]),
  value: z.string().trim().min(1).max(200),
})
  .strict()
  .refine(
    (filter) =>
      filter.field !== 'type' ||
      PlaylistDirectoryTypeSchema.safeParse(filter.value).success,
  )
export type PlaylistDirectoryFilter = z.infer<
  typeof PlaylistDirectoryFilterSchema
>

export const PlaylistSummarySchema = z.object({
  inLibrary: z.boolean().optional(),
  /** Saved public entries are resolved from a snapshot, outside the device membership rows. */
  savedPublic: z.boolean().optional(),
  /** When this playlist was first added to this library, not saved on Spotify. */
  createdAt: z.string().datetime().nullable().default(null),
  id: z.string(),
  name: z.string(),
  /** Null for a playlist that was not imported from Spotify. */
  source: PlaylistSourceSchema.nullable(),
  ownerName: z.string().nullable(),
  description: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  spotifyUrl: z.string().url().nullable(),
  /** When the contents were last read from Spotify and stored. */
  importedAt: z.string().datetime().nullable(),
  trackCount: z.number().int().nonnegative(),
  /** Tracks linked to a library album. */
  linkedTrackCount: z.number().int().nonnegative(),
  /** Library albums in the playlist, directly or through a linked track. */
  albumCount: z.number().int().nonnegative(),
  /** Default view after applying the saved override, if any. */
  presentation: PlaylistPresentationSchema.default('tracks'),
  /** Null follows automatic detection. */
  presentationOverride: PlaylistPresentationSchema.nullable().default(null),
  durationSec: z.number().int().nonnegative(),
  /** An imported Spotify playlist the account owns or collaborates on; albums can be added to it. */
  acceptsAdditions: z.boolean().default(false),
  sync: PlaylistSyncSchema.default({
    syncable: false,
    publicImport: false,
    schedule: 'off',
    lastCheckedAt: null,
    nextScheduledAt: null,
    job: null,
  }),
  /**
   * PL-17, set on every row of a directory read with `library`: an imported
   * playlist, or a playlist or smart playlist made in that library. A
   * library row's source is null (Library) and its imported-playlist counts
   * are 0.
   */
  origin: z.enum(['imported', 'library', 'collection']).optional(),
  collection: CollectionSummarySchema.optional(),
  /** `smart` for a smart playlist; an imported playlist is a `playlist`. */
  type: PlaylistDirectoryTypeSchema.optional(),
  /** A library row's library; null for an imported playlist. */
  library: LibraryPlaylistLibrarySchema.nullable().optional(),
  /** A smart playlist's view; null otherwise. */
  view: LibraryPlaylistViewSchema.nullable().optional(),
  /** When a library row's name, view or entries changed; an imported playlist's `importedAt`. */
  updatedAt: z.string().datetime().nullable().optional(),
  /**
   * The count in the library's noun: a playlist's listed entries, an
   * imported playlist's tracks in Tracks and albums in Albums. A smart
   * playlist's count is included when the directory filters by it.
   */
  itemCount: z.number().int().nonnegative().nullable().optional(),
  /** Zero-based position in the matching directory before folder grouping. */
  directoryPosition: z.number().int().nonnegative().optional(),
})
export type PlaylistSummary = z.infer<typeof PlaylistSummarySchema>

export const PlaylistBrowseSortSchema = z.enum([
  'name',
  'source',
  'owner',
  'tracks',
  'linkedTracks',
  'albums',
  'duration',
  'imported',
  'schedule',
  'checked',
  'added',
  'description',
  'nextSync',
  // PL-17: Playlist or Smart playlist, the item count and the updated date.
  'type',
  'count',
  'updated',
])
export type PlaylistBrowseSort = z.infer<typeof PlaylistBrowseSortSchema>

function columnRange<T extends z.ZodType<number | string>>(bound: T) {
  return z
    .object({ min: bound.optional(), max: bound.optional() })
    .strict()
    .refine(
      ({ min, max }) => min === undefined || max === undefined || min <= max,
      'The minimum must not exceed the maximum',
    )
}

const PlaylistItemCountRangeSchema = columnRange(z.number().int().nonnegative())
const PlaylistDateRangeSchema = columnRange(
  z
    .string()
    .date()
    .refine((date) => !date.startsWith('0000-')),
)

export const PlaylistColumnRangesSchema = z
  .object({
    count: PlaylistItemCountRangeSchema.optional(),
    tracks: PlaylistItemCountRangeSchema.optional(),
    linkedTracks: PlaylistItemCountRangeSchema.optional(),
    albums: PlaylistItemCountRangeSchema.optional(),
    duration: columnRange(z.number().nonnegative()).optional(),
    imported: PlaylistDateRangeSchema.optional(),
    checked: PlaylistDateRangeSchema.optional(),
    updated: PlaylistDateRangeSchema.optional(),
    added: PlaylistDateRangeSchema.optional(),
    nextSync: PlaylistDateRangeSchema.optional(),
  })
  .strict()
export type PlaylistColumnRanges = z.infer<typeof PlaylistColumnRangesSchema>

export const PlaylistSavedViewFilterSchema = z.enum(['present', 'absent'])

function isPlaylistTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

export const PlaylistBrowseQuerySchema = PaginationQuerySchema.extend({
  ...CatalogScopeQuerySchema.shape,
  ...BrowseEligibilityQuerySchema.shape,
  q: z.string().trim().max(200).optional(),
  name: z.string().trim().max(200).optional(),
  owner: z.string().trim().max(200).optional(),
  description: z.string().trim().max(200).optional(),
  savedViewText: z.string().trim().max(200).optional(),
  savedView: PlaylistSavedViewFilterSchema.optional(),
  /** Only the directory, never the playlist picker or a provider import. */
  includeCollections: z.literal('true').optional(),
  parentFolder: z.string().min(1).max(100).optional(),
  playlistFolderLibrary: LibraryPlaylistLibrarySchema.optional(),
  includeSources: z.enum(['true', 'false']).optional(),
  collectionSources: CollectionBrowseFiltersSchema.shape.sources,
  seriesType: CollectionBrowseFiltersSchema.shape.seriesType,
  filters: z.preprocess(
    readJsonQuery,
    z.array(PlaylistDirectoryFilterSchema).max(50).optional(),
  ),
  size: PaginationQuerySchema.shape.size.default(100),
  sortBy: PlaylistBrowseSortSchema.default('name'),
  direction: DirectionSchema.default('asc'),
  sources: z.preprocess(
    readJsonQuery,
    z
      .array(z.enum(['library', ...PlaylistSourceSchema.options]))
      .max(3)
      .optional(),
  ),
  types: z.preprocess(
    readJsonQuery,
    z.array(PlaylistDirectoryTypeSchema).max(4).optional(),
  ),
  schedules: z.preprocess(
    readJsonQuery,
    z.array(PlaylistSyncScheduleSchema).max(6).optional(),
  ),
  columnRanges: z.preprocess(
    readJsonQuery,
    PlaylistColumnRangesSchema.optional(),
  ),
  timeZone: z
    .string()
    .max(100)
    .regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/)
    .refine(isPlaylistTimeZone, 'Unknown time zone')
    .optional(),
  keyNotation: KeyNotationSchema.optional(),
  ids: z.preprocess(
    readJsonQuery,
    z.array(z.string().min(1).max(500)).min(1).max(100).optional(),
  ),
  acceptsAdditions: z.enum(['true', 'false']).optional(),
  /**
   * PL-17: lists that library's playlists and smart playlists too, with the
   * imported playlists in Albums and Tracks and without them otherwise.
   * Rows without a value a sort reads are ordered last.
   */
  library: LibraryPlaylistLibrarySchema.optional(),
})
export type PlaylistBrowseQuery = z.infer<typeof PlaylistBrowseQuerySchema>

export const PlaylistBrowsePageSchema = BrowsePageSliceSchema(
  PlaylistSummarySchema,
)
export type PlaylistBrowsePage = z.infer<typeof PlaylistBrowsePageSchema>

export const PlaylistRemovalSchema = z.object({
  removedTracks: z.number().int().nonnegative(),
})

export const PlaylistEntrySortSchema = z.enum([
  'position',
  'title',
  'artists',
  'album',
  'duration',
  'added',
  'releaseDate',
  'scrobbles',
  'lastListened',
  'source',
  'spotifyMatch',
  'kind',
])
export type PlaylistEntrySort = z.infer<typeof PlaylistEntrySortSchema>

const PlaylistKindsParamSchema = z.preprocess(
  readJsonQuery,
  z
    .array(z.enum(['track', 'album']))
    .max(2)
    .transform((values) => [...new Set(values)])
    .optional(),
)

export const PlaylistDetailQuerySchema = PaginationQuerySchema.extend({
  /** Collapse library album memberships to one entry per album. */
  groupBy: z.literal('album').optional(),
  q: z.string().trim().max(200).optional(),
  kind: z.enum(['track', 'album']).optional(),
  kinds: PlaylistKindsParamSchema,
  sortBy: PlaylistEntrySortSchema.default('position'),
  direction: DirectionSchema.default('asc'),
  size: z.coerce.number().int().positive().max(100).default(100),
})
export type PlaylistDetailQuery = z.infer<typeof PlaylistDetailQuerySchema>

/** A library album represented in a playlist. */
export const PlaylistAlbumSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
  artworkUrl: z.string().nullable(),
  releaseDate: z.string().nullable(),
  spotifyUrl: z.string().nullable(),
})
export type PlaylistAlbum = z.infer<typeof PlaylistAlbumSchema>

/** One playlist entry: tracks in playlist order, then legacy album members. */
export const PlaylistEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('track'),
    position: z.number().int().nonnegative(),
    addedAt: z.string().datetime().nullable(),
    track: TrackListItemSchema,
    /** Set on an entry added in the app that is not on Spotify yet. */
    pendingState: PlaylistEntryPendingStateSchema.optional(),
    pendingAdditionId: z.string().optional(),
    pendingError: z.string().nullable().optional(),
    canRemoveAddition: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('album'),
    position: z.number().int().nonnegative(),
    addedAt: z.string().datetime().nullable(),
    album: PlaylistAlbumSchema,
  }),
])
export type PlaylistEntry = z.infer<typeof PlaylistEntrySchema>

/** Counts after filtering, before paging, for the two groups at the end. */
export const PlaylistEntryPageFields = {
  pendingCount: z.number().int().nonnegative().optional(),
  notSentCount: z.number().int().nonnegative().optional(),
  attemptedNotSent: z.boolean().optional(),
  /** Highest track count across the filtered entries, before pagination. */
  maxScrobbles: z.number().int().nonnegative().optional(),
}

export const PlaylistDetailSchema = PlaylistSummarySchema.extend({
  /** This outside-library playlist opens its ordered public source snapshot. */
  publicSnapshot: z.boolean().optional(),
  items: PaginatedDataSchema(PlaylistEntrySchema).extend(
    PlaylistEntryPageFields,
  ),
})
export type PlaylistDetail = z.infer<typeof PlaylistDetailSchema>

/** What an addition does with items the playlist already holds. */
export const PlaylistDuplicatesSchema = z.enum(['skip', 'again'])
export type PlaylistDuplicates = z.infer<typeof PlaylistDuplicatesSchema>

/** How much of an addition a playlist already holds, before it is added. */
export const PlaylistEntryCheckSchema = z.object({
  /** Items the addition holds. */
  total: z.number().int().nonnegative(),
  /** Of those, items already in the playlist. */
  present: z.number().int().nonnegative(),
  /** The first five present items in addition order. */
  sample: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        creator: z.string().nullable(),
      }),
    )
    .max(5),
})
export type PlaylistEntryCheck = z.infer<typeof PlaylistEntryCheckSchema>
/**
 * The check of an album against a Spotify playlist. `total` is null when the
 * album's track list is not stored, so its length is unknown.
 */
export const PlaylistAlbumCheckSchema = PlaylistEntryCheckSchema.extend({
  total: z.number().int().nonnegative().nullable(),
})
export type PlaylistAlbumCheck = z.infer<typeof PlaylistAlbumCheckSchema>

export const PlaylistAlbumAdditionInputSchema = z
  .object({
    albumId: z.string().min(1).max(200),
    /** Without a choice the playlist’s duplicate setting applies. */
    duplicates: PlaylistDuplicatesSchema.optional(),
  })
  .strict()
export const PlaylistAlbumAdditionsQuerySchema = z.object({
  albumId: z.string().min(1).max(200),
})

/** The latest job adding an album to one playlist. */
export const PlaylistAlbumAdditionSchema = z.object({
  playlistId: z.string(),
  albumId: z.string(),
  job: SpotifyPlaylistJobSchema,
})
export type PlaylistAlbumAddition = z.infer<typeof PlaylistAlbumAdditionSchema>

export const PlaylistAlbumAdditionsSchema = z.object({
  additions: z.array(PlaylistAlbumAdditionSchema),
})

/** Playlists holding tracks of one album, and those tracks. */
export const AlbumPlaylistsSchema = z.object({
  playlists: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** Tracks of this album in the playlist; zero for a direct album membership. */
      trackCount: z.number().int().nonnegative(),
    }),
  ),
  tracks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      spotifyTrackId: z.string().nullable(),
      playlists: z.array(z.string()),
    }),
  ),
})
export type AlbumPlaylists = z.infer<typeof AlbumPlaylistsSchema>

export const SpotifyPlaylistImportJobSchema = SpotifyPlaylistJobSchema

export const SpotifyPlaylistStoredMetadataSchema = PlaylistSummarySchema.pick({
  id: true,
  createdAt: true,
  linkedTrackCount: true,
  albumCount: true,
  durationSec: true,
  description: true,
}).extend({ sync: PlaylistSyncSchema.omit({ job: true }) })
export type SpotifyPlaylistStoredMetadata = z.infer<
  typeof SpotifyPlaylistStoredMetadataSchema
>

export const SpotifyPlaylistStoredSchema = z.object({
  playlistId: z.string(),
  importedAt: z.string().datetime().nullable(),
  trackCount: z.number().int().nonnegative(),
  summary: SpotifyPlaylistStoredMetadataSchema.optional(),
})

export const SpotifyPlaylistSchema = z.object({
  catalogId: z.string().optional(),
  spotifyId: z.string(),
  name: z.string(),
  ownerName: z.string().nullable(),
  /** This account can import the playlist through Spotify or a public reader. */
  importable: z.boolean(),
  /** Public followed playlists use their selected third-party reader. */
  requiresPublicSource: z.boolean().optional(),
  /** Why the playlist cannot be imported. */
  notImportableReason: z.string().nullable().default(null),
  trackTotal: z.number().int().nonnegative(),
  artworkUrl: z.string().url().nullable(),
  spotifyUrl: z.string().url().nullable().default(null),
  /** The stored import, when the playlist has been imported. */
  stored: SpotifyPlaylistStoredSchema.nullable(),
  /** False when the listing reports a newer version than the stored import. */
  current: z.boolean(),
  /** The latest import job. */
  job: SpotifyPlaylistImportJobSchema.nullable(),
})
export type SpotifyPlaylist = z.infer<typeof SpotifyPlaylistSchema>

/** The stored playlist list; read without contacting Spotify. */
export const SpotifyPlaylistListSchema = z.object({
  playlists: z.array(SpotifyPlaylistSchema),
  total: z.number().int().nonnegative(),
  /** When the listing job last completed; null before the first listing. */
  listedAt: z.string().datetime().nullable().default(null),
  /** The latest listing job, with its progress while it runs. */
  job: SpotifyPlaylistJobSchema.nullable().default(null),
})
export type SpotifyPlaylistList = z.infer<typeof SpotifyPlaylistListSchema>

/** Stored import state; read without contacting Spotify. */
export const SpotifyPlaylistImportsSchema = z.object({
  likedSongs: z.object({
    stored: SpotifyPlaylistStoredSchema.nullable(),
    job: SpotifyPlaylistImportJobSchema.nullable(),
  }),
  /** The latest import job of each playlist, by Spotify playlist ID. */
  jobs: z.record(z.string(), SpotifyPlaylistImportJobSchema),
})

export const SpotifyPlaylistImportDestinationSchema = z.strictObject({
  library: z.enum(['albums', 'tracks']),
  folderId: z.string().trim().min(1).max(100),
})
export type SpotifyPlaylistImportDestination = z.infer<
  typeof SpotifyPlaylistImportDestinationSchema
>

export const SpotifyPlaylistImportInputSchema = z
  .object({
    batchId: z.string().uuid().optional(),
    destination: SpotifyPlaylistImportDestinationSchema.optional(),
    playlists: z
      .array(
        z
          .object({
            spotifyId: z.string().regex(/^[A-Za-z0-9]{22}$/),
            name: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    likedSongs: z.boolean().default(false),
    confirmBroadRun: z.boolean().default(false),
  })
  .strict()
  .refine((input) => input.playlists.length > 0 || input.likedSongs, {
    message: 'Choose a playlist to import',
    path: ['playlists'],
  })
  .refine(
    (input) =>
      input.playlists.length + Number(input.likedSongs) <= 5 ||
      input.confirmBroadRun,
    {
      message: 'Confirm importing more than five playlists',
      path: ['confirmBroadRun'],
    },
  )
export type SpotifyPlaylistImportInput = z.infer<
  typeof SpotifyPlaylistImportInputSchema
>
