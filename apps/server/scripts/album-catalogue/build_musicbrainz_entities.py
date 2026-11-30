# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.5.1", "numpy==2.4.4", "pyarrow==25.0.1"]
# ///
"""Build MusicBrainz Core recording and artist lookup packs beside the album packs."""

import argparse
import json
import re
from pathlib import Path
from shutil import rmtree
from tempfile import TemporaryDirectory

import duckdb
import pyarrow
from build_musicbrainz import public_url, register_batch, search_name, write_query
from catalogue_packs import CORE_ENTITY_LANE as ENTITY_LANE
from catalogue_packs import pack_shards, write_pointer
from musicbrainz_source import PINNED_REVISION, fetch_source
from shard_index import ShardIndex

ENTITY_TABLES = (
    "artist",
    "artist_alias",
    "artist_credit_name",
    "artist_gid_redirect",
    "isrc",
    "l_artist_url",
    "l_recording_url",
    "link",
    "link_attribute",
    "link_attribute_type",
    "link_type",
    "recording",
    "recording_alias",
    "recording_gid_redirect",
    "url",
)

SERVICE_PATHS = {
    ("recording", "spotify"): re.compile(r"/track/([A-Za-z0-9]{22})/?"),
    ("artist", "spotify"): re.compile(r"/artist/([A-Za-z0-9]{22})/?"),
    ("recording", "tidal"): re.compile(r"/(?:browse/)?track/([0-9]{1,20})/?"),
    ("artist", "tidal"): re.compile(r"/(?:browse/)?artist/([0-9]{1,20})/?"),
}
SERVICE_HOSTS = {
    "spotify": {"open.spotify.com"},
    "tidal": {"tidal.com", "listen.tidal.com"},
}


def native_service_id(value: str) -> str | None:
    kind, provider, address = value.split(":", maxsplit=2)
    pattern = SERVICE_PATHS.get((kind, provider))
    if not pattern:
        return None
    url = public_url(address)
    if url and url.hostname in SERVICE_HOSTS[provider] and url.port is None:
        if match := pattern.fullmatch(url.path):
            return match[1]
    return None


def project_entries(connection, writer: ShardIndex) -> dict:
    counts = {}
    for kind in ("artist", "recording"):
        expected = connection.execute(
            f"SELECT count(*) FROM selected_{kind}"
        ).fetchone()[0]
        count = write_query(
            connection, writer, f"SELECT id, payload FROM {kind}_entries", kind + ":"
        )
        if count == 0 or count != expected:
            raise ValueError(f"Incomplete {kind} projection: wrote {count} of {expected}")
        counts[kind + "s"] = count
        counts[kind + "Redirects"] = write_query(
            connection,
            writer,
            f"""
                SELECT lower(r.gid), e.payload
                FROM {kind}_gid_redirect r JOIN {kind}_entries e ON r.new_id = e.source_id
            """,
            kind + ":",
        )
        print(
            f"Projected {count:,} {kind}s and "
            f"{counts[kind + 'Redirects']:,} redirects",
            flush=True,
        )
    return counts


def project_candidates(connection, writer: ShardIndex, workspace: Path) -> int:
    partitions = workspace / "candidates"
    connection.execute(
        """
        COPY (SELECT *, left(sha256(key), 1) AS bucket FROM entity_candidates)
        TO ? (FORMAT PARQUET, PARTITION_BY (bucket))
        """,
        [str(partitions)],
    )
    count = 0
    for partition in sorted(partitions.glob("bucket=*")):
        connection.read_parquet(str(partition / "*.parquet")).create_view(
            "candidate_partition", replace=True
        )
        count += write_query(
            connection,
            writer,
            """
            WITH grouped AS (
                SELECT key, min(gid, 21) AS ids
                FROM (SELECT DISTINCT key, gid FROM candidate_partition)
                GROUP BY key
            )
            SELECT key, json_object('kind', 'identities', 'ids', list_slice(ids, 1, 20),
                                    'truncated', len(ids) > 20)
            FROM grouped
            """,
        )
        connection.execute("DROP VIEW candidate_partition")
        rmtree(partition)
    if not count:
        raise ValueError("Catalogue contains no candidate keys")
    return count


