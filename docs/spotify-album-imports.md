# Spotify Albums and CSV Imports

## Scope

Spotify is a read-only metadata provider. It fetches a selected album and its tracks, or explicitly discovers the connected user's saved albums. Importing playlists and Liked Songs as tracks is described in [tracks and Spotify playlists](tracks-and-playlists.md). There is no audio-feature collection or saved-library change. The only playlist change is [adding an album to a playlist](tracks-and-playlists.md#adding-an-album-to-a-playlist) when the owner asks. In-app playback is a separate opt-in described in [Spotify playback](spotify-playback.md). All server HTTP requests, including token exchange, refresh and credential tests, pass through the persistent Spotify request gate (one concurrent request, at least 1500 ms between requests). Playback commands are sent by the browser and are outside this gate. Errors stop the operation; there are no hidden retries or cooldown resets.

Metadata jobs use Spotify-owned `album` references already in the legacy library, then the explicit `spotify` CSV alias, UPC, or an unambiguous exact title/full-artist-set lookup. Generic `album` references owned by another provider are not Spotify IDs. New results retain the `album` namespace. Missing response UPCs preserve the existing value, and absent popularity does not reset an existing score to zero. Track pagination is bounded to 500 tracks and must finish consistently before replacing tracks or calculating duration. Client-credentials tokens use the documented HTTP Basic authorization header and are never exposed to the browser. The only token a browser receives is the account access token for connected playback.

## Account Setup

