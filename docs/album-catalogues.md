# Album reference catalogues

An ordinary existing-album job looks for Discogs or MusicBrainz catalogue evidence. Its job item and provider snapshot retain the selected records, revision, snapshot date and missing fields. The Sources refresh action and explicit date-based re-scrapes request live provider data. Live requests use the provider's existing queue, request limits and response history. A successful reference-only lookup preserves the last live scrape date.

Discogs publishes edition and master data separately. The reader range-reads the pinned release or master and verifies the main edition when it follows a master. Editions carry credits, country, labels, catalogue numbers, formats and track positions. Community ratings, have/want counts and artwork require live data when those fields are missing. A stored community observation belongs to its original pressing. The reference record and the API response each retain their provenance. [Discogs catalogue](https://data.discogs.com/) · [Pinned Parquet release tables](https://huggingface.co/datasets/tompipe/discogs/tree/5089b90a286d618013773dfde0b82a5235760a2a/data/releases)

MusicBrainz core supplies group and edition identities, credits, dates, group series memberships and typed URL relationships. Tags and genre assignments fall outside core. When these are missing, the job uses the resolved group ID for a live MusicBrainz lookup. Multiple pressings can share a barcode or belong to the same group. An edition-specific streaming ID needs edition evidence. Opening or importing a full series or Discogs list remains an explicit action. [MusicBrainz dump contents](https://musicbrainz.org/doc/MusicBrainz_Database/Download) · [Pinned core tables](https://huggingface.co/datasets/tompipe/musicbrainz/tree/b14e528dae8c46c081d663b27a90319611432d84)

When the album lacks a Discogs ID, its barcode can locate candidate pressings in the public code index. Catalogue numbers share that index, so the reader checks the original barcode, artist and title on the release before selecting it. Without a barcode, a unique MusicBrainz group link can identify a Discogs master when the artist and title agree. Ambiguous or incomplete results follow the provider's usual matching rules. [Discogs barcode index](https://huggingface.co/datasets/tompipe/discogs-tagindex/tree/0a69e566fc754c821b9f8d6eebb9a33e2b4355fe)

A corroborated edition can supply a Spotify or TIDAL album URL. The MusicBrainz record supplies the album facts and the relationship evidence. Where a live Spotify result is requested, an exact ID can save the album search. Spotify still supplies its market-dependent album response, track pages, playback and account data. Artist and recording URLs cannot identify a particular album edition.

The complete pinned edition URL packs supply Discogs release IDs and exact Last.fm and Rate Your Music album URLs even for editions outside the expanded detail selection. The reader checks the album's source snapshot, release group and exact edition. Release-group links remain separate evidence. A stored link supplies an address and leaves the provider's fetch history unchanged. [Build and publication commands](../apps/server/scripts/album-catalogue/README.md#edition-url-packs)

A forced album refresh starts with a usable destination ID and makes no reference reads to decide where to send that request. If it has only a supported typed foreign ID, Core can identify the live destination without a title search. The provider still supplies the response and is checked against the linked album. A proven link that fails the live check stops the request. Missing mappings follow the provider's ordinary lookup rules. After a successful fetch, the separate Core discovery step can inspect newly received IDs using the same pinned reader when available. The current job attempt retains the resolved address for offline replay, and the saved HTTP response evidence retains each attempt's actual request path. [Forced album address](../apps/server/src/services/forced-album-address.ts)

## Storage and refresh

Discogs reads immutable public Parquet ranges over HTTPS. The full catalogue stays with its publisher. A cold read includes a shard footer and the matching row group. For three public sample records the transfer was roughly 0.5–1.3 MB per record plus the small shard index. A local Worker using direct HTTPS read a public 11-track pressing in 3.7 seconds with an empty cache. A warm worker can reuse the record, index and footer.

MusicBrainz uses a compact read-only index. Its published MBID index locates individual rows, but an album also needs joins to credits, URL relationships and series. A separate build does those joins once. The hosted API reads immutable packs through its private R2 binding. Self-hosted Node can read the same packs from the directory named by `MUSICBRAINZ_CATALOGUE_DIRECTORY`. A missing or unavailable reference follows the normal provider lookup. Neither builder nor publisher connects to the library database. The job saves evidence only for the item being scraped.

1. Build a checked revision from the [index builder instructions](../apps/server/scripts/album-catalogue/README.md). The sample option builds a subset for verification.
2. Run `python3 apps/server/scripts/pack-album-catalogue.py <revision-directory> <packed-directory>` from the repository root. This creates content-addressed packs and writes `current.json` after packing finishes.
3. For the hosted reader, provision its configured private Standard bucket and use the same packing command with `--publish` for a complete build. It uploads the packs first and replaces `current.json` last. A running lookup pins one manifest. A failed pack upload leaves the old pointer active.
4. Save the previous manifest for rollback. After its readers finish and its rollback window closes, remove only packs absent from the active and retained manifests. Retained revisions incur storage charges for the distinct packs they keep.

The 28 November 2026 build reads 2.57 GB of source Parquet and produces 6.53 GB (6.08 GiB) across 256 packs. The projection took about 16½ minutes with the inputs cached. Packing needs another 6.53 GB of local scratch space. The index covers 4.67 million public groups, 5.97 million editions, merged identifiers and 10.82 million candidate keys. A full refresh writes 256 packs and one manifest. PostgreSQL holds only the usual item evidence.

A [local MusicBrainz database](musicbrainz-local-database.md), built from the full export, is the local source that later work reads MusicBrainz IDs, series and external IDs from. Only the [MusicBrainz ID pass](musicbrainz-id-pass.md) and the [MusicBrainz series pass](musicbrainz-series-pass.md), each run from a command on the machine that holds it, read it; the packs above remain the hosted reader.

Each MusicBrainz album lookup reads one manifest. A key that hits requires two further range reads. In this build the sidecar range averages 398 KiB and the compressed record averages 222 bytes. Repeated keys within the album share the result. R2 Standard includes 10 GB-month of storage, 10 million reads and 1 million writes per account each month. At the published rate of US$0.015 per GB-month, one revision costs about US$0.10 per month if fully billable. Extra reads cost US$0.36 per million and extra writes US$4.50 per million, subject to billing-unit rounding. Egress is free. [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Core artist and recording lookups

The artist and audio recording index uses its own manifest under `core-entities/`. The 28 November 2026 full build contains 40,779,443 recordings and 3,054,886 artists. Including redirects and bounded candidate lists, the 94,680,001 keys occupy 20.54 GB in 256 packs. Building the full entity index took 23 minutes 32 seconds with the source data available locally. The separate manifests let a reader pin the relevant revision throughout a batch. Building or replacing either index performs zero library writes. [Builder and publication commands](../apps/server/scripts/album-catalogue/README.md)

The reader hashes each normalized key, groups requests by shard and binary-searches the shard's sidecar for the exact hash. It deduplicates simultaneous reads, caches hits and misses, and limits a reader to four concurrent range requests. A title-and-artist or alias lookup returns bounded candidates for verification. It provides no general typo, substring or nearest-neighbour search. The matcher checks complete credit order, recording duration when known and edition evidence as applicable. A shared artist name alone yields manual suggestions. [Reader](../apps/server/src/services/album-catalogue.ts) · [Matching rules and actions](music-identity-flows.md)

A local benchmark on the full entity pack submitted the same 128 artist and recording inputs ten times to fresh readers, then repeated each page on its warmed reader. It included 32 repeated inputs and 102 distinct lookup keys, and produced 80 matches and 48 misses or rejections. The cold median was 35.80 ms (p95 76.36 ms), about 3,575 inputs per second. A cold page used 173 manifest or range reads and 138,654,799 bytes. The warm median was 2.05 ms (p95 2.52 ms), about 62,415 inputs per second, with zero storage reads. These timings measure local lookup and match computation with the operating system's file cache available. Network round trips, Worker execution limits, cache lifetimes, and application database writes affect hosted throughput.

An independent 1,000-entry synthetic album-key workload used 1,579 reads and 321.5 MB on a cold reader, with 92.6 ms median latency. Its warmed median was 2.08 ms. Repeated batches with different keys can evict cached sidecars. Core-only lookup makes zero live music-provider requests. R2 storage, operations, and Worker resources have their own limits. [Reproducible album-key benchmark](../apps/server/scripts/benchmark-musicbrainz-catalogue.ts) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Core series membership

A MusicBrainz release or release-group series opens with its full pinned roster in Collections. Grid, List and Table show the source title, credit and series position. **Source number** preserves the literal MusicBrainz value, including a year, decimal, tie or text label. It may be absent. **Series position** counts occurrences in source order. The same album can occur more than once. The album badge’s evidence shows each source relationship, its link order and its original number alongside any stored collection position.

Search and sorting apply across the roster. **In library** restricts it to linked library albums. **Outside library** includes open matches and linked albums outside the library. The **No confirmed Spotify link** filter and its bulk lookup operate on saved collection albums. The series catalogue retains its own roster for each entity type.

Select a linked title to open the local album. **Linked album** opens its matching evidence and Undo action when available. Selecting an open match opens the source album inside Media Manager with its original rank, credit and pinned Core data. Its MusicBrainz link is a separate source action. Reading the collection leaves library membership and match decisions unchanged.

The album's **Collections** badges combine saved memberships with typed release and release-group relationships from the pinned snapshot. Open the sources button on a badge to inspect the provider, source rank and underlying relationship or saved membership. Exact editions retain their own relationships. A group relationship can also appear on an identified edition of that group.

Collection rows prefer the local album's stored artwork and date. The pinned record supplies its original partial release date and may identify an edition with artwork in the Cover Art Archive. A positive availability flag provides a thumbnail reference. The image is served by the archive and a front image can be unavailable.

The `series-members/` pack uses one key per 50-entry page, `series:<MBID>:<page>`. Its complete manifest must agree with the MusicBrainz directory's snapshot date and source revision. An empty series has an explicit first-page record. If the reader cannot find the requested page in the pinned pack, it reports the source list as unavailable. The collection's source count uses the first page without running album matching. Browsing and counting make no live MusicBrainz requests.

### Bulk album-series import

`apps/server/scripts/import-core-album-series.ts` runs the normal Core collection scan for an approved set of release-group and exact-release series. Configure the app database and `MUSICBRAINZ_CATALOGUE_DIRECTORY` through the usual runtime configuration. For queued work, the deployed worker must support pinned series imports. With `--process-now`, the CLI uses the current checkout and processes one job at a time under a direct database connection's lease. It checks the complete album identity pack and series roster pack before claiming a job.

1. Run `plan` with `--eligibility`, `--plan`, `--revision`, `--mirror-commit` and `--snapshot-date`. The eligibility NDJSON contains one record per directory series with `seriesId`, `entityType`, `eligible` and `reason`. The command checks its coverage against the directory, reads the first pinned page for each eligible album series and writes a new plan file. It reports eligible, existing and empty series plus source rank and receipt counts.
2. Run `canary` with the same `--eligibility` and `--plan` paths, `--group-canary <series ID>` and `--release-canary <series ID>`. Choose small, nonempty examples. After the worker finishes, run the command again to verify both stored source receipts, matching decisions and collection memberships. This reuses an existing successful publication from the same pin when the complete receipt set is present.
3. Run `apply` with the same plan, eligibility and canary arguments. Use the returned `nextOffset` for the next window. `--limit` controls each queue window. Use `status` with the same plan and eligibility to verify the published windows. Rechecking a completed window leaves the same-pin publication intact. Inspect failed jobs before using `--retry` with their window.

Pass `--process-now` with both `canary` and `apply` to publish and verify locally. `--parallel 4` overlaps job setup and source receipt staging while keeping album publication serial. Add `--all` to `apply --process-now` to continue through verified windows automatically. Resume at the last unfinished offset if the process is interrupted. The next local lease can recover its interrupted jobs and resume their retained scans. Create a fresh plan and verify both canaries again when changing the roster revision.

Use `apply --process-now --batch-empty --empty-only --all` for the empty roster subset of the same plan. In this mode the offset counts only planned empty series. Use the same `--empty-only` flag with `status` when checking those offsets. Both ordinary canaries still come from the complete plan.

`--batch-new-shadows` enables grouped publication for a bounded prefix of single-page series. The common matcher must prove that each member can create a new outside-library album. Series with protected decisions, possible local owners, repeated source identities or overlapping match keys continue through the normal jobs. Each published series keeps its own job and raw page receipt.

After the normal group and release canaries pass, use a small window to exercise grouped publication.

```sh
pnpm --filter @repo/server exec tsx scripts/import-core-album-series.ts apply \
  --eligibility "$eligibility" --plan "$plan" \
  --group-canary "$group_canary" --release-canary "$release_canary" \
  --process-now --parallel 4 --batch-new-shadows --offset "$offset" --limit 4

pnpm --filter @repo/server exec tsx scripts/import-core-album-series.ts status \
  --eligibility "$eligibility" --plan "$plan" --offset "$offset" --limit 4
```

`batchedShadows` counts series published through the grouped path. `verified` counts series with a completed job, publication and complete pinned receipt set. Use `nextOffset` to resume after the verified window. The edition address archive for the plan's snapshot is required when a window contains nonempty exact-release series.

A grouped window defers while another transaction is writing to its identity inputs. Foreground imports retry such contention and resume staged pages when a regular publication detects that another writer claimed a proposed MusicBrainz identity. If the contention persists, `nextOffset` points to the unfinished window.

Each queued job checks the pin before reading additional pages or publishing. The collection and membership decisions are saved together, with a retained raw Core response for each page. An empty eligible series saves a collection with a first-page receipt. Existing library identities, rank decisions and protected fields follow the same matching rules as the individual scan.
