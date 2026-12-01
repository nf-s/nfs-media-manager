"""Build paginated MusicBrainz series rosters and album membership lookups."""

import argparse
import json
from itertools import groupby
from pathlib import Path
from subprocess import run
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
MAX_PAGE_BYTES = 1024 * 1024
# Match the number attribute and title collation used by MusicBrainz's series views.
NUMBER_ATTRIBUTE_ID = 788

# Node's ICU implements the ordering of the upstream PostgreSQL collation,
# including the collation alongside typographic apostrophes.
COLLATE_TITLES = """
const {readFileSync} = require('node:fs');
const collator = new Intl.Collator('en', {caseFirst: 'lower', numeric: true});
const titles = JSON.parse(readFileSync(0, 'utf8'));
titles.sort((a,b) => collator.compare(a,b) || Buffer.compare(Buffer.from(a), Buffer.from(b)));
process.stdout.write(JSON.stringify(titles));
"""


def relationship_table(kind):
    return "l_series_work" if kind == "work" else f"l_{kind}_series"


def project(db):
    db.execute(
        """
      CREATE TEMP TABLE roster(
        owner INTEGER, relation_id INTEGER, kind VARCHAR, mbid VARCHAR,
        title VARCHAR, artist VARCHAR, number VARCHAR, source_order INTEGER, ended BOOLEAN
      );
      CREATE TEMP TABLE numbers AS SELECT link, text_value
        FROM link_attribute_text_value WHERE attribute_type=?
    """,
        [NUMBER_ATTRIBUTE_ID],
    )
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
    db.execute(
        r"""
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
    """
    )
    project_order(db)
    project_albums(db)


