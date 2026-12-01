"""Select the public Core rows needed for album detail packs."""

import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep
from urllib.error import URLError
from urllib.request import urlopen

from musicbrainz_source import MIRROR, catalog_files, download

ENTITIES = (
    "area",
    "artist",
    "event",
    "genre",
    "instrument",
    "label",
    "place",
    "recording",
    "release",
    "release_group",
    "series",
    "url",
    "work",
)
EDITION_LOOKUPS = (
    "release_status",
    "release_packaging",
    "language",
    "script",
    "medium_format",
)
COMMON_LOOKUPS = (
    "release_group_primary_type",
    "release_group_secondary_type",
    "release_group_alias_type",
    "release_alias_type",
    "iso_3166_1",
    "link_type",
    "link_attribute_type",
)
ENTITY_TYPES = {
    kind: kind + "_type"
    for kind in (
        "area",
        "artist",
        "event",
        "instrument",
        "label",
        "place",
        "series",
        "work",
    )
} | {"release": "release_status", "release_group": "release_group_primary_type"}
SUPPLEMENTARY_TABLES = (
    "annotation",
    "medium_index",
    "release_annotation",
    "release_group_annotation",
    "release_group_meta",
    "release_group_tag",
    "release_meta",
    "release_tag",
    "tag",
)


def list_tables(revision: str) -> set[str]:
    with urlopen(
        f"{MIRROR.replace('/datasets/', '/api/datasets/')}/tree/{revision}/data",
        timeout=30,
    ) as response:
        if response.headers.get("Link"):
            raise ValueError("The source table listing is incomplete")
        entries = json.load(response)
    tables = set()
    for entry in entries:
        match = re.fullmatch(r"data/([a-z][a-z0-9_]*)", entry["path"])
        if entry["type"] != "directory" or not match:
            raise ValueError("Unexpected source table listing entry")
        tables.add(match[1])
    return tables


def relation_tables(tables: set[str]) -> list[tuple[str, str, str]]:
    return [
        (name, left, right)
        for left in ENTITIES
        for right in ENTITIES
        if {left, right} & {"release_group", "release"}
        and (name := f"l_{left}_{right}") in tables
    ]


class DetailSource:
    def __init__(self, connection, revision: str, caches: list[Path], temporary: Path):
        self.connection = connection
        self.revision = revision
        self.caches = caches
        self.temporary = temporary
        connection.execute(
            "CREATE TABLE IF NOT EXISTS loaded_detail_tables (name VARCHAR PRIMARY KEY)"
        )

    def read_file(self, file):
        for cache in self.caches:
            revision_cache = cache / self.revision
            if (revision_cache / file.path).is_file():
                return download(revision_cache, self.revision, file), False
        for attempt in range(3):
            try:
                return download(self.temporary, self.revision, file), True
            except (URLError, OSError):
                if attempt == 2:
                    raise
                sleep(2**attempt)

    def select(
        self,
        name: str,
        query: str = "SELECT * FROM incoming",
        *,
        source_name: str | None = None,
    ) -> None:
        if self.connection.execute(
            "SELECT 1 FROM loaded_detail_tables WHERE name = ?", [name]
        ).fetchone():
            return
        files = sorted(
            catalog_files(self.revision, source_name or name),
            key=lambda file: file.path,
        )
        # Restrict concurrent scratch space to two source files, including a prefetched shard.
        with ThreadPoolExecutor(max_workers=2) as workers:
            pending = workers.submit(self.read_file, files[0])
            for index, file in enumerate(files):
                path, disposable = pending.result()
                if index + 1 < len(files):
                    pending = workers.submit(self.read_file, files[index + 1])
                self.connection.read_parquet(str(path)).create_view(
                    "incoming", replace=True
                )
                statement = (
                    f"INSERT INTO {name}"
                    if index
                    else f"CREATE OR REPLACE TABLE {name} AS"
                )
                self.connection.execute(f"{statement} {query}")
                self.connection.execute("DROP VIEW incoming")
                if disposable:
                    path.unlink()
                print(f"Selected {file.path}", flush=True)
        self.connection.execute("INSERT INTO loaded_detail_tables VALUES (?)", [name])

    def related(self, name: str, field: str, source: str, key: str = "id") -> None:
        self.select(
            name,
            f"SELECT * FROM incoming WHERE {field} IN (SELECT {key} FROM {source})",
        )


def select_album_tracks(
    connection, source: DetailSource, wanted: list[str] | None
) -> None:
    source.select("release_group_gid_redirect")
    if wanted is None:
        source.select("release_group")
    else:
        connection.execute(
            "CREATE OR REPLACE TABLE wanted_group (gid VARCHAR PRIMARY KEY)"
        )
        connection.execute(
            "INSERT INTO wanted_group SELECT unnest(?::VARCHAR[])", [wanted]
        )
        source.select(
            "release_group",
            """
            SELECT * FROM incoming
            WHERE gid IN (SELECT gid FROM wanted_group)
               OR id IN (
                   SELECT r.new_id FROM release_group_gid_redirect r
                   JOIN wanted_group w USING (gid)
               )
            """,
        )
    source.related("release", "release_group", "release_group")
    source.related("medium", "release", "release")
    source.related("track", "medium", "medium")


