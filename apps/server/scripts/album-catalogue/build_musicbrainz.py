# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.5.1", "numpy==2.4.4", "pyarrow==25.0.1"]
# ///
"""Build immutable album references from a pinned, public MusicBrainz core snapshot."""

import json
import re
import unicodedata
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import UUID

import duckdb
import pyarrow
from musicbrainz_source import PINNED_REVISION, fetch_source
from shard_index import ShardIndex

SPOTIFY_PATH = re.compile(r"/album/([A-Za-z0-9]{22})/?")
TIDAL_PATH = re.compile(r"/(?:browse/)?album/([0-9]{1,20})/?")
ASCII_SEPARATOR = re.compile(r"[^a-z0-9]+")


def search_name(value: str) -> str:
    name = unicodedata.normalize("NFKC", value).lower()
    if name.isascii():
        return ASCII_SEPARATOR.sub(" ", name).strip()
    letters_and_numbers = (
        character if unicodedata.category(character)[0] in "LN" else " "
        for character in name
    )
    return " ".join("".join(letters_and_numbers).split())


def public_url(value: str | None):
    if not value or any(
        character.isspace() or ord(character) < 32 for character in value
    ):
        return None
    try:
        parsed = urlsplit(value)
        if (
            parsed.scheme in {"http", "https"}
            and parsed.hostname
            and parsed.username is None
            and parsed.port != 0
        ):
            return parsed
    except ValueError:
        return None
    return None


def valid_web_url(value: str) -> bool:
    return public_url(value) is not None


def spotify_album_key(value: str | None) -> str | None:
    url = public_url(value)
    if url and url.hostname == "open.spotify.com" and url.port is None:
        match = SPOTIFY_PATH.fullmatch(url.path)
        if match:
            return f"spotify:{match[1]}"
    return None


def tidal_album_key(value: str | None) -> str | None:
    url = public_url(value)
    if url and url.hostname in {"tidal.com", "listen.tidal.com"} and url.port is None:
        match = TIDAL_PATH.fullmatch(url.path)
        if match:
            return f"tidal:{match[1]}"
    return None


def register_batch(connection, name, project, sql_type, arrow_type):
    def apply(values):
        return pyarrow.array(
            [
                project(value) if value is not None else None
                for value in values.to_pylist()
            ],
            type=arrow_type,
        )

    connection.create_function(
        name, apply, ["VARCHAR"], sql_type, type="arrow", null_handling="special"
    )


def write_query(connection, writer: ShardIndex, query: str, prefix: str = "") -> int:
    count = 0
    cursor = connection.execute(query)
    while rows := cursor.fetchmany(8_192):
        for identity, payload in rows:
            writer.add(prefix + identity, payload)
        count += len(rows)
    return count


