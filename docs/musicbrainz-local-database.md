# Local MusicBrainz database

A read-only PostgreSQL copy of MusicBrainz, built from the official full export, and a resolver module that answers ID questions from it.

## Status

The copy is built from two archives of the [MusicBrainz full export](https://data.metabrainz.org/pub/musicbrainz/data/fullexport/): `mbdump.tar.bz2` (core data) and `mbdump-derived.tar.bz2` (tags, ratings, annotations and other derived data). It is intended as the single local source for MusicBrainz IDs, external IDs, series and tags. Tags are loaded and indexed, but the resolver does not read them yet.

The resolver module reads only this database. It does not connect to the app database and makes no network requests.

The [MusicBrainz ID pass](musicbrainz-id-pass.md) runs on the machine that holds this database. The [MusicBrainz series pass](musicbrainz-series-pass.md) runs there too and reads the series tables and `series_member` to copy series and their members into the app database. Hosted requests and queued Spotify searches can use the private [lookup service](#hosted-lookups), which answers recording, album credit and ID pass lookups. The [packed catalogue](album-catalogues.md) remains available to the Spotify planner.

## Requirements and setup

You need:

- PostgreSQL 18 or later, built with ICU. The upstream schema creates an ICU collation and the contrib extensions `cube`, `earthdistance` and `unaccent`; this build adds `pg_trgm` for similar-name search.
- `psql`, `bzip2` and `curl` on the `PATH`. Any decompressor that accepts `-dc <file>` and writes to standard output can replace `bzip2` through `--decompress`.
- A dedicated PostgreSQL server or cluster, separate from the app's database. Run the build on the same machine: it checks free space in the server's data directory.

Configure the server as follows:

- Listen on loopback only (`listen_addresses = 'localhost'`).
- Create one role that owns the databases. The build creates and drops databases, connects to the `postgres` database to do so, and creates `earthdistance`, which PostgreSQL does not mark as a trusted extension. In practice the role is a superuser of this dedicated cluster.
- Trust authentication for that role on loopback is acceptable. The database holds only public MusicBrainz data, the server accepts no outside connections and the resolver opens read-only sessions, so a password protects nothing and is not needed.

These settings suit a copy that is bulk loaded and then only read:

- `wal_level = minimal` with `max_wal_senders = 0`. Each table is loaded by `COPY` into a table truncated in the same transaction, and at this WAL level PostgreSQL skips writing that data to the WAL. The rows are loaded frozen (`COPY ... WITH (FREEZE)`), so later reads do not rewrite the pages.
- Data page checksums off (`initdb --no-data-checksums`; PostgreSQL 18 turns them on by default). With checksums on, the first read of every freshly written page writes a full copy of that page to the WAL, so building indexes and derived tables writes about as much WAL as the database is large. The copy is rebuilt from the export, not repaired, so checksums add little here.
- A small `max_wal_size` (about `1GB`) and a short `checkpoint_timeout` (about `5min`), so WAL written during a build is recycled promptly and does not fill the disk.
- `maintenance_work_mem` large enough to sort an index in memory, but no larger than the machine can spare. The build creates four indexes at a time and each may use that much.
- `shared_buffers` sized for the resolver's reads on the machine. Memory the server holds beyond what is free pushes other programs into swap, which is slow and, on macOS, takes disk space.
- The resolver's lookups are random reads. A batch over rows that have not been read since the server started is limited by disk speed and by how much memory the operating system has free for its file cache; the same batch is much faster once those pages are cached.

Start the server with the operating system's service manager (for example a launchd job on macOS or a systemd unit on Linux) so the copy is available after a restart.

Point the app at the database with `MUSICBRAINZ_LOCAL_DATABASE_URL` in the root `.env` or `.env.local` (see [getting started](getting-started.md)). It must be a `postgres://` or `postgresql://` URL. The database name in it is the live copy, and the build derives its other database names from it. For example, with an example port and names:

```sh
MUSICBRAINZ_LOCAL_DATABASE_URL=postgres://musicbrainz@127.0.0.1:5434/musicbrainz
```

During a load, the builder moves ordinary database passwords from the URL into a private temporary [PostgreSQL password file](https://www.postgresql.org/docs/current/libpq-pgpass.html) for `psql`, including when a named service supplies other settings. It removes the file after the load or on a handled failure. Other inline secrets, such as a TLS key passphrase, and unusual credential encodings can still appear in process arguments. On shared machines, supply credentials through an owner-only password file or a protected libpq service and keep the URL free of secrets.

## Build and rebuild

One command builds or rebuilds the copy:

```sh
corepack pnpm --filter @repo/server musicbrainz-local:build --downloads <directory>
```

| Option                    | Default    | Meaning                                                                                             |
| ------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `--downloads <directory>` | required   | Where archives and schema files are kept between runs.                                              |
| `--export <name>`         | `latest`   | An export name such as `20260101-000000`, or `latest` for the one the export's `LATEST` file names. |
| `--from <phase>`          | `download` | First phase to run: `download`, `load`, `indexes`, `derived` or `swap`.                             |
| `--to <phase>`            | `swap`     | Last phase to run: `load`, `indexes`, `derived` or `swap`.                                          |
| `--replace-current`       | off        | Drop the live copy before loading, to free its space.                                               |
| `--exclude-table <table>` | none       | Skip an upstream table when loading. Repeat for several tables.                                     |
| `--reserve-gb <number>`   | `15`       | Free space, in GB, that must remain after the estimated load.                                       |
| `--decompress <command>`  | `bzip2`    | Decompressor, run as `<command> -dc <archive>`.                                                     |
| `--psql <command>`        | `psql`     | `psql` executable used to create tables and run `COPY`.                                             |

Keep the downloads directory outside the repository, on a disk with room for the archives. The command writes each export to `export-<name>/` and the schema files to `schema/<commit>/` inside it.

The live database name must leave room for `_build` and `_previous` within PostgreSQL's identifier limit. On a standard server, the live name can be up to 54 bytes.

### Phases

1. **download.** Fetches the export's `SHA256SUMS`, then downloads both archives with `curl`, resuming partial files and retrying. Each archive must match its published SHA-256 checksum. An archive already present with the right checksum is not downloaded again. The archives are fetched and checked on every run that includes the load phase; a run that starts at `indexes`, `derived` or `swap` does not need them.
2. **load.** Creates `<name>_build` and in it the schemas `musicbrainz` and `media_manager`. The `musicbrainz` tables are created from four pinned files of [`metabrainz/musicbrainz-server`](https://github.com/metabrainz/musicbrainz-server) (`Extensions.sql`, `CreateCollations.sql`, `CreateTypes.sql` and `CreateTables.sql`) at a recorded commit. Each file must match its recorded checksum. The archives are then streamed through the decompressor straight into `COPY`, one table at a time, without unpacking them to disk. The export's `SCHEMA_SEQUENCE` must equal the sequence the pinned files were written for, and both archives must carry the same `TIMESTAMP`. Archive members with no matching table are skipped and recorded. The export name, timestamp, schema sequence and commit, archive checksums, and loaded and skipped tables go into `media_manager.export_info`.
3. **indexes.** Creates this project's own index list (`apps/server/src/services/musicbrainz-local/indexes.ts`) on the tables that exist. The upstream index and constraint files are not applied: the copy is read-only and never edited, so it needs only the indexes the resolver and bulk joins use.
4. **derived.** Builds the `media_manager` tables and views described below, then vacuums and analyses the database.
5. **swap.** Disconnects sessions on the build, previous and live databases, then in one transaction renames the live database to `<name>_previous` and `<name>_build` to `<name>`. `<name>_previous` is dropped as soon as the swap commits. A half-loaded database is never in use under the live name.

### Disk space

Before loading, the command estimates the loaded size from the compressed size of both archives and a fixed expansion factor (`expansion` in `build.ts`). It stops if the free space in the server's data directory is less than that estimate plus `--reserve-gb`. While the build runs, the old copy and the new one both exist.

When the disk cannot hold both, `--replace-current` counts the live copy's size as available and drops the live database before loading. The trade-off is that there is no local MusicBrainz database from that moment until the swap finishes, and no older copy to fall back to if the build fails.

### Resuming after a failure

`<name>_build` stays in place after a failure. Fix the cause, then run the command again with `--from` set to the phase that failed, for example `--from indexes`. Phases after `load` need the unfinished `<name>_build`. `--to` stops after a phase and leaves `<name>_build` unused, for example to inspect it before swapping. Starting again at `load` drops and recreates `<name>_build`.

### A new schema sequence

When MusicBrainz releases a schema change, new exports carry a new `SCHEMA_SEQUENCE` and the load stops with a mismatch. Update the `schemaSource` constant in `apps/server/scripts/musicbrainz-local/export-source.ts` together: the upstream commit that matches the new schema, `schemaSequence`, and the SHA-256 checksum of each schema file at that commit. Then check that the indexes and derived tables still match the upstream tables they read.

## Database contents

### Schema `musicbrainz`

The upstream tables, created from the pinned schema files and filled from the two archives as exported. The upstream files for primary keys, indexes, foreign keys and triggers are not applied. `--exclude-table` is for upstream tables that the resolver and derived tables do not read and that are not worth their space, such as annotation tables. Excluded tables exist but are empty, and are listed in `export_info.skipped_tables`.

### Schema `media_manager`

| Name                | Kind  | Columns and meaning                                                                                                                                                                                                                                                                               |
| ------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export_info`       | table | `export_name`, `export_timestamp`, `schema_sequence`, `schema_commit`, `archives` (name, SHA-256 and size of each archive), `loaded_tables`, `skipped_tables`, `built_at`. Which export the copy holds.                                                                                           |
| `external_id`       | table | `service`, `kind`, `value`, `entity_type`, `entity_id`, `entity_gid`, `link_type`, `link_type_gid`, `ended`, `url_id`, `relationship_id`. One row for each URL relationship whose URL is recognised, with the entity it is attached to.                                                           |
| `entity_url`        | view  | `entity_type`, `entity_id`, `relationship_id`, `url_id`, `url`, `link_type`, `link_type_gid`, `ended`, `service`, `kind`, `value`. Every URL relationship of every entity, recognised or not. `service`, `kind` and `value` are null for an unrecognised URL.                                     |
| `album_external_id` | view  | `release_group_id`, `release_group_gid`, `source_type`, `source_gid`, `service`, `kind`, `value`, `link_type`, `ended`, `url_id`. External IDs of a release group and of each of its releases. `source_type` is `release-group` or `release`, and `source_gid` is the entity that carries the ID. |
| `series_member`     | table | `series_id`, `series_gid`, `member_type`, `member_id`, `member_gid`, `position`, `link_order`, `number`, `relationship_id`, `ended`. Every membership of an artist, event, recording, release, release group, series or work in a series.                                                         |
| `artist_name_key`   | table | `artist_id`, `name_key`, `source`. A name key for each artist name (`name`), alias (`alias`) and credited name that differs from the artist's name (`credit`).                                                                                                                                    |
| `artist_credit_key` | table | `artist_credit_id`, `name_key`. A name key for each whole artist credit, such as `A feat. B`.                                                                                                                                                                                                     |
| `release_group_key` | table | `release_group_id`, `title_key`, `base_title_key`.                                                                                                                                                                                                                                                |
| `release_key`       | table | `release_id`, `title_key`, `base_title_key`.                                                                                                                                                                                                                                                      |
| `recording_key`     | table | `recording_id`, `title_key`.                                                                                                                                                                                                                                                                      |

Entity types are spelled as in MusicBrainz addresses, such as `release-group`, not as table names.

### Series order and numbers

A membership comes from a relationship whose link type is the "part of" series relationship for that member type. `position` numbers the members of a series from 1, ordered by the relationship's `link_order`, then by member name in the MusicBrainz collation, then by relationship ID. `number` is the relationship's number attribute exactly as written in MusicBrainz, such as `12`, `12a` or `Vol. 3`, and may be null. An entity can hold more than one position in the same series.

A series has parents through two series-to-series relationships that run in opposite directions. With `part of`, the child is a `series` member of its parent in `series_member`, with a position and number. With `subseries` (link type `a3af4c16-de83-4d63-b9b8-77e074c9babe`), `entity0` of `l_series_series` is the parent and `entity1` the child; it is not a membership and has no position or number. The resolver reads both (`seriesParentRowsSql`) for a series' direct parents and for the ancestors of a membership, following them up to eight levels. Each parent and ancestor carries `relationship`, `part of` or `subseries`, and its `position` and `number` are null for `subseries`.

`l_series_series` is indexed on `entity0` and on `entity1` (`mm_l_series_series_entity0` and `mm_l_series_series_entity1`) for these reads. The index phase creates them in `<name>_build` only: `--from indexes` needs an unfinished build, so the build command cannot add them to a copy already in use, and a copy built before they were added gains them with its next build. The statements the index phase runs for them are:

```sql
create index if not exists mm_l_series_series_entity0 on musicbrainz.l_series_series (entity0);
create index if not exists mm_l_series_series_entity1 on musicbrainz.l_series_series (entity1);
```

### Release-track MBIDs

A release track has its own MBID, separate from its recording's, and a merged track's MBID is kept in `track_gid_redirect`. An `mbid` input without an entity type is also looked up as a release track's MBID and answered with the track's recording. Three indexes serve this: `track (gid)` finds a track by its MBID, `track_gid_redirect (gid)` finds a merged one, and `track (id)`, which carries `recording`, takes a merged track's row ID to its recording. Without them each such lookup reads every track.

A copy built before they were added gains them with its next build, for the reason given for the two series indexes above. The statements the index phase runs for them are:

```sql
create index if not exists mm_track_gid on musicbrainz.track (gid);
create unique index if not exists mm_track_id on musicbrainz.track (id) include (recording);
create index if not exists mm_track_gid_redirect_gid on musicbrainz.track_gid_redirect (gid);
```

### Name keys

Name keys are computed in TypeScript by the app's own key functions (`artistNameKey`, `plainKey` and `baseTitleKey` in `apps/server/src/lib/lastfm-album-matching.ts`), reading each name through a cursor and writing the keys back in batches. They are never re-implemented in SQL. The resolver computes the keys of its inputs with the same functions, so a name in the library and a name in MusicBrainz compare equal exactly when the app would treat them as the same. A second implementation in SQL would drift from the app's rules for case, accents, punctuation, a leading "The" and edition wording.

## External IDs

An external ID is a (`service`, `kind`, `value`) triple parsed from a MusicBrainz URL by `musicBrainzUrlIdentity` (`apps/server/src/lib/musicbrainz-url-identities.ts`). `value` equals what the app stores for the same thing: a Spotify album is `spotify` / `album` / its 22-character ID, a Discogs master is `discogs` / `master` / its number, a Last.fm album is `lastfm` / `url` / its address.

Where an address contains an ID, the value is that ID, lowercased for some services. Where it contains only a name or path, the value is the normalised address: `https`, without `www.`, on the service's main host, with any trailing slash removed and, for some services, lowercased. Addresses with a port or credentials are not recognised, nor is an address that names no ID but has a query string.

| Group                     | Service                                                                                                                                | Kinds                                                                                            | Value                                                                                                                                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Streaming                 | `spotify`                                                                                                                              | `album`, `artist`, `track`                                                                       | 22-character ID                                                                                                                                                                                                                      |
|                           | `applemusic`                                                                                                                           | `album`, `artist`, `track`, `video`, `label`                                                     | numeric ID; a `?i=` track on an album address is a `track`                                                                                                                                                                           |
|                           | `deezer`                                                                                                                               | `album`, `artist`, `track`                                                                       | numeric ID                                                                                                                                                                                                                           |
|                           | `tidal`                                                                                                                                | `album`, `artist`, `track`, `video`                                                              | numeric ID                                                                                                                                                                                                                           |
|                           | `amazonmusic`                                                                                                                          | `album`, `artist`, `track`                                                                       | ASIN                                                                                                                                                                                                                                 |
|                           | `youtube`                                                                                                                              | `video`, `playlist`, `channel`                                                                   | video or playlist ID; `UC…` channel ID, or the channel address                                                                                                                                                                       |
|                           | `youtubemusic`                                                                                                                         | `album`                                                                                          | `MPREb_…` ID; videos, playlists and channels are recorded as `youtube`                                                                                                                                                               |
|                           | `qobuz`                                                                                                                                | `album`, `artist`, `track`, `label`                                                              | ID (album IDs lowercased)                                                                                                                                                                                                            |
|                           | `soundcloud`                                                                                                                           | `artist`, `playlist`, `track`                                                                    | address, lowercased                                                                                                                                                                                                                  |
|                           | `bandcamp`                                                                                                                             | `album`, `track`, `artist`                                                                       | address; an artist is its subdomain address                                                                                                                                                                                          |
|                           | Others                                                                                                                                 | `album`, `artist`, `track`, `video`, `label`                                                     | `anghami`, `audiomack`, `jamendo`, `kkbox`, `melon`, `mora`, `napster`, `ototoy`, `yandexmusic`: the service's ID, or the address where it has none                                                                                  |
| Stores                    | `amazon`                                                                                                                               | `product`, `artist`                                                                              | ASIN or artist ID                                                                                                                                                                                                                    |
|                           | Others                                                                                                                                 | `release`, `artist`, `label`, `track`                                                            | `beatport`, `bleep`, `boomkat`, `junodownload`, `traxsource`: ID, or address for `boomkat` and Juno artists and labels                                                                                                               |
| Catalogues and databases  | `discogs`                                                                                                                              | `master`, `release`, `artist`, `label`                                                           | numeric ID                                                                                                                                                                                                                           |
|                           | `musicbrainz`                                                                                                                          | `release`, `release-group`                                                                       | MBID                                                                                                                                                                                                                                 |
|                           | `lastfm`                                                                                                                               | `url` (album), `artist`, `track-url`                                                             | address                                                                                                                                                                                                                              |
|                           | `rym`                                                                                                                                  | `rym-url` (album), `artist`, `label`                                                             | address                                                                                                                                                                                                                              |
|                           | `allmusic`                                                                                                                             | `album`, `release`, `artist`, `track`, `work`, `performance`                                     | AllMusic ID (`mw…`, `mr…`, `mn…`, `mt…`, `mc…`, `mq…`)                                                                                                                                                                               |
|                           | `vgmdb`                                                                                                                                | `album`, `artist`, `label`, `product`, `event`                                                   | numeric ID                                                                                                                                                                                                                           |
|                           | `metalarchives`                                                                                                                        | `album`, `artist`, `person`, `label`                                                             | numeric ID                                                                                                                                                                                                                           |
|                           | `secondhandsongs`                                                                                                                      | `artist`, `work`, `performance`, `release`, `label`                                              | numeric ID                                                                                                                                                                                                                           |
|                           | Others                                                                                                                                 | `album`, `artist`, `track`                                                                       | `genius`, `musixmatch`, `whosampled`: address                                                                                                                                                                                        |
| Authorities and reference | `wikidata`, `viaf`, `isni`                                                                                                             | `entity`                                                                                         | `Q…`, VIAF or ISNI ID                                                                                                                                                                                                                |
|                           | `wikipedia`                                                                                                                            | `article`                                                                                        | `<language>:<Title>`                                                                                                                                                                                                                 |
|                           | `imdb`                                                                                                                                 | `person`, `title`, `company`                                                                     | `nm…`, `tt…`, `co…`                                                                                                                                                                                                                  |
|                           | Others                                                                                                                                 | various                                                                                          | `archive` (`item`), `bnf` (`record`), `dnb` (`gnd`, `record`), `imslp` (`work`, `category`), `loc` (`name`), `openlibrary` (`author`, `edition`, `work`), `worldcat` (`record`, `identity`, `entity`): the identifier in the address |
| Events                    | `songkick`, `setlistfm`, `bandsintown`, `residentadvisor`                                                                              | `artist`, `venue`, `event`; also `label`, `promoter`, `track` on `residentadvisor`               | the service's ID                                                                                                                                                                                                                     |
| Social and video          | `instagram`, `twitter`, `facebook`, `tiktok`, `threads`, `bluesky`, `twitch`, `patreon`, `myspace`, `mixcloud`, `vimeo`, `dailymotion` | `account` or `channel`; `post`, `video`, `event`, `mix` or `playlist` where the service has them | post or video ID; an account as its numeric ID where the address has one, otherwise as a normalised address (Bluesky as the lowercased handle)                                                                                       |

`ended` is true when the MusicBrainz relationship carrying the URL has ended, for example a streaming link that no longer works. Such IDs stay in the tables and are returned with the flag set; whether to use them is the caller's choice.

A URL the parser does not recognise is not lost: it appears in the `entity_url` view and in the `links` of every resolver document, with `service`, `kind` and `value` set to null.

## Resolver

The resolver is `apps/server/src/services/musicbrainz-local/resolver.ts`, with SQL builders in `resolver-sql.ts` and the typed contract in `packages/schemas/src/musicbrainz-local.ts`. Every function takes a `MusicBrainzLocalDatabase`, which is any object with a `pg`-style `query` method: a pool, a client or a session. `musicBrainzLocalPool(url, max)` in `database.ts` opens a pool whose sessions are read-only; `musicBrainzLocalLookupPool(url, max)` opens ordinary sessions for the [recording lookup](#recording-lookup), which creates temporary tables.

| Function                                       | Purpose                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveMusicBrainzLocal`                      | Resolves a batch of inputs: exact matches for each, candidates for text inputs without one and, unless `details: false`, the documents the matches reach.           |
| `matchMusicBrainzLocal`                        | Exact matches for a batch of input rows, each with the release groups it leads to.                                                                                  |
| `findMusicBrainzLocalCandidates`               | Similar-name suggestions for text input rows, scored from 0 to 1.                                                                                                   |
| `readMusicBrainzLocalAlbums`                   | Release groups by MBID, each with every release, link and series membership.                                                                                        |
| `readMusicBrainzLocalArtists`                  | Artists by MBID with aliases, credited names, links and series.                                                                                                     |
| `readMusicBrainzLocalRecordings`               | Recordings by MBID with ISRCs, aliases, links, series and the tracks that use them (up to `appearanceLimit`, default 500; `appearanceCount` is the full number).    |
| `readMusicBrainzLocalSeries`                   | Series by MBID with type, ordering, direct parents (`part of` and `subseries`), links and members in order (`memberLimit` and `memberOffset` page the members).     |
| `readMusicBrainzLocalSeriesMemberships`        | The series an entity belongs to, with position, number and the series' ancestors through `part of` and `subseries`.                                                 |
| `readMusicBrainzLocalExport`                   | Which export the database was built from, from `export_info`.                                                                                                       |
| `musicBrainzLocalInputRow`                     | Turns one input into a row of the resolver's input relation: IDs in stored form, names as the app's keys.                                                           |
| `musicBrainzLocalInputTableSql(name)`          | `create temporary table` statement for an input relation.                                                                                                           |
| `musicBrainzLocalMatchSql(input)`              | One statement that matches every row of an input relation. Columns: `key`, `entity_type`, `entity_id`, `mbid`, `method`, `ended`.                                   |
| `musicBrainzLocalReleaseGroupSql(matches)`     | The release groups each match leads to. Columns: `key`, `entity_type`, `entity_id`, `release_group_id`, `release_group_mbid`, `release_id`, `release_mbid`.         |
| `musicBrainzLocalCandidateSql(input, options)` | Trigram suggestions for text rows without an exact match. Columns: `key`, `entity_type`, `mbid`, `name`, `artist_credit`, `method`, `score`.                        |
| `loadMusicBrainzLocalInputRows`                | Loads input rows into an input relation in one statement.                                                                                                           |
| `musicBrainzLocalInputInsertSql`               | Copies the rows of a relation with the input columns into an input relation.                                                                                        |
| `musicBrainzLocalIdCandidateSql`               | IDs of chosen release groups, recordings or artists: own MBID, external IDs, ISRCs; for a group, its releases' IDs, MBIDs and barcodes.                             |
| `musicBrainzLocalReleaseFactsSql(releases)`    | Facts of each release as JSON: MBID, row ID, status, formats, track count, first date, countries, barcode.                                                          |
| `musicBrainzLocalRecordingIdentityTableSql`    | `create temporary table` statement for owners' ISRCs and service track IDs.                                                                                         |
| `musicBrainzLocalSharedRecordingSql`           | How many of each owner's recording identities the tracks of each release of its groups carry.                                                                       |
| `matchMusicBrainzLocalRecordingIdentifiers`    | The recordings a batch of input rows matches, each with its identifiers only, through an analysed temporary table. Needs a session inside a read-write transaction. |
| `readMusicBrainzLocalSpotifyAlbumReleases`     | The releases that link each Spotify album through a release relationship that has not ended, with their tracks in order and every artist credit.                    |
| `musicBrainzLocalSpotifyAlbumReleaseSql()`     | Those releases for the Spotify album IDs in `$1`, each with the release facts and its tracks as JSON.                                                               |
| `musicBrainzLocalArtistCreditRowsSql()`        | The artist credits whose row IDs are in `$1`, each artist with its Spotify artist IDs.                                                                              |
| `musicBrainzLocalRecordingIdentifierSql`       | The statement behind it. Columns: `key`, `mbid`, `method`, `length_ms`, `isrcs`, `spotify_track_ids`, `tidal_track_ids`, `matched`.                                 |

### Inputs

Each input has a `key`, the caller's own label, returned on every answer row. Keys must be unique within a batch.

| `type`        | Fields                        | Notes                                                                                                                                                                             |
| ------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mbid`        | `mbid`, optional `entityType` | Any entity type, or only the one given. Give the type when it is known: an untyped MBID is looked up in every entity table and as a [release track's MBID](#release-track-mbids). |
| `external-id` | `service`, `kind`, `value`    | As in the table above.                                                                                                                                                            |
| `url`         | `url`                         | Parsed into an external ID. An unrecognised URL is matched by its exact address, with method `url`. Neither gets candidates.                                                      |
| `isrc`        | `isrc`                        | Spaces and hyphens removed, uppercased; must then be 12 characters.                                                                                                               |
| `barcode`     | `barcode`                     | Non-digits removed. Leading zeros are ignored on both sides; an empty barcode never matches.                                                                                      |
| `album`       | `artist`, `title`             | Matched against release groups and releases.                                                                                                                                      |
| `recording`   | `artist`, `title`             | Matched against recordings.                                                                                                                                                       |
| `artist`      | `name`                        | Matched against artist names, aliases and credited names, with method `name`.                                                                                                     |

### Match methods

Every method is an exact comparison.

| Method             | Meaning                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mbid`             | The MBID is the entity's current MBID.                                                                                                                                                      |
| `mbid-redirect`    | The MBID was merged into the entity and is followed through MusicBrainz's redirect table.                                                                                                   |
| `track`            | An MBID given without an entity type is a release track's current MBID. The match is the track's recording.                                                                                 |
| `track-redirect`   | An MBID given without an entity type is the MBID of a release track that was merged into another. The match is that track's recording.                                                      |
| `external-id`      | The entity carries a URL relationship with this service, kind and value. `ended` reports whether that relationship has ended.                                                               |
| `url`              | The address is the exact address of a URL relationship on the entity. `ended` reports whether that relationship has ended.                                                                  |
| `isrc`             | The recording carries the ISRC.                                                                                                                                                             |
| `barcode`          | The release has the barcode, ignoring leading zeros.                                                                                                                                        |
| `name`             | Title key equals the input's title key, and the input's whole artist key equals the whole credit's key or the key of a name, alias or credited name of one of the credited artists.         |
| `name-artist-part` | Title key equal, and one collaborator split from the input's artist (at `feat.`, `&`, `,`, `with`, `vs.` and similar) matches one of the credited artists.                                  |
| `release-name`     | An `album` input whose title key equals that of a release whose release group is titled differently, with the artist matched as for `name` or `name-artist-part`. The match is the release. |
| `base-name`        | An `album` input whose base title key (title without edition, disc or format wording) equals a release group's, when the full title keys differ, with the artist matched as above.          |

### Guarantees

- `readMusicBrainzLocalAlbums` returns every release of each release group, and the `links` and `series` of the group and of each of its releases.
- Every link and series membership carries `source`, the entity type and MBID of the entity that supplied it.
- When releases of one group carry different IDs for the same service, all of them are returned. Nothing is collapsed, merged or ranked; choosing between them is the caller's job.
- An ID that lives only on a release matches that release, and its `releaseGroups` contains the release's group with the release's MBID.
- A recording match reaches every release and release group it appears on.
- MBID redirects are followed.
- An MBID given with an entity type matches only that type's own MBIDs. A release track's MBID is matched only when no type is given, so a caller that names `recording` gets no recording for a track's MBID.
- Candidates are suggestions found by trigram similarity of the same keys, with a `score` from 0 to 1 and method `trigram-artist` (similar artist, then a similar title by that artist) or `trigram-title` (similar title, scored with the credit's similarity, used when no similar artist is found). They are produced only for text inputs without an exact match and are never matches. The default limit is 5 per input and the lowest similarity kept is 0.5 (never below 0.3). The index search also uses the server's `pg_trgm.similarity_threshold`.

### Set-based path

For large batches, load the inputs into a temporary table and run the match statement once, instead of passing arrays to `matchMusicBrainzLocal`. Creating a temporary table needs a read-write session: sessions from `musicBrainzLocalPool` are read-only, so use an ordinary client on the same database.

```ts
const rows = inputs.map(musicBrainzLocalInputRow)
await client.query(musicBrainzLocalInputTableSql('resolver_input'))
// Insert each row's key, type, entityType, service, kind, value, artistKey,
// artistPartKeys, titleKey and baseTitleKey into the matching columns.
await client.query('analyze resolver_input')
const albumIds = await client.query(`
  with matched as materialized (${musicBrainzLocalMatchSql('resolver_input')}),
    reached as (${musicBrainzLocalReleaseGroupSql('matched')})
  select reached.key, album.release_group_gid, album.source_type,
    album.source_gid, album.service, album.kind, album.value, album.ended
  from reached
  join media_manager.album_external_id album
    on album.release_group_id = reached.release_group_id
  order by reached.key, album.release_group_id`)
```

`musicBrainzLocalMatchSql` and `musicBrainzLocalReleaseGroupSql` accept a table or CTE name. `apps/server/integration/musicbrainz-local.integration.ts` shows the full path and checks that it returns the same answers as `matchMusicBrainzLocal`. The [ID pass](musicbrainz-id-pass.md) uses this path for a whole window of library items (`resolveMusicBrainzIdPass`).

### Debugging command

`musicbrainz-local:resolve` prints the export and the resolver's answer as JSON. A bare value is read as an MBID, a URL, an ISRC, a barcode (8 to 14 digits) or `service:kind:value`. `--summary` leaves out the documents.

```sh
corepack pnpm --filter @repo/server musicbrainz-local:resolve 00000000-0000-4000-8000-000000000001
corepack pnpm --filter @repo/server musicbrainz-local:resolve spotify:album:1111111111111111111111 --summary
corepack pnpm --filter @repo/server musicbrainz-local:resolve --artist "Example Artist" --title "Example Album"
corepack pnpm --filter @repo/server musicbrainz-local:resolve --series 00000000-0000-4000-8000-000000000002 --members 20
```

`--artist` alone resolves an artist; add `--recording` with `--title` to resolve a recording instead of an album.

## Recording lookup

`lookupMusicBrainzLocalRecordings(inputs, { timeoutMs })` in `apps/server/src/services/musicbrainz-local/lookup.ts` answers, for a small batch of tracks, the recordings each one matches and only their identifiers: MBID, ISRCs, length, and Spotify and TIDAL track IDs. It is for code that needs an answer inside a request, such as mapping a page of suggested tracks. Its types and limits are in `packages/schemas/src/musicbrainz-local.ts`.

It runs the resolver in-process where the server runs on Node and `MUSICBRAINZ_LOCAL_DATABASE_URL` is set. On the hosted app it asks the [lookup service](#hosted-lookups) when one is configured. Anywhere else it answers `unavailable` with reason `not-configured`. It throws only for invalid input; every other failure is an `unavailable` answer. There is no job to queue and nothing to poll.

### Spotify matches and Possible duplicates

Default Spotify match searches and explicit comparisons in **System → Matches (Tracks) → Possible duplicates** use a 1.5-second resolver deadline. The app checks effective recording IDs and accepted MusicBrainz release-track IDs, including redirects. Each supplied ID must resolve through the corresponding entity type to the same canonical recording. A track without a usable ID can contribute artist-and-title candidates. Name evidence, incomplete results and unavailable lookups cannot establish recording identity.

Spotify keeps manual choices, rejections and existing version checks. An edited search uses the supplied text. In Possible duplicates, open the MusicBrainz comparison for a pair. For larger groups, select two tracks first. Comparing tracks saves evidence. Merge and Keep separate remain separate user actions.

The app saves the resolver request and answer under each compared track's MusicBrainz Sources. Hosted lookup responses include the redacted response body when eligible. Queued searches also attach their read to the job. Interactive reads can reuse a complete answer for five minutes while its input and decisions match. A comparison that needs a fresh answer reads both sides together.

### Lookup inputs

At most `MUSICBRAINZ_LOCAL_LOOKUP_BATCH_LIMIT` (200) inputs per call. A larger batch is invalid input. Invalid input in any one entry makes the whole call throw, so check entries against these limits before calling.

| Field             | Meaning                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `key`             | The caller's own label, unique within the batch, 1 to 2,000 characters. It comes back on the answer.                                                         |
| `mbid`            | Optional. A MusicBrainz ID of unknown type: a recording's or a [release track's](#release-track-mbids), current or merged. It must be a valid UUID.          |
| `artist`, `title` | Optional, and given together. Each is 1 to 2,000 characters after trimming, so a blank one is invalid input. Matched as a `recording` input of the resolver. |

An input needs an `mbid`, or an `artist` and `title`, or all three. The name is matched when there is no `mbid`, when the `mbid` finds no recording, and when none of the recordings it finds carries an ISRC or a Spotify track ID. A name whose artist or title has an empty key is not matched.

`timeoutMs` is the deadline of the whole call. It defaults to `MUSICBRAINZ_LOCAL_LOOKUP_TIMEOUT_MS` (4,000) and may be from 500 to 20,000.

### Lookup results

An answered lookup has `status: 'ok'`, the `exportName` of the copy, `elapsedMs`, and one entry of `results` per input, in input order:

| Field        | Meaning                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `key`        | The input's key.                                                                                                                                 |
| `outcome`    | `matched`; `unmatched`, when it was looked for and nothing matched; or `skipped`, when the deadline came before its name was tried.              |
| `recordings` | At most `MUSICBRAINZ_LOCAL_LOOKUP_RECORDING_LIMIT` (20) recordings, in the order below. For a `skipped` key, what its `mbid` found, if anything. |
| `truncated`  | True when more recordings matched than are listed. This happens only with names.                                                                 |

Each recording has `mbid`, `method`, `lengthMs` (null when MusicBrainz has none), `isrcs`, `spotifyTrackIds` and `tidalTrackIds`. The three lists are sorted. The track IDs come from URL relationships that have not ended. No aliases, links, series, release groups or track appearances are read.

`method` is `mbid`, `mbid-redirect`, `track` or `track-redirect` for a recording the `mbid` found, and `name` or `name-artist-part` for one the name found. Recordings the `mbid` found come first. Name matches follow: those with an ISRC or a Spotify track ID first, then the others, each group by MBID. The order is the same on every call. A recording found both ways is listed once, with the `mbid` method. A name that matches several recordings is ambiguous: compare `lengthMs` with the track's own length or treat the match as unsettled.

### Deadline

MBIDs are answered first, in one statement. Names follow in chunks of 25, each with what is left of the deadline. When the deadline comes after the MBIDs are answered, the lookup is still `ok`: every input whose name was not yet tried is `skipped`. A skipped input whose `mbid` found a recording lists it, so the caller can use it and still ask again for the name. Calling again with only the skipped inputs, and a longer `timeoutMs`, is an intended use. The first lookup of names whose rows are not yet in memory is the slow case.

The lookup loads its inputs into an analysed temporary table inside one transaction (`matchMusicBrainzLocalRecordingIdentifiers`), as the set-based path does. Passed inline, a small batch of names is planned badly and can take many seconds. Trigram candidates are never searched.

### Unavailable

When no input was answered, the result is `{ status: 'unavailable', reason, retryAfterMs }`. It is never returned for a miss.

| `reason`         | Meaning                                                                                             | `retryAfterMs` |
| ---------------- | --------------------------------------------------------------------------------------------------- | -------------- |
| `not-configured` | This runtime has no local database.                                                                 | null           |
| `unreachable`    | The database server refused the connection, is starting or stopping, or does not hold the database. | 30,000         |
| `timeout`        | The deadline came before the MBIDs were answered.                                                   | 0              |
| `out-of-date`    | The lookup service speaks another contract version. Not returned by the in-process lookup.          | null           |
| `error`          | The lookup failed for another reason. The server logs the PostgreSQL error code when there is one.  | 30,000         |

`retryAfterMs` is how long to wait before asking again. Null means asking again cannot help until the configuration or the answering side changes.

### Lookup example

With invented IDs and names:

```ts
const answer = await lookupMusicBrainzLocalRecordings([
  { key: 'first', mbid: '00000000-0000-4000-8000-000000000001' },
  { key: 'second', artist: 'Example Artist', title: 'Second Song' },
  { key: 'third', mbid: '00000000-0000-4000-8000-0000000000ff' },
])
```

```json
{
  "status": "ok",
  "exportName": "20260101-000000",
  "elapsedMs": 180,
  "results": [
    {
      "key": "first",
      "outcome": "matched",
      "truncated": false,
      "recordings": [
        {
          "mbid": "00000000-0000-4000-8000-0000000000a1",
          "method": "track",
          "lengthMs": 215000,
          "isrcs": ["ZZAAA2600001"],
          "spotifyTrackIds": ["0000000000000000000001"],
          "tidalTrackIds": []
        }
      ]
    },
    {
      "key": "second",
      "outcome": "matched",
      "truncated": false,
      "recordings": [
        {
          "mbid": "00000000-0000-4000-8000-0000000000b1",
          "method": "name",
          "lengthMs": 198000,
          "isrcs": ["ZZAAA2600002"],
          "spotifyTrackIds": [],
          "tidalTrackIds": []
        },
        {
          "mbid": "00000000-0000-4000-8000-0000000000b2",
          "method": "name",
          "lengthMs": 301000,
          "isrcs": [],
          "spotifyTrackIds": [],
          "tidalTrackIds": []
        }
      ]
    },
    {
      "key": "third",
      "outcome": "unmatched",
      "truncated": false,
      "recordings": []
    }
  ]
}
```

Where the local database is not configured:

```json
{ "status": "unavailable", "reason": "not-configured", "retryAfterMs": null }
```

## Album credit lookup

`lookupMusicBrainzLocalAlbumCredits(albums, { timeoutMs })` in `apps/server/src/services/musicbrainz-local/lookup.ts` answers who MusicBrainz credits on the tracks of Spotify albums. It is for a provider listing that names each track's Spotify album and track but gives artists as names only. Its rules are in `album-credits.ts`, its types and limits in `packages/schemas/src/musicbrainz-local.ts`. It chooses its transport, keeps its deadline and answers `unavailable` as the [recording lookup](#recording-lookup) does, and throws only for invalid input.

### Album credit inputs

Each album is a Spotify album ID, given once, with at least one entry: the tracks the listing shows on that album. A lookup takes at most `MUSICBRAINZ_LOCAL_ALBUM_CREDIT_ENTRY_LIMIT` (200) entries over all its albums.

| Field            | Meaning                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| `key`            | The caller's own label, unique within the lookup, 1 to 2,000 characters. |
| `spotifyTrackId` | Optional. The entry's Spotify track ID.                                  |
| `title`          | The entry's title, 1 to 2,000 characters after trimming.                 |
| `durationMs`     | Optional. The entry's duration, used to check a pairing by title.        |

`timeoutMs` is the deadline of the whole call, with the recording lookup's default and range.

### Choosing the release

Only a Spotify album link on a release counts, and only while its relationship has not ended. A link on a release group names no edition and is not read. In the 28 November 2026 export, 99.4% of linked Spotify albums are linked by one release and none by more than seven.

When several releases link the album, one answers: the first in the order of the [ID pass](musicbrainz-id-pass.md#selection-order)'s `official` and `original` steps. That is an `Official` release, then one with a `Digital Media` format, then the earliest first release date (undated last), then a worldwide release, then the lowest release row ID.

The other linked releases are then compared with it. A track of another release is compared with the chosen release's track at the same medium and track position, and with its track of the same recording wherever that sits. If either credits other artists, the album is a `conflict` and nothing is answered for it. Artists are compared as the credit's MBIDs in order, so `A feat. B` and `A & B` agree. A track with no counterpart on the other release is not compared.

### Pairing an entry with a track

Each entry is paired with one track of the chosen release:

1. **Spotify track ID** (`spotify-track`). The one track whose recording links the entry's `spotifyTrackId` through a relationship that has not ended. When several tracks carry it, the entry is `ambiguous`.
2. **Title** (`title`), when no track carries the ID. The one track whose title has the same key as the entry's (`plainKey`, the app's own function). When both the entry's `durationMs` and the track's length are known they must be within `MUSICBRAINZ_LOCAL_ALBUM_CREDIT_DURATION_TOLERANCE_MS` (5,000), or the entry is `unpaired`. When several tracks have the title, the entry is `ambiguous`.

An entry that fits no track is `unpaired`. Only a `paired` entry carries a track.

### Album credit results

An answered lookup has `status: 'ok'`, `exportName`, `elapsedMs` and one entry of `albums` per album, in request order:

| Field            | Meaning                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `spotifyAlbumId` | The album asked for.                                                                                                            |
| `outcome`        | `matched`; `unmatched`, when no release links the album; or `conflict`, when the linked releases disagree on a track's artists. |
| `linkedReleases` | How many releases link the album.                                                                                               |
| `release`        | The chosen release: `mbid`, `releaseGroupMbid`, `title` and `artistCredit`. Null unless `matched`.                              |
| `entries`        | One per requested entry, in request order: `key`, `outcome` (`paired`, `unpaired` or `ambiguous`), `method` and `track`.        |

A paired `track` has `mbid` (the release track's), `recordingMbid`, `mediumPosition`, `position`, `title`, `lengthMs` (the track's own length, else its recording's, else null) and `artistCredit`. An artist credit has the whole credited `name` and its `artists` in order, each with `mbid`, `name`, `creditedAs`, `joinPhrase` and `spotifyArtistIds`: the Spotify artist IDs of the artist's relationships that have not ended, sorted, usually one or none. The track's credit is the one to use for the entry; on a various-artists release it differs from the release's.

All albums are read in one statement and their artist credits in a second, so a lookup answers every album or none. When the deadline comes first the result is `unavailable` with reason `timeout`. On the 28 November 2026 export, 100 linked albums took about one second with nothing in memory and 100 unknown albums 4 ms.

### Album credit example

With invented IDs and names:

```ts
const answer = await lookupMusicBrainzLocalAlbumCredits([
  {
    spotifyAlbumId: '0000000000000000000011',
    entries: [
      {
        key: 'first',
        spotifyTrackId: '0000000000000000000001',
        title: 'First Song',
      },
      { key: 'second', title: 'Second Song', durationMs: 198000 },
    ],
  },
])
```

```json
{
  "status": "ok",
  "exportName": "20260101-000000",
  "elapsedMs": 40,
  "albums": [
    {
      "spotifyAlbumId": "0000000000000000000011",
      "outcome": "matched",
      "linkedReleases": 1,
      "release": {
        "mbid": "00000000-0000-4000-8000-000000000011",
        "releaseGroupMbid": "00000000-0000-4000-8000-000000000001",
        "title": "Example Album",
        "artistCredit": {
          "name": "Example Artist",
          "artists": [
            {
              "mbid": "00000000-0000-4000-8000-0000000000c1",
              "name": "Example Artist",
              "creditedAs": "Example Artist",
              "joinPhrase": "",
              "spotifyArtistIds": ["0000000000000000000021"]
            }
          ]
        }
      },
      "entries": [
        {
          "key": "first",
          "outcome": "paired",
          "method": "spotify-track",
          "track": {
            "mbid": "00000000-0000-4000-8000-0000000000d1",
            "recordingMbid": "00000000-0000-4000-8000-0000000000a1",
            "mediumPosition": 1,
            "position": 1,
            "title": "First Song",
            "lengthMs": 215000,
            "artistCredit": {
              "name": "Example Artist feat. Second Artist",
              "artists": [
                {
                  "mbid": "00000000-0000-4000-8000-0000000000c1",
                  "name": "Example Artist",
                  "creditedAs": "Example Artist",
                  "joinPhrase": " feat. ",
                  "spotifyArtistIds": ["0000000000000000000021"]
                },
                {
                  "mbid": "00000000-0000-4000-8000-0000000000c2",
                  "name": "Second Artist",
                  "creditedAs": "Second Artist",
                  "joinPhrase": "",
                  "spotifyArtistIds": []
                }
              ]
            }
          }
        },
        {
          "key": "second",
          "outcome": "unpaired",
          "method": null,
          "track": null
        }
      ]
    }
  ]
}
```

### Public playlist pages

Each page of a public Spotify playlist read through Social Fetch or Groundsocial asks this lookup who is credited on its tracks (`lookUpListingAlbumCredits` in `apps/server/src/services/public-spotify-album-credits.ts`). It asks before the page's transaction, so the library's write lock never waits for it, and the page waits at most two seconds in all (`LISTING_ALBUM_CREDIT_TIMEOUT_MS`). It sends the first entry of each Spotify track that has a title, a Spotify album and no unavailable reason, grouped by album; an entry or album the lookup would refuse, such as a malformed ID, is left out. More than 200 entries are asked in several lookups, each album in one, until the two seconds are used. An `unavailable` answer ends the asking. A page without an answer is credited by name alone, as before.

Only a `paired` entry of a `matched` album is used, and only for a track the page creates. Its listed names are aligned with the track's credited artists: by name key (`artistNameKey`) against each artist's `name` and `creditedAs`, in any order, then the one name left with the one artist left. A listed name is never dropped and an artist the listing does not name is never added. Each aligned name credits, in this order:

1. The artist that already holds one of the MusicBrainz artist's Spotify artist IDs or its MBID, by the rules an observation uses (`findNamedArtistIdentities` in `catalog-artist-identities.ts`: current profiles, catalog identities, MusicBrainz Core matches and, for Spotify, the library's own recording credits), following merges. When the IDs lead to two artists, or an observation would merge their holders, MusicBrainz is not used for that name.
2. Else the library artist with the listed name.
3. Else the catalog artist of the MusicBrainz artist's one Spotify artist ID, or of its MBID when it links none or several, created as any observation of that ID creates it.

On one track, a name whose MusicBrainz artist is also another listed name's artist, by MusicBrainz or by name, is credited by name instead, so two names MusicBrainz would put on one artist are both credited by name; this is decided before any artist is created. A name MusicBrainz does not settle is credited by name: the library artist with that name, else the one artist the owner merged artists of that exact name into, else one artist per Spotify album and name. Nothing on this path merges artists, adds one to the library or changes an existing artist. Each credit MusicBrainz chose is recorded as a credit discovery of the artist on the track, with the page's job and response, and details naming the source `musicbrainz-local`, the export, the Spotify album, the release and release track MBIDs, how the entry was paired, the artist MBID, the Spotify artist ID used and whether the artist existed (`existing-artist-identity`) or was created (`new-artist-identity`). It is listed under the artist's **Discoveries** as a Playlist contents row, with **Open track** and the response that listed the track.

## ID pass lookup

`lookupMusicBrainzLocalIdPass(kind, items, { timeoutMs })` in `apps/server/src/services/musicbrainz-local/lookup.ts` answers what the local copy knows of [ID pass](musicbrainz-id-pass.md) items: the pass's resolution of each, not a decision. It lets the hosted app run the pass's rules on items it reads from its own database. Its service side is in `id-pass.ts`, its types and limits in `packages/schemas/src/musicbrainz-local-id-pass.ts`. It chooses its transport, keeps its deadline and answers `unavailable` as the [recording lookup](#recording-lookup) does, and throws only for invalid input.

### ID pass inputs

`kind` is `album`, `track` or `artist`. `items` are 1 to `MUSICBRAINZ_LOCAL_ID_PASS_ITEM_LIMIT` (200) ID pass items of that kind, each `id` once, in the shape the pass reads them from the library (`MusicBrainzIdPassItemSchema`: title, artist, identities and, for albums, track count and track identities). `timeoutMs` is the deadline of the whole call, with the recording lookup's default (4,000) and range. A caller that can wait, such as a background sweep, may give up to 20,000.

### ID pass results

An answered lookup has `status: 'ok'`, `exportName`, `elapsedMs` and:

| Field         | Meaning                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolutions` | One per item, in item order, with the item's `kind` and `id`: its matches and the candidate IDs of every entity they reach, exactly as `resolveMusicBrainzIdPass` answers in-process.                           |
| `recordings`  | `mbid`, `name`, `comment` (the disambiguation) and `length` (ms, or null) of every recording reached by a track whose IDs reach several recordings. The [held-MBID rule](musicbrainz-id-pass.md) compares them. |

The service does not know which tracks hold a rule-source MBID, so it answers the facts for every such track; the pass on the Mac reads them only for the tracks it holds one for. Extra facts change no decision.

The caller decides with `decideMusicBrainzIdPassResolved` in `apps/server/src/services/musicbrainz-id-pass/plan.ts`, given the window's options, the items with their Core Spotify album rows and held MBIDs, and the answer. That is the function the pass on the Mac uses after `resolveMusicBrainzIdPassItems`, so the same items get the same decisions either way, after the answer's trip through JSON.

The resolver runs in one transaction on one session. It drops its temporary tables before it answers; after a failure, the transaction's rollback drops them. Each statement gets what is left of the deadline when it starts. A lookup answers every item or none: on a failure, or when the deadline comes first, the result is `unavailable`.

## Hosted lookups

The hosted app has no local database. It reaches the copy on the Mac through the **MusicBrainz lookup service**: a small HTTP service in `apps/server/src/services/musicbrainz-local/lookup-service.ts` that answers recording lookups, album credit lookups and ID pass lookups and nothing else. It is a different program from the [local worker](job-worker.md#hosted-local-worker-delivery). Callers do not change: `lookupMusicBrainzLocalRecordings`, `lookupMusicBrainzLocalAlbumCredits` and `lookupMusicBrainzLocalIdPass` choose the service on the hosted runtime and answer exactly as they do in-process.

```text
hosted Worker ──(service binding or Access-protected address)──▶ tunnel ──▶ 127.0.0.1:<port> lookup service ──▶ local database
```

### Running the service

```bash
corepack pnpm --filter @repo/server musicbrainz-local:serve --port 4100 --sessions 4
```

- It needs `MUSICBRAINZ_LOCAL_DATABASE_URL` and `MUSICBRAINZ_LOOKUP_TOKEN` (32 characters or more) and refuses to start without them.
- It listens on `127.0.0.1` only and refuses any other address. The tunnel's connector, on the same machine, is the only thing that reaches it.
- `--sessions` (1 to 8, default 4) caps the database sessions it holds, so the rest of the server's connections stay free for the build, the ID pass and the series pass. Lookups beyond the cap wait for a session within their own deadline.
- Its sessions must be able to create temporary tables, so `default_transaction_read_only` must be off for its role. Each lookup sets its own `statement_timeout` from its deadline.
- It logs one line per lookup: which lookup, the number of inputs (entries, for album credits; items, for the ID pass), the outcome and the time taken. Never names, IDs or the token.
- `SIGINT` or `SIGTERM` stops it: it stops accepting requests, then closes its sessions.

### Wire format

Every request carries `Authorization: Bearer <MUSICBRAINZ_LOOKUP_TOKEN>`; the service compares it in constant time and answers 401 without it. Contract version 1 (`MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION`):

| Request                  | Body                                                                      | Answer                                                                          |
| ------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `POST /v1/lookup`        | `{ inputs, timeoutMs }`, the [lookup request](#lookup-inputs)             | `{ contractVersion, result }`, the [lookup result](#lookup-results)             |
| `POST /v1/album-credits` | `{ albums, timeoutMs }`, the [album credit request](#album-credit-inputs) | `{ contractVersion, result }`, the [album credit result](#album-credit-results) |
| `POST /v1/id-pass`       | `{ kind, items, timeoutMs }`, the [ID pass request](#id-pass-inputs)      | `{ contractVersion, result }`, the [ID pass result](#id-pass-results)           |
| `GET /v1/status`         | none                                                                      | `{ contractVersion, exportName, buildCommit }`                                  |

A request body over `MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES` (8 MiB, the largest valid request) is refused with 413; an invalid lookup, including more than 200 inputs, entries or items, with 422. Any other path or method is 404. `exportName` is null when the service cannot read its database; `buildCommit` is the checkout's commit when it started.

`POST /v1/album-credits` and `POST /v1/id-pass` were added without a new contract version, so a service started before them still answers recording lookups. It answers 404 for each until it is restarted from a checkout that has the route.

### Hosted client

`apps/server/src/services/musicbrainz-local/remote.ts` sends lookups to the service and turns every failure into an `unavailable` answer:

- **Deadline.** The call returns within `timeoutMs` (4,000 by default). The service is given what is left less 300 ms for the round trip, and never less than 500 ms, the shortest deadline it accepts. When that leaves the round trip less than its 300 ms, a slow answer is cut off as `timeout` with `retryAfterMs` 0 and no back-off.
- **Probe.** When the service has not answered in the last minute, a `GET /v1/status` with an 800 ms deadline goes first, so a service that is away is answered `unreachable` in under a second. Lookups that start together share one probe.
- **Back-off.** After a failure (no answer, a proxy's 502, 503, 504 or 530, an answer that does not fit the contract, another contract version, or the service reporting its database `unreachable` or `error`) lookups answer `unavailable` with the same reason for 30 seconds without asking, with `retryAfterMs` counting down. The service reporting `timeout` is not a failure.
- **Versions.** An answer with another `contractVersion`, older or newer, is `out-of-date`; nothing else in it is read.
- **A service without album credits or the ID pass.** A 404 for `POST /v1/album-credits` or `POST /v1/id-pass` means the service is older than that lookup. That lookup answers `out-of-date` with `retryAfterMs` null, without a back-off: the other lookups go on reaching the service. It then answers `out-of-date` without asking for five minutes (`MUSICBRAINZ_LOOKUP_MISSING_RECHECK_MS`) and asks again after that.
- **Album credit and ID pass failures.** All lookups share the probe and the back-off for a service that is away (`unreachable`) or speaks another version. A deadline an album credit or ID pass lookup misses, an answer to one that does not fit, or the service reporting its database `error` for one, holds off that lookup alone for 30 seconds: the other lookups go on as if it had not been asked. An ID pass answer fits only with one resolution per item, of the requested kind, with the items' IDs in their order.
- **Per isolate.** On Workers the last answer and the back-off are kept in memory by each isolate, not shared. Each isolate probes once when it starts or has been idle for a minute, and each backs off on its own, so after the Mac returns some requests may still answer `unavailable` for up to 30 seconds, and a busy period can send a few more probes than one.

| Reason        | From the service                                                                                                           | `retryAfterMs` |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `unreachable` | No connection, the probe not answered in time, or a proxy's 502, 503, 504 or 530.                                          | 30,000         |
| `timeout`     | The lookup not answered before the deadline. With a deadline too short to leave the round trip 300 ms: 0, and no back-off. | 30,000         |
| `out-of-date` | Another contract version.                                                                                                  | null           |
| `error`       | A wrong token (401), any other unexpected status, or an answer that does not fit.                                          | 30,000         |

### Configuration on the hosted Worker

With none of this configured, the hosted app behaves as before: every lookup is `not-configured`.

| Setting                                                                          | Kind                         | Meaning                                                                        |
| -------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------ |
| `MUSICBRAINZ_LOOKUP`                                                             | Workers VPC service binding  | The tunnel's HTTP service for the lookup service. Preferred carrier.           |
| `MUSICBRAINZ_LOOKUP_TOKEN`                                                       | Secret                       | The bearer token; the same value as the service's. Without it nothing is sent. |
| `MUSICBRAINZ_LOOKUP_URL`                                                         | Secret or variable, optional | An `https://` address of the service, used only when there is no binding.      |
| `MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID`, `MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET` | Secrets, optional            | The Access service token sent with requests to `MUSICBRAINZ_LOOKUP_URL`.       |

The binding's service ID is not stored in the repository. `scripts/deploy-cloudflare.ts` (used by `build:cloudflare` and `deploy:cloudflare`) adds the binding to an ignored copy of the configuration, `apps/server/wrangler.deploy.jsonc`, when `CLOUDFLARE_MUSICBRAINZ_LOOKUP_SERVICE_ID` is set, as the account comes from `CLOUDFLARE_ACCOUNT_ID`. A [release from GitHub Actions](production-operations.md#cloudflare-workers-releases) does the same when the `production` environment has a secret of that name, and deploys without the binding when it has none. Workers VPC is in beta and has no local simulator; `wrangler dev` with the committed configuration has no binding, so lookups there are `not-configured`.

### Status

`GET /api/v1/musicbrainz-local/status` (signed in) checks now whether lookups are configured and reachable: the carrier (`local` or `service`), the export, the answering side's contract version and build commit, and the reason when it is not reachable. On the hosted app it sends a status probe each time.

## Checking a build

```sh
corepack pnpm --filter @repo/server musicbrainz-local:verify
```

The command samples rows from the database itself, so it needs no outside data, and prints a JSON report:

- `export`: the `export_info` of the live copy, and `databaseBytes`, its size.
- `setBased`: a sample of MBIDs with their entity types, redirected MBIDs, ISRCs, barcodes and external IDs run through the set-based path, with the number of inputs by type, the time to match them, how many matched and how many release-group rows they reached.
- `albumStrings`: a sample of artist and title pairs taken from release groups, resolved as written (`exact`) and with the title altered (`misspelt`), with timings and how many got a match or only candidates.
- `externalIdCoverage`: for release groups, releases, artists and recordings, the number of IDs and of entities carrying them, by service and kind.

Samples differ between runs. The command creates temporary tables, so it opens an ordinary read-write session.

## Licences

The [MusicBrainz database download page](https://musicbrainz.org/doc/MusicBrainz_Database/Download) describes the export. Each archive carries its own `COPYING` file:

- The core data in `mbdump.tar.bz2` is released under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) and can be used for any purpose.
- `mbdump-derived.tar.bz2` is licensed under [Creative Commons Attribution-NonCommercial-ShareAlike 3.0](https://creativecommons.org/licenses/by-nc-sa/3.0/us/). It holds tags, ratings, annotations and the `*_meta` tables, which include a release group's first release date and a release's cover art presence. Data from it must be attributed to MusicBrainz, used only for non-commercial purposes, and adaptations that are shared must use the same licence.
- The schema files are fetched at build time from `metabrainz/musicbrainz-server`, which is licensed under the GNU GPL version 2 or later. They are not copied into this repository.
