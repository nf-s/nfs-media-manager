# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.5.1"]
# ///
"""Build verified album provider addresses from the complete pinned release URL tables."""

import argparse
import json
import re
from collections import Counter
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl, urlsplit, urlunsplit

import duckdb

from catalogue_packs import EDITION_URL_LANE, pack_shards, verify_entity_packs, write_pointer
from musicbrainz_source import PINNED_REVISION, fetch_source
from shard_index import ShardIndex

TABLES = (
    "release", "release_group", "release_gid_redirect", "l_release_url",
    "link", "link_type", "link_attribute", "link_attribute_type", "url",
)
DISCOGS = "4a78823c-1c53-4176-a5f3-58026c76f2bc"
VIDEO = "112054d5-e706-4dd8-99ea-09aabee36cd6"
MAX_ADDRESSES = 100


def edition_address(value: str, relationship: str, type_id: str):
    if len(value) > 1000 or any(c.isspace() or ord(c) < 32 for c in value):
        return None
    try:
        url = urlsplit(value)
        if (url.scheme not in ("http", "https") or url.port is not None
                or url.username is not None or url.password is not None):
            return None
        if any(not re.fullmatch(r"utm_.+|fbclid|gclid|mc_cid|mc_eid", key, re.I)
               for key, _ in parse_qsl(url.query, keep_blank_values=True)):
            return None
    except ValueError:
        return None
    host, path = url.hostname, url.path
    if host in ("www.discogs.com", "discogs.com") and type_id == DISCOGS:
        direct = re.fullmatch(r"/release/([1-9]\d{0,15})(?:-[^/]+)?/?", path)
        if direct and int(direct[1]) <= 9007199254740991:
            return dict(service="discogs", referenceType="release", externalId=direct[1],
                        url=f"https://www.discogs.com/release/{direct[1]}", relationship=relationship)
    elif host in ("last.fm", "www.last.fm") and re.fullmatch(r"/music/(?:\+noredirect/)?[^/]+/[^/]+/?", path):
        canonical_path = path.replace("/music/+noredirect/", "/music/", 1).replace("%20", "+").rstrip("/")
        native = urlunsplit(("https", "www.last.fm", canonical_path, "", ""))
        return dict(service="lastfm", referenceType="url", externalId=native, url=native, relationship=relationship)
    elif host in ("rateyourmusic.com", "www.rateyourmusic.com") and re.fullmatch(r"/release/[^/]+/[^/]+/[^/]+/?", path):
        native = urlunsplit(("https", "rateyourmusic.com", path.rstrip("/") + "/", "", ""))
        return dict(service="rym", referenceType="rym-url", externalId=native, url=native, relationship=relationship)
    return None


def project(db):
    db.execute(f"""
        CREATE TEMP TABLE edition_links AS
        SELECT DISTINCT r.id AS release_id, lower(r.gid) AS id,
            lower(g.gid) AS group_id, u.url, lt.name AS relationship, lt.gid AS type_id
        FROM l_release_url AS rel
        JOIN release AS r ON r.id = rel.entity0
        JOIN release_group AS g ON g.id = r.release_group
        JOIN link AS l ON l.id = rel.link
        JOIN link_type AS lt ON lt.id = l.link_type
        JOIN url AS u ON u.id = rel.entity1
        WHERE lt.entity_type0 = 'release' AND lt.entity_type1 = 'url'
          AND l.ended IS FALSE AND l.end_date_year IS NULL
          AND l.end_date_month IS NULL AND l.end_date_day IS NULL
          AND regexp_matches(u.url, '^https?://(www[.])?(discogs[.]com|last[.]fm|rateyourmusic[.]com)/', 'i')
          AND NOT EXISTS (
            SELECT 1 FROM link_attribute AS attr
            JOIN link_attribute_type AS kind ON kind.id = attr.attribute_type
            WHERE attr.link = l.id AND kind.gid = '{VIDEO}'
          )
    """)
    return db.execute("""
        SELECT id, id AS canonical_id, group_id, url, relationship, type_id FROM edition_links
        UNION ALL
        SELECT lower(moved.gid), source.id, source.group_id, source.url, source.relationship, source.type_id
        FROM release_gid_redirect AS moved JOIN edition_links AS source ON moved.new_id = source.release_id
        ORDER BY 1, 2, 3, 4, 5, 6
    """)


def records(cursor):
    rows = (row for batch in iter(lambda: cursor.fetchmany(8192), []) for row in batch)
    for id, same_edition in groupby(rows, lambda row: row[0]):
        identities = set()
        addresses = {}
        for _, canonical_id, group_id, url, relationship, type_id in same_edition:
            identities.add((canonical_id, group_id))
            address = edition_address(url, relationship, type_id)
            if address:
                addresses[(address["service"], address["externalId"])] = address
        if not addresses:
            continue
        if len(identities) != 1 or len(addresses) > MAX_ADDRESSES:
            raise ValueError(f"Invalid edition URL evidence for {id}")
        canonical_id, group_id = identities.pop()
        yield dict(kind="edition-urls", id=id, canonicalId=canonical_id, groupId=group_id,
                   addresses=[addresses[key] for key in sorted(addresses)])


def build(cache, output, source_revision):
    snapshot, files = fetch_source(cache, source_revision, TABLES)
    revision = f"core-edition-urls-{snapshot}-{source_revision[:12]}-v2"
    lane = output / EDITION_URL_LANE
    lane.mkdir(parents=True, exist_ok=True)
    print(f"Projecting {snapshot} from {sum(Path(file).stat().st_size for paths in files.values() for file in paths):,} verified source bytes", flush=True)
    with TemporaryDirectory(dir=lane) as staging, duckdb.connect(config={
        "threads": 4, "memory_limit": "2GB", "temp_directory": staging,
    }) as db:
        for table, paths in files.items():
            db.read_parquet(paths).create_view(table)
        source = Path(staging) / "shards"
        source.mkdir()
        writer = ShardIndex(source)
        counts = Counter()
        redirects = editions = max_addresses = 0
        for record in records(project(db)):
            writer.add(f"edition:{record['id']}", json.dumps(record, separators=(",", ":")))
            if record["id"] == record["canonicalId"]:
                editions += 1
                max_addresses = max(max_addresses, len(record["addresses"]))
                counts.update(address["service"] for address in record["addresses"])
            else:
                redirects += 1
        sizes = writer.finish()
        if sizes["records"] != editions + redirects or not editions:
            raise ValueError("Edition URL records differ from verified projection")
        pointer = pack_shards(source, lane, dict(format=1, lane=EDITION_URL_LANE, complete=True,
            revision=revision, snapshotDate=snapshot, source=dict(mirrorCommit=source_revision, license="CC0-1.0")), consume=True)
        pointer["coverage"] = dict(records=sizes["records"], editions=editions, redirects=redirects, addresses=dict(counts), maxAddresses=max_addresses)
        verify_entity_packs(lane, pointer, lane=EDITION_URL_LANE)
        snapshots = lane / "snapshots"
        snapshots.mkdir(exist_ok=True)
        write_pointer(Path(staging), pointer)
        (Path(staging) / "current.json").replace(snapshots / f"{snapshot}-{source_revision[:12]}.json")
        write_pointer(lane, pointer)
        print(json.dumps(dict(pointer["coverage"], **sizes, revision=revision, packs=len({row[0] for row in pointer["shards"].values()}))), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--source-revision", default=PINNED_REVISION)
    args = parser.parse_args()
    build(args.cache, args.output, args.source_revision)
