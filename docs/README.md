# Documentation

Start with [getting started](getting-started.md) for installation or [application architecture](handoff.md) for the data model. Coding agents should also read [AGENTS.md](../AGENTS.md).

## Using the app

- [API keys and agent access](api-access.md): key management, temporary access and authenticated API documentation.
- [Getting started](getting-started.md): installation, account setup, environment variables, provider API keys and troubleshooting.
- [Importing a library](importing.md): CSV, NFO, Spotify and legacy JSON workflows.
- [Spotify account setup](spotify-album-imports.md) covers callbacks, saved album scans, automatic imports and read-only access.
- [Tracks and Spotify playlists](tracks-and-playlists.md): importing playlists, Liked Songs and stored Last.fm tracks, source filters, album links, playback matching, merging tracks and albums, possible duplicates and undoing a change.
- [Two-way sync of Spotify playlists](requirements/playlist-sync.md): pending additions, the Duplicates setting and how the playlist's sync sends them.
- [Match diagnostics](match-diagnostics.md) for comparing provider identities and correcting matches in each library.
- [How Media Manager matches music](music-identity-flows.md) includes a [per-service ID inventory](music-identity-flows.md#identifiers-by-service), matching priorities and flowcharts for searches, imports, scrapes and manual decisions. See also [film, subscription, mix and playback IDs](provider-ids-outside-music.md).
- [Automatic provider requests](music-provider-request-paths.md) traces direct ID reads, code-filtered searches, text fallback, pagination and replay.
- [Album and film collections](film-collections.md) covers the collection sidebar, ordered memberships and source links.
- [Film and album ratings](requirements/ratings-explorer.md) explains ranking, source weights and how to check an item's score.
- [Tag hierarchy](tag-hierarchy.md): parent tags, filtering by a parent, and editing the tree.
- [Artists, people and channels](artists-and-people.md): creator details, artist merges, artist enrichment jobs and music tag fallback.
- [Spotify playback](spotify-playback.md): optional in-app player, queue, devices and what the browser sends to Spotify.
- [Sonos](sonos.md): connecting a Sonos account, for playing Spotify on Sonos rooms and controlling them.
- [Last.fm scrobble history](lastfm-scrobbles.md): syncing scrobbles, album linking, listening charts, browse fields and tracks' Last.fm listeners and scrobbles.
- [Subscriptions](subscriptions.md): YouTube channels and Spotify podcasts in one library: setup, sync, search, filters and API.
- [Mixes](mixes.md): browse, play and queue archived mixes from Rinse FM, NTS and The Lot Radio.
- [AI search and voice input](ai-search.md): natural-language filters, voice search and Cloudflare configuration.
- [Local provider plugins](local-plugins.md): optional integrations outside this repository.
- [Album provider behavior](album-providers.md) and [film providers](film-keyword-providers.md): supported metadata and lookup limits.

## Maintaining an existing installation

Back up the database and encryption key before migrations or repair commands.

- [Upgrades and backups](getting-started.md#upgrading-and-backing-up)
- [Recovering film Added dates](nfo-creation-dates.md)
- [Tag provenance repair](tag-provenance-backfill.md)
- [Historical job repair](job-history-split.md)
- [Retired Google search data](google-search-retirement.md)
- [Retired Spotify audio features](spotify-audio-feature-removal.md)

## Development

- [Development commands and checks](development.md)
- [Library merge handover](library-merge-handover.md) covers the merge model for tracks, albums and artists, how it is built, releasing it, what is left out and the decisions to confirm.
- [Library query performance and indexes](query-performance.md)
- [UI guidelines](dev-guidelines-ui.md) and [backend guidelines](dev-guidelines-backend.md)
- [Secondary tables](secondary-tables.md): shared sorting, column controls, styling and verification.
- [Design system](design-system/README.md): the tokens, shared components and screens every interface change uses, how to view them, and how new interface is proposed and accepted.
- [Job worker](job-worker.md)
- [Local MusicBrainz database](musicbrainz-local-database.md): building a read-only PostgreSQL copy of the MusicBrainz export, its derived ID tables and the resolver that answers ID questions from it.
- [MusicBrainz ID pass](musicbrainz-id-pass.md): identifying every album, track and artist on the local MusicBrainz database, the selection order for working IDs, what is stored, how Sources and the album header show it, and the `plan`, `apply`, `status` and `revert` commands.
- [MusicBrainz series pass](musicbrainz-series-pass.md): copying every series, series relationship and member from the local MusicBrainz database, the member model and parent view, linking members by MBID, album collections, reverting a run, and the `plan`, `apply`, `status`, `revert` and `verify` commands.
- [MusicBrainz series shadows](musicbrainz-series-shadows.md): creating an album outside the library for each album or edition series member the library lacks, the album it creates, reverting a run, and the `plan`, `apply`, `status` and `revert` commands.
- [Feature requirements](requirements/README.md) and [verification checklist](requirements/verification.md)

Keep installation-specific notes and records out of this repository. Use only synthetic examples and screenshots in public documentation.
