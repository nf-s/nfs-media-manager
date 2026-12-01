"""Build paginated MusicBrainz series membership from the published entity-series views."""

import argparse
import json
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
from catalogue_packs import pack_shards, verify_entity_packs, write_pointer
from musicbrainz_source import PINNED_REVISION, fetch_source
from shard_index import ShardIndex

# MusicBrainz CreateViews.sql defines membership by these relationship UUIDs.
# Other series relationships, including subseries, belong in the related-series view.
MEMBERSHIP_TYPES = {
    "artist": "d1a845d1-8c03-3191-9454-e4e8d37fa5e0",
    "event": "707d947d-9563-328a-9a7d-0c5b9c3a9791",
    "recording": "ea6f0698-6782-30d6-b16d-293081b66774",
    "release": "3fa29f01-8e13-3e49-9b0a-ad212aa2f81d",
    "release_group": "01018437-91d8-36b9-bf89-3f885d53b5bd",
    "series": "8fe04b66-fe39-40ce-a28f-76b816d3f55a",
    "work": "b0d44366-cdf0-3acb-bee6-0f65a77a6ef0",
}
LANE = "series-members"
PAGE_SIZE = 50


def relationship_table(kind):
    return "l_series_work" if kind == "work" else f"l_{kind}_series"


def project(db):
    db.execute("""
      CREATE TEMP TABLE roster(
        owner INTEGER, relation_id INTEGER, kind VARCHAR, mbid VARCHAR,
        title VARCHAR, artist VARCHAR, number VARCHAR, source_order INTEGER, ended BOOLEAN
      );
      CREATE TEMP TABLE numbers AS SELECT v.link, v.text_value
        FROM link_attribute_text_value v JOIN link_attribute_type t ON t.id=v.attribute_type
        WHERE t.name='number'
    """)
    for kind, type_id in MEMBERSHIP_TYPES.items():
        owner, member = (
            ("entity0", "entity1") if kind == "work" else ("entity1", "entity0")
        )
        with_credit = kind in ("recording", "release", "release_group")
        credit_join = (
            "LEFT JOIN artist_credit c ON c.id=e.artist_credit" if with_credit else ""
        )
        # Use the exact title and full joined credit of the member entity.
        rows = db.execute(
            f"""
          INSERT INTO roster
          SELECT s.id, r.id, ?, e.gid, e.name, {"c.name" if with_credit else "NULL"},
                 n.text_value, r.link_order, l.ended
          FROM {relationship_table(kind)} r JOIN link l ON l.id=r.link
          JOIN link_type lt ON lt.id=l.link_type AND lt.gid=?
          JOIN series s ON s.id=r.{owner} JOIN series_type st ON st.id=s.type AND st.entity_type=?
          JOIN {kind} e ON e.id=r.{member} {credit_join}
          LEFT JOIN numbers n ON n.link=r.link
        """,
            [kind, type_id, kind],
        ).fetchone()[0]
        print(f"{kind}: {rows:,} source members", flush=True)
    # Local credit matching accepts different join phrases between ordered names.
    # Fold these phrases even inside artist names: overcounting possible owners
    # keeps a rank open, whereas undercounting can assign it to the wrong album.
    db.execute(r"""
      CREATE TEMP MACRO folded_title(t) AS
        trim(regexp_replace(lower(t), '[[:space:]\p{Z}\x{FEFF}]+', ' ', 'g'));
      CREATE TEMP MACRO credit_key(t) AS
        regexp_replace(regexp_replace(folded_title(t),
          '\b(and|feat|featuring|ft|vs|with|x)\b\.?', '', 'g'),
          '[ ,;&+/×]+', '', 'g');
      CREATE TEMP TABLE group_credit_title AS
      SELECT folded_title(g.name) title, credit_key(c.name) artist, count(*)=1 AS unambiguous
      FROM release_group g JOIN artist_credit c ON c.id=g.artist_credit
      SEMI JOIN (SELECT DISTINCT folded_title(title) title FROM roster WHERE kind='release_group') wanted
        ON folded_title(g.name)=wanted.title
      GROUP BY folded_title(g.name), credit_key(c.name)
    """)


