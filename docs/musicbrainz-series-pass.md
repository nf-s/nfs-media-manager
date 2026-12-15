# MusicBrainz series pass

The series pass copies every MusicBrainz series, every relationship between two series and every series membership from the [local MusicBrainz database](musicbrainz-local-database.md) into the app database, in windows of series. It links each member the library holds to its album, track, artist or member series by MBID, and keeps an album collection for each album series. A second apply of the same export writes nothing; an apply after a newer export writes only what changed. Every run can be reverted.

The pass sends no provider request and does not use the resolver's matching. It reads the series tables and the derived `series_member` table directly, and identifies library items only through MBIDs the library already holds.

Code: `apps/server/src/services/musicbrainz-series-pass/`, contract `packages/schemas/src/musicbrainz-series-pass.ts`, command `apps/server/scripts/musicbrainz-local/series-pass.ts`, migration `apps/server/drizzle/0100_musicbrainz_series_members.sql`.

## Flow

Windows follow series MBID order: each window is up to `--window` series after the last MBID of the previous window.

1. **Source** (`source.ts`, `readMusicBrainzSeriesPassSource`). Reads from the local database the window's series and every series a series-to-series relationship joins to one of them, so both ends of each relationship exist when it is written; every `l_series_series` relationship whose `entity0` is in the window, of any type, with its link phrases, `ended`, `link_order` and number attribute; and every row of `media_manager.series_member` for the window's series, with the member's name, the artist credit of a recording, release or release group, and the release group of a release.
2. **Library** (`library.ts`, `readMusicBrainzSeriesPassLibrary`). Reads from the app database the stored series, relationships and members the window covers, the album collection of each album series in the window, the vetoes for its members, and every library item identified with one of its members' MBIDs.
3. **Plan** (`plan.ts`, `planMusicBrainzSeriesPassWindow`). Compares source and stored rows, decides each member's link (`links.ts`, `decideMusicBrainzSeriesLink`) and plans the collection changes.
4. **Persist** (`persist.ts`, `persistMusicBrainzSeriesPassPlan`). Writes the plan in the job's finishing transaction, recording the state before each change so the run can be reverted.

`plan.ts` runs steps 1 to 3 for both the dry run and the job, so they decide the same way.

A window covers the stored series whose IDs sort after the previous window's last MBID and up to its own last MBID; the last window has no upper bound. A stored series in that range that the local database no longer has is removed with its members and relationships. Stored series IDs are compared with `collate "C"`, which matches the local database's UUID order.

## Model

### `musicbrainz_series`

One row per series: `id` (the series MBID), `name`, `type`, `type_id`, `entity_type` (the member type the series holds), `ordering`, `disambiguation`, `aliases`, `revision`, `snapshot_date` and `export_name`. The pass sets `revision` to the export name and `snapshot_date` to the export date when it inserts a row, and `export_name` whenever it inserts or changes one. `aliases` is compared as a set.

### `typed_series_member`

One table for every member type: `artist`, `event`, `recording`, `release`, `release_group`, `series` and `work`. One row per MusicBrainz relationship that places an entity in a series, keyed by `series_id` and `relation_id` (the relationship ID, which stays the same across exports). An entity that appears twice in a series has two rows.