def project_order(db):
    # Both series modes use persisted link order. Only tied titles need a sort key.
    titles = db.execute(
        """
      SELECT DISTINCT title FROM roster
      JOIN (SELECT owner, source_order FROM roster GROUP BY ALL HAVING count(*)>1) ties
      USING (owner, source_order)
    """
    ).fetchall()
    ordered = run(
        ["node", "-e", COLLATE_TITLES],
        input=json.dumps([title for (title,) in titles], ensure_ascii=False),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    db.execute(
        """
      CREATE TEMP TABLE title_ties AS
      SELECT title, ordinal FROM UNNEST(?::VARCHAR[]) WITH ORDINALITY as sorted(title, ordinal);
    """,
        [json.loads(ordered.stdout)],
    )
    db.execute(
        """
      CREATE TEMP VIEW ordered_roster AS
      SELECT roster.*, row_number() OVER (
        PARTITION BY owner ORDER BY source_order, title_ties.ordinal, relation_id
      ) AS position
      FROM roster LEFT JOIN title_ties USING (title)
    """
    )


def project_albums(db):
    db.execute(
        """
      CREATE TEMP MACRO partial_date(y, m, d) AS
        CASE WHEN y BETWEEN 1 AND 9999 THEN printf('%04d', y) ||
          CASE WHEN m BETWEEN 1 AND 12 THEN printf('-%02d', m) ELSE '' END ||
          CASE WHEN m BETWEEN 1 AND 12 AND d BETWEEN 1 AND 31 THEN printf('-%02d', d) ELSE '' END
        END;

      CREATE TEMP TABLE roster_groups AS
      SELECT DISTINCT g.id, g.gid, g.artist_credit
      FROM release_group g SEMI JOIN roster r ON r.kind='release_group' AND r.mbid=g.gid;

      CREATE TEMP TABLE roster_editions AS
      SELECT e.id, e.gid, e.artist_credit, g.gid AS group_id, g.id AS group_key,
             groups.id IS NOT NULL AS group_member, members.mbid IS NOT NULL AS edition_member
      FROM release e JOIN release_group g ON g.id=e.release_group
      LEFT JOIN roster_groups groups ON groups.id=g.id
      LEFT JOIN (SELECT DISTINCT mbid FROM roster WHERE kind='release') members ON members.mbid=e.gid
      WHERE groups.id IS NOT NULL OR members.mbid IS NOT NULL;

      CREATE TEMP TABLE roster_edition_dates AS
      WITH dates AS (
        SELECT release, date_year, date_month, date_day FROM release_country
        UNION ALL
        SELECT release, date_year, date_month, date_day FROM release_unknown_country
      )
      SELECT d.release, min(struct_pack(y := d.date_year, m := d.date_month, day := d.date_day)) AS first
      FROM dates d SEMI JOIN roster_editions e ON e.id=d.release
      WHERE d.date_year BETWEEN 1 AND 9999
      GROUP BY d.release;

      CREATE TEMP TABLE roster_album_data AS
      WITH editions AS (
        SELECT e.*, d.first,
               CASE WHEN m.cover_art_presence='present' THEN e.gid END AS cover_release
        FROM roster_editions e LEFT JOIN roster_edition_dates d ON d.release=e.id
        LEFT JOIN release_meta m ON m.id=e.id
      ), group_covers AS (
        SELECT group_key, arg_min(cover_release, struct_pack(date := first, gid := gid)) AS cover_release
        FROM editions WHERE group_member AND cover_release IS NOT NULL GROUP BY group_key
      )
      SELECT 'release_group' AS kind, g.gid, g.artist_credit, NULL AS group_id,
             partial_date(m.first_release_date_year, m.first_release_date_month, m.first_release_date_day) AS date,
             c.cover_release
      FROM roster_groups g LEFT JOIN release_group_meta m ON m.id=g.id
      LEFT JOIN group_covers c ON c.group_key=g.id
      UNION ALL
      SELECT 'release', gid, artist_credit, group_id, partial_date(first.y, first.m, first.day), cover_release
      FROM editions WHERE edition_member;

      CREATE TEMP TABLE roster_album_credits AS
      SELECT c.artist_credit, list(struct_pack(name := c.name, musicbrainzId := a.gid,
                billingOrder := c.position, joinPhrase := coalesce(c.join_phrase, '')) ORDER BY c.position) AS credits
      FROM artist_credit_name c JOIN artist a ON a.id=c.artist
      SEMI JOIN roster_album_data r ON r.artist_credit=c.artist_credit
      GROUP BY c.artist_credit;

      CREATE TEMP VIEW album_lookup_keys AS
      SELECT 'release_group' AS kind, gid AS mbid, NULL AS group_id FROM roster_groups
      UNION ALL
      SELECT 'release', gid, group_id FROM roster_editions;
    """
    )


def cursor_rows(cursor):
    while batch := cursor.fetchmany(8192):
        yield from batch


def record_pages(total):
    for start in range(0, max(1, total), PAGE_SIZE):
        yield 1 + start // PAGE_SIZE, slice(start, start + PAGE_SIZE)


def pages(db):
    cursor = db.execute(
        """
      SELECT s.gid, r.relation_id, r.kind, r.mbid, r.title, r.artist, r.number, r.source_order, r.ended,
             coalesce(g.unambiguous, false), r.position, a.date, a.group_id, a.cover_release, c.credits
      FROM series s LEFT JOIN ordered_roster r ON r.owner=s.id
      LEFT JOIN group_credit_title g ON
        (CASE WHEN r.kind='release_group' THEN folded_title(r.title) END)=g.title AND credit_key(r.artist)=g.artist
      LEFT JOIN roster_album_data a ON a.kind=r.kind AND a.gid=r.mbid
      LEFT JOIN roster_album_credits c ON c.artist_credit=a.artist_credit
      ORDER BY s.gid,r.position
    """
    )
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
        "sourcePosition",
    )

    album_fields = ("releaseDate", "groupId", "coverArtReleaseId", "artistCredits")
    for series_id, entries in groupby(cursor_rows(cursor), lambda row: row[0]):
        members = []
        for row in entries:
            if row[1] is None:
                continue
            member = dict(zip(fields, row[1 : 1 + len(fields)], strict=True))
            member.update(
                (field, value)
                for field, value in zip(
                    album_fields, row[1 + len(fields) :], strict=True
                )
                if value is not None
            )
            members.append(member)
        for page, members_slice in record_pages(len(members)):
            yield dict(
                seriesId=series_id,
                total=len(members),
                page=page,
                pageSize=PAGE_SIZE,
                members=members[members_slice],
            )


