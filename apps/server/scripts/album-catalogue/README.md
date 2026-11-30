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