| Column                     | Meaning                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `series_id`, `relation_id` | Primary key. `series_id` references `musicbrainz_series`; the rows are deleted with the series.                                                                          |
| `ordinal`                  | Position from 1 in MusicBrainz display order (`position` in [series order and numbers](musicbrainz-local-database.md#series-order-and-numbers)). Unique within a series. |
| `entity_type`, `entity_id` | The member's type and MBID.                                                                                                                                              |
| `title`, `artist_credit`   | The member's name and, for a recording, release or release group, its artist credit.                                                                                     |
| `number`                   | The number attribute as written, such as `12`, `12a` or `Vol. 3`; null when there is none.                                                                               |
| `link_order`, `ended`      | As the relationship holds them.                                                                                                                                          |
| `album_id`                 | The linked album (`media_item`), for a `release` or `release_group` member. Set to null when the album is deleted.                                                       |
| `local_track_id`           | The linked track (`library_track`), for a `recording` member. Set to null when the track is deleted.                                                                     |
| `local_artist_id`          | The linked artist, for an `artist` member. Set to null when the artist is deleted.                                                                                       |
| `member_series_id`         | The linked series (`musicbrainz_series`), for a `series` member. Set to null when that series is deleted.                                                                |
| `link_basis`               | What identified the linked item: `release`, `release-group`, `recording`, `artist` or `series`.                                                                          |
| `export_name`, `run_id`    | The export and the run that inserted the row or last changed its source columns.                                                                                         |
| `link_run_id`              | The run that set the link.                                                                                                                                               |

Indexed on each link column and on (`entity_type`, `entity_id`). Works and events have no library item, so their rows are never linked.

### Series relationships and parents

`musicbrainz_series_relationship` holds every relationship between two series by its MusicBrainz ID: `source` (`entity0`), `target` (`entity1`), `type`, `type_id`, the `forward` and `reverse` link phrases, `ended`, `link_order` and `number`. Both ends reference `musicbrainz_series`, and a relationship is deleted with either series.

MusicBrainz nests series with two relationship types that run in opposite directions. The view `musicbrainz_series_parent` (`child_id`, `parent_id`, `relationship_id`, `link_order`, `number`) turns both into child and parent:

| Relationship | `type_id`                              | Child    | Parent   |
| ------------ | -------------------------------------- | -------- | -------- |
| `subseries`  | `a3af4c16-de83-4d63-b9b8-77e074c9babe` | `target` | `source` |
| `part of`    | `8fe04b66-fe39-40ce-a28f-76b816d3f55a` | `source` | `target` |

A `part of` relationship also makes the child a `series` member of its parent in `typed_series_member`, with a position and number. A `subseries` relationship is not a membership and has no position.

### History and change log

`typed_series_member_history` holds a member row as it was before a run changed (`updated`) or removed (`deleted`) it, keyed by the run (`changed_run_id`), `series_id` and `relation_id`. A run keeps the first image of each row: the state before the run. Its link columns are plain text, because the linked item may be gone by the time the run is reverted.

`musicbrainz_series_pass_change` records what a run did to a series, a series relationship or a collection item (`kind`): `inserted`, `updated` or `deleted`, with the row as it was before in `before` for an update or deletion. Keyed by run, kind and row ID.

### Run markers on collections

`playlist.musicbrainz_series_run_id` is set on a collection the pass created; `playlist_item.musicbrainz_series_run_id` on a collection item the pass added. Rows without a marker belong to the library and the pass never changes them.

## Links

The pass decides a link for each member (`decideMusicBrainzSeriesLink` in `links.ts`). It links by MBID only, never by name.

| Member type     | Links to                    | Candidates                                                                                                                                                                                                                                               | Order among several                                                                                                                                                                                            |
| --------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release_group` | Album (`album_id`)          | Albums identified with the release group: [ID pass](musicbrainz-id-pass.md) evidence whose identified entity is that release group, or an accepted `musicbrainz`/`release-group` reference the ID pass did not write. Hidden legacy albums are left out. | 1. `owned`: albums in the library before shadows. 2. `collection`: albums already in the series' collection. 3. `id`: albums identified by an ID before albums identified by artist and title. 4. `lowest-id`. |
| `release`       | Album (`album_id`)          | Albums with an accepted `musicbrainz`/`release` reference to the release (basis `release`). Only when there is none, the albums of its release group, as above.                                                                                          | As for release groups.                                                                                                                                                                                         |
| `recording`     | Track (`local_track_id`)    | Tracks with ID pass evidence for the recording, or an accepted `musicbrainz`/`recording` reference the ID pass did not write.                                                                                                                            | 1. `owned`. 2. `lowest-id`.                                                                                                                                                                                    |
| `artist`        | Artist (`local_artist_id`)  | Artists with ID pass evidence for the artist, or whose catalog identity is that MusicBrainz artist. Merged artists are left out.                                                                                                                         | `lowest-id`.                                                                                                                                                                                                   |
| `series`        | Series (`member_series_id`) | The member series itself, once `musicbrainz_series` holds it.                                                                                                                                                                                            | None needed.                                                                                                                                                                                                   |
| `work`, `event` | Nothing                     | The library has no item for them.                                                                                                                                                                                                                        | None.                                                                                                                                                                                                          |

Each step keeps the candidates that pass it, unless none or all of them do; the lowest item ID settles what is left. The step that left one item is recorded as `decidedBy` in the report (`only` when one candidate qualified).

- **Existing links are never replaced.** A row that holds a link keeps it. When the member's MBID identifies other items and not the linked one, the link is reported as a conflict in the plan report and by `verify`.
- **Vetoes.** An album vetoed for a member in `musicbrainz_series_match_veto` (by series, relationship, release group and album) is never linked to it. Vetoes are counted in the report.
- **Members the library does not hold** stay as rows without a link. A later run links them once the library holds an item with their MBID. [Series shadows](musicbrainz-series-shadows.md) creates an album outside the library for each album or edition series member the library lacks, which the next run links.
- A link is written only to a row whose link column is empty and only if the linked item still exists when the job writes.
- When a member's entity changes between exports, its update clears the row's links, and the row is linked again from the new entity.

## Album collections

An album series is one whose member type is `release` or `release_group`. For each album series in a window:

- If the series has no collection (`playlist` with `kind` `collection`, `catalog_provider` `musicbrainz` and `catalog_external_id` the series MBID), the pass creates one named after the series, with the series' native collection ID. It sets `checked_at` and stores the window's job ID as `snapshot_id`, so the Collections directory lists the series as imported.
- Each linked album that the collection does not hold is added as an item with `admits_to_library` false. A repeated album is added once, at the position of its first member in series order. The position is the member's number when it is a whole number that fits an integer, else `0`.
- An item a pass added (with a run marker) is removed when no member of the series links to that album any more.
- Items without a run marker are never changed or removed, and positions of items already in the collection are not changed. Unmarked items that no member identifies are counted as `collectionItemsWithoutMember` by `plan` and `itemsWithoutMember` by `verify`.

## What is stored where

| What                                   | Where                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------- |
| Series                                 | `musicbrainz_series`                                                    |
| Relationships between series           | `musicbrainz_series_relationship`                                       |
| Parent and child series                | View `musicbrainz_series_parent`                                        |
| Members of every type, and their links | `typed_series_member`                                                   |
| Member rows before a run changed them  | `typed_series_member_history`                                           |
| Series, relationship and item changes  | `musicbrainz_series_pass_change`                                        |
| Album collections and their items      | `playlist` and `playlist_item`, marked with `musicbrainz_series_run_id` |
| Vetoes (read; written only by Undo)    | `musicbrainz_series_match_veto`                                         |
| What each window wrote                 | The window's job, under `written`                                       |

## Refreshing links after ID imports

After imports identify new tracks and artists, a scheduler on the machine with the local database can run:

```sh
corepack pnpm --filter @repo/server musicbrainz-local:series-pass refresh --run <unique-run-id> --confirm
```

The refresh checks the source and existing memberships. If nothing is missing it exits without writing. Otherwise it checks every window before filling empty track and artist links. It recalculates list weights in the same transaction. An album link, a structural change, a conflicting link, a list removal or a mismatch between verification and the plan stops the refresh. Review the full `verify` and `plan` reports before deciding on a separate manual pass.

The command verifies changed links again after commit. A failed post-commit check leaves the run available for inspection and reversal. The run ID marks the links directly. Recalculate list weights after reverting a run. Refresh sends no provider requests.

## Re-running after a newer export

After the local database is rebuilt from a newer export, `apply` with a new run ID brings the app database in line with it. It updates the series, relationships and members whose source columns changed, inserts new ones, removes those the export no longer has, links members that have become linkable and adjusts the collections. Rows the library already holds, including those an earlier import left, are compared and updated the same way. The history and change log hold each row as it was before the run.

A second `apply` of the same export, with the same or a new run ID, writes nothing.

The pass is the only writer of `musicbrainz_series`, `musicbrainz_series_relationship` and `typed_series_member`. The earlier import scripts, which deleted and reloaded these tables, no longer exist. Links they set carry no `link_run_id`; [relink](#relinking-links-set-before-the-pass) checks them.

## Reverting a run

`revert --run <id> --confirm` restores the state before the run:

- removes the members, relationships and series it inserted, and the collection items and collections it added;
- puts back the series, relationships and members it changed or removed, from its change log and history;
- clears the links it set, and puts back the links of rows it changed;
- puts back the collection items it removed.

Limits:

- A link is put back only if the linked item still exists; otherwise it stays empty.
- A relationship, member or collection item is put back only if what it belongs to still exists: both series of a relationship, the series of a member, the collection and album of an item.
- A series the run inserted that other rows still reference stays, with its change-log row, so a later revert can finish removing it. A collection the run created that still holds items stays. Both are counted (`seriesKept`, `collectionsKept`).
- The run's jobs stay.

To go back over several runs, revert them newest first. Without `--confirm`, `revert` runs the same revert inside a savepoint, rolls it back and prints the counts it would have.

## Relinking links set before the pass

The earlier importer linked members by MBIDs the library holds from sources the pass does not count as identity, such as Last.fm scrobbles or a Sonovault recording reference. `relink` checks every track and artist link with `link_run_id` null whose item has no pass identity for the member's MBID (the links `verify` counts under `unverifiablePrePass`). Album links are not checked.

It reads the item's own IDs the way the [ID pass](musicbrainz-id-pass.md) does, leaves out its MusicBrainz IDs, and resolves the rest on the local database: a track's ISRCs and service track IDs reach recordings, an artist's service artist IDs reach artists. Then, per link:

| Class        | When                                                                                   | `apply`                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `cleared`    | The item's IDs reach entities and none is the member's: the link is contradicted.      | Sets the link column and `link_basis` to null. `run_id` and `link_run_id` stay.                             |
| `moved`      | As `cleared`, and another item is identified with the member's MBID.                   | Links that item, chosen as the pass chooses, with `link_basis` as the pass sets it and `link_run_id` = run. |
| `consistent` | The member's entity is among those the item's IDs reach.                               | Nothing.                                                                                                    |
| `no-ids`     | The item holds no ID other than MusicBrainz IDs, or MusicBrainz knows none of its IDs. | Nothing.                                                                                                    |

Each cleared or moved row gets its before-image in `typed_series_member_history` under the run (`updated`), so `revert --run <id> --confirm` restores it exactly: it clears the moved links, then writes back each before-image, with the old link and `link_run_id` null. A row is changed only while it still links the item the plan saw.

`relink plan` reads the app database in a read-only transaction and writes nothing; the resolver's temporary tables are on the local database. It prints, per kind, the links in each class, the history rows an apply writes and up to 20 example keys per class as `series/relationship → item` (`→ new item` for a move). `relink apply --run <id>` plans and writes in one transaction and prints the same with `written`. It needs a new run ID and refuses one that already names rows. For example:

```sh
corepack pnpm --filter @repo/server musicbrainz-local:series-pass relink plan
corepack pnpm --filter @repo/server musicbrainz-local:series-pass relink apply --run relink-2026-12-05
corepack pnpm --filter @repo/server musicbrainz-local:series-pass revert --run relink-2026-12-05 --confirm
```

A later `apply` does not link a cleared member again unless an item comes to be identified with its MBID.

`clearMusicBrainzSeriesMemberLink` in `persist.ts` clears one member's link the same way, with a history row under a run.

## Undoing one album link

**Undo match** on a release group member's linked album (`POST /api/v1/musicbrainz-series-matches/{matchId}/undo`) goes through the pass's own persistence (`vetoMusicBrainzSeriesAlbumLink` in `persist.ts`), under a new run named `undo-<id>`:

1. It records a veto for the series, relationship, release group and album in `musicbrainz_series_match_veto`, so no later run links that album to the member again.
2. It clears the member's link with a history row (`updated`).
3. When no member of the series links the album any more, it removes the album's item from the series collection if the pass added it, with a `collection-item` `deleted` row in the change log. An item without a run marker stays.

`verify` stays `ok`: the vetoed album no longer counts as linkable, and no linked album is missing from the collection. `revert --run undo-<id> --confirm` puts the link and the item back; the veto stays. Release members have no Undo, because the app does not store a release's release group.

## Reading series in the app

The app reads series only from the pass's rows. It does not use a catalogue pack roster, match by title or name, or compare revisions.

| Screen or route                                                                                                                          | Reads                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Album series collection roster (`GET /api/v1/album-collections/{id}/series-members`)                                                     | `typed_series_member` in `ordinal` order; a member's album is `album_id`. A `musicbrainz-series:<MBID>` collection ID, or `core-series:<MBID>` from older links, resolves to the series' collection.                                                                                                                                                                                                                                                                   |
| Series members, count and album member (`GET /api/v1/musicbrainz-core/series/{id}/members`, `…/members/count`, `…/members/{relationId}`) | The same rows. The members list takes `q` (title or artist), `sortBy` (`position`, `title`, `artist`), `direction` and `entityTypes` (comma separated), applied before paging; `total` counts the matches and `entityTypes` lists the series' member types. `revision` is the series' `export_name`. Track and artist links of other series types are rechecked against the library's current IDs before they are shown.                                               |
| Album collection badges (`GET /api/v1/albums/{id}/collection-memberships`)                                                               | The album's collection items, and the members whose `album_id` is the album, with their relationship, number and position.                                                                                                                                                                                                                                                                                                                                             |
| Collections directory and counts                                                                                                         | Every collection, with the series of a MusicBrainz collection from `musicbrainz_series`, and every series that has no collection as a row `musicbrainz-series:<MBID>` with its member count (older links and saved selections name it `core-series:<MBID>`, read as the same series), outside the library and under the **MusicBrainz Core** source. An album series collection also shows its member count and its import state. **Series type** takes several types. |
| Series detail (`GET /api/v1/musicbrainz-core/series/{id}`), shown in the collection detail                                               | `musicbrainz_series` and `musicbrainz_series_relationship`, with the collection of each related series.                                                                                                                                                                                                                                                                                                                                                                |

The tables `series_collection_scope`, `series_album_occurrence` and `series_album_identity`, which the earlier import scripts filled, are no longer read or written. They stay in the database until a migration removes them.

## Command

```sh
corepack pnpm --filter @repo/server musicbrainz-local:series-pass <command> [options]
```

It needs the app database configured as for other server commands and `MUSICBRAINZ_LOCAL_DATABASE_URL` pointing at the local database (see [setup](musicbrainz-local-database.md#requirements-and-setup)).

| Command                         | Effect                                                                                                                                                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan [--report <file>]`        | Dry run: reads both databases, with the app database in a read-only transaction, writes nothing and creates no jobs. Prints the export, elapsed time, windows, series by member type, members by type, predicted writes and `collectionItemsWithoutMember`. |
| `apply --run <id>`              | Creates one task job per window until the series or `--limit` run out, printing a line per window (series, members, members added) and then the summed writes. Stops at the first job that does not succeed.                                                |
| `status --run <id>`             | Counts the run's jobs by status, the members it inserted or last changed, its links by member type and basis, its history rows by change, its change-log rows by kind and change, and its collections and collection items.                                 |
| `revert --run <id> [--confirm]` | Without `--confirm`, counts what the revert would change and rolls back. With it, reverts the run and prints the counts.                                                                                                                                    |
| `verify`                        | Compares the app database with the whole local database (below). Exits with status 1 when the result is not `ok`.                                                                                                                                           |
| `relink plan`                   | Dry run of [relink](#relinking-links-set-before-the-pass): counts and examples, nothing written.                                                                                                                                                            |
| `relink apply --run <id>`       | Clears or moves contradicted links set before the pass under a new run. `revert --run <id>` undoes it.                                                                                                                                                      |

| Option         | Default | Meaning                             |
| -------------- | ------- | ----------------------------------- |
| `--window <n>` | `1000`  | Series per window, at most 5000.    |
| `--limit <n>`  | none    | Stop after `n` series, for a trial. |

Run IDs may contain letters, digits, `.`, `_` and `-`, up to 100 characters. `--report` is only for `plan`, and its file must not already exist.

`plan` reads the app database only to compare, and also runs before migration 0100 is applied: it reads the columns that migration adds in a way that returns null when they are absent. `apply`, `status`, `revert` and `verify` need the migration.

### Running a pass

1. Run `plan` with `--report` and read the report.
2. Apply migration 0100 (`corepack pnpm --filter @repo/server migrate`) before `apply`.
3. Run `apply --run <id>`, first with a small `--limit` if you want a trial, then without it.
4. Check with `status --run <id>` and `verify`.

### Report

`--report` writes the full JSON report. It contains series MBIDs and library item IDs: keep it outside the repository.

| Field                          | Contents                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exportName`, `elapsedMs`      | The local database's export and the time the plan took.                                                                                                                        |
| `windows`, `timings`           | Windows planned and the time spent reading the source, reading the library and deciding.                                                                                       |
| `series`                       | Series by type and by member type.                                                                                                                                             |
| `members`                      | Members by type.                                                                                                                                                               |
| `writes`                       | Predicted inserts, updates and removals of series, relationships and members, history rows, links by `<target>/<basis>`, and collections and items created, added and removed. |
| `links`                        | Per target: links set by deciding step, links kept, members with no link, and `conflicts` and `vetoed`, each with a count and up to 20 examples.                               |
| `collectionItemsWithoutMember` | Unmarked collection items that no member identifies.                                                                                                                           |

A series or relationship that several windows plan to write is counted once, as `apply` writes it once.

## Job

Each window is a task job `musicbrainz-local-series-pass`, provider `musicbrainz`, that runs in-process in the command as a [job run in the request](job-worker.md#jobs-run-in-the-request): it is inserted running, planned and written before the next window starts, and makes no provider requests (`noProviderRequests`). It is refused when `MUSICBRAINZ_LOCAL_DATABASE_URL` is unset, the runtime is not Node, or MusicBrainz is halted or cooling down. Jobs list it as "MusicBrainz series pass", counted as windows. Each job stores its counts (`series`, `members`, `links`), the next cursor, the export name and `written`: the inserts, updates and removals of series, relationships and members, `historyRows`, `links` by `<target>/<basis>`, `collectionsCreated`, `collectionItemsAdded` and `collectionItemsRemoved`.

## Verify

`verify` reads every series, relationship and member from the local database into temporary tables in the app database and compares them row for row. It writes nothing else.

| Check                            | Compares                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `series`                         | ID, type ID, member type, ordering and name, in both directions (`sourceOnly`, `storedOnly`).                                                                            |
| `relationships`                  | ID, source, target, type ID, link order, number and `ended`, in both directions.                                                                                         |
| `members`                        | Series, relationship ID, member type and MBID, position, link order, number and `ended`, in both directions.                                                             |
| `links.disagreeWithIdentity`     | Album, track and artist links whose item is not identified with the member's MBID (for an album: the release, or the member's release group). The sum of the next three. |
| `links.conflicting`              | Of those, links whose item is identified with another MBID of that kind.                                                                                                 |
| `links.unverifiable`             | Links a run of the pass set (`link_run_id` not null) whose item is identified with no MBID of that kind.                                                                 |
| `links.unverifiablePrePass`      | Links set before the pass (`link_run_id` null) whose item is identified with no MBID of that kind. Reported only.                                                        |
| `links.linkableUnlinked`         | Members without a link although an item, not vetoed, is identified with their MBID, and `series` members whose series is stored.                                         |
| `collections.missingItems`       | Linked albums of an album series that are not in the series' collection.                                                                                                 |
| `collections.itemsWithoutMember` | Collection items that no member links to. Reported only.                                                                                                                 |

Each check gives a count, counts by group and up to 20 examples. `ok` is true when every check is empty except `disagreeWithIdentity`, `unverifiablePrePass` and `itemsWithoutMember`. Only the retired importer set links without a run, so `unverifiablePrePass` can only fall; relink clears the contradicted ones.

## Querying the model

The IDs below are invented.

Members of a series in order, with their links:

```sql
select m.ordinal, m.number, m.entity_type, m.title,
  m.album_id, m.local_track_id, m.local_artist_id, m.member_series_id
from typed_series_member m
where m.series_id = '00000000-0000-4000-8000-0000000000a1'
order by m.ordinal;
```

The series an album belongs to, with each series' parents:

```sql
select m.series_id, s.name, m.number, p.parent_id, parent.name as parent_name
from typed_series_member m
join musicbrainz_series s on s.id = m.series_id
left join musicbrainz_series_parent p on p.child_id = m.series_id
left join musicbrainz_series parent on parent.id = p.parent_id
where m.album_id = 'album-example';
```

Albums that share a series with an album:

```sql
select distinct other.album_id, other.series_id
from typed_series_member mine
join typed_series_member other
  on other.series_id = mine.series_id and other.album_id <> mine.album_id
where mine.album_id = 'album-example';
```

## Tests

- `apps/server/src/services/musicbrainz-series-pass/links.test.ts`: the link rules.
- `apps/server/integration/musicbrainz-series-relink.integration.ts`: relink's classes (contradicted track and artist, a link moved to the item identified with the MBID, consistent and no-ID links left), a dry run that writes nothing, apply and revert back to the same rows, a used run ID refused, clearing one member's link, and `verify`'s three link counts and `ok`.
- `apps/server/integration/musicbrainz-series-pass.integration.ts`: a dry run before and after migration 0100, an apply in several windows that writes what the plan predicted, a second apply, `verify`, links in the link order, a kept link that disagrees, an Undo of a repeated and of a single album link with `verify` ok afterwards and a revert, an album linked by a later run, a newer export and its revert, reverting every run back to the rows an earlier import left, and `--limit`.
- `apps/server/integration/musicbrainz-series-directory.integration.ts`: the roster, members (search, sort, type filter and total), member count, album member, directory row, **MusicBrainz Core** filter and album badges of a collection the pass created, and the Collections rows, counts and type filter of series without a collection.
