import unittest

import duckdb
from build_series_members import (
    MEMBERSHIP_TYPES,
    album_membership_pages,
    pages,
    project,
    relationship_table,
)


class SeriesMemberProjectionTest(unittest.TestCase):
    def test_membership_scope_order_credits_and_empty_series(self):
        with duckdb.connect() as db:
            db.execute(
                """
              CREATE TABLE series(id INT, gid VARCHAR, name VARCHAR, type INT, ordering_type INT);
              CREATE TABLE series_type(id INT, entity_type VARCHAR);
              CREATE TABLE link(id INT, link_type INT, ended BOOLEAN);
              CREATE TABLE link_type(id INT, gid VARCHAR);
              CREATE TABLE link_attribute_text_value(link INT, attribute_type INT, text_value VARCHAR);
              CREATE TABLE artist_credit(id INT, name VARCHAR);
              CREATE TABLE artist_credit_name(artist_credit INT, position INT, artist INT, name VARCHAR, join_phrase VARCHAR);
              CREATE TABLE release_country(release INT, date_year INT, date_month INT, date_day INT);
              CREATE TABLE release_unknown_country(release INT, date_year INT, date_month INT, date_day INT);
              CREATE TABLE release_group_meta(id INT, first_release_date_year INT, first_release_date_month INT, first_release_date_day INT);
              CREATE TABLE release_meta(id INT, cover_art_presence VARCHAR);
            """
            )
            for kind in MEMBERSHIP_TYPES:
                if kind != "series":
                    db.execute(
                        f"CREATE TABLE {kind}(id INT, gid VARCHAR, name VARCHAR, artist_credit INT)"
                    )
                db.execute(
                    f"CREATE TABLE {relationship_table(kind)}(id INT, entity0 INT, entity1 INT, link INT, link_order INT)"
                )
            db.execute(
                """
              ALTER TABLE release ADD COLUMN release_group INT;
              INSERT INTO series_type VALUES (1,'release_group'),(2,'work'),(3,'series'),(4,'release');
              INSERT INTO series VALUES (1,'album-list','Album list',1,1),(2,'empty','Empty',1,1),
                (3,'works','Works',2,1),(4,'lists','Lists',3,1),(5,'edition-list','Edition list',4,2),
                (6,'auto','Automatic album list',1,1),(7,'manual','Manual album list',1,2),
                (8,'apostrophes','Similar titles',1,2);
              INSERT INTO artist_credit VALUES (1,'Singer feat. Guest'),(2,' singer & GUEST  ');
              INSERT INTO artist VALUES (1,'artist-a','The Singer',NULL),(2,'artist-b','Guest',NULL);
              INSERT INTO artist_credit_name VALUES (1,1,2,'Guest',''),(1,0,1,'Singer',' feat. ');
              INSERT INTO release_group VALUES (1,'album-a','One',1),(2,'album-b','Two',1),
                (3,'other','  TWO  ',2),(4,'series-art-1','Volume 10',1),(5,'series-art-2','volume 2',1),
                (6,'series-art-3','Volume 2',1),(7,'series-art-4','Volume 20',1),(8,'series-art-5','Volume 2',1),
                (9,'straight','Volume''s 9',1),(10,'curly','Volume’s 2',1);
              INSERT INTO release VALUES (1,'edition-a','First edition',1,1),(2,'edition-b','Second edition',1,1),
                (3,'edition-c','An unrelated edition',1,3),(4,'edition-d','No public art',1,3);
              INSERT INTO release_country VALUES (1,2005,NULL,NULL),(2,1998,3,9),(3,2000,1,1);
              INSERT INTO release_unknown_country VALUES (2,2002,4,6),(4,2015,3,NULL);
              INSERT INTO release_group_meta VALUES (1,1998,3,NULL),(2,2005,NULL,NULL);
              INSERT INTO release_meta VALUES (1,'present'),(2,'present'),(3,'absent'),(4,'darkened');
              INSERT INTO work VALUES (9,'work','Composition',NULL);
              INSERT INTO link VALUES (1,1,false),(2,1,true),(3,2,false),(4,3,false),(5,4,false),(6,5,false),(7,5,false),
                (8,1,false),(9,1,false),(10,1,false),(11,1,false),(12,1,false);
              INSERT INTO l_release_group_series VALUES (7,1,1,1,2),(8,2,1,2,1);
              INSERT INTO l_release_group_series VALUES
                (20,4,6,8,99),(21,5,6,9,99),(22,6,6,10,99),(23,7,6,11,0),(24,8,6,12,99),
                (25,4,7,8,99),(26,5,7,9,99),(27,6,7,10,99),(28,7,7,11,0),(29,8,7,12,99),
                (30,9,8,8,3),(31,10,8,9,3);
              INSERT INTO l_release_series VALUES (14,1,5,6,3),(15,4,5,7,4);
              INSERT INTO l_series_work VALUES (11,3,9,3,1);
              INSERT INTO l_series_series VALUES (12,1,4,4,1),(13,4,1,5,9);
              INSERT INTO link_attribute_text_value VALUES (1,788,'II'),(2,788,'1'),(1,1032,'another number'),
                (8,788,'A10'),(9,788,'No. 02'),(10,788,'No. 02'),(11,788,'IV'),(12,1032,'wrong number');
            """
            )
            db.executemany(
                "INSERT INTO link_type VALUES (?,?)",
                [
                    (1, MEMBERSHIP_TYPES["release_group"]),
                    (2, MEMBERSHIP_TYPES["work"]),
                    (3, MEMBERSHIP_TYPES["series"]),
                    (4, "subseries"),
                    (5, MEMBERSHIP_TYPES["release"]),
                ],
            )
            project(db)
            results = {p["seriesId"]: p for p in pages(db)}
            self.assertEqual(results["empty"]["members"], [])
            album = results["album-list"]["members"]
            self.assertEqual(
                [(r["id"], r["number"], r["uniqueCreditTitle"]) for r in album],
                [("album-b", "1", False), ("album-a", "II", True)],
            )
            self.assertTrue(album[0]["ended"])
            self.assertEqual(album[1]["artist"], "Singer feat. Guest")
            self.assertEqual(album[1]["releaseDate"], "1998-03")
            self.assertEqual(album[1]["coverArtReleaseId"], "edition-b")
            self.assertEqual(
                album[1]["artistCredits"],
                [
                    dict(
                        name="Singer",
                        musicbrainzId="artist-a",
                        billingOrder=0,
                        joinPhrase=" feat. ",
                    ),
                    dict(
                        name="Guest",
                        musicbrainzId="artist-b",
                        billingOrder=1,
                        joinPhrase="",
                    ),
                ],
            )
            self.assertNotIn("coverArtReleaseId", album[0])
            exact, darkened = results["edition-list"]["members"]
            self.assertEqual(exact["groupId"], "album-a")
            self.assertEqual(exact["releaseDate"], "2005")
            self.assertEqual(exact["coverArtReleaseId"], "edition-a")
            self.assertEqual(darkened["releaseDate"], "2015-03")
            self.assertNotIn("coverArtReleaseId", darkened)
            self.assertEqual(results["works"]["members"][0]["id"], "work")
            self.assertNotIn("artistCredits", results["works"]["members"][0])
            self.assertEqual(results["lists"]["members"][0]["id"], "album-list")

            for series_id in ("auto", "manual"):
                self.assertEqual(
                    [
                        (r["id"], r["sourceOrder"], r["sourcePosition"], r["number"])
                        for r in results[series_id]["members"]
                    ],
                    [
                        ("series-art-4", 0, 1, "IV"),
                        ("series-art-2", 99, 2, "No. 02"),
                        ("series-art-3", 99, 3, "No. 02"),
                        ("series-art-5", 99, 4, None),
                        ("series-art-1", 99, 5, "A10"),
                    ],
                )
            self.assertEqual(
                [row["id"] for row in results["apostrophes"]["members"]],
                ["curly", "straight"],
            )

            inverse = {
                (p["entityType"], p["id"]): p for p in album_membership_pages(db)
            }
            release = inverse["release", "edition-a"]
            self.assertEqual(release["groupId"], "album-a")
            self.assertEqual(release["memberships"][0]["seriesId"], "edition-list")
            alias = inverse["release", "edition-b"]
            self.assertEqual(alias["groupId"], "album-a")
            self.assertEqual(alias["memberships"], [])
            self.assertNotIn(("release", "edition-c"), inverse)
            self.assertEqual(
                inverse["release_group", "album-a"]["memberships"],
                [
                    dict(
                        seriesId="album-list",
                        seriesName="Album list",
                        relationId=7,
                        number="II",
                        sourceOrder=2,
                        ended=False,
                        rosterPage=1,
                        sourcePosition=2,
                    )
                ],
            )

            db.execute(
                "INSERT INTO roster SELECT 1,100+i,'release_group','album-a','One',NULL,NULL,i+10,false FROM range(50) t(i)"
            )
            split = [p for p in pages(db) if p["seriesId"] == "album-list"]
            self.assertEqual(
                [(p["page"], len(p["members"]), p["total"]) for p in split],
                [(1, 50, 52), (2, 2, 52)],
            )
            group_pages = [
                p for p in album_membership_pages(db) if p["id"] == "album-a"
            ]
            self.assertEqual(
                [(p["page"], p["total"]) for p in group_pages], [(1, 51), (2, 51)]
            )
            self.assertEqual(group_pages[0]["memberships"][-1]["rosterPage"], 2)
            self.assertEqual(group_pages[1]["memberships"][0]["relationId"], 149)
            self.assertEqual(group_pages[1]["memberships"][0]["rosterPage"], 2)
            self.assertEqual(group_pages[1]["memberships"][0]["sourcePosition"], 52)


if __name__ == "__main__":
    unittest.main()