def select_album_details(connection, source: DetailSource, tables: set[str]) -> None:
    for table in (
        *EDITION_LOOKUPS,
        *COMMON_LOOKUPS,
        *sorted(
            set(ENTITY_TYPES.values()) - set(EDITION_LOOKUPS) - set(COMMON_LOOKUPS)
        ),
    ):
        source.select(table)
    for table, field, parent in (
        ("release_gid_redirect", "new_id", "release"),
        ("release_country", "release", "release"),
        ("release_unknown_country", "release", "release"),
        ("release_label", "release", "release"),
        ("release_group_secondary_type_join", "release_group", "release_group"),
        ("release_group_alias", "release_group", "release_group"),
        ("release_alias", "release", "release"),
    ):
        source.related(table, field, parent)

    if "annotation" in tables:
        annotation_links = []
        for entity in ("release_group", "release"):
            name = f"{entity}_annotation"
            if name in tables:
                source.related(name, entity, entity)
                annotation_links.append(f"SELECT annotation FROM {name}")
        if annotation_links:
            ids = " UNION ".join(annotation_links)
            source.select(
                "annotation",
                f"SELECT * EXCLUDE (editor) FROM incoming WHERE id IN ({ids})",
            )

    links = relation_tables(tables)
    for name, left, right in links:
        filters = [
            f"entity{index} IN (SELECT id FROM {kind})"
            for index, kind in enumerate((left, right))
            if kind in {"release", "release_group"}
        ]
        source.select(name, f"SELECT * FROM incoming WHERE {' OR '.join(filters)}")
    if not links:
        raise ValueError("The source has no album relationship tables")
    link_ids = " UNION ".join(f"SELECT link FROM {name}" for name, _, _ in links)
    connection.execute(f"CREATE OR REPLACE TABLE detail_link_ids AS {link_ids}")
    source.related("link", "id", "detail_link_ids", "link")
    for table in (
        "link_attribute",
        "link_attribute_credit",
        "link_attribute_text_value",
    ):
        source.related(table, "link", "detail_link_ids", "link")

    endpoint_ids = {
        "area": ["SELECT country AS id FROM release_country"],
        "label": ["SELECT label AS id FROM release_label"],
        "recording": ["SELECT recording AS id FROM track"],
    }
    for name, left, right in links:
        for index, kind in enumerate((left, right)):
            endpoint_ids.setdefault(kind, []).append(
                f"SELECT entity{index} AS id FROM {name}"
            )
    for kind, queries in sorted(endpoint_ids.items()):
        if kind == "artist":
            continue
        ids = " UNION ".join(queries)
        source.select(
            kind + "_detail_endpoint",
            f"SELECT * FROM incoming WHERE id IN ({ids})",
            source_name=kind,
        )

    credits = """
        SELECT artist_credit FROM release
        UNION SELECT artist_credit FROM release_group
        UNION SELECT artist_credit FROM track
    """
    source.select("artist_credit", f"SELECT * FROM incoming WHERE id IN ({credits})")
    source.related("artist_credit_name", "artist_credit", "artist_credit")
    artist_ids = " UNION ".join(
        ["SELECT artist AS id FROM artist_credit_name", *endpoint_ids.get("artist", ())]
    )
    source.select(
        "artist_detail_endpoint",
        f"SELECT * FROM incoming WHERE id IN ({artist_ids})",
        source_name="artist",
    )


def select_additional_details(source: DetailSource) -> None:
    for table, field, parent, key in (
        ("release_group_meta", "id", "release_group", "id"),
        ("release_meta", "id", "release", "id"),
        ("release_group_tag", "release_group", "release_group", "id"),
        ("release_tag", "release", "release", "id"),
        ("medium_cdtoc", "medium", "medium", "id"),
        ("cdtoc", "id", "medium_cdtoc", "cdtoc"),
        ("medium_index", "medium", "medium", "id"),
        ("medium_gid_redirect", "new_id", "medium", "id"),
        ("track_gid_redirect", "new_id", "track", "id"),
        ("isrc", "recording", "track", "recording"),
    ):
        source.related(table, field, parent, key)
    source.select(
        "tag",
        """
        SELECT * FROM incoming WHERE id IN (
            SELECT tag FROM release_group_tag UNION SELECT tag FROM release_tag
        )
        """,
    )
    # These small tables provide the same name and alias classifications as MusicBrainz.
    source.select("genre")
    source.select("genre_alias")