def project_shards(
    tables: dict[str, list[str]], sample_every: int, workspace: Path, shards: Path
) -> dict:
    schema = Path(__file__).with_name("musicbrainz_entity_projection.sql")
    writer = ShardIndex(shards)
    with duckdb.connect(
        config={
            "temp_directory": str(workspace / "spill"),
            "memory_limit": "5GB",
            "max_temp_directory_size": "6GB",
            "preserve_insertion_order": False,
            "threads": 6,
        }
    ) as connection:
        for name, paths in tables.items():
            connection.read_parquet(paths).create_view(name)
        connection.execute(
            "CREATE TEMP TABLE projection_options AS SELECT ?::INTEGER AS sample_every",
            [sample_every],
        )
        register_batch(
            connection, "music_name_key", search_name, "VARCHAR", pyarrow.string()
        )
        register_batch(
            connection, "native_service_id", native_service_id, "VARCHAR", pyarrow.string()
        )
        connection.execute(schema.read_text(encoding="utf-8"))
        counts = project_entries(connection, writer)
        counts["candidateKeys"] = project_candidates(connection, writer, workspace)
    return counts | writer.finish()


def build_entity_index(
    tables: dict[str, list[str]],
    source_revision: str,
    snapshot_date: str,
    revision: str,
    sample_every: int,
    output: Path,
    cache: Path,
) -> dict:
    lane = output / ENTITY_LANE
    current = lane / "current.json"
    complete = sample_every == 1
    if current.exists():
        active = json.loads(current.read_text(encoding="utf-8"))
        if active.get("revision") == revision:
            raise ValueError(f"Output revision already exists: {revision}")
        if active.get("complete") and not complete:
            raise ValueError("A sample cannot replace a complete local catalogue")

    output.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output, prefix="core-entities-") as temporary:
        staging = Path(temporary)
        shards = staging / "shards"
        shards.mkdir()
        with TemporaryDirectory(dir=cache, prefix="entity-projection-") as workspace:
            counts = project_shards(tables, sample_every, Path(workspace), shards)
        print(f"Packing {counts['records']:,} index records", flush=True)
        manifest = {
            "format": 1,
            "revision": revision,
            "snapshotDate": snapshot_date,
            "complete": complete,
            "lane": ENTITY_LANE,
            "source": {
                "publisher": "MetaBrainz Foundation",
                "dataset": "MusicBrainz core",
                "mirrorCommit": source_revision,
                "license": "CC0-1.0",
            },
        }
        packed = staging / "packed"
        pointer = pack_shards(shards, packed, manifest, consume=True)
        packs = lane / "packs"
        packs.mkdir(parents=True, exist_ok=True)
        for pack in (packed / "packs").iterdir():
            pack.replace(packs / pack.name)
        write_pointer(lane, pointer)
        return manifest | {"counts": counts}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cache",
        required=True,
        type=Path,
        help="Directory for verified source Parquet and temporary projection joins",
    )
    parser.add_argument(
        "--output",
        required=True,
        type=Path,
        help="Packed catalogue root; writes only its core-entities subdirectory",
    )
    parser.add_argument(
        "--source-revision",
        default=PINNED_REVISION,
        help="Full commit of the public MusicBrainz Parquet mirror",
    )
    parser.add_argument(
        "--revision-tag",
        default="v1",
        help="Projection version, increment when the index changes",
    )
    parser.add_argument(
        "--sample-every",
        default=1,
        type=int,
        help="Keep public rows whose numeric ID is a multiple of this number",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9-]{1,32}", args.revision_tag):
        parser.error("Revision tag must contain 1–32 letters, digits or hyphens")
    if not 1 <= args.sample_every <= 1_000_000:
        parser.error("Sample interval must be between 1 and 1,000,000")
    snapshot, tables = fetch_source(args.cache, args.source_revision, ENTITY_TABLES)
    revision = f"core-{snapshot}-{args.source_revision[:12]}-{args.revision_tag}"
    if args.sample_every > 1:
        revision += f"-sample-{args.sample_every}"
    print(f"Building checked source snapshot {snapshot} as {revision}", flush=True)
    manifest = build_entity_index(
        tables,
        args.source_revision,
        snapshot,
        revision,
        args.sample_every,
        args.output,
        args.cache,
    )
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