def album_membership_pages(db):
    cursor = db.execute(
        """
      SELECT k.kind, k.mbid, k.group_id, s.gid, s.name, r.relation_id, r.number,
             r.source_order, r.ended, 1 + (r.position-1) // ? AS roster_page, r.position
      FROM album_lookup_keys k
      LEFT JOIN ordered_roster r ON r.kind=k.kind AND r.mbid=k.mbid
      LEFT JOIN series s ON s.id=r.owner
      ORDER BY k.kind, k.mbid, s.name, s.gid, r.source_order, r.relation_id
      """,
        [PAGE_SIZE],
    )
    fields = (
        "seriesId",
        "seriesName",
        "relationId",
        "number",
        "sourceOrder",
        "ended",
        "rosterPage",
        "sourcePosition",
    )
    for (kind, mbid, group_id), entries in groupby(
        cursor_rows(cursor), lambda row: row[:3]
    ):
        memberships = [
            dict(zip(fields, row[3:], strict=True))
            for row in entries
            if row[5] is not None
        ]
        for page, membership_slice in record_pages(len(memberships)):
            value = dict(
                entityType=kind,
                id=mbid,
                total=len(memberships),
                page=page,
                pageSize=PAGE_SIZE,
                memberships=memberships[membership_slice],
            )
            if group_id is not None:
                value["groupId"] = group_id
            yield value


def write_page(writer, key, page):
    value = json.dumps(page, ensure_ascii=False, separators=(",", ":"))
    if len(value.encode()) > MAX_PAGE_BYTES:
        raise ValueError("Series page exceeds runtime read limit")
    writer.add(key, value)


def build(cache, output, source_revision):
    tables = (
        *MEMBERSHIP_TYPES,
        *(relationship_table(k) for k in MEMBERSHIP_TYPES),
        "series_type",
        "artist_credit",
        "artist_credit_name",
        "link",
        "link_type",
        "link_attribute_text_value",
        "release_country",
        "release_unknown_country",
        "release_group_meta",
        "release_meta",
    )
    snapshot, files = fetch_source(cache, source_revision, tables)
    revision = f"core-series-members-{snapshot}-{source_revision[:12]}-v4"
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
            """
            SELECT (SELECT count(*) FROM series), count(*), count(DISTINCT (kind, relation_id)),
                   count(*) FILTER (WHERE kind IN ('release', 'release_group'))
            FROM roster
            """
        ).fetchone()
        expected_lookups = db.execute(
            "SELECT count(*) FROM album_lookup_keys"
        ).fetchone()[0]
        stage = Path(temp)
        source = stage / "shards"
        source.mkdir()
        writer = ShardIndex(source)
        series_count = member_count = roster_pages = 0
        for page in pages(db):
            write_page(writer, f"series:{page['seriesId']}:{page['page']}", page)
            series_count += page["page"] == 1
            member_count += len(page["members"])
            roster_pages += 1
        album_lookups = album_members = album_lookup_pages = 0
        for page in album_membership_pages(db):
            write_page(
                writer,
                f"album-series:{page['entityType']}:{page['id']}:{page['page']}",
                page,
            )
            album_lookups += page["page"] == 1
            album_members += len(page["memberships"])
            album_lookup_pages += 1
        if expected != (series_count, member_count, member_count, album_members):
            raise ValueError("Source counts differ from projected series memberships")
        if album_lookups != expected_lookups:
            raise ValueError("Source album lookup counts differ from projected albums")
        sizes = writer.finish()
        manifest = dict(
            format=1,
            lane=LANE,
            complete=True,
            revision=revision,
            snapshotDate=snapshot,
            source=dict(
                mirrorCommit=source_revision,
                license="CC0-1.0",
                supplementaryLicense="CC-BY-NC-SA-3.0",
                supplementaryTables=["release_group_meta", "release_meta"],
            ),
        )
        pointer = pack_shards(source, lane, manifest, consume=True)
        pointer["coverage"] = dict(
            series=series_count,
            members=member_count,
            pages=sizes["records"],
            rosterPages=roster_pages,
            albumLookups=album_lookups,
            albumMembers=album_members,
            albumLookupPages=album_lookup_pages,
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
