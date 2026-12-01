# MusicBrainz album catalogue builder

Run the offline projection with `uv`. The build reads public Parquet and writes only the chosen cache and output directories. It does not require Media Manager settings or a database. The cache and output may live on a scratch volume outside the checkout.

```sh
PYTHONDONTWRITEBYTECODE=1 uv run apps/server/scripts/album-catalogue/build_musicbrainz.py \
  --cache /path/to/musicbrainz-source \
  --output /path/to/album-catalogues
```

The default source pins the 28 November 2026 MusicBrainz core snapshot at its public Parquet mirror commit. Use `--source-revision` with a full mirror commit for a newer snapshot. The builder verifies downloaded and cached inputs against the pinned mirror's SHA-256 values and reads the MusicBrainz dump date from its dataset card. For a projection change using the same source, increment `--revision-tag` to create a new immutable revision. [Official snapshot](https://data.metabrainz.org/pub/musicbrainz/data/fullexport/20261128-002205/), [pinned Parquet mirror](https://huggingface.co/datasets/tompipe/musicbrainz/tree/b14e528dae8c46c081d663b27a90319611432d84)

Pass one or more `--group <public release-group MBID>` arguments to test a smaller projection. The source files are shared with the full build. A sample includes the selected groups and their editions, with `complete: false` in its revision manifest. Publication requires a complete build.

