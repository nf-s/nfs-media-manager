import unittest

import duckdb

from build_album_edition_urls import DISCOGS, VIDEO, edition_address, project, records


class EditionAddressTest(unittest.TestCase):
    def test_direct_native_addresses_are_normalized(self):
        discogs = edition_address(
            "http://discogs.com/release/1234-Example?utm_campaign=test", "discogs", DISCOGS
        )
        self.assertEqual(discogs, {
            "service": "discogs", "referenceType": "release", "externalId": "1234",
            "url": "https://www.discogs.com/release/1234", "relationship": "discogs",
        })
        lastfm = edition_address(
            "https://last.fm/music/+noredirect/Example%20Artist/An%20Album/", "other databases", "fixture"
        )
        self.assertEqual(lastfm["externalId"], "https://www.last.fm/music/Example+Artist/An+Album")
        rym = edition_address(
            "https://www.rateyourmusic.com/release/album/example/an-album", "other databases", "fixture"
        )
        self.assertEqual(rym["externalId"], "https://rateyourmusic.com/release/album/example/an-album/")

    def test_collection_group_review_and_credential_urls_are_excluded(self):
        invalid = [
            ("https://www.discogs.com/master/1234", DISCOGS),
            ("https://www.discogs.com/release/1234", "other-relationship"),
            ("https://discogs.com:1234/release/1234", DISCOGS),
            ("https://user@discogs.com/release/1234", DISCOGS),
            ("https://discogs.com/release/1234?edition=300", DISCOGS),
            ("https://rateyourmusic.com/release/album/example/an-album/reviews", "fixture"),
            ("https://last.fm/music/example", "fixture"),
            ("https://open.spotify.com/album/abcdefghijklmnopqrstuv", "fixture"),
        ]
        for address, relationship_type in invalid:
            with self.subTest(address=address):
                self.assertIsNone(edition_address(address, "discogs", relationship_type))

    def test_projection_keeps_exact_release_and_its_redirect(self):
        with duckdb.connect() as db:
            db.execute(f"""
                CREATE TABLE release_group(id INTEGER, gid VARCHAR);
                CREATE TABLE release(id INTEGER, gid VARCHAR, release_group INTEGER);
                CREATE TABLE release_gid_redirect(gid VARCHAR, new_id INTEGER);
                CREATE TABLE l_release_url(entity0 INTEGER, entity1 INTEGER, link INTEGER);
                CREATE TABLE link(id INTEGER, link_type INTEGER, ended BOOLEAN,
                    end_date_year INTEGER, end_date_month INTEGER, end_date_day INTEGER);
                CREATE TABLE link_type(id INTEGER, gid VARCHAR, name VARCHAR, entity_type0 VARCHAR, entity_type1 VARCHAR);
                CREATE TABLE link_attribute(link INTEGER, attribute_type INTEGER);
                CREATE TABLE link_attribute_type(id INTEGER, gid VARCHAR);
                CREATE TABLE url(id INTEGER, url VARCHAR);
                INSERT INTO release_group VALUES (1, 'group');
                INSERT INTO release VALUES (2, 'edition', 1), (3, 'sibling', 1);
                INSERT INTO release_gid_redirect VALUES ('alias', 2);
                INSERT INTO link_type VALUES (1, '{DISCOGS}', 'discogs', 'release', 'url');
                INSERT INTO link VALUES (1, 1, FALSE, NULL, NULL, NULL), (2, 1, TRUE, NULL, NULL, NULL),
                    (3, 1, FALSE, 2020, NULL, NULL), (4, 1, FALSE, NULL, NULL, NULL);
                INSERT INTO link_attribute_type VALUES (1, '{VIDEO}');
                INSERT INTO link_attribute VALUES (4, 1);
                INSERT INTO url VALUES (1, 'https://discogs.com/release/1234'),
                    (2, 'https://discogs.com/release/2000'), (3, 'https://discogs.com/release/3000'),
                    (4, 'https://discogs.com/release/4000'), (5, 'https://discogs.com/release/5000');
                INSERT INTO l_release_url VALUES (2, 1, 1), (2, 1, 1), (2, 2, 2), (2, 3, 3), (2, 4, 4), (3, 5, 1);
            """)
            results = list(records(project(db)))
        self.assertEqual([(item["id"], item["canonicalId"], item["groupId"],
                           [ref["externalId"] for ref in item["addresses"]]) for item in results],
                         [("alias", "edition", "group", ["1234"]),
                          ("edition", "edition", "group", ["1234"]),
                          ("sibling", "sibling", "group", ["5000"])] )

    def test_relevant_relationship_overflow_stops_the_build(self):
        with duckdb.connect() as db:
            cursor = db.execute(f"""
                SELECT 'edition', 'edition', 'group', 'https://discogs.com/release/' || n, 'discogs', '{DISCOGS}'
                FROM range(1, 102) AS entries(n)
            """)
            with self.assertRaisesRegex(ValueError, "Invalid edition URL evidence"):
                list(records(cursor))


if __name__ == '__main__':
    unittest.main()
