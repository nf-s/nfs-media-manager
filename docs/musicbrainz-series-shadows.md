# MusicBrainz series shadows

The series shadows pass creates one album outside the library (a shadow album) for each release group that is a member of an album or edition series in the [local MusicBrainz database](musicbrainz-local-database.md) and that the library has no album for. It does not link members or change collections: a following [series pass](musicbrainz-series-pass.md) `apply` links each new album to its members and adds it to the series' collections. A second apply of the same export writes nothing, and a run can be reverted.

The pass sends no provider request and needs no migration of its own. It reads the derived `series_member` table and the release group tables directly, and decides which groups the library holds with the same definition the series pass links by.

It is a pass of its own rather than a step of the series pass because its windows are release groups, not series, so a group in several series is decided once. It writes through the catalogue's writer for albums outside the library, and its revert removes unused albums instead of restoring rows from history.

Code: `apps/server/src/services/musicbrainz-series-shadows/`, contract `packages/schemas/src/musicbrainz-series-shadows.ts`, command `apps/server/scripts/musicbrainz-local/series-shadows.ts`.

## Flow

Windows follow release group MBID order: each window is up to `--window` release groups after the last MBID of the previous window. A window holds release groups, not series, so a group in several series is decided once.

1. **Source** (`source.ts`, `readMusicBrainzSeriesShadowsSource`). Reads the window's release groups among those that are a `release-group` member of a series or have a release that is a `release` member, each with its title, artist credit, first release date, earliest release with artwork and every membership (series, relationship ID, member type and MBID).
2. **Library** (`library.ts`, `readMusicBrainzSeriesShadowsLibrary`). Reads the albums identified with each group (basis `release-group`) and with each release member (basis `release`) through the series pass's `musicBrainzSeriesIdentifiedSql`, the stored `typed_series_member` rows of those members that already link an album, and which shadow IDs already exist in `media_item`.
3. **Plan** (`plan.ts`, `planMusicBrainzSeriesShadowsWindow`). Decides each group (`decide.ts`) and builds the fields of each album to create.
4. **Persist** (`persist.ts`, `persistMusicBrainzSeriesShadowsPlan`). Writes the albums in the job's finishing transaction.

`plan.ts` runs steps 1 to 3 for both the dry run and the job, so they decide the same way.

## Decision

`decideMusicBrainzSeriesShadow` decides each release group in this order:

| Decision | When                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `held`   | An album is identified with the release group. The library never gets a second album for a group it holds.                                                                                             |
| `linked` | Every member already has an album: a `release` member whose release an album is identified with, or a member whose stored `typed_series_member` row links an album.                                    |
| `taken`  | An item with the shadow's ID already exists but is not identified with the group, for example a hidden legacy album or one whose reference was rejected. It is left as it is and listed in the report. |
| `create` | Otherwise.                                                                                                                                                                                             |

"Identified" is the series pass's definition: ID pass evidence for the release group, or an accepted `musicbrainz` reference of type `release-group` (or `release`, for a release member) that the ID pass did not write, on an album that is not a hidden legacy album.

## The album it creates

For release group `G`, with the export name and the export date (`snapshotDate`) of the local database:

| Row                   | Contents                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `media_item`          | ID `catalog-album_…`, the stable catalogue ID of `musicbrainz`/`release-group`/`G`. Type `album`, the group's title, `in_library` false, source `musicbrainz`. Artwork: the Cover Art Archive front of the group's earliest release with artwork. Release date: the group's first release date (a year or month is stored as its first day).                                                                      |
| `media_item.metadata` | `plugin.musicbrainz-core.seriesCredits`: export name (`revision`), `snapshotDate` and the credited artists in billing order, each with the credited name, artist MBID, billing order and join phrase. `plugin.musicbrainz-core.seriesAlbum`: `revision`, `snapshotDate`, `groupId`, the partial `releaseDate` and `coverArtReleaseId` when there are any, and `appliedReleaseDate`. Neither has a `mirrorCommit`. |
| `album`               | An empty album row.                                                                                                                                                                                                                                                                                                                                                                                               |
| `provider_reference`  | `musicbrainz`/`release-group`/`G`, metadata `verified` true, `source` `MusicBrainz local database`, `sourceRevision` (the export name) and `snapshotDate`.                                                                                                                                                                                                                                                        |
| `catalog_observation` | Provider `musicbrainz`, operation `musicbrainz-local-series-shadows`, subject kind `import` and subject ID the run, import ID the run, relationship `series-member`, the window's job, and details: decision, reason, source, revision, snapshot date, outcome `shadow`, album ID, group ID, partial release date, artwork release and the memberships (series and relationship ID).                              |

A first release date that is not a valid partial date is left out. The pass writes no artist rows, `media_credit` rows, tracks, collection items or jobs per album. The observation marks the album as the run's: a run's albums are the `catalog_observation` rows with subject kind `import`, subject ID the run and that operation.

The albums are written under the catalogue write lock, in batches of 500. Each batch is decided again when it is written, on what the library holds under the lock: a group the library has come to hold since the plan, or whose shadow ID has been taken since, gets no album, and the job's `written` counts only what was written.

## What it does not do

- It does not link series members or add albums to collections. Run the series pass afterwards.
- It does not identify the albums by ID. Run the [ID pass](musicbrainz-id-pass.md) afterwards.
- It does not create an album for a group the library holds, or for a group whose every member already has an album.
- It does not change an existing item, even one with the shadow's ID.

## Linking and IDs afterwards

