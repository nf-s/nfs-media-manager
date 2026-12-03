# Local MusicBrainz database

A read-only PostgreSQL copy of MusicBrainz, built from the official full export, and a resolver module that answers ID questions from it.

## Status

The copy is built from two archives of the [MusicBrainz full export](https://data.metabrainz.org/pub/musicbrainz/data/fullexport/): `mbdump.tar.bz2` (core data) and `mbdump-derived.tar.bz2` (tags, ratings, annotations and other derived data). It is intended as the single local source for MusicBrainz IDs, external IDs, series and tags. Tags are loaded and indexed, but the resolver does not read them yet.

The resolver module reads only this database. It does not connect to the app database and makes no network requests.

The [MusicBrainz ID pass](musicbrainz-id-pass.md) uses the resolver: a command on the machine that holds this database runs its jobs in-process. The [MusicBrainz series pass](musicbrainz-series-pass.md) runs the same way and reads the series tables and `series_member` directly to copy series and their members into the app database. The hosted app and the queued job worker do not read it, and the paired local worker cannot reach it. The packed catalogue described in [album reference catalogues](album-catalogues.md) is unchanged and remains the hosted fallback.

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

The resolver is `apps/server/src/services/musicbrainz-local/resolver.ts`, with SQL builders in `resolver-sql.ts` and the typed contract in `packages/schemas/src/musicbrainz-local.ts`. Every function takes a `MusicBrainzLocalDatabase`, which is any object with a `pg`-style `query` method: a pool, a client or a session. `musicBrainzLocalPool(url, max)` in `database.ts` opens a pool whose sessions are read-only.

| Function                                       | Purpose                                                                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveMusicBrainzLocal`                      | Resolves a batch of inputs: exact matches for each, candidates for text inputs without one and, unless `details: false`, the documents the matches reach.        |
| `matchMusicBrainzLocal`                        | Exact matches for a batch of input rows, each with the release groups it leads to.                                                                               |
| `findMusicBrainzLocalCandidates`               | Similar-name suggestions for text input rows, scored from 0 to 1.                                                                                                |
| `readMusicBrainzLocalAlbums`                   | Release groups by MBID, each with every release, link and series membership.                                                                                     |
| `readMusicBrainzLocalArtists`                  | Artists by MBID with aliases, credited names, links and series.                                                                                                  |
| `readMusicBrainzLocalRecordings`               | Recordings by MBID with ISRCs, aliases, links, series and the tracks that use them (up to `appearanceLimit`, default 500; `appearanceCount` is the full number). |
| `readMusicBrainzLocalSeries`                   | Series by MBID with type, ordering, direct parents (`part of` and `subseries`), links and members in order (`memberLimit` and `memberOffset` page the members).  |
| `readMusicBrainzLocalSeriesMemberships`        | The series an entity belongs to, with position, number and the series' ancestors through `part of` and `subseries`.                                              |
| `readMusicBrainzLocalExport`                   | Which export the database was built from, from `export_info`.                                                                                                    |
| `musicBrainzLocalInputRow`                     | Turns one input into a row of the resolver's input relation: IDs in stored form, names as the app's keys.                                                        |
| `musicBrainzLocalInputTableSql(name)`          | `create temporary table` statement for an input relation.                                                                                                        |
| `musicBrainzLocalMatchSql(input)`              | One statement that matches every row of an input relation. Columns: `key`, `entity_type`, `entity_id`, `mbid`, `method`, `ended`.                                |
| `musicBrainzLocalReleaseGroupSql(matches)`     | The release groups each match leads to. Columns: `key`, `entity_type`, `entity_id`, `release_group_id`, `release_group_mbid`, `release_id`, `release_mbid`.      |
| `musicBrainzLocalCandidateSql(input, options)` | Trigram suggestions for text rows without an exact match. Columns: `key`, `entity_type`, `mbid`, `name`, `artist_credit`, `method`, `score`.                     |
| `loadMusicBrainzLocalInputRows`                | Loads input rows into an input relation in one statement.                                                                                                        |
| `musicBrainzLocalInputInsertSql`               | Copies the rows of a relation with the input columns into an input relation.                                                                                     |
| `musicBrainzLocalIdCandidateSql`               | IDs of chosen release groups, recordings or artists: own MBID, external IDs, ISRCs; for a group, its releases' IDs, MBIDs and barcodes.                          |
| `musicBrainzLocalReleaseFactsSql(releases)`    | Facts of each release as JSON: MBID, row ID, status, formats, track count, first date, countries, barcode.                                                       |
| `musicBrainzLocalRecordingIdentityTableSql`    | `create temporary table` statement for owners' ISRCs and service track IDs.                                                                                      |
| `musicBrainzLocalSharedRecordingSql`           | How many of each owner's recording identities the tracks of each release of its groups carry.                                                                    |

### Inputs

Each input has a `key`, the caller's own label, returned on every answer row. Keys must be unique within a batch.

| `type`        | Fields                        | Notes                                                                                                                        |
| ------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `mbid`        | `mbid`, optional `entityType` | Any entity type, or only the one given. Give the type when it is known: an untyped MBID is looked up in every entity table.  |
| `external-id` | `service`, `kind`, `value`    | As in the table above.                                                                                                       |
| `url`         | `url`                         | Parsed into an external ID. An unrecognised URL is matched by its exact address, with method `url`. Neither gets candidates. |
| `isrc`        | `isrc`                        | Spaces and hyphens removed, uppercased; must then be 12 characters.                                                          |
| `barcode`     | `barcode`                     | Non-digits removed. Leading zeros are ignored on both sides; an empty barcode never matches.                                 |
| `album`       | `artist`, `title`             | Matched against release groups and releases.                                                                                 |
| `recording`   | `artist`, `title`             | Matched against recordings.                                                                                                  |
| `artist`      | `name`                        | Matched against artist names, aliases and credited names, with method `name`.                                                |

### Match methods

Every method is an exact comparison.

| Method             | Meaning                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mbid`             | The MBID is the entity's current MBID.                                                                                                                                                      |
| `mbid-redirect`    | The MBID was merged into the entity and is followed through MusicBrainz's redirect table.                                                                                                   |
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