Configure Spotify `clientId`, `clientSecret`, and `redirectUri` in Providers. The client secret is used by metadata jobs; account authorization uses Authorization Code with PKCE and always requests the read-only `user-library-read`, `playlist-read-private` and `playlist-read-collaborative`. An account connected before playlist support keeps working for saved albums and is asked to reconnect only on the playlist import page. The [podcast sync](subscriptions.md#spotify-podcast-sync) needs only `user-library-read`, so every connection can read saved podcasts without reconnecting; it does not request `user-read-playback-position`. Connecting playback adds the [playback scopes](spotify-playback.md#turning-it-on). Allowing playlist changes adds `playlist-modify-private` and `playlist-modify-public`, needed only to add albums to playlists; without them importing and listing keep working, and `GET /api/v1/spotify/status` reports `playlistChanges: false`. `POST /api/v1/spotify/authorize` takes `playback` and `playlistChanges`; either one left out keeps whatever the current connection has. An optional uppercase two-letter `market` applies to metadata requests. The registered redirect URI must exactly match the Providers value and end with `/api/v1/spotify/callback`.

Spotify rejects `localhost` callback URLs. Keep the existing signed-in app/API addresses and use an explicit loopback IP only for the Spotify callback. For example:

- Web app: `http://localhost:3001`
- Browser-facing API/auth base: `http://localhost:4001`
- Registered Spotify callback and Providers `redirectUri`: `http://127.0.0.1:4001/api/v1/spotify/callback`

The web and API/auth origins must be explicitly allowed by the application's existing trusted-origin configuration. There is no need to sign in again on the loopback IP or change the app's addresses. The callback uses the API port, not the web port. Register its exact URL in Spotify's developer dashboard. `SPOTIFY_CLIENT_REDIRECT_URI` is the environment fallback; a saved provider setting takes precedence. The connection setup disclosure shows the callback URL.

Connect is an explicit authenticated POST from a trusted app origin. The public callback only relays validated OAuth parameters to `/api/v1/spotify/complete` on the fixed configured API/auth origin, never to a request-supplied host or return URL. Completion requires the original authenticated session, owner-bound cryptographic state, PKCE, and a ten-minute expiry, then returns to Imports → Spotify, to Imports → Spotify playlists for a playlist connection (including allowing playlist changes), or to the Spotify provider settings for a playback connection; the destination is one of those fixed pages recorded in the state. It exchanges the code using the original registered callback URL, not the relay URL. State is atomically consumed and cannot be replayed. Both endpoints use no-store/no-referrer headers; application and reverse-proxy logs must omit query strings because the redirect carries a short-lived authorization code. Access/refresh tokens and the verifier remain encrypted server-side in a separate per-user namespace. Disconnect deletes local account tokens and pending authorization; it does not revoke the app in Spotify account settings. A disconnect/reconnect during token exchange prevents the old exchange from restoring credentials.

## Saved album jobs

**Imports → Spotify saved albums** queues discovery through `POST /api/v1/spotify/saved-albums/scan`. The default reads 20 albums. An explicitly confirmed full scan reads up to 10,000. Spotify does not guarantee saved-date order, so a bounded scan can miss recent saves. The job reads sequential pages through the Spotify request gate and reports progress in Jobs. A failed or cancelled scan retains each page it already saved.

Each release has a shadow catalog album, or links to its existing album. Its source links to the job evidence. The owner's saved date and stored Spotify release metadata persist separately. `GET /api/v1/spotify/saved-albums` searches, filters and sorts the owner's discoveries before paging and reads current library membership locally. A later scan updates a release by its Spotify ID and keeps earlier discoveries available.

Checking albums and choosing **Add to library** posts their Spotify IDs to `/api/v1/spotify/saved-albums/import`. The import promotes those exact editions using the stored metadata. You can select another batch from the same results. Optional enrichment uses the normal import confirmation and jobs.

Selecting **Sonovault** looks up the album’s eligible tracks in batches of up to 100. Each uncached track lookup uses one credit. The album job uses the stored track results to find and verify the release. If **TIDAL** is also selected, the import waits for Sonovault to finish for that album before starting TIDAL. Both providers keep their requests and responses in Jobs. A failed Sonovault lookup or credit-reserve stop appears in the import warnings, and a selected TIDAL lookup can still run.

`PUT /api/v1/spotify/saved-albums/schedule` accepts the same intervals as playlist sync. The schedule starts off. Enabling it records the activation time. A due job checks all pages and automatically adds editions with a later Spotify saved date, using their stored metadata. Repeated checks remember each imported save. Changing the interval preserves the activation time. Turning the schedule off and on starts a new interval for eligible saves. Provider limits and job cancellation apply to scheduled checks. Retry a failed automatic job from Jobs to resume its schedule.

## File and legacy previews

Existing clients can still use `POST /api/v1/spotify/preview` for a bounded, single-use preview or explicitly request a full read to find the newest additions.

CSV uses `POST /api/v1/album-imports/preview` with `{format, fileName, content}`. Formats are `album-csv` (required `title,artist`) and `upc-csv` (required `title,artist,upc`). Optional columns are `spotify`/`spotifyId`/`spotifyUrl`, `upc`, and `date`/`addedDate`/`dateAdded`. Column names are case-insensitive. Artist is one complete artist name, not a comma-separated list. Dates must be ISO dates/timestamps. Spotify values may be album IDs, album URIs or HTTPS album links. Barcodes remain strings with leading zeroes. UPC-only files without title/artist are not supported. CSV previews are entirely offline, limited to 20 MB and 9,999 rows; malformed rows are reported and skipped.

Both sources produce an hour-long owner-bound preview. The existing staging table is reused with distinct album kinds and a version-independent album envelope; it is not a film preview. `POST /api/v1/album-imports/commit` accepts only `previewId`, selected `rows`, selected `providers`, and `confirmBroadRun`. The preview is claimed once. Identity is rechecked transactionally, recognizes legacy Spotify references and shared barcodes, rejects ambiguity, and uses exact title/artist sets only as a fallback. Identical title/artist entries in one source are conservatively deduplicated. Internal canonical IDs do not use Spotify IDs.

Existing albums are always unchanged: no title/date/identifier overwrite, provider snapshots, or enrichment jobs. A previously-existing album deleted since preview is not recreated without another preview. Newly-created albums alone go through the shared enrichment scheduler with the selected configured providers. Selecting no providers is offline. More than five new-album/provider operations requires explicit confirmation. Import history is scoped to albums, including running/failed runs.

## Verification and API Notes

Automated tests use mocked HTTP, mocked persistence and authenticated route fixtures; no live provider calls, queue workers or production imports run in tests.

Official references verified 2026-10-27:

- [Saved albums](https://developer.spotify.com/documentation/web-api/reference/get-users-saved-albums): read scope and 50-item HTTP pages.
- [PKCE authorization](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow) and [refresh tokens](https://developer.spotify.com/documentation/web-api/tutorials/refreshing-tokens).
- [Redirect URI requirements](https://developer.spotify.com/documentation/web-api/concepts/redirect_uri): HTTPS except explicit loopback IPs; no localhost.
- [February 2026 changes](https://developer.spotify.com/documentation/web-api/references/changes/february-2026): development-mode album popularity/label removals; search is limited to ten results.
- [March 2026 changes](https://developer.spotify.com/documentation/web-api/references/changes/march-2026): album external IDs remain available.
- [July 2026 changes](https://developer.spotify.com/documentation/web-api/references/changes/july-2026): development quota is shared across client IDs on a developer account. This application's persistent gate cannot count traffic made by other applications.

- [Get user's saved shows](https://developer.spotify.com/documentation/web-api/reference/get-users-saved-shows) and [get show episodes](https://developer.spotify.com/documentation/web-api/reference/get-a-shows-episodes), verified 2026-11-13: `GET /me/shows` needs `user-library-read`; both return pages of at most 50 with `offset`, `total` and `next`. Shows carry `total_episodes`; episodes carry `release_date` with `release_date_precision` (`year`, `month` or `day`). Episode order is not documented. `user-read-playback-position` is needed only for `resume_point`, which is not read. The [February 2026 changes](https://developer.spotify.com/documentation/web-api/references/changes/february-2026) removed the batch show and episode reads and the show `publisher`; these three endpoints remain.

- [Add items to playlist](https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist), verified 2026-11-13: `POST /playlists/{id}/items` with a JSON body of track URIs, at most 100 per request, answered with the new `snapshot_id`; it replaced `POST /playlists/{id}/tracks` in February 2026, as `GET /playlists/{id}/items` replaced the track read. [Get playlist](https://developer.spotify.com/documentation/web-api/reference/get-playlist) returns `items` only for playlists the account owns or collaborates on.

The Search page's Spotify toggle ([SEARCH-27](requirements/search.md#searching-spotify)) sends one [search](https://developer.spotify.com/documentation/web-api/reference/search) request per text, `GET /v1/search` with `type=album,track,artist,playlist`, `limit=10` and the configured market, through the shared Spotify request limiter and cooldowns. The saved response answers the same text for four hours.

Legacy `spotify.ts`, `spotify-server.ts`, album/UPC CSV and playlist scripts were read as references only. Their broad recursive discovery, OAuth scopes, automatic existing-album date writes, playlist synchronization and audio-feature behavior are intentionally not reproduced.
