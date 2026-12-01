# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.5.1", "numpy==2.4.4"]
# ///
"""Build range-readable edition and release-group evidence from a pinned public snapshot."""

import argparse
import base64
import json
import re
from collections import Counter
from gzip import decompress
from hashlib import file_digest, sha256
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

import duckdb
from catalogue_packs import pack_shards, write_pointer
from musicbrainz_detail_projection import prepare_projection, section_queries
from musicbrainz_detail_source import (
    SUPPLEMENTARY_TABLES,
    DetailSource,
    list_tables,
    relation_tables,
    select_additional_details,
    select_album_details,
    select_album_tracks,
)
from musicbrainz_source import PINNED_REVISION, source_snapshot
from shard_index import ShardIndex

LANE = "album-details"
MAX_JSON_BYTES = 96 * 1024
MAX_ITEMS = 64
PAGE_BODY_BYTES = MAX_JSON_BYTES - 512
FRAGMENT_BYTES = 48 * 1024
ENTITIES = {"group": "release_group", "edition": "release"}


def json_string(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def groups_from_file(path: Path) -> list[str]:
    groups = sorted(
        {
            str(UUID(line.strip()))
            for line in path.read_text().splitlines()
            if line.strip()
        }
    )
    if not groups:
        raise ValueError("The release-group selection is empty")
    return groups


def batches(result):
    while batch := result.fetchmany(8192):
        yield from batch


def page_items(items):
    page = []
    size = 0
    for index, item in enumerate(items, start=1):
        encoded = item.encode("utf-8")
        size_with_item = size + len(encoded) + bool(page)
        if len(page) == MAX_ITEMS or size_with_item > PAGE_BODY_BYTES:
            if page:
                yield page
            page = []
            size = 0
        if len(encoded) > PAGE_BODY_BYTES:
            # Fragments preserve the bytes of a source row that cannot fit in a whole page.
            count = (len(encoded) + FRAGMENT_BYTES - 1) // FRAGMENT_BYTES
            for part in range(count):
                start = part * FRAGMENT_BYTES
                data = base64.b64encode(encoded[start : start + FRAGMENT_BYTES]).decode(
                    "ascii"
                )
                yield [
                    json_string(
                        {
                            "fragment": {
                                "item": index,
                                "part": part + 1,
                                "parts": count,
                                "base64": data,
                            }
                        }
                    )
                ]
        else:
            size += len(encoded) + bool(page)
            page.append(item)
    if page:
        yield page


def add_record(writer: ShardIndex, key: str, payload: str) -> None:
    if len(payload.encode("utf-8")) > MAX_JSON_BYTES:
        raise ValueError("Album detail record exceeds its decompressed byte limit")
    writer.add(key, payload)


def expected_section_count(
    connection, source_tables: set[str], kind: str, section: str
) -> int:
    table = ENTITIES[kind]
    counts = {
        "identity": [table],
        "types": ["release_group_secondary_type_join"],
        "editions": ["release"],
        "dates": ["release_country", "release_unknown_country"],
        "labels": ["release_label"],
        "media": ["medium"],
        "tracks": ["track"],
        "aliases": [f"{table}_alias"],
        "annotations": [f"{table}_annotation"],
        "metadata": [f"{table}_meta"],
        "tags": [f"{table}_tag"],
        "discs": ["medium_cdtoc", "medium_index", "medium_gid_redirect"],
    }
    if section == "credits":
        queries = [
            f"SELECT count(*) FROM {table} t JOIN artist_credit_name c USING (artist_credit)"
        ]
    elif section == "redirects":
        queries = [
            f"SELECT count(*) FROM {table}_gid_redirect r WHERE r.new_id IN (SELECT id FROM {table})"
        ]
    elif section == "identifiers":
        queries = [
            "SELECT count(*) FROM track_gid_redirect",
            """
            SELECT count(*) FROM isrc i JOIN (
                SELECT DISTINCT m.release, t.recording FROM track t JOIN medium m ON m.id = t.medium
            ) a ON a.recording = i.recording
            """,
        ]
    elif section == "relationships":
        queries = []
        for name, left, right in relation_tables(source_tables):
            for index, target in enumerate((left, right)):
                if target == table:
                    omit_self = (
                        "WHERE r.entity0 <> r.entity1"
                        if left == right and index
                        else ""
                    )
                    queries.append(f"""
                        SELECT count(*) FROM {name} r
                        JOIN {table} t ON t.id = r.entity{index} {omit_self}
                    """)
    else:
        queries = [f"SELECT count(*) FROM {name}" for name in counts[section]]
    return sum(connection.execute(query).fetchone()[0] for query in queries)


def store_section_sizes(
    connection, kind: str, section: str, sizes: list[tuple[int, int]]
) -> None:
    connection.execute(
        """
        INSERT INTO detail_section_sizes
        SELECT ?, unnest(?::INTEGER[]), ?, unnest(?::INTEGER[])
    """,
        [kind, [owner for owner, _ in sizes], section, [size for _, size in sizes]],
    )
    sizes.clear()


def write_sections(connection, writer: ShardIndex, source_tables: set[str]) -> Counter:
    connection.execute("""
        CREATE OR REPLACE TABLE detail_section_sizes (kind VARCHAR, owner INTEGER, section VARCHAR, pages INTEGER)
    """)
    counts = Counter()
    with connection.cursor() as read:
        for kind, table in ENTITIES.items():
            gids = dict(batches(connection.execute(f"SELECT id, gid FROM {table}")))
            for section, query in section_queries(source_tables, kind):
                sizes = []
                items = pages = 0
                for owner, rows in groupby(
                    batches(read.execute(query)), key=lambda row: row[0]
                ):
                    gid = gids[owner]
                    item_payloads = []
                    for _, raw in rows:
                        items += 1
                        item_payloads.append(raw)
                    book = list(page_items(item_payloads))
                    pages += len(book)
                    for number, page in enumerate(book, start=1):
                        header = json_string(
                            {
                                "kind": kind,
                                "id": gid,
                                "section": section,
                                "page": number,
                                "pages": len(book),
                            }
                        )
                        payload = header[:-1] + ',"items":[' + ",".join(page) + "]}"
                        add_record(writer, f"{kind}:{gid}:{section}:{number}", payload)
                    sizes.append((owner, len(book)))
                    if len(sizes) == 8192:
                        store_section_sizes(connection, kind, section, sizes)
                expected = expected_section_count(
                    connection, source_tables, kind, section
                )
                if items != expected:
                    raise ValueError(
                        f"Incomplete {kind} {section}: {items:,} of {expected:,}"
                    )
                if sizes:
                    store_section_sizes(connection, kind, section, sizes)
                if items:
                    counts[f"{kind}/{section}/items"] = items
                    counts[f"{kind}/{section}/pages"] = pages
                print(
                    f"Projected {kind} {section}: {items:,} rows, {pages:,} pages",
                    flush=True,
                )
    return counts


def write_indexes(connection, writer: ShardIndex) -> Counter:
    counts = Counter()
    for kind, table in ENTITIES.items():
        extra = (
            "'editionCount', coalesce(e.editions, 0)"
            if kind == "group"
            else "'groupId', g.gid"
        )
        join = (
            "LEFT JOIN (SELECT release_group, count(*) AS editions FROM release GROUP BY 1) e ON e.release_group = t.id"
            if kind == "group"
            else "JOIN release_group g ON g.id = t.release_group"
        )
        result = connection.execute(
            f"""
            WITH catalog AS (
                SELECT t.id, t.gid, json_object(
                    'kind', '{kind}', 'id', t.gid, 'title', t.name, 'artist', c.name,
                    {extra}, 'sections', s.sections
                ) AS payload
                FROM {table} t {join}
                JOIN (
                    SELECT owner, json_group_object(section, pages) AS sections
                    FROM detail_section_sizes WHERE kind = ? GROUP BY owner
                ) s ON s.owner = t.id
                LEFT JOIN artist_credit c ON c.id = t.artist_credit
            )
            SELECT gid, payload, false AS redirected FROM catalog
            UNION ALL
            SELECT r.gid, c.payload, true FROM {table}_gid_redirect r JOIN catalog c ON c.id = r.new_id
        """,
            [kind],
        )
        for gid, payload, redirected in batches(result):
            add_record(writer, f"{kind}:{gid}", payload)
            counts[f"{kind}/redirects" if redirected else f"{kind}/indexes"] += 1
    return counts


def verify_readback(root: Path, pointer: dict, expected: Counter) -> dict:
    ranges = {}
    for entry in pointer["shards"].values():
        ranges.setdefault(entry[0], []).append(entry[1:])
    counts = Counter()
    maximum_json = maximum_gzip = fragments = 0
    for digest, shard_ranges in ranges.items():
        with (root / "packs" / digest).open("rb") as pack:
            if file_digest(pack, "sha256").hexdigest() != digest:
                raise ValueError("Album detail pack checksum mismatch")
            for index_offset, index_size, payload_offset, payload_size in shard_ranges:
                pack.seek(index_offset)
                index = pack.read(index_size)
                pack.seek(payload_offset)
                payload = pack.read(payload_size)
                for row in index.splitlines():
                    key, start, length = row.split(b"\t")
                    start, length = int(start), int(length)
                    decoded = decompress(payload[start : start + length])
                    maximum_json = max(maximum_json, len(decoded))
                    maximum_gzip = max(maximum_gzip, length)
                    if len(decoded) > MAX_JSON_BYTES:
                        raise ValueError("Unbounded album detail record")
                    record = json.loads(decoded)
                    kind = record["kind"]
                    if "section" in record:
                        section, page = record["section"], record["page"]
                        lookup = f"{kind}:{record['id']}:{section}:{page}"
                        if (
                            not 1 <= page <= record["pages"]
                            or not 1 <= len(record["items"]) <= MAX_ITEMS
                            or sha256(lookup.encode()).hexdigest().encode() != key
                        ):
                            raise ValueError("Album detail page does not match its key")
                        counts[f"{kind}/{section}/pages"] += 1
                        counts[f"{kind}/{section}/items"] += sum(
                            "fragment" not in item or item["fragment"]["part"] == 1
                            for item in record["items"]
                        )
                        fragments += sum("fragment" in item for item in record["items"])
                    else:
                        lookup = f"{kind}:{record['id']}"
                        is_redirect = (
                            sha256(lookup.encode()).hexdigest().encode() != key
                        )
                        counts[
                            f"{kind}/redirects" if is_redirect else f"{kind}/indexes"
                        ] += 1
    if counts != expected:
        raise ValueError(f"Album detail pack readback totals differ: {dict(counts)}")
    return {
        "maxJsonBytes": maximum_json,
        "maxGzipBytes": maximum_gzip,
        "fragments": fragments,
    }


def coverage(connection, wanted: list[str] | None, source_tables: set[str]) -> dict:
    groups = connection.execute("SELECT count(*) FROM release_group").fetchone()[0]
    editions = connection.execute("SELECT count(*) FROM release").fetchone()[0]
    tracks = connection.execute("SELECT count(*) FROM track").fetchone()[0]
    result = {
        "kind": "snapshot",
        "canonicalGroups": groups,
        "editions": editions,
        "tracks": tracks,
    }
    if wanted is not None:
        matched = connection.execute("""
            SELECT count(*) FROM wanted_group w
            WHERE EXISTS (SELECT 1 FROM release_group g WHERE w.gid = g.gid)
               OR EXISTS (
                   SELECT 1 FROM release_group_gid_redirect r
                   JOIN release_group g ON r.new_id = g.id WHERE w.gid = r.gid
               )
        """).fetchone()[0]
        result.update(
            kind="selection", requestedGroups=len(wanted), matchedGroups=matched
        )
    if "annotation" in source_tables:
        result["annotations"] = [
            kind
            for kind, table in ENTITIES.items()
            if f"{table}_annotation" in source_tables
        ]
    return result


def build(source_caches, output, workspace, source_revision, revision_tag, wanted):
    snapshot = source_snapshot(source_revision)
    source_tables = list_tables(source_revision)
    selection = (
        sha256("\n".join(wanted).encode()).hexdigest()
        if wanted is not None
        else "snapshot"
    )
    revision = f"core-{snapshot}-{source_revision[:12]}-{revision_tag}"
    if wanted is not None:
        revision += f"-{selection[:12]}"
    lane = output / LANE
    immutable = lane / "manifests" / f"{revision}.json"
    current = lane / "current.json"
    if immutable.exists() or (
        current.exists() and json.loads(current.read_text())["revision"] == revision
    ):
        raise ValueError(f"Album detail revision already exists: {revision}")
    if (
        wanted is not None
        and current.exists()
        and json.loads(current.read_text()).get("complete")
    ):
        raise ValueError("A selection cannot replace a complete album detail catalogue")

    workspace.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    print(f"Building checked source snapshot {snapshot} as {revision}", flush=True)
    with (
        duckdb.connect(
            str(workspace / "source-selection.duckdb"),
            config={
                "threads": 4,
                "memory_limit": "3GB",
                "temp_directory": str(workspace / "spill"),
                "preserve_insertion_order": False,
            },
        ) as connection,
        TemporaryDirectory(dir=output, prefix="album-detail-packs-") as staging,
    ):
        connection.execute("""
            CREATE TABLE IF NOT EXISTS detail_workspace_id (revision VARCHAR, selection VARCHAR);
            CREATE TABLE IF NOT EXISTS selection_checkpoint (revision VARCHAR, selection VARCHAR);
        """)
        checkpoint = connection.execute("SELECT * FROM selection_checkpoint").fetchone()
        scope = connection.execute("SELECT * FROM detail_workspace_id").fetchone()
        identity = source_revision, selection
        if (scope and scope != identity) or (checkpoint and checkpoint != identity):
            raise ValueError(
                "Workspace already contains a different album detail selection"
            )
        if scope is None:
            connection.execute(
                "INSERT INTO detail_workspace_id VALUES (?, ?)", identity
            )
        source = DetailSource(
            connection, source_revision, source_caches, workspace / "source-shards"
        )
        if checkpoint is None:
            select_album_tracks(connection, source, wanted)
            connection.execute(
                "INSERT INTO selection_checkpoint VALUES (?, ?)", identity
            )
        select_album_details(connection, source, source_tables)
        select_additional_details(source)
        prepare_projection(connection, source_tables)
        manifest = {
            "format": 1,
            "lane": LANE,
            "revision": revision,
            "snapshotDate": snapshot,
            "complete": wanted is None,
            "coverage": coverage(connection, wanted, source_tables),
            "source": {
                "publisher": "MetaBrainz Foundation",
                "dataset": "MusicBrainz core",
                "mirrorCommit": source_revision,
                "license": "CC0-1.0",
            },
        }
        if manifest["coverage"].get("annotations"):
            manifest["source"]["annotationLicense"] = "CC-BY-NC-SA-3.0"
        manifest["source"]["supplementaryLicense"] = "CC-BY-NC-SA-3.0"
        manifest["source"]["supplementaryTables"] = [
            table for table in SUPPLEMENTARY_TABLES if table in source_tables
        ]
        stage = Path(staging)
        shards = stage / "shards"
        shards.mkdir()
        writer = ShardIndex(shards)
        counts = write_sections(connection, writer, source_tables)
        counts.update(write_indexes(connection, writer))
        if counts["group/indexes"] != manifest["coverage"]["canonicalGroups"]:
            raise ValueError("Wrong number of canonical group index entries")
        if counts["edition/indexes"] != manifest["coverage"]["editions"]:
            raise ValueError("Wrong number of canonical edition index entries")
        sizes = writer.finish()
        print(f"Packing {sizes['records']:,} records", flush=True)
        packed = stage / "packed"
        pointer = pack_shards(shards, packed, manifest, consume=True)
        pointer["coverage"] = manifest["coverage"]
        verified = verify_readback(packed, pointer, counts)
        packs = lane / "packs"
        packs.mkdir(parents=True, exist_ok=True)
        for pack in (packed / "packs").iterdir():
            pack.replace(packs / pack.name)
        immutable.parent.mkdir(parents=True, exist_ok=True)
        write_pointer(stage, pointer)
        (stage / "current.json").replace(immutable)
        snapshots = lane / "snapshots"
        snapshots.mkdir(exist_ok=True)
        write_pointer(stage, pointer)
        (stage / "current.json").replace(snapshots / f"{snapshot}-{source_revision[:12]}.json")
        write_pointer(lane, pointer)
    return manifest | {"counts": dict(counts), "sizes": sizes | verified}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cache",
        action="append",
        type=Path,
        default=[],
        help="Verified source cache, repeatable",
    )
    parser.add_argument(
        "--output", required=True, type=Path, help="Packed catalogue root"
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        help="Resume a filtered source workspace for this revision and selection",
    )
    parser.add_argument(
        "--groups-file",
        type=Path,
        help="One release-group MBID per line; omit to build the full snapshot",
    )
    parser.add_argument(
        "--source-revision", default=PINNED_REVISION, help="Full public mirror commit"
    )
    parser.add_argument(
        "--revision-tag",
        default="v2",
        help="Projection version, increment when the index changes",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9-]{1,20}", args.revision_tag):
        parser.error("Revision tag must contain 1–20 letters, digits or hyphens")
    wanted = groups_from_file(args.groups_file) if args.groups_file else None
    if args.workspace:
        report = build(
            args.cache,
            args.output,
            args.workspace,
            args.source_revision,
            args.revision_tag,
            wanted,
        )
    else:
        args.output.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(
            dir=args.output, prefix="album-detail-source-"
        ) as workspace:
            report = build(
                args.cache,
                args.output,
                Path(workspace),
                args.source_revision,
                args.revision_tag,
                wanted,
            )
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
