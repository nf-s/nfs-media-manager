import base64
import json
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
from build_musicbrainz_album_details import page_items, verify_readback
from catalogue_packs import pack_shards
from musicbrainz_detail_projection import (
    additional_section_queries,
    edition_queries,
    prepare_projection,
    public_url_value,
    relationship_query,
)
from shard_index import ShardIndex

GROUP_ID = "00000000-0000-4000-8000-000000000001"


class AlbumDetailPagesTests(unittest.TestCase):
    def test_pages_keep_source_rows_in_order_and_fragment_without_losing_bytes(self):
        rows = [json.dumps({"position": n}) for n in range(65)]
        pages = list(page_items(rows))
        self.assertEqual([64, 1], list(map(len, pages)))
        self.assertEqual(rows, [row for page in pages for row in page])

        raw = json.dumps({"annotation": "🎵" * 40000 + '"\t\n'}, ensure_ascii=False)
        fragments = [
            json.loads(row)["fragment"] for page in page_items([raw]) for row in page
        ]
        self.assertGreater(len(fragments), 1)
        self.assertEqual([1, 2, 3, 4], [fragment["part"] for fragment in fragments])
        self.assertEqual({1}, {fragment["item"] for fragment in fragments})
        self.assertEqual(
            raw.encode(),
            b"".join(base64.b64decode(fragment["base64"]) for fragment in fragments),
        )

    def test_pack_readback_reconciles_record_keys_and_counts(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            writer = ShardIndex(root)
            writer.add(
                f"group:{GROUP_ID}", json.dumps({"kind": "group", "id": GROUP_ID})
            )
            writer.add(
                f"group:{GROUP_ID}:identity:1",
                json.dumps(
                    {
                        "kind": "group",
                        "id": GROUP_ID,
                        "section": "identity",
                        "page": 1,
                        "pages": 1,
                        "items": [
                            {
                                "table": "release_group",
                                "raw": {"name": "Synthetic Album"},
                            }
                        ],
                    }
                ),
            )
            writer.finish()
            packed = root / "pack"
            pointer = pack_shards(
                root,
                packed,
                {
                    "format": 1,
                    "revision": "synthetic-v1",
                    "snapshotDate": "2026-11-28",
                },
            )
            expected = Counter(
                {
                    "group/indexes": 1,
                    "group/identity/items": 1,
                    "group/identity/pages": 1,
                }
            )
            self.assertEqual(0, verify_readback(packed, pointer, expected)["fragments"])
            with self.assertRaisesRegex(ValueError, "totals differ"):
                verify_readback(
                    packed, pointer, expected + Counter({"group/indexes": 1})
                )

    def test_public_url_values_exclude_credentials(self):
        url = "https://www.last.fm/music/Synthetic+Artist/Synthetic+Album"
        self.assertEqual(url, public_url_value(url))
        self.assertIsNone(public_url_value("https://user:pass@example.test/"))
        self.assertIsNone(
            public_url_value("https://example.test/?%61pi_key=placeholder")
        )
        self.assertIsNone(public_url_value("mailto:synthetic@example.test"))


class AlbumDetailProjectionTests(unittest.TestCase):
    def setUp(self):
        self.connection = duckdb.connect()
        self.addCleanup(self.connection.close)
        self.connection.execute("""
            CREATE TABLE release_group (id INTEGER);
            INSERT INTO release_group VALUES (1), (2);
            CREATE TABLE release_group_primary_type (id INTEGER, name VARCHAR);
            INSERT INTO release_group_primary_type VALUES (1, 'Album');
            CREATE TABLE release_group_detail_endpoint (id INTEGER, gid VARCHAR, name VARCHAR, type INTEGER);
            INSERT INTO release_group_detail_endpoint VALUES (1, 'group-a', 'First', 1), (2, 'group-b', 'Second', 1);
            CREATE TABLE url_detail_endpoint (id INTEGER, gid VARCHAR, url VARCHAR);
            INSERT INTO url_detail_endpoint VALUES (5, 'url-a', 'https://www.last.fm/music/Synthetic');
            CREATE TABLE l_release_group_url (id INTEGER, link INTEGER, entity0 INTEGER, entity1 INTEGER, link_order INTEGER);
            INSERT INTO l_release_group_url VALUES (1, 3, 1, 5, 0);
            CREATE TABLE l_release_group_release_group AS SELECT * FROM l_release_group_url WHERE false;
            INSERT INTO l_release_group_release_group VALUES (2, 3, 2, 1, 0);
            CREATE TABLE link (id INTEGER, link_type INTEGER, begin_date_year INTEGER, ended BOOLEAN);
            INSERT INTO link VALUES (3, 9, 2001, true);
            CREATE TABLE link_type (id INTEGER, gid VARCHAR, name VARCHAR, reverse_link_phrase VARCHAR);
            INSERT INTO link_type VALUES (9, 'relation-type', 'synthetic relation', 'synthetic reverse phrase');
            CREATE TABLE link_attribute (link INTEGER, attribute_type INTEGER);
            INSERT INTO link_attribute VALUES (3, 6);
            CREATE TABLE link_attribute_credit (link INTEGER, attribute_type INTEGER, credited_as VARCHAR);
            INSERT INTO link_attribute_credit VALUES (3, 6, 'Printed Credit');
            CREATE TABLE link_attribute_text_value (link INTEGER, attribute_type INTEGER, text_value VARCHAR);
            INSERT INTO link_attribute_text_value VALUES (3, 6, '123');
            CREATE TABLE link_attribute_type (id INTEGER, gid VARCHAR, name VARCHAR);
            INSERT INTO link_attribute_type VALUES (6, 'attribute-type', 'number');
            CREATE TABLE artist_credit_name (artist_credit INTEGER, position INTEGER, artist INTEGER, name VARCHAR, join_phrase VARCHAR);
            INSERT INTO artist_credit_name VALUES (2, 1, 21, 'Credit B', ''), (2, 0, 20, 'Credit A', ' feat. ');
            CREATE TABLE artist_detail_endpoint (id INTEGER, gid VARCHAR, name VARCHAR);
            INSERT INTO artist_detail_endpoint VALUES (20, 'artist-a', 'Artist A'), (21, 'artist-b', 'Artist B');
            CREATE TABLE track (id INTEGER, medium INTEGER, recording INTEGER, position INTEGER, artist_credit INTEGER);
            INSERT INTO track VALUES (1, 31, 40, 1, 2), (2, 30, 40, 2, 2), (3, 30, 40, 1, 2);
            CREATE TABLE medium (id INTEGER, release INTEGER, position INTEGER, gid VARCHAR);
            INSERT INTO medium VALUES (30, 1001, 1, 'disc-1'), (31, 1001, 2, 'disc-2');
            CREATE TABLE recording_detail_endpoint (id INTEGER, gid VARCHAR, name VARCHAR);
            INSERT INTO recording_detail_endpoint VALUES (40, 'recording-a', 'Recording A');
            CREATE TABLE release_country (release INTEGER, country INTEGER, date_year INTEGER, date_month INTEGER, date_day INTEGER);
            INSERT INTO release_country VALUES (1001, 70, 2001, 12, 1), (1001, 70, 2002, 1, NULL);
            CREATE TABLE release_unknown_country AS SELECT * EXCLUDE(country) FROM release_country WHERE false;
            INSERT INTO release_unknown_country VALUES (1001, 2003, NULL, NULL);
            CREATE TABLE area_detail_endpoint (id INTEGER, gid VARCHAR, name VARCHAR);
            INSERT INTO area_detail_endpoint VALUES (70, 'area-a', 'Synthetic Region');
            CREATE TABLE iso_3166_1 (area INTEGER, code VARCHAR);
            INSERT INTO iso_3166_1 VALUES (70, 'XY'), (70, 'XZ');
        """)
        self.relationship_tables = {
            "l_release_group_url",
            "l_release_group_release_group",
        }
        prepare_projection(self.connection, self.relationship_tables)

    def items(self, sql):
        return [
            (owner, json.loads(item))
            for owner, item in self.connection.execute(sql).fetchall()
        ]

    def test_relationship_directions_typed_endpoints_and_attribute_values(self):
        rows = self.items(relationship_query(self.relationship_tables, "release_group"))
        self.assertEqual(
            [(1, "backward"), (1, "forward"), (2, "forward")],
            [(owner, item["direction"]) for owner, item in rows],
        )
        backwards = rows[0][1]
        self.assertEqual("group-b", backwards["entity0"]["id"])
        self.assertEqual("Album", backwards["entity1"]["type"]["name"])
        self.assertEqual(2001, backwards["link"]["begin_date_year"])
        self.assertTrue(backwards["link"]["ended"])
        self.assertEqual(
            "synthetic reverse phrase", backwards["type"]["reverse_link_phrase"]
        )
        self.assertEqual("123", backwards["attributes"][0]["text"]["text_value"])
        self.assertEqual(
            "Printed Credit", backwards["attributes"][0]["credit"]["credited_as"]
        )
        self.assertEqual(
            "https://www.last.fm/music/Synthetic", rows[1][1]["entity1"]["raw"]["url"]
        )

    def test_track_and_date_sections_preserve_order_and_nested_source_rows(self):
        sections = dict(edition_queries())
        tracks = [item for _, item in self.items(sections["tracks"])]
        self.assertEqual(
            [(1, 1), (1, 2), (2, 1)],
            [(item["mediumPosition"], item["raw"]["position"]) for item in tracks],
        )
        self.assertEqual("disc-1", tracks[0]["mediumId"])
        self.assertEqual("recording-a", tracks[0]["recording"]["gid"])
        self.assertEqual(
            ["artist-a", "artist-b"],
            [credit["artist"]["gid"] for credit in tracks[0]["credits"]],
        )
        self.assertEqual(" feat. ", tracks[0]["credits"][0]["raw"]["join_phrase"])
        dates = [item for _, item in self.items(sections["dates"])]
        self.assertEqual(
            [2001, 2002, 2003], [item["raw"]["date_year"] for item in dates]
        )
        self.assertEqual(["XY", "XZ"], dates[0]["countryCodes"])
        self.assertIsNone(dates[1]["raw"]["date_day"])
        self.assertIsNone(dates[2]["country"])

    def test_public_aggregates_and_genre_classifications_keep_the_source_rows(self):
        self.connection.execute("""
            CREATE TABLE release_group_meta (id INTEGER, rating INTEGER, rating_count INTEGER);
            INSERT INTO release_group_meta VALUES (1, 80, 5);
            CREATE TABLE release_meta (id INTEGER, cover_art_presence VARCHAR, amazon_asin VARCHAR, info_url VARCHAR);
            INSERT INTO release_meta VALUES
                (1001, 'present', 'ABCDEFGHIJ', 'https://example.test/info'),
                (1002, 'absent', NULL, 'https://example.test/?token=placeholder');
            CREATE TABLE tag (id INTEGER, name VARCHAR);
            INSERT INTO tag VALUES (5, 'synthetic canonical'), (6, 'synthetic alias'), (7, 'folksonomy');
            CREATE TABLE release_group_tag (release_group INTEGER, tag INTEGER, count INTEGER);
            INSERT INTO release_group_tag VALUES (1, 5, 10), (1, 6, 2), (1, 7, 1);
            CREATE TABLE genre (id INTEGER, gid VARCHAR, name VARCHAR);
            INSERT INTO genre VALUES (12, 'genre-a', 'synthetic canonical'), (13, 'genre-b', 'second genre');
            CREATE TABLE genre_alias (id INTEGER, genre INTEGER, name VARCHAR);
            INSERT INTO genre_alias VALUES (51, 12, 'synthetic alias'), (52, 13, 'synthetic canonical');
        """)
        group_sections = dict(additional_section_queries("group"))
        [(owner, aggregate)] = self.items(group_sections["metadata"])
        self.assertEqual(
            (1, 80, 5),
            (owner, aggregate["raw"]["rating"], aggregate["raw"]["rating_count"]),
        )
        tags = [item for _, item in self.items(group_sections["tags"])]
        self.assertEqual([10, 2, 1], [tag["raw"]["count"] for tag in tags])
        self.assertEqual("genre-a", tags[0]["genres"][0]["genre"]["gid"])
        self.assertIsNone(tags[0]["genres"][0]["alias"])
        self.assertEqual("synthetic alias", tags[1]["tag"]["name"])
        self.assertEqual(51, tags[1]["genres"][0]["alias"]["id"])
        self.assertEqual([], tags[2]["genres"])
        editions = dict(additional_section_queries("edition"))
        metadata = [item["raw"] for _, item in self.items(editions["metadata"])]
        self.assertEqual("present", metadata[0]["cover_art_presence"])
        self.assertEqual("ABCDEFGHIJ", metadata[0]["amazon_asin"])
        self.assertEqual("https://example.test/info", metadata[0]["info_url"])
        self.assertIsNone(metadata[1]["info_url"])

    def test_disc_ids_and_recording_identifiers_retain_edition_positions(self):
        self.connection.execute("""
            CREATE TABLE medium_cdtoc (id INTEGER, medium INTEGER, cdtoc INTEGER);
            INSERT INTO medium_cdtoc VALUES (80, 30, 81);
            CREATE TABLE cdtoc (id INTEGER, discid VARCHAR, track_offset INTEGER[]);
            INSERT INTO cdtoc VALUES (81, 'synthetic-disc-id', [150, 1000]);
            CREATE TABLE medium_index (medium INTEGER, toc VARCHAR);
            INSERT INTO medium_index VALUES (30, 'synthetic-index');
            CREATE TABLE medium_gid_redirect (gid VARCHAR, new_id INTEGER);
            INSERT INTO medium_gid_redirect VALUES ('old-disc-2', 31);
            ALTER TABLE track ADD COLUMN gid VARCHAR;
            UPDATE track SET gid = 'track-' || id;
            CREATE TABLE isrc (id INTEGER, recording INTEGER, isrc VARCHAR);
            INSERT INTO isrc VALUES (90, 40, 'XYXXX0000001');
            CREATE TABLE track_gid_redirect (gid VARCHAR, new_id INTEGER);
            INSERT INTO track_gid_redirect VALUES ('old-track', 1);
        """)
        sections = dict(additional_section_queries("edition"))
        discs = [item for _, item in self.items(sections["discs"])]
        self.assertEqual(
            ["medium_cdtoc", "medium_index", "medium_gid_redirect"],
            [row["table"] for row in discs],
        )
        self.assertEqual([150, 1000], discs[0]["cdtoc"]["track_offset"])
        self.assertEqual("synthetic-index", discs[1]["raw"]["toc"])
        self.assertEqual("disc-2", discs[2]["mediumId"])
        identifiers = [item for _, item in self.items(sections["identifiers"])]
        self.assertEqual(
            ["isrc", "track_gid_redirect"], [row["table"] for row in identifiers]
        )
        self.assertEqual("recording-a", identifiers[0]["recordingId"])
        self.assertEqual(["track-3", "track-2", "track-1"], identifiers[0]["trackIds"])
        self.assertEqual("old-track", identifiers[1]["raw"]["gid"])
        self.assertEqual("track-1", identifiers[1]["trackId"])
