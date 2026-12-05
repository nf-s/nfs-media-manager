/**
 * What `fetchApiData` asks of the device store (DEVICE-40). Nothing is
 * installed while the setting is off, and `fetchApiData` then runs exactly
 * as it does without a store.
 */
export interface DeviceSeam {
  /**
   * The data of a `GET` the copy answers, as the API envelope's `data`;
   * `undefined` when the API must answer. Rejects only with the signal's
   * reason when it aborts, as `fetch` does.
   */
  read(path: string, signal?: AbortSignal | null): Promise<DeviceAnswer>
  /** A write is starting; reads go to the API until the copy has caught up after `settle`. */
  beginWrite(path: string): () => void
  /** The API answered 401: the session has ended (DEVICE-45). */
  unauthorized(): void
}

export type DeviceAnswer = { data: unknown } | undefined

let installed: DeviceSeam | undefined

export function deviceSeam(): DeviceSeam | undefined {
  return installed
}

export function installDeviceSeam(seam: DeviceSeam | undefined) {
  installed = seam
}

/**
 * Requests that send a body but change no library row. Every other
 * non-`GET` request holds reads on the API until the copy has caught up and
 * stops cached placeholder rows (`library-writes.ts`), so these, which the
 * page sends on its own, must not: the player's state and its release,
 * Sonos commands, AI search, a provider's catalogue search, ratings
 * reports, the scrobble report (it stores plays in Last.fm's outbox,
 * `lastfm_play`), the Spotify player's token (it
 * refreshes the stored token), and the reads sent as `POST` for their body:
 * catalog membership and the Tidal, Spotify and Sonovault track job
 * statuses, which their views poll. An entry ending in `/` covers every path
 * under it, and belongs here only if no request under it changes a row the
 * feed publishes; any other entry is that one path, with or without a query
 * string, since a track's ID can follow a status path (`…/status/accept`).
 */
const nonLibraryWrites = [
  '/api/v1/playback/session',
  '/api/v1/playback/session/release',
  '/api/v1/sonos/',
  '/api/v1/ai/',
  '/api/v1/search/provider',
  '/api/v1/ratings/',
  '/api/v1/lastfm/scrobbles',
  '/api/v1/spotify/playback/token',
  '/api/v1/manual-add/membership',
  '/api/v1/browse-selection/resolve',
  '/api/v1/browse-selection/identities',
  '/api/v1/browse-sources/preview',
  '/api/v1/library-playlists/eligible',
  '/api/v1/tidal/tracks/match/status',
  '/api/v1/spotify/tracks/search/status',
  '/api/v1/sonovault/tracks/lookup/status',
  '/api/v1/sonovault/tracks/candidates/status',
]

export function changesLibraryRows(path: string): boolean {
  const route = path.split('?', 1)[0] ?? path
  return !nonLibraryWrites.some((entry) =>
    entry.endsWith('/') ? route.startsWith(entry) : route === entry,
  )
}