def build_index(
    tables: dict[str, list[str]],
    source_revision: str,
    snapshot_date: str,
    revision: str,
    sample_groups: list[str],
    output: Path,
    work: Path,
) -> dict:
    output.mkdir(parents=True, exist_ok=True)
    target = output / revision
    if target.exists():
        raise ValueError(f"Output revision already exists: {revision}")
    with (
        TemporaryDirectory(dir=work, prefix="projection-") as database,
        TemporaryDirectory(dir=output, prefix="shards-") as shards,
    ):
        connection = duckdb.connect(
            config={
                "temp_directory": database,
                "memory_limit": "5GB",
                "max_temp_directory_size": "8GB",
                "preserve_insertion_order": False,
                "threads": 6,
            }
        )
        try:
            for name, paths in tables.items():
                connection.read_parquet(paths).create_view(name)
            connection.execute(
                "CREATE TEMP TABLE sample_groups (gid VARCHAR PRIMARY KEY)"
            )
            if sample_groups:
                connection.executemany(
                    "INSERT INTO sample_groups VALUES (?)",
                    [(group,) for group in sample_groups],
                )
            register_batch(
                connection, "music_name_key", search_name, "VARCHAR", pyarrow.string()
            )
            register_batch(
                connection, "valid_web_url", valid_web_url, "BOOLEAN", pyarrow.bool_()
            )
            register_batch(
                connection,
                "spotify_album_key",
                spotify_album_key,
                "VARCHAR",
                pyarrow.string(),
            )
            register_batch(
                connection,
                "tidal_album_key",
                tidal_album_key,
                "VARCHAR",
                pyarrow.string(),
            )
            projection = (
                Path(__file__)
                .with_name("musicbrainz_projection.sql")
                .read_text(encoding="utf-8")
            )
            connection.execute(projection)

            writer = ShardIndex(Path(shards))
            counts = {}
            for entity, table, redirects in (
                ("group", "album_groups", "release_group_gid_redirect"),
                ("edition", "editions", "release_gid_redirect"),
            ):
                count = write_query(
                    connection,
                    writer,
                    f"SELECT id, payload FROM {entity}_entries",
                    entity + ":",
                )
                expected = connection.execute(
                    f"SELECT count(*) FROM {table}"
                ).fetchone()[0]
                if (
                    not count
                    or count != expected
                    or (
                        entity == "group"
                        and sample_groups
                        and count != len(sample_groups)
                    )
                ):
                    raise ValueError(
                        f"Incomplete {entity} projection: wrote {count} of {expected} records"
                    )
                counts[entity + "s"] = count
                counts[entity + "Redirects"] = write_query(
                    connection,
                    writer,
                    f"SELECT lower(r.gid), e.payload FROM {redirects} r JOIN {entity}_entries e ON r.new_id = e.source_id",
                    entity + ":",
                )
                print(f"Projected {count:,} MusicBrainz {entity}s", flush=True)
            candidates = Path(database) / "candidates"
            connection.execute(
                """COPY (SELECT *, left(sha256(key), 1) AS bucket FROM album_candidates)
                   TO ? (FORMAT PARQUET, PARTITION_BY (bucket))""",
                [str(candidates)],
            )
            candidate_query = (
                Path(__file__)
                .with_name("musicbrainz_candidates.sql")
                .read_text(encoding="utf-8")
            )
            counts["candidateKeys"] = 0
            for partition in sorted(candidates.glob("bucket=*")):
                connection.read_parquet(str(partition / "*.parquet")).create_view(
                    "candidate_partition", replace=True
                )
                counts["candidateKeys"] += write_query(
                    connection, writer, candidate_query
                )
            if not counts["candidateKeys"]:
                raise ValueError("Catalogue contains no candidate keys")
        finally:
            connection.close()

        manifest = {
            "format": 1,
            "revision": revision,
            "snapshotDate": snapshot_date,
            "complete": not sample_groups,
            "source": {
                "publisher": "MetaBrainz Foundation",
                "dataset": "MusicBrainz core",
                "mirrorCommit": source_revision,
                "license": "CC0-1.0",
            },
            "counts": counts | writer.finish(),
        }
        path = Path(shards)
        (path / "manifest.json").write_text(
            json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
        )
        path.rename(target)
        return manifest


def main() -> None:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cache",
        required=True,
        type=Path,
        help="Build scratch directory for verified source Parquet and temporary joins",
    )
    parser.add_argument(
        "--output",
        required=True,
        type=Path,
        help="Create the new immutable revision in this directory",
    )
    parser.add_argument(
        "--source-revision",
        default=PINNED_REVISION,
        help="Full commit of the public MusicBrainz Parquet mirror",
    )
    parser.add_argument(
        "--revision-tag",
        default="v1",
        help="Sharding revision tag, increment when the index changes",
    )
    parser.add_argument(
        "--group",
        action="append",
        type=UUID,
        help="Build an incomplete sample of this public group and its editions; repeat as needed",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9-]{1,32}", args.revision_tag):
        parser.error("Revision tag must contain 1–32 letters, digits or hyphens")
    groups = sorted({str(group) for group in args.group or []})
    snapshot, tables = fetch_source(args.cache, args.source_revision)
    revision = f"musicbrainz-{snapshot}-{args.source_revision[:12]}-{args.revision_tag}"
    if groups:
        revision += "-sample-" + sha256("\n".join(groups).encode()).hexdigest()[:12]
    print(f"Building checked source snapshot {snapshot} as {revision}", flush=True)
    manifest = build_index(
        tables,
        args.source_revision,
        snapshot,
        revision,
        groups,
        args.output,
        args.cache,
    )
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