def pages(db):
    # The dump already contains the maintained order for both automatic and manual series.
    cursor = db.execute("""
      SELECT s.gid, r.relation_id, r.kind, r.mbid, r.title, r.artist, r.number, r.source_order, r.ended,
             coalesce(g.unambiguous, false)
      FROM series s LEFT JOIN roster r ON r.owner=s.id
      LEFT JOIN group_credit_title g ON
        (CASE WHEN r.kind='release_group' THEN folded_title(r.title) END)=g.title AND credit_key(r.artist)=g.artist
      ORDER BY s.gid,r.source_order,r.title,r.relation_id
    """)
    fields = (
        "relationId",
        "entityType",
        "id",
        "title",
        "artist",
        "number",
        "sourceOrder",
        "ended",
        "uniqueCreditTitle",
    )

    def rows():
        while batch := cursor.fetchmany(8192):
            yield from batch

    for series_id, entries in groupby(rows(), lambda row: row[0]):
        members = [
            dict(zip(fields, row[1:], strict=True))
            for row in entries
            if row[1] is not None
        ]
        for start in range(0, max(1, len(members)), PAGE_SIZE):
            yield dict(
                seriesId=series_id,
                total=len(members),
                page=1 + start // PAGE_SIZE,
                pageSize=PAGE_SIZE,
                members=members[start : start + PAGE_SIZE],
            )


def build(cache, output, source_revision):
    tables = (
        *MEMBERSHIP_TYPES,
        *(relationship_table(k) for k in MEMBERSHIP_TYPES),
        "series_type",
        "artist_credit",
        "link",
        "link_type",
        "link_attribute_type",
        "link_attribute_text_value",
    )
    snapshot, files = fetch_source(cache, source_revision, tables)
    revision = f"core-series-members-{snapshot}-{source_revision[:12]}-v2"
    lane = output / LANE
    lane.mkdir(parents=True, exist_ok=True)
    with (
        TemporaryDirectory(dir=lane) as temp,
        duckdb.connect(
            config={
                "threads": 3,
                "memory_limit": "1GB",
                "temp_directory": temp,
            }
        ) as db,
    ):
        for table, paths in files.items():
            db.read_parquet(paths).create_view(table)
        project(db)
        expected = db.execute(
            "SELECT (SELECT count(*) FROM series), count(*), count(DISTINCT (kind, relation_id)) FROM roster"
        ).fetchone()
        stage = Path(temp)
        source = stage / "shards"
        source.mkdir()
        writer = ShardIndex(source)
        series_count = member_count = 0
        for page in pages(db):
            value = json.dumps(page, ensure_ascii=False, separators=(",", ":"))
            if len(value.encode()) > 1024 * 1024:
                raise ValueError("Series page exceeds runtime read limit")
            writer.add(f"series:{page['seriesId']}:{page['page']}", value)
            series_count += page["page"] == 1
            member_count += len(page["members"])
        if expected != (series_count, member_count, member_count):
            raise ValueError("Source counts differ from projected series memberships")
        sizes = writer.finish()
        manifest = dict(
            format=1,
            lane=LANE,
            complete=True,
            revision=revision,
            snapshotDate=snapshot,
            source=dict(mirrorCommit=source_revision, license="CC0-1.0"),
        )
        pointer = pack_shards(source, lane, manifest, consume=True)
        pointer["coverage"] = dict(
            series=series_count, members=member_count, pages=sizes["records"]
        )
        verify_entity_packs(lane, pointer, lane=LANE)
        write_pointer(lane, pointer)
        print(json.dumps(pointer["coverage"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--revision", default=PINNED_REVISION)
    args = parser.parse_args()
    build(args.cache, args.output, args.revision)
