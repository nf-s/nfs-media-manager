/**
 * One page of TIDAL recommendations. A similar-albums read keeps the first
 * page; a similar-tracks read matches this many of its first positions with
 * paid lookups (Sonovault, then Spotify search) when it is read.
 */
export const TIDAL_SIMILAR_LIMIT = 20

/**
 * The pages of a track's similar tracks one read follows. TIDAL lists about
 * 100 similar tracks for a track, 20 to a page.
 */
export const TIDAL_SIMILAR_TRACK_PAGES = 5

/** The most similar tracks a stored TIDAL list holds. */
export const TIDAL_SIMILAR_TRACK_LIMIT =
  TIDAL_SIMILAR_LIMIT * TIDAL_SIMILAR_TRACK_PAGES

/** The most tracks a Last.fm read asks `track.getSimilar` for and stores. */
export const LASTFM_SIMILAR_LIMIT = 250

/** The most rows of any stored Similar tracks list. */
export const SIMILAR_TRACKS_LIMIT = Math.max(
  TIDAL_SIMILAR_TRACK_LIMIT,
  LASTFM_SIMILAR_LIMIT,
)