1. `musicbrainz-local:series-pass apply --run <new id>`: links each new album to its members by `release-group` (also an edition's `release` member, through its release group) and adds it to the series' collections.
2. `musicbrainz-local:series-pass verify`: no linkable member should be unlinked.
3. `musicbrainz-local:id-pass apply --kinds album`: identifies the new albums by their release group.

## Command

```sh
corepack pnpm --filter @repo/server musicbrainz-local:series-shadows <command> [options]
```

It needs the app database configured as for other server commands, migration 0100 of the series pass, and `MUSICBRAINZ_LOCAL_DATABASE_URL` pointing at the local database (see [setup](musicbrainz-local-database.md#requirements-and-setup)).

| Command                         | Effect                                                                                                                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan [--report <file>]`        | Dry run: reads both databases, with the app database in a read-only transaction, writes nothing and creates no jobs. Prints the export, elapsed time, windows, groups, members, decisions, created albums, predicted writes and the `taken` count. |
| `apply --run <id>`              | Creates one task job per window until the release groups or `--limit` run out, printing a line per window and then the summed writes. Stops at the first job that does not succeed.                                                                |
| `status --run <id>`             | Counts the run's jobs by status, its albums still present and how many of them a series member links, the ID pass identifies, a collection holds and the library holds.                                                                            |
| `revert --run <id> [--confirm]` | Without `--confirm`, counts what the revert would remove and rolls back. With it, removes the run's albums that nothing else uses and prints the counts.                                                                                           |

| Option         | Default | Meaning                                     |
| -------------- | ------- | ------------------------------------------- |
| `--window <n>` | `5000`  | Release groups per window, at most 5000.    |
| `--limit <n>`  | none    | Stop after `n` release groups, for a trial. |

Run IDs may contain letters, digits, `.`, `_` and `-`, up to 100 characters. `--report` is only for `plan`, and its file must not already exist.

### Report

`--report` writes the full JSON report. It contains release group MBIDs and item IDs: keep it outside the repository.

| Field                     | Contents                                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exportName`, `elapsedMs` | The local database's export and the time the plan took.                                                                                                                                                                       |
| `windows`, `timings`      | Windows planned and the time spent reading the source, reading the library and deciding.                                                                                                                                      |
| `groups`, `members`       | Release groups, and their memberships by member type.                                                                                                                                                                         |
| `decisions`               | Groups by decision: `create`, `held`, `linked`, `taken`.                                                                                                                                                                      |
| `create`                  | Albums to create: by member type (groups with at least one member of that type), by the number of series the group is in, and how many have a release date (`withDate`), artwork (`withArtwork`) and credits (`withCredits`). |
| `writes`                  | Predicted `albums` (`media_item` with `album`), `references` and `observations`.                                                                                                                                              |
| `taken`                   | Count, and up to 20 examples of the group and the existing item ID.                                                                                                                                                           |

## Job

Each window is a task job `musicbrainz-local-series-shadows`, provider `musicbrainz`, that runs in-process in the command as a [job run in the request](job-worker.md#jobs-run-in-the-request), with no provider requests (`noProviderRequests`). It is refused when `MUSICBRAINZ_LOCAL_DATABASE_URL` is unset, the runtime is not Node, or MusicBrainz is halted or cooling down. Jobs list it as "MusicBrainz series shadows", counted as windows. Each job stores its counts (`groups`, `create`), the next cursor, the export name and `written` (`albums`, `references`, `observations`).

## Reverting a run

`revert --run <id> --confirm` removes each of the run's albums that nothing but the run's own rows refers to. Deleting the `media_item` removes its `album` row, its reference and the run's observation with it.

An album is kept, and counted in `keptBy` under each reason that holds, when:

- it is in the library (`in_library`);
- a row of any table with a foreign key to `media_item` or `album` refers to it, other than its own `album` row, its creation reference (`musicbrainz`/`release-group`/its group) and the run's observation. The keys are read from the database catalogue when the revert runs, so a table added later counts as a use. This covers series member links, collection and playlist items, ID pass identities, other references, overrides, tags, tracks, credits, snapshots and job items. The reason is the table name;
- a column that holds an album ID without a foreign key refers to it: `catalog_observation.target_id` or `subject_id` (other than the run's observation), `catalog_native_addition.target_id`, `spotify_saved_album.media_item_id`, `musicbrainz_series_match_veto.album_id`, `duplicate_review_pair.left_id` or `right_id`, `library_match_rejection.record_id`, `library_change_removal.record_id`, `typed_series_member_history.album_id` and the album of a collection-item before-image in `musicbrainz_series_pass_change` (`before->>'media_item_id'`). The last two keep an album that a later series pass run unlinked, so reverting that run can put the link back.

Search and device tables that triggers and maintenance keep are not uses.

It returns `removed`, `kept` (albums kept) and `keptBy`. Without `--confirm`, `revert` runs inside a savepoint, rolls back and prints the counts it would have. The run's jobs stay.

To undo the pass with its follow-up runs, revert in this order: the ID pass run, then the series pass run, then the shadows run. An album still linked or identified is kept and counted; once the other runs are reverted, or whatever used the album is gone, a second revert of the shadows run removes it.

## Tests

- `apps/server/src/services/musicbrainz-series-shadows/decide.test.ts`: the decision and the fields of an album.
- `apps/server/integration/musicbrainz-series-shadows.integration.ts`: a window decided again when it is written, a dry run that writes nothing, `--limit`, an apply that writes what the plan predicted, the rows of one album, a second apply, the series pass linking every new album (an edition's release member by its release group) and filling the collections, the ID pass identifying them, a revert while they are used or held in series pass history or its change log, and a revert after the other runs that removes unused albums, keeps used ones and leaves the other tables as before.
