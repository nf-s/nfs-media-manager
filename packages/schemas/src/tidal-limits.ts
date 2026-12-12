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

/**
 * Two hops (SIMILAR-23): how many of the seed's TIDAL results, and of its
 * strongest Last.fm results, have their own list read. Fixed with the depth.
 */
export const SIMILAR_HOP_BRANCHES = 20

/** A TIDAL branch list: the first page of the branch track's similar tracks. */
export const TIDAL_HOP_LIMIT = TIDAL_SIMILAR_LIMIT

/** The most tracks a Last.fm branch read asks `track.getSimilar` for. */
export const LASTFM_HOP_LIMIT = 100

/**
 * A Last.fm second-hop track that matches no other candidate is a candidate
 * only when this many Last.fm branch lists name it.
 */
export const LASTFM_HOP_MIN_LISTS = 3

/** A captured Explore source merges both direct lists and every qualifying second hop. */
export const EXPLORE_TRACKS_LIMIT =
  TIDAL_SIMILAR_TRACK_LIMIT +
  LASTFM_SIMILAR_LIMIT +
  SIMILAR_HOP_BRANCHES * TIDAL_HOP_LIMIT +
  Math.floor((SIMILAR_HOP_BRANCHES * LASTFM_HOP_LIMIT) / LASTFM_HOP_MIN_LISTS)

/**
 * The most Explore rows one Match click looks up (SIMILAR-24): the paid step
 * of one Last.fm read (its first 100 positions), so a click spends at most
 * what a Read can, in Sonovault jobs of 20 as a Read queues them.
 */
export const SIMILAR_LOOKUP_ROW_LIMIT = 100