The pinned full build reads 2.57 GB of source Parquet and produces 6.53 GB of shards, including 1.67 GB of hash indexes. Packing makes a second copy of the shard bytes. The build partitions candidate aggregation and allows up to 8 GB of temporary DuckDB spill. Standard R2 can store one 6.53 GB revision within the 10 GB-month account allowance when that capacity is available. Retained revisions and other account use also count toward the allowance. [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

The projection keeps release-group identity and credits, credited artists' country where present, the first recorded release date, release types, disambiguation, group URL relationships and typed release-group series memberships. It derives release dates from the core release events. It also keeps edition identity and credits, its group, barcode, track count and exact typed Spotify or TIDAL album URLs. It indexes merged group and edition MBIDs, normalized title and artist, barcode and the typed service IDs. Candidate results are capped at 20 groups and 20 editions and explicitly mark overflow. Dates, credits and relationships reflect the source snapshot. Genres, user tags, images, ratings, track contents and streaming availability are outside this projection. [MusicBrainz core tables and licensing](https://musicbrainz.org/doc/MusicBrainz_Database/Download)

Each key hashes to a three-character shard prefix using SHA-256 over UTF-8. The `.idx` file has LF-terminated lines of lowercase SHA-256, offset and length with tabs between fields. The paired `.gz` file holds one independent gzipped JSON member at each range. The builder verifies shard pairs and refuses to overwrite an existing output revision. The packer combines shard pairs into immutable files, and publishes the complete revision pointer at the end of a refresh.

| Key                                      | JSON result                                                                                                                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `group:<mbid>`                           | Canonical release-group projection, including when the supplied group was merged                                                                                                                          |
| `edition:<mbid>`                         | Canonical edition projection and its group MBID                                                                                                                                                           |
| `barcode:<digits>`                       | Candidate groups and editions for the 14-digit left-zero-padded barcode                                                                                                                                   |
| `title:<title>\t<artist>`                | Candidate groups for a title and credited or canonical artist name. The separator is a tab. Both names use NFKC, lowercase, and one space for each run of characters outside Unicode letters and numbers. |
| `spotify:<album-id>`, `tidal:<album-id>` | Candidate groups and editions with a matching unended, audio album relationship. Spotify album IDs are case-sensitive.                                                                                    |

## Recording and artist index

Use the same public source cache and the directory that holds the packed album index.

```sh
PYTHONDONTWRITEBYTECODE=1 uv run apps/server/scripts/album-catalogue/build_musicbrainz_entities.py \
  --cache /path/to/musicbrainz-source \
  --output /path/to/packed-musicbrainz
```

The builder adds `core-entities/packs/<sha256>` and `core-entities/current.json` below the output directory. It writes and validates the shards in temporary storage, converts them into packs one group at a time, and replaces the local pointer after the packs are ready. Previous packs stay available to readers pinned to an earlier pointer. The album manifest and album packs stay at the root. Building from cached inputs needs no provider credentials or library database. The source revision, date and licence are recorded in the manifest.

For a repeatable public sample, use `--sample-every 128` with a separate output directory. This keeps artists and audio recordings whose source row ID is a multiple of 128, along with those rows' aliases and redirects. Candidate lists in a sample can omit valid matches elsewhere in the snapshot. The builder marks the sample incomplete and prevents it from replacing a complete local pointer.

| Key                                        | JSON result                                                                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recording:<mbid>`                         | Canonical audio recording with its title, aliases, ordered credited artist names, duration in milliseconds, typed service IDs and valid ISRCs. A merged MBID returns its canonical recording. |
| `artist:<mbid>`                            | Canonical artist with its name, aliases and typed service IDs. A merged MBID returns its canonical artist.                                                                                    |
| `spotify-track:<id>`, `tidal-track:<id>`   | Audio recording candidates from typed MusicBrainz recording relationships.                                                                                                                    |
| `spotify-artist:<id>`, `tidal-artist:<id>` | Artist candidates from typed MusicBrainz artist relationships.                                                                                                                                |
| `isrc:<code>`                              | Audio recording candidates for the uppercase ISRC with separators removed.                                                                                                                    |
| `recording-title:<title>\t<artist>`        | Audio recording candidates by normalized title or recording alias and the first credited artist name.                                                                                         |
| `artist-name:<name>`                       | Artist candidates by normalized canonical name or alias.                                                                                                                                      |

Candidate results contain up to 20 distinct canonical IDs, sorted by ID. The `truncated` flag marks keys with more candidates. The first credited artist is part of the lookup key. The record preserves the ordered credit for checking the other names. Name keys use Unicode NFKC, lowercase and a space between runs of letters and numbers. Matches use whole normalized keys.

The source relationship type, destination host and native URL path must agree. Spotify IDs retain case. TIDAL IDs retain their string form. Ended relationships, links with an end-date component, video links and video recordings are excluded. A recording can appear on many releases. These keys identify recordings or artists independently of album editions and track positions. [Recording relationships](https://musicbrainz.org/relationships/recording-url) · [Artist relationships](https://musicbrainz.org/relationships/artist-url) · [Video attribute](https://musicbrainz.org/relationship-attribute/112054d5-e706-4dd8-99ea-09aabee36cd6)

On a local Mac, the 28 November 2026 snapshot sample built in 60 seconds with 3.7 GiB of verified source Parquet cached. The output was 169 MB across 256 packs, with 23,951 artists, 318,534 audio recordings, 40,707 redirects and 422,244 candidate keys.

The complete build from the same cached source took 23 minutes 32 seconds. Its 20.54 GB of packed data cover 3,054,886 artists, 40,779,443 audio recordings, 5,227,142 redirects and 45,618,530 candidate keys. Allow space for the packed output, candidate partitions and up to 6 GB of query spill. Packing consumes the temporary shards as it goes.

For a hosted refresh, pass the complete packed entity directory itself to the catalogue publisher. The publisher checks the lane, shard set, byte ranges and all 256 pack checksums before sending data. It writes the immutable packs under `core-entities/packs/` before activating the entity manifest at `core-entities/current.json`.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 apps/server/scripts/pack-album-catalogue.py \
  --lane core-entities --publish /path/to/packed-musicbrainz/core-entities
```

Run the synthetic projection and pack checks from the repository root.

```sh
PYTHONDONTWRITEBYTECODE=1 uv run --with duckdb==1.5.1 --with numpy==2.4.4 \
  --with pyarrow==25.0.1 python -m unittest discover -s apps/server/scripts/album-catalogue -v
```

## Album detail packs

Use the separate detail lane to read the source rows for release groups and individual editions without adding tracklists or relationship detail to identity matching. The builder verifies each public Parquet file against the pinned mirror. It keeps only relevant rows in the projection workspace and deletes temporary source files as they are processed. It can also reuse one or more verified input caches.

```sh
PYTHONDONTWRITEBYTECODE=1 uv run apps/server/scripts/album-catalogue/build_musicbrainz_album_details.py \
  --cache /path/to/musicbrainz-source \
  --output /path/to/packed-musicbrainz \
  --groups-file /path/to/group-mbids.txt
```

The optional group file contains one release-group MusicBrainz ID per line. A selection includes the matched canonical groups and all their editions, including when an input group ID was merged. Omit the file to build the full snapshot, which needs enough space for the unfiltered projection and output. Pass `--workspace /path/to/detail-workspace` to retain the filtered projection for retrying the same source revision and selection. Each build reads from local Parquet and has no dependency on Media Manager settings or provider services.

The lane uses the same hash and gzip pack format as the album identity catalogue. The builder writes immutable `album-details/packs/<sha256>` and `album-details/manifests/<revision>.json` files, then activates the verified revision in `album-details/current.json`. The manifest records the source date, commit and coverage. A selection has `complete: false` and records the requested and matched group counts. Missing keys in a selection can resolve in the album identity catalogue.

| Key                                         | Result                                                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `group:<mbid>`                              | Canonical group ID, title, artist, edition count and detail section page counts                                                               |
| `edition:<mbid>`                            | Canonical edition ID, group ID, title, artist and detail section page counts                                                                  |
| `group:<canonical-mbid>:<section>:<page>`   | Group identity, editions, types, credits, aliases, annotations, relationships, metadata, tags or redirects                                    |
| `edition:<canonical-mbid>:<section>:<page>` | Edition identity, credits, dates, labels, media, tracks, aliases, annotations, relationships, metadata, tags, redirects, discs or identifiers |

Page numbers are one-based. Each page contains up to 64 items and 96 KiB of JSON. An individual oversized item spans single-item pages containing ordered base64 fragments of its original UTF-8 JSON. The builder checks projected section counts against the filtered source and reads back the packed records before activation.

Items name their source table and preserve the source columns in `raw`. Enriched fields include typed relationship endpoints, link dates, ordering and attribute values, full release date rows, media formats, per-track recording IDs and ordered artist credits.

### Pinned snapshot coverage

| Scope                             | Public source rows                                                                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release group                     | `release_group`, `release_group_alias`, `release_group_annotation`, `release_group_gid_redirect`, `release_group_meta`, `release_group_secondary_type_join` and `release_group_tag` |
| Edition                           | `release`, `release_alias`, `release_annotation`, `release_country`, `release_gid_redirect`, `release_label`, `release_meta`, `release_tag` and `release_unknown_country`           |
| Medium and disc                   | `medium`, `medium_cdtoc`, `cdtoc`, `medium_gid_redirect` and `medium_index`                                                                                                         |
| Track and recording identity      | `track`, `track_gid_redirect`, the exact `recording` row and its `isrc` rows                                                                                                        |
| Relationships and referenced rows | Present direct group and edition relationship tables, their typed endpoints, link records, attribute values and the annotation, credits, tag, genre and type lookup rows used above |

`release_group_meta` includes aggregate ratings and the cached first release date. `release_meta` includes cover-art presence, ASIN and an information URL when supplied. Each public tag includes its aggregate count and any genre classifications from MusicBrainz's canonical name or alias lookup. The mirror has the alternative release-type dictionary without any alternative edition assignment tables. Cover-art archive images and medium attributes are absent. User-level votes, private records, edit history and annotation editor identifiers are excluded. The builder suppresses URL values containing user information or credential parameters. [MusicBrainz tag lookup](https://github.com/metabrainz/musicbrainz-server/blob/master/lib/MusicBrainz/Server/Data/Tag.pm) · [MusicBrainz schema](https://musicbrainz.org/doc/MusicBrainz_Database/Schema)

MetaBrainz Foundation publishes Core under CC0 1.0. The manifest separately lists the supplementary tables licensed under CC BY-NC-SA 3.0, including annotations, tag counts, aggregate ratings and derived metadata. [MusicBrainz data licence](https://musicbrainz.org/doc/MusicBrainz_Database/Download#Licenses) · [MusicBrainz export table lists](https://github.com/metabrainz/musicbrainz-server/blob/master/lib/MusicBrainz/Server/Constants.pm)

## Edition URL packs

Build the complete, separate edition URL projection with `uv run apps/server/scripts/album-catalogue/build_album_edition_urls.py --cache <source-cache> --output <packed-root>`. The builder verifies the pinned mirror files and keeps active, direct Discogs release, Last.fm album and Rate Your Music release links for each exact edition and its redirect aliases. It refuses an output with more than 100 eligible addresses for one edition. The album matching pack supplies Spotify and TIDAL addresses.

Publish with `python3 apps/server/scripts/pack-album-catalogue.py <packed-root>/album-edition-urls --lane album-edition-urls --publish`. Publication verifies checksums and record coverage, uploads immutable packs, then writes an archived snapshot pointer and activates `current.json`. Readers check the edition, release group and mirror snapshot before using an address.

The 28 November 2026 mirror produced 617 MB across 256 packs from 1.89 GB of verified inputs in 62 seconds on the build machine. The full index has 1,940,944 editions and 99,684 redirect records. The largest edition has 54 distinct addresses.

## Series directory

Build the directory with `uv run --with duckdb==1.5.1 python apps/server/scripts/album-catalogue/build_series_directory.py --cache <source-cache> --output <directory.json>`. After applying the database migrations, run `corepack pnpm --dir apps/server exec tsx scripts/import-series-directory.ts <absolute-path-to-directory.json>`. This transaction replaces the series and series-relationship reference tables together. Library records, collections and memberships are stored separately.

The exporter verifies source shard checksums and reconciles both output row counts against the pinned tables. It retains each exact series type, aliases, order, both relationship endpoints and MusicBrainz’s forward and reverse phrases. The API joins a series to an existing collection through its typed MusicBrainz ID.

Publish a verified expanded album pack using `python3 apps/server/scripts/pack-album-catalogue.py <output>/album-details --lane album-details --publish`. The publisher uploads immutable packs before activating the snapshot and current pointers. The matching index and its completeness checks are independent of the album detail selection.

### Series members

Build the complete source lists with `uv run --with duckdb==1.5.1 python apps/server/scripts/album-catalogue/build_series_members.py --cache <source-cache> --output <packed-root>`. Publish the verified result with `python3 apps/server/scripts/pack-album-catalogue.py <packed-root>/series-members --lane series-members --publish`. Use the same pinned source revision for the series directory and member lists.

Use a current supported Node.js runtime for the series build. Node provides the ICU ordering for titles that share a saved `link_order`. The release snapshot was checked using Node.js 22.22.1 with ICU 78.2 and the matching PostgreSQL collation.

Each series has a first page, including empty series. A page holds up to 50 members with their source order, displayed number, title, entity MBID and credited artist when the member entity has an artist credit. The builder reads the original number from the series relationship’s number attribute, including nonnumeric values. Both ordering modes use MusicBrainz’s saved `link_order`, followed by MusicBrainz’s numeric, lower-case-first title collation. Identical titles use the relation ID for stable pagination. `sourcePosition` is the one-based position in that order. `sourceOrder` preserves the stored `link_order`, which can have gaps or ties. Subseries and other series relationships are available in Related series. Local album matches are evaluated separately when a source list opens. [MusicBrainz membership views](https://github.com/metabrainz/musicbrainz-server/blob/master/admin/sql/CreateViews.sql) · [Series query](https://github.com/metabrainz/musicbrainz-server/blob/master/lib/MusicBrainz/Server/Data/Series.pm#L224) · [Title collation](https://github.com/metabrainz/musicbrainz-server/blob/master/admin/sql/CreateCollations.sql)

Album members also retain their ordered artist credit, any available date at its original precision, and the parent release-group ID for an edition. The group date comes from `release_group_meta`. The edition date is its earliest known release date. `coverArtReleaseId` identifies an edition whose `release_meta` records available art. For release groups, the builder selects the earliest dated member edition with this evidence. The Cover Art Archive serves the front when it has a designated image for that edition. The manifest names the supplementary tables and their separate licence. [MusicBrainz data licences](https://musicbrainz.org/doc/MusicBrainz_Database/Download#Licenses) · [Cover Art Archive API](https://musicbrainz.org/doc/Cover_Art_Archive/API)

The same pack indexes `album-series:<release|release_group>:<id>:<page>`. A page holds up to 50 exact memberships, with the series name and ID, source relation, rank, order and original roster page. Each edition in a release-group series has a release lookup that points to the group. An edition lookup lists its own memberships and allows the reader to follow the group separately. Reads use the pinned files and the edition and group IDs already available to the app.

### Register an approved series scope

`export_series_collection_scope.py` verifies the complete v4 pack and generates a header for every series in the directory, including excluded entries and the source count. The approval file is newline-delimited JSON with `seriesId`, `entityType`, `eligible` and `reason` on each row. Use the approved file's SHA-256, the exact mirror commit and the pinned snapshot date.

```sh
uv run --with duckdb==1.5.1 python apps/server/scripts/album-catalogue/export_series_collection_scope.py \
  --directory <directory.json> --eligibility <eligibility.ndjson> \
  --eligibility-sha256 <approved-sha256> --mirror-commit <commit> \
  --snapshot-date <date> --pack <packed-root>/series-members \
  --headers <headers.json> --members <non-album-members.ndjson>
```

Omit `--members` and `--album-occurrences` to prepare only the header export. When supplied, the members file contains validated recording, artist, event, work and series memberships in pinned source order. `--album-occurrences <album-occurrences.ndjson>` exports the release-group and edition relations used by Collections Browse to count matching source rows. The header export records the checksums of the supplied exports.

Run `corepack pnpm --dir apps/server exec tsx scripts/import-series-collection-scope.ts` with `--headers`, `--eligibility`, `--eligibility-sha256`, `--mirror-commit` and `--snapshot-date`. Run `--dry-run` first, then `--apply` to register the whole scope. `--verify` reads it back. The registration checks the installed directory and preserves completed import records.

Run `corepack pnpm --dir apps/server exec tsx scripts/import-typed-series-members.ts` with the same arguments and `--members`. Run `--dry-run --series <non-album-mbid>`, `--apply --series <non-album-mbid>` and `--verify --series <non-album-mbid>` for the first series. The canary must have source members. To continue in bounded batches, run `--apply --canary <non-album-mbid> --offset 0 --limit 350`. Each batch verifies the saved canary and reads the new records back. Continue from the returned `nextOffset`. `--verify` can also check a batch with the same offset and limit. A retry skips rows that already match the pinned source and current typed links.

The typed import only writes scope state and typed membership records. It attaches an existing track or artist when its accepted typed ID is unique. Event, work and nested series members retain their source identities. The roster rechecks saved local links against current evidence, so a later merge, rejection, dismissal or manual identity change can leave a member visible with its source link.

### Install album-series occurrence counts

After registering the approved scope and applying the album-series occurrence migration, run `corepack pnpm --dir apps/server exec tsx scripts/import-album-series-occurrences.ts` with the same scope arguments and `--occurrences <album-occurrences.ndjson>`. Check a nonempty album series with `--dry-run --series <series-mbid>`, `--apply --series <series-mbid>` and `--verify --series <series-mbid>` before installing the complete projection. Continue with `--apply --canary <series-mbid> --offset 0 --limit 750` and use the returned `nextOffset` for each batch. Use `--verify --offset <offset> --limit <limit>` to read back an installed batch independently.

The projection stores each distinct series relation in source order. Collections Browse uses current local matching evidence to count repeated source occurrences independently, including for registered series awaiting an import. Until the projection is installed, the directory reads that series from the pinned roster. Registration and occurrence installation preserve the series' existing import status.
