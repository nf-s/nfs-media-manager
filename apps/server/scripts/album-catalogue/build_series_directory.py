"""Export the complete series directory and directed edges from one pinned dump."""

import argparse
import json
from pathlib import Path

import duckdb

from musicbrainz_source import PINNED_REVISION, fetch_source


TABLES = ("series", "series_type", "series_alias", "series_ordering_type",
          "l_series_series", "link", "link_type", "link_attribute_text_value",
          "link_attribute_type")


def records(db, query):
    cursor = db.execute(query)
    fields = [field[0] for field in cursor.description]
    return [dict(zip(fields, row, strict=True)) for row in cursor.fetchall()]


def export(db, snapshot, revision):
    series = records(db, """
        SELECT s.gid id, s.name, s.comment disambiguation, t.gid "typeId",
               t.name AS type, t.entity_type "entityType", o.name AS ordering,
               coalesce(a.names, []) aliases
        FROM series s JOIN series_type t ON t.id=s.type
        JOIN series_ordering_type o ON o.id=s.ordering_type
        LEFT JOIN (SELECT series, list(DISTINCT name ORDER BY name) AS names
                   FROM series_alias GROUP BY series) a ON a.series=s.id
        ORDER BY s.gid
    """)
    edges = records(db, """
        WITH edge_links AS (
            SELECT l.id, l.link_type, l.ended FROM link l
            SEMI JOIN l_series_series r ON r.link=l.id
        ), numbers AS (
            SELECT v.link, min(v.text_value) AS number
            FROM link_attribute_text_value v JOIN link_attribute_type a ON a.id=v.attribute_type
            SEMI JOIN edge_links l ON l.id=v.link WHERE a.name='number' GROUP BY v.link
        )
        SELECT r.id, s.gid AS source, d.gid AS target, t.gid "typeId", t.name AS type,
               t.link_phrase AS forward, t.reverse_link_phrase AS reverse, l.ended,
               r.link_order "linkOrder", n.number
        FROM l_series_series r JOIN edge_links l ON l.id=r.link
        JOIN link_type t ON t.id=l.link_type JOIN series s ON s.id=r.entity0
        JOIN series d ON d.id=r.entity1 LEFT JOIN numbers n ON n.link=l.id
        ORDER BY r.id
    """)
    for rows, table in ((series, "series"), (edges, "l_series_series")):
        if len(rows) != db.sql(f"select count(*) from {table}").fetchone()[0]:
            raise ValueError(f"Incomplete {table} projection")
    return dict(snapshotDate=snapshot, revision=revision, series=series, relationships=edges)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--revision", default=PINNED_REVISION)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    snapshot, files = fetch_source(args.cache, args.revision, TABLES)
    with duckdb.connect() as db:
        for table, paths in files.items():
            db.read_parquet(paths).create_view(table)
        data = export(db, snapshot, args.revision)
    temporary = args.output.with_suffix(".tmp")
    with temporary.open("w") as out:
        json.dump(data, out, ensure_ascii=False, separators=(",", ":"))
    temporary.replace(args.output)
    print(f"{len(data['series']):,} series; {len(data['relationships']):,} relationships")


if __name__ == "__main__":
    main()
