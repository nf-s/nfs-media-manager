# MusicBrainz ID pass

The ID pass sends every album (owned and shadow), artist and track in the library to the [local MusicBrainz database](musicbrainz-local-database.md) in sets. It identifies each item with one release group, artist or recording, stores every external ID the database holds for that entity as evidence, with the entity and relationship that supplied it, and writes one working ID per service into the stores the normal lookups read.

The pass matches only through the local resolver (`musicBrainzLocalMatchSql`). It sends no provider request, uses the app's own name keys through `musicBrainzLocalInputRow`, accepts only exact matches and never asks for trigram candidates. The local database holds each external ID with the release group, release, recording or artist that carries it and the MusicBrainz relationship type, so every written ID can be traced to its source.

Code: `apps/server/src/services/musicbrainz-id-pass/`, contract `packages/schemas/src/musicbrainz-id-pass.ts`, command `apps/server/scripts/musicbrainz-local/id-pass.ts`. Items added or given an identifier later are passed over by the hosted app within minutes ([new and changed items](#new-and-changed-items)).

## Flow

Each window is one kind of item, in item ID order, after a cursor.

1. **Read** (`library.ts`, `readMusicBrainzIdPassItems`). Reads one window from the app database with every identity the library holds, in the resolver's vocabulary (`service`/`kind`/`value`, as [external IDs](musicbrainz-local-database.md#external-ids) spell them; MBIDs as `musicbrainz`/`release-group`, `release`, `recording` or `artist`; `isrc`/`isrc`; `barcode`/`barcode`). Albums exclude hidden legacy albums; artists exclude merged artists. The read never touches the pass's own evidence table.
2. **Resolve** (`resolve.ts`, `resolveMusicBrainzIdPass`). Loads every identity and every artist-and-title of the window into one temporary table on a read-write session of the local database, matches them in one statement and reads the candidate IDs of every entity reached. Albums count only release-group and release matches and are identified with the release group; tracks count only recording matches; artists only artist matches.
3. **Decide** (`selection.ts`, `decideMusicBrainzIdPass`). Pure: identifies the item and selects one value per service and kind.
4. **Persist** (`persist.ts`, `persistMusicBrainzIdPassDecisions`). Writes evidence and working IDs in the job's finishing transaction, after checking each write against what the library holds at that moment.

`plan.ts` (`planMusicBrainzIdPassWindow`) runs steps 1 to 3 for both the dry run and the job, so they decide the same way.

### What the library holds

| Item   | Identities read                                                                                                                                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Album  | Accepted provider references and manual reference choices, `album.spotify_url`, barcodes (`upc`, `ean`, `barcode`, `digital-upc`), the number of tracks the library holds for it, and the ISRCs and Spotify track IDs of those tracks (used by the `edition` step). |
| Track  | Accepted provider references and manual reference choices, `library_track.spotify_track_id` and `library_track.isrc`, and every recording MBID the [effective recording resolver](../apps/server/src/services/effective-recording-mbid.ts) reads.                   |
| Artist | The catalog identity, the external ID of each current provider profile and the identities of an automatic or manual Core match, including those of artists merged into it.                                                                                          |

A reference with `verified: false`, `rejected: true` or `superseded: true` is not held; its ID is blocked, and the pass never writes it. An unverified Sonovault reference is too weak to hold but is not a refusal. A value is of origin `pass` while the row that holds it carries the pass's marker (below) and nothing independent shows the library holds the same ID ([independent evidence](#independent-evidence)); every other value is the library's own. A native column the pass filled is of origin `pass` only while a marked row with the same value lists that column in `columns`.

## Identifying an item

| Basis           | Rule                                                                                                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | Every ID match reaches the same entity.                                                                                                                                            |
| `name`          | The item holds no ID, and its artist and title match exactly one entity with method `name`. Other name methods (`name-artist-part`, `release-name`, `base-name`) are not accepted. |
| `name-fallback` | The item holds IDs, none of them matched, and its artist and title match exactly one entity with method `name`. Accepted only with `--name-fallback`.                              |

Artists are never identified by name alone: a shared name cannot establish identity.

| Unresolved          | Meaning                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `no-match`          | Nothing in the database matches.                                                                           |
| `ambiguous-name`    | Several entities fit the artist and title.                                                                 |
| `ambiguous-id`      | One of the item's IDs belongs to several entities.                                                         |
| `ids-disagree`      | The item's IDs lead to different entities.                                                                 |
| `name-not-accepted` | Only a name match exists and it is not accepted: an artist, or an item with IDs when name fallback is off. |

An unresolved item gets no evidence and no selection.

### Held MusicBrainz IDs

With `--held-mbid`, a track or artist left `ambiguous-id` or `ids-disagree` can be identified by a MusicBrainz ID it already holds from one of these sources (`held-mbid.ts`, read by `readMusicBrainzIdPassHeldMbids`):

| Source             | What the library holds                                                                                                                        | Narrows                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `sonovault`        | A verified Sonovault `musicbrainz-recording` reference whose lookup was keyed by the track's own Spotify track ID (`sonovault_track_lookup`). | Always.                                                                               |
| `lastfm-scrobble`  | The recording MBID every Last.fm scrobble of the track carries.                                                                               | Only when no other recording the track's IDs reach fits it and is marked differently. |
| `lastfm-reference` | An accepted Last.fm `recording-mbid` reference.                                                                                               | As `lastfm-scrobble`.                                                                 |
| `lastfm-artist`    | The MusicBrainz ID of the artist's Last.fm catalog identity or current Last.fm profile.                                                       | Always, when it is among the artists the other IDs reach.                             |

The held MBID must match an entity, every MusicBrainz ID of that kind the item holds must lead to that same entity, and that entity must be among those the item's other IDs reach. The item is then identified with it: basis `id`, match method `held-mbid`, and the held MBID with its `source` as `match_input`; evidence and working IDs follow as for any identified item. When several sources hold a track's MBID, the strongest decides and is recorded: Sonovault, then a Last.fm reference, then scrobbles.

A recording fits a track when its name without qualifiers equals the track's title without qualifiers and the lengths differ by at most 5 seconds (or either is unknown). A Last.fm MBID may pick among unmarked duplicates (same name and disambiguation) or against recordings that do not fit, but not between versions marked differently, such as explicit and clean, mono and stereo, a remaster, an edit or a DJ-mix part.

Items the rule leaves unresolved keep their reason and are counted under the rule's own:

| Refusal                     | Meaning                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `held-mbids-disagree`       | The MusicBrainz IDs of that kind the item holds lead to different entities.                |
| `held-mbid-contradicted`    | The held MBID is not among the entities the other IDs reach. It never identifies anything. |
| `held-mbid-version-unclear` | A Last.fm MBID, and another recording that fits the track is marked differently.           |

A run with the flag writes only the items the rule identifies (their evidence, working IDs and native columns) and leaves every other item as it is, so `revert --run` removes exactly those; the plan's `writes` and `itemsGainingWorkingIds` count the same set. Albums are not affected. Without the flag, decisions, writes and the report are as before.

## Candidates

The candidates of an identified entity are (`musicBrainzLocalIdCandidateSql`):

- its own MBID (`musicbrainz`/`release-group`, `recording` or `artist`);
- every recognised external ID with its relationship type and `ended` flag;
- for a release group, the external IDs of each of its releases, each release's MBID (`musicbrainz`/`release`) and each barcode that is not empty or all zeros, each with that release as its source and the release's facts (status, formats, track count, first date, countries);
- for a recording, each ISRC (`isrc`/`isrc`).

An album that holds `musicbrainz-core`/`spotify-album` rows, which the normal Spotify lookups do not read, gets each of those values as one more `spotify`/`album` candidate of every release group its IDs identified, unless the export already links that value. Such a candidate has the release group as its source, link type `musicbrainz-core spotify-album` and no release facts. The selection order decides whether it becomes the album's working ID, which the Spotify lookups can then find.

## Selection order

For each service and kind, the pass narrows the distinct candidate values step by step. The first step that leaves one value decides and is recorded as `decidedBy`. A step that would leave none is skipped. When one value has several candidates, the one that sorts first by the `original` order supplies it. `barcode`/`barcode` and `musicbrainz`/`release` are never selected: a release group has many editions, so they stay evidence.

Albums:

1. `only`: one distinct value.
2. `library`: the library holds its own value for this service and kind. Keep the held values among the candidates (a held MBID that redirects to the entity counts as the entity's MBID). If none is a candidate, the selection is a `conflict` and nothing is chosen.
3. `release`: the album is tied to one release of the group, through a release MBID it holds that matched, or through a barcode it holds that matches exactly one release of the group. Keep that release's candidates.
4. `edition`: when the library holds tracks for the album, prefer releases with that many tracks, then the releases whose recordings carry the most of the album's track ISRCs and Spotify track IDs, if any carries one.
5. `official`: prefer links that have not ended, then `Official` releases, then releases with a `Digital Media` format. Group-level candidates stay through the release preferences.
6. `most-linked`: the value the most distinct entities point at, counting every candidate of the pair that has not ended.
7. `original`: the earliest first release date (undated and group-level last), then a worldwide (`XW`) release, then the lowest release row ID, then the lowest value.

| Step          | Example (album "Example Album" by "Example Artist", release group `00000000-0000-4000-8000-000000000001`)                                                             | Result                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `only`        | Releases `…000000000011` and `…000000000012` both link Spotify album `1111111111111111111111`.                                                                        | `1111111111111111111111`     |
| `library`     | The album already holds Spotify album `2222222222222222222222`; the releases link `1111111111111111111111` and `2222222222222222222222`.                              | `confirmed`, nothing written |
| `release`     | The album holds release MBID `…000000000012`, which matched. Release `…011` links `1111111111111111111111`, release `…012` links `2222222222222222222222`.            | `2222222222222222222222`     |
| `edition`     | The library holds 12 tracks. Release `…011` has 10 tracks and links `1111111111111111111111`; release `…012` has 12 and links `2222222222222222222222`.               | `2222222222222222222222`     |
| `official`    | Both have 12 tracks. Release `…011` is `Official` and links `1111111111111111111111`; release `…012` is `Bootleg` and links `2222222222222222222222`.                 | `1111111111111111111111`     |
| `most-linked` | Releases `…011`, `…012` and `…013`, all official digital releases of 12 tracks, link `2222222222222222222222`, `2222222222222222222222` and `1111111111111111111111`. | `2222222222222222222222`     |
| `original`    | Release `…011` (first released `2001-03`) links `1111111111111111111111`; release `…012` (`2001-05-01`) links `2222222222222222222222`; nothing else separates them.  | `1111111111111111111111`     |

Artists and recordings have no releases and use a shorter order:

1. `only`.
2. `library`, as for albums.
3. `official`: drop ended links only.
4. `most-linked`: the value with the most relationships that have not ended.
5. `original`: the lowest value in code-point order.

For example, a recording linking TIDAL track `501` (ended) and `502` gets `502` at `official`; one linking `501` once and `502` twice gets `502` at `most-linked`.

Each selection has a state: `new` (the library holds no value for the pair), `confirmed` (its own value is a candidate), `conflict` (its own value is not), `kept` (an earlier run of the pass selected the same value) or `replaced` (an earlier run selected another value). Only `new` and `replaced` selections of an allow-listed pair are written.

### Changing the order

The order is the one list `musicBrainzIdPassSelectionOrder` in `selection.ts`, with a list for albums and one for artists and recordings. Each step only narrows; reorder, replace or remove steps there, and keep `original` last so a value is always left. Update the step tests in `selection.test.ts` with it.

A re-run with a changed order moves only IDs the pass itself selected: where an earlier run's value differs from the new choice, the selection is `replaced`. The earlier pass row is removed from `provider_reference` and kept, whole, in the new row's marker under `supersedes`, with the native columns the new run cleared; the new value is then written. Reverting the new run puts the earlier row and its column back. A value the library holds of its own is never moved, and neither is a pass row with [independent evidence](#independent-evidence): that row loses the marker and becomes the library's.

The earlier row is not left in place with `superseded: true`, because several readers treat that flag as a refusal of the ID for the item (`resolveCatalogReferences` in `services/catalog-discoveries.ts` blocks the item from matching it), which would stop the same ID being accepted again.

## What is stored where

### Evidence: `musicbrainz_local_identity`

One row per item and distinct candidate (service, kind, value and supplying entity) of an identified item, for albums, tracks and artists alike. Migration `apps/server/drizzle/0099_musicbrainz_local_identity.sql`.

| Column                       | Meaning                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                         | Stable ID from the item and the candidate, so another run inserts nothing for the same pair.                                                            |
| `run_id`                     | The run that first stored the row.                                                                                                                      |
| `job_id`                     | The window's job; set to null when the job is deleted.                                                                                                  |
| `item_kind`                  | `album`, `artist` or `track`.                                                                                                                           |
| `media_item_id`, `artist_id` | The item; exactly one is set. The row is deleted with its item.                                                                                         |
| `export_name`                | The MusicBrainz export the local database was built from.                                                                                               |
| `basis`                      | `id`, `name` or `name-fallback`.                                                                                                                        |
| `match_method`               | The resolver's method for the identifying match, such as `external-id` or `mbid-redirect`; `held-mbid` for the [held-MBID rule](#held-musicbrainz-ids). |
| `match_input`                | The item's identity that matched (`service`, `kind`, `value`, and `source` for the held-MBID rule); null for a name match.                              |
| `entity_type`, `entity_mbid` | The entity the item is identified with: a release group, artist or recording.                                                                           |
| `service`, `kind`, `value`   | The candidate ID.                                                                                                                                       |
| `source_type`, `source_mbid` | The entity that carries the ID: the identified entity or, for an album, one of its releases.                                                            |
| `link_type`                  | The MusicBrainz relationship type; null for an MBID, ISRC or barcode; `musicbrainz-core spotify-album` above.                                           |
| `ended`                      | Whether the relationship has ended.                                                                                                                     |
| `created_at`                 | When the row was stored.                                                                                                                                |

Unique on (item, `service`, `kind`, `value`, `source_mbid`); indexed on `run_id` and on (`service`, `kind`, `value`).

### Working IDs

Only these pairs become working IDs (`musicBrainzIdPassWorkingIds` in `persist.ts`). Each is written as a `provider_reference` row with `provider` = service and `reference_type` = kind, except ISRCs.

| Item  | Service / kind                                                   | Read by                                                                                                                     |
| ----- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Album | `spotify` / `album`                                              | Catalogue discovery (`resolveCatalogReferences`), album imports (`findAlbumCandidates`), the header link and playback       |
|       | `tidal` / `album`                                                | Provider identification (`hasProviderIdentifier`) and the TIDAL album adapter                                               |
|       | `discogs` / `master`, `discogs` / `release`                      | Provider identification (Discogs) and album match identities                                                                |
|       | `lastfm` / `url`                                                 | Provider identification (Last.fm album URL)                                                                                 |
|       | `rym` / `rym-url`                                                | Provider identification and the Serply Rate Your Music lookup                                                               |
|       | `musicbrainz` / `release-group`                                  | `typedMusicBrainzReference` and `resolveCatalogReferences`                                                                  |
|       | `applemusic` / `album`, `deezer` / `album`, `bandcamp` / `album` | No lookup yet                                                                                                               |
| Track | `musicbrainz` / `recording`                                      | The effective recording resolver and `typedMusicBrainzReference`                                                            |
|       | `spotify` / `track`                                              | Track browse links, catalogue discovery, `library_track.spotify_track_id`                                                   |
|       | `tidal` / `track`                                                | Track browse links, TIDAL similar and TIDAL track matching                                                                  |
|       | `isrc` / `isrc`                                                  | Written through `recordTrackIsrcs` as `musicbrainz` / `isrc`; read by the track ISRC expression and similar-library matches |
|       | `lastfm` / `track-url`                                           | Track browse links                                                                                                          |
|       | `applemusic` / `track`, `beatport` / `track`                     | Sonovault track lookup                                                                                                      |
|       | `deezer` / `track`, `bandcamp` / `track`                         | No lookup yet                                                                                                               |

Each row is not primary and carries the pass's marker in its metadata:

```json
{
  "musicBrainzLocal": {
    "runId": "example-run",
    "jobId": "job-1",
    "exportName": "20260101-000000",
    "basis": "id",
    "method": "external-id",
    "entity": {
      "entityType": "release-group",
      "mbid": "00000000-0000-4000-8000-000000000001"
    },
    "source": {
      "entityType": "release",
      "mbid": "00000000-0000-4000-8000-000000000011"
    },
    "linkType": "streaming",
    "ended": false,
    "decidedBy": "official",
    "columns": ["album.spotify_url"],
    "supersedes": []
  }
}
```

`supersedes` holds the earlier runs' rows this row replaced: each entry is the whole earlier row (`id`, `provider`, `referenceType`, `externalId`, `isPrimary`, `metadata`) and the `columns` this run cleared.

An ISRC row also has `source: "musicbrainz-local-id-pass"` and `recordedAt`.

When a new Spotify album or track row is inserted, the pass also fills the native column if it is empty: `album.spotify_url` (as the Spotify album address) or `library_track.spotify_track_id`. A track column is filled only when no other track holds that ID and no other track in the window takes it. `columns` lists what was filled.

The album write checks the exact Spotify release after taking the shared catalogue write lock. An accepted Spotify reference or native URL on a different album blocks the new reference and URL, including claims from earlier windows, outside the library, on hidden records or set aside in a release review. When multiple albums in one window would claim the same release, the pass leaves every proposed claim in evidence. The `blocked` count includes each skipped write. A blocked replacement preserves the earlier Spotify reference, and the proposed ID appears in Sources under **From MusicBrainz** without a working ID.

A release-level ID can reach an album identified only at the release-group level: the selection order picks it from the group's releases, and `source` records the release that supplied it.

In Sources under **From MusicBrainz**, **Also on another album** opens the competing record’s Sources when an unused Spotify ID also appears in that album’s stored claims or evidence.

### Evidence only

These are stored in `musicbrainz_local_identity` and nowhere else:

- every pair not in the table above, such as `discogs`/`artist`, `wikidata`/`entity` or another streaming service;
- barcodes and release MBIDs;
- everything for artists: the app keeps artist IDs in provider profiles and catalog identities, which claim and merge artists, so a pass row would bypass those rules;
- `confirmed`, `conflict` and `kept` selections.

## In the app

`GET /api/v1/media/{id}/musicbrainz-local-ids` (`services/musicbrainz-local-identities.ts`, contract `packages/schemas/src/musicbrainz-local-identities.ts`) reads what the pass stored for an album or track. It sends no request to the local database, so it works on the hosted app. It returns:

- `identified`: the entity the item was identified with, its match method and basis; null before the pass reached the item.
- `ids`: one entry per distinct service, kind and value in `musicbrainz_local_identity`, with its address where one can be built (`externalIdUrl` in `packages/schemas/src/external-id-url.ts`), every entity that supplied it (type, MBID, relationship, whether the link has ended, export), and `workingId`: `library` when the library holds the value of its own, `pass` with the deciding step and supplying entity when the pass wrote it, null otherwise.
- `musicBrainz`: for an album, a release group MBID, else a release MBID, from the library's references, a MusicBrainz Core match or the evidence.

An album's **Sources** tab adds the IDs to the row of their service (barcodes and MBIDs under MusicBrainz), creating a row for a service the app has no provider for, such as Apple Music, Deezer or Bleep. The open row has a **From MusicBrainz** block: the entity the album was identified as, the export, and a table with one line per ID and supplying entity: the ID (linked to the service), Working ID (`Selected · <step>` or `Library's ID`), Supplied by (the release or release group, linked to MusicBrainz), Relationship, Ended and Type. The row's link opens the working ID, or the only ID when there is no working ID.

The album **header** shows a service link for each album reference it can address (`albumReferenceLinks` in `apps/web/utils/media-browse-links.ts`), which includes the working IDs the pass wrote, and the MusicBrainz link whenever `musicBrainz` is set. A provider with a rating opens from its rating instead, as before.

For example, an album "Example Album" identified only by its release group, whose one release links Spotify album `1111111111111111111111`, Apple Music album `100` and Bleep release `300`: Sources shows the Spotify and Apple Music rows with `Selected · Only value` and Bleep with no working ID (Bleep is evidence only), each supplied by that release; the header shows Spotify, Apple Music and MusicBrainz.

Only allow-listed pairs record a selection, so an evidence-only service with several values shows them all with none marked. Track and artist Sources do not show these IDs yet; the route already answers for tracks.

## Guarantees

- The pass never updates or deletes a row without its marker and never overwrites a native column that holds a value. An ID the library holds with [independent evidence](#independent-evidence) is never replaced or removed; see [what a revert cannot see](#what-a-revert-cannot-see) for the exception.
- It never writes an ID the library refused: a blocked reference ID (above) or an album match rejection for that provider.
- Writes are checked again in the job's transaction. If the library gained its own ID for the pair since the plan, or another run wrote one, the write is skipped and counted as `stale`. The same applies to a proposed Spotify write when its album has since been hidden. A refused ID or a competing Spotify album write is counted as `blocked`.
- A second run, with the same or a new run ID, writes nothing: evidence and reference rows have stable IDs and are inserted with `on conflict do nothing`, and a value already held is not written again.

### A later provider scrape

A scrape of a provider replaces that provider's references on the item (`replaceProviderReferences` in `services/provider-state.ts`), including rows the pass wrote under that provider. The rows the scrape saves carry no marker, so the pass treats them as the library's own from then on: a later run confirms or reports them and never moves them.

## Command

```sh
corepack pnpm --filter @repo/server musicbrainz-local:id-pass <command> [options]
```

It needs the app database configured as for other server commands and `MUSICBRAINZ_LOCAL_DATABASE_URL` pointing at the local database (see [setup](musicbrainz-local-database.md#requirements-and-setup)).

| Command                         | Effect                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan [--report <file>]`        | Dry run: reads each window of the library in its own read-only transaction, closed before the local database resolves the window; writes nothing and creates no jobs. Prints a summary; `--report` writes the full JSON report. |
| `apply --run <id>`              | Creates one task job per window until each kind is exhausted, printing a line per window. Stops at the first job that does not succeed.                                                                                         |
| `status --run <id>`             | The run's jobs by status, its evidence rows, its working IDs by provider and reference type, the earlier IDs it replaced, and its rows later runs replaced.                                                                     |
| `revert --run <id> [--confirm]` | Without `--confirm`, counts what the revert would remove and rolls back. With it, removes the run.                                                                                                                              |

| Option            | Default              | Meaning                                                                                       |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `--kinds <list>`  | `album,artist,track` | Kinds to pass over, in this order.                                                            |
| `--window <n>`    | `5000`               | Items per window, at most 20000.                                                              |
| `--name-fallback` | off                  | Accept an exact, unique name match for an album or track whose IDs MusicBrainz does not know. |
| `--held-mbid`     | off                  | Apply the [held-MBID rule](#held-musicbrainz-ids) to ambiguous tracks and artists.            |
| `--limit <n>`     | none                 | Stop after `n` items of each kind, for a small trial.                                         |

Run IDs may contain letters, digits, `.`, `_` and `-`. `--report` is only for `plan`, and its file must not already exist.

### Running a pass

1. Run `plan` with `--report` and read the report. The plan reads only the app database, so it works before the migration is applied.
2. Apply the migration that creates `musicbrainz_local_identity` (`corepack pnpm --filter @repo/server migrate`) before `apply`.
3. Run `apply --run <id>`, first with a small `--limit` if you want a trial, then without it. Re-running `apply` with the same run ID goes through every window again and writes only what is missing.
4. Check with `status --run <id>`.

A run with the held-MBID rule, restricted to the kinds it affects, and its undo:

```sh
corepack pnpm --filter @repo/server musicbrainz-local:id-pass plan --kinds track,artist --held-mbid --report /tmp/held-mbid-plan.json
corepack pnpm --filter @repo/server musicbrainz-local:id-pass apply --run held-mbid-2026-12-05 --kinds track,artist --held-mbid
corepack pnpm --filter @repo/server musicbrainz-local:id-pass revert --run held-mbid-2026-12-05 --confirm
```

The revert removes the run's evidence and working IDs as for any run.

`apply` runs on the machine that has the local database. Each window is a real task job (`musicbrainz-local-id-pass`, provider `musicbrainz`) that runs in-process in the command, as a [job run in the request](job-worker.md#jobs-run-in-the-request): it is inserted running, planned and written before the next window starts, and its row is the window's record. The job is refused when `MUSICBRAINZ_LOCAL_DATABASE_URL` is unset, the runtime is not Node, or MusicBrainz is halted or cooling down. The paired local worker is an HTTP proxy without database access, so it cannot carry the pass, and the hosted runtime has no local database: it reaches the local database only for [new and changed items](#new-and-changed-items), through the lookup service.

Jobs list a window as "MusicBrainz ID pass · albums" (or artists, tracks), counted as windows. Artist windows appear with the artist jobs. Each job stores its counts, the next cursor, the export name and `written`: `evidence`, `references`, `columns`, `superseded`, `clearedColumns`, `referencesKeptAsLibrary`, `stale` and `blocked`.

### Reverting a run

`revert --run <id> --confirm`, for each reference row whose marker names the run:

- when the library also holds the ID by [independent evidence](#independent-evidence), removes only the marker; the row and native columns stay as the library's (`referencesKeptAsLibrary`);
- otherwise deletes the row (`references`) and clears each native column it filled while the column still holds its value (`columns`), then puts back every earlier run's row it had replaced and refills the column that row had filled when the column is empty (`restored`, `restoredColumns`).

A later run's row that had replaced one of this run's rows drops that entry from `supersedes`; nothing else of the later run changes. The run's evidence rows are deleted (`evidence`) except those that back a working ID another run still holds for the same item, service, kind and value (`evidenceKept`): evidence rows are keyed without the run, so the first run to see a candidate owns its row.

It leaves the run's jobs, rows of other runs, native columns that no longer hold the run's value and rows a provider scrape has since replaced. Without `--confirm` it runs the same revert and rolls it back, printing the same counts.

#### Independent evidence

Before it deletes or replaces one of its own rows, the pass looks for any of these traces that the library holds the same ID for the same item:

- the native column holds the value and the row's `columns` does not list it;
- another accepted reference of the item holds the ID under any spelling the pass reads (legacy `spotify` or `spotify_album` types, Core `<service>-<kind>` rows, Sonovault rows, `recording-mbid`, and so on), or another source of a recording MBID the effective recording resolver reads;
- a manual reference choice (`provider_reference_override`) names it;
- a provider snapshot of the item from the same provider lists the same reference type and ID;
- a catalog observation of the item carries the ID anywhere in its details.

#### What a revert cannot see

Most app writers insert references with `on conflict do nothing`. When the app records an ID the pass already wrote, under the same provider and type, its insert changes nothing and leaves no trace on the row. If the app left none of the traces above either, the revert removes the ID. The app records it again the next time it reads that source; until then the item lacks that ID. A revert therefore guarantees to remove only rows that still carry the pass's marker, not that every removed ID was the pass's alone.

## New and changed items

When an album, track or artist is added, or gains an identifier the pass reads, a trigger marks it, and the hosted app's five-minute maintenance run looks it up on the local database through the [lookup service](musicbrainz-local-database.md) and writes what the pass decides. Rules and storage are the pass's own: the same task, decisions, writes, `status` and `revert`.

### Marks

`musicbrainz_id_pass_dirty` holds one row per mark: a `key` in mark order, the item `kind` (`album`, `track` or `artist`) and the item ID (a media item or an artist). Marks are not unique, so writers never wait on each other. Migration `apps/server/drizzle/0114_musicbrainz_id_pass_dirty.sql` adds the table and the triggers and changes no existing row.

One function, `mark_musicbrainz_id_pass_dirty()`, serves every trigger. Inserts, and deletes from an album's track list, are statement-level triggers that read the transition table, as the [device feed](handoff.md#device-feed)'s do. PostgreSQL allows no transition table on a trigger with a column list, so updates are row-level triggers on the columns the pass reads, with a `WHEN` condition that compares old and new values without calling the function: an update that changes no identifier costs nothing.

| Source the pass reads (`library.ts`)                         | Trigger                                                                                                                        | Marks                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Albums (`album`), `album.spotify_url`                        | Insert; update of `spotify_url` to a new value                                                                                 | The album                                                         |
| Tracks (`library_track`), `spotify_track_id`, `isrc`         | Insert; update of `spotify_track_id` or `isrc` to a new value                                                                  | The track; on update also each album listing it                   |
| An album's track count and its tracks' identifiers (`track`) | Insert, delete; update of the album or the track                                                                               | The album                                                         |
| References (`provider_reference`)                            | Insert; update of the item, provider, type or ID, or of `verified`, `rejected`, `superseded` or `matchedEdition` in `metadata` | The album or track; for an ISRC also each album listing the track |
| Manual reference choices (`provider_reference_override`)     | Insert; update of the item, provider, type or ID                                                                               | The album or track                                                |
| Artists, catalog identities and merges (`artist`)            | Insert; update of `catalog_provider`, `catalog_external_id` or `merged_into_id`                                                | The artist, or the artist it is merged into                       |
| Current profiles (`artist_provider_current_state`)           | Insert, and update of `latest_snapshot_id`, when the profile's external ID is new                                              | The artist, or the artist it is merged into                       |
| Core matches (`musicbrainz_core_match`)                      | Insert; update of `status`, the evidence's identities or the target, while the status is `automatic` or `manual`               | The artist, or the track                                          |

The pass's own writes mark nothing: a reference row carrying its marker, and a native Spotify column set to the value of such a row. A `revert` deletes rows and clears columns, which mark nothing, so reverted items stay as they are until something marks them again or the next bulk pass. A scrape that saves an item's references again marks it; the pass then writes nothing new for it.

No trigger covers these sources; the next bulk pass catches changes to them:

- deletes, other than tracks leaving an album, and `TRUNCATE`;
- titles and artist credits (`media_item`, `media_credit`, artist names), which name matches read;
- a track's length (`library_track.duration_sec`), the Last.fm scrobbles and track sources that supply scrobble MBIDs, and Sonovault lookups (`sonovault_track_lookup`), which the held-MBID rule reads;
- provider snapshots and catalog observations, which decide only whether a value is the pass's or the library's;
- hidden legacy albums and library membership.

### The maintenance step

`refreshMusicBrainzIdPassForMaintenance` (`apps/server/src/services/musicbrainz-id-pass/pending.ts`) runs in each maintenance run as `database.musicbrainz-id-pass-maintenance`, before the device feed; the Node job worker runs it with its other maintenance steps. Each run:

1. Returns at once when nothing is marked.
2. Returns, leaving the marks, when the lookup is not configured or not reachable (`readMusicBrainzLocalLookupStatus`), or when MusicBrainz is halted or cooling down.
3. Reads a page: the kind of the oldest mark and up to 200 items of that kind in the order of their first mark, from at most 1,000 marks. It creates one ID pass task job for the page, which runs to its end in the same invocation, as `apply` runs a window.
4. Repeats until nothing is marked, 10 pages were created or 60 seconds have passed, and stops at the first page that does not succeed.

A page job (`runMusicBrainzIdPass` with the page's options: `runId`, `kind`, `ids`, `nameFallback: false`, `heldMbid: true` and the keys of the marks it read) reads its items by ID (`readMusicBrainzIdPassItemsById`, the window reader's statement with an ID list) and, for tracks and artists, their held MBIDs. It asks the lookup (`lookupMusicBrainzLocalIdPass`, up to 20 seconds), decides with `decideMusicBrainzIdPassResolved` and, in its finishing transaction, writes with `persistMusicBrainzIdPassDecisions` and deletes the marks it read. A mark made while the job ran has a later key and stays for the next page. An item that no longer exists, a hidden legacy album or a merged artist is not looked up; its marks go with the page.

The held-MBID rule is on and name fallback is off. A page writes every decision: the rule only identifies items left `ambiguous-id` or `ids-disagree`, which a run without the rule leaves unresolved and writes nothing for, and every other item is decided as without the rule. A page therefore writes what a normal run followed by a `--held-mbid` run writes for the same items.

### When the lookup is away

- Not configured or not reachable before a page: no job is created, nothing is written and the marks stay for the next run.
- The lookup times out or answers with an error during a page: the job fails with the reason (for example `The MusicBrainz lookup did not answer (timeout). The items stay marked.`), writes nothing and leaves the marks. The run stops there, and the next run starts again from the oldest marks, so a page that keeps failing fails one job per run and the items marked after it wait behind it.
- An invocation ends before its page job finishes: the job stays `running`. A later run that reads the same first mark gets that job back, as any task run in the request does, and stops, so those marks wait until the next UTC day gives pages a new run ID.

### Runs and revert

Pages of one UTC day share the run ID `hosted-<date>`, for example `hosted-2026-12-10`, which is also their jobs' batch. Jobs list them as "MusicBrainz ID pass · albums" (or artists, tracks), as windows. To see or undo a day's writes:

```sh
corepack pnpm --filter @repo/server musicbrainz-local:id-pass status --run hosted-2026-12-10
corepack pnpm --filter @repo/server musicbrainz-local:id-pass revert --run hosted-2026-12-10 --confirm
```

## Report

`plan` prints a summary per kind and the predicted writes. `--report` writes the full report, which contains library titles and IDs: keep it outside the repository.

| Field                    | Contents                                                                                                                                                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exportName`             | The local database's export.                                                                                                                                                                                                                   |
| `kinds`                  | Per kind: `items`; `resolved` by basis; `unresolved` by reason; `nameNotAccepted` split into items with unknown IDs and a unique name, and artists; `heldIdentities` (none, one, several); `itemsGainingWorkingIds`; and time spent per stage. |
| `selections`             | Per `<item kind> <service>/<kind>`, under `workingIds` (allow-listed pairs) or `evidenceOnly`: counts by state and by deciding step.                                                                                                           |
| `conflicts`              | Counts and examples of `ids-disagree`, `ambiguous-id` and `ambiguous-name`, and `libraryNotCandidate` per pair: items whose own value is not a candidate.                                                                                      |
| `ownedAlbumsDecidedLate` | Owned albums whose new, kept or replaced value was decided by `most-linked` or `original`, by pair, for `spotify`/`album`, and across services.                                                                                                |
| `releaseGroups`          | Release groups identified for both an owned album and shadows, and groups identified for several owned albums.                                                                                                                                 |
| `coreSpotifyAlbums`      | Albums with `musicbrainz-core`/`spotify-album` rows, the number of rows, and albums that gain a Spotify album ID from one.                                                                                                                     |
| `writes`                 | Predicted evidence rows, working IDs and native columns. `apply` can write fewer after its checks in the transaction.                                                                                                                          |
| `heldMbid`               | With `--held-mbid` only: per kind and source, items the rule identified, and per refusal a count and up to 20 item IDs.                                                                                                                        |
| `elapsedMs`              | Time the plan took.                                                                                                                                                                                                                            |

Counts are complete; each example list keeps at most 20 items. Unless stated, counts are split into `owned` and `shadow`.

## Tests

- `apps/server/src/services/musicbrainz-id-pass/selection.test.ts`: identification rules and every step of both orders.
- `apps/server/integration/musicbrainz-id-pass-resolve.integration.ts`: the resolver against the synthetic local database fixture.
- `apps/server/integration/musicbrainz-local-identities.integration.ts`: the read route on synthetic albums (release-level links of an album known only by its release group, two candidates decided at different steps, an ended link).
- `apps/server/src/lib/external-id-url.test.ts`: every address `externalIdUrl` builds parses back to the same ID; `apps/web/utils/media-browse-links.test.ts`: the header links for working IDs.
- `apps/server/src/services/musicbrainz-id-pass/held-mbid.test.ts`: the held-MBID rule for each source and refusal, and decisions without the flag.
- `apps/server/integration/musicbrainz-id-pass-held-mbid.integration.ts`: the rule on synthetic library rows (a Sonovault reference keyed by Spotify ID and one keyed by ISRC, scrobbles among duplicates, a marked version and a contradicted MBID, a Last.fm artist profile), the dry run with and without the flag, and an apply through jobs that its revert undoes exactly.
- `apps/server/integration/musicbrainz-id-pass.integration.ts`: dry run, writes, lookups reading written IDs, a second run, revert, the task job, replacement, reverting a replacing run and the run it replaced, and IDs kept because the library also holds them.
- `apps/server/integration/musicbrainz-id-pass-pending.integration.ts`: [new and changed items](#new-and-changed-items): each covered write marks and unrelated updates and the pass's own writes do not; the reader by ID against the window reader; the maintenance step writes what a normal and a held-MBID bulk run write for the same items, removes the marks it read and keeps one made meanwhile; no job while the lookup is not configured or unreachable; a failed page that writes nothing and is asked again on the next run; a second pass that writes nothing; a revert of a hosted day that marks nothing.
