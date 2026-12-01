import unittest

import duckdb
from build_series_members import MEMBERSHIP_TYPES, pages, project, relationship_table


class SeriesMemberProjectionTest(unittest.TestCase):
    def test_membership_scope_order_credits_and_empty_series(self):
        with duckdb.connect() as db:
            db.execute("""
              CREATE TABLE series(id INT, gid VARCHAR, name VARCHAR, type INT);
              CREATE TABLE series_type(id INT, entity_type VARCHAR);
              CREATE TABLE link(id INT, link_type INT, ended BOOLEAN);
              CREATE TABLE link_type(id INT, gid VARCHAR);
              CREATE TABLE link_attribute_type(id INT, name VARCHAR);
              CREATE TABLE link_attribute_text_value(link INT, attribute_type INT, text_value VARCHAR);
              CREATE TABLE artist_credit(id INT, name VARCHAR);
            """)
            for kind in MEMBERSHIP_TYPES:
                if kind != "series":
                    db.execute(
                        f"CREATE TABLE {kind}(id INT, gid VARCHAR, name VARCHAR, artist_credit INT)"
                    )
                db.execute(
                    f"CREATE TABLE {relationship_table(kind)}(id INT, entity0 INT, entity1 INT, link INT, link_order INT)"
                )
            db.execute("""
              INSERT INTO series_type VALUES (1,'release_group'),(2,'work'),(3,'series');
              INSERT INTO series VALUES (1,'album-list','Album list',1),(2,'empty','Empty',1),
                (3,'works','Works',2),(4,'lists','Lists',3);
              INSERT INTO artist_credit VALUES (1,'Singer feat. Guest'),(2,' singer & GUEST  ');
              INSERT INTO release_group VALUES (1,'album-a','One',1),(2,'album-b','Two',1),
                (3,'other','  TWO  ',2);
              INSERT INTO work VALUES (9,'work','Composition',NULL);
              INSERT INTO link VALUES (1,1,false),(2,1,true),(3,2,false),(4,3,false),(5,4,false);
              INSERT INTO l_release_group_series VALUES (7,1,1,1,2),(8,2,1,2,1);
              INSERT INTO l_series_work VALUES (11,3,9,3,1);
              INSERT INTO l_series_series VALUES (12,1,4,4,1),(13,4,1,5,9);
              INSERT INTO link_attribute_type VALUES (788,'number'),(999,'other');
              INSERT INTO link_attribute_text_value VALUES (1,788,'II'),(2,788,'1'),(1,999,'extra');
            """)
            db.executemany(
                "INSERT INTO link_type VALUES (?,?)",
                [
                    (1, MEMBERSHIP_TYPES["release_group"]),
                    (2, MEMBERSHIP_TYPES["work"]),
                    (3, MEMBERSHIP_TYPES["series"]),
                    (4, "subseries"),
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
            self.assertEqual(results["works"]["members"][0]["id"], "work")
            self.assertEqual(results["lists"]["members"][0]["id"], "album-list")
            db.execute(
                "INSERT INTO roster SELECT 1,100+i,'release_group','more-'||i,'More',NULL,NULL,i+10,false FROM range(50) t(i)"
            )
            split = [p for p in pages(db) if p["seriesId"] == "album-list"]
            self.assertEqual(
                [(p["page"], len(p["members"]), p["total"]) for p in split],
                [(1, 50, 52), (2, 2, 52)],
            )


if __name__ == "__main__":
    unittest.main()
