import json
import unittest
from gzip import decompress
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
from build_musicbrainz import search_name, spotify_album_key, tidal_album_key
from shard_index import ShardIndex


class MusicBrainzKeysTest(unittest.TestCase):
    def test_unicode_title_and_artist_normalization(self):
        self.assertEqual(
            search_name("  ＡＢＣ—L’Arc ～ Café . ＩＩⅩ  "), "abc l arc café iix"
        )
        self.assertEqual(search_name("四十：奏 (Disc 2)!"), "四十 奏 disc 2")
        self.assertEqual(search_name(" ΣΟΦΌΣ / BİR "), "σοφός bi r")
        self.assertEqual(search_name(" — "), "")

    def test_reliable_service_keys_use_their_own_album_path(self):
        album = "A0123456789b0123456789"
        self.assertEqual(
            spotify_album_key(f"https://open.spotify.com/album/{album}?x=1"),
            f"spotify:{album}",
        )
        for url in (
            f"https://open.spotify.com/track/{album}",
            f"https://open.spotify.com.example/album/{album}",
            f"https://example.test@open.spotify.com/album/{album}",
            f"https://open.spotify.com/album/{album}/extra",
        ):
            with self.subTest(url=url):
                self.assertIsNone(spotify_album_key(url))
        self.assertEqual(
            tidal_album_key("https://listen.tidal.com/album/1234"), "tidal:1234"
        )
        self.assertEqual(
            tidal_album_key("https://tidal.com/browse/album/1234/"), "tidal:1234"
        )
        self.assertIsNone(tidal_album_key("https://tidal.com/track/1234"))
        self.assertIsNone(spotify_album_key(None))
        self.assertIsNone(tidal_album_key(None))

    def test_candidate_overflow_keeps_distinct_groups_and_editions(self):
        with duckdb.connect() as connection:
            connection.execute("""
                CREATE TABLE candidate_partition AS
                SELECT 'barcode:example' AS key,
                       'group-' || lpad((n // 2)::VARCHAR, 2, '0') AS group_id,
                       'edition-' || lpad(n::VARCHAR, 2, '0') AS edition_id
                FROM range(42) AS source(n)
                UNION ALL
                SELECT 'title:example', 'group-00', NULL
            """)
            query = Path(__file__).with_name("musicbrainz_candidates.sql").read_text()
            candidates = {
                key: json.loads(body)
                for key, body in connection.execute(query).fetchall()
            }
        barcode = candidates["barcode:example"]
        self.assertTrue(barcode["truncated"])
        self.assertEqual(barcode["groupIds"], [f"group-{n:02}" for n in range(20)])
        self.assertEqual(barcode["editionIds"], [f"edition-{n:02}" for n in range(20)])
        self.assertFalse(candidates["title:example"]["truncated"])
        self.assertEqual(candidates["title:example"]["editionIds"], [])


class ShardIndexTest(unittest.TestCase):
    def test_shard_records_can_be_decoded_by_independent_ranges(self):
        with TemporaryDirectory() as tmp:
            output = Path(tmp)
            writer = ShardIndex(output)
            keys = {}
            # Find different keys in one shard without relying on catalog data.
            for n in range(1000):
                key = f"title:{n}\tartist"
                digest = sha256(key.encode()).hexdigest()
                if digest[:3] in keys:
                    left = keys[digest[:3]]
                    right = digest
                    break
                keys[digest[:3]] = digest
            else:
                self.fail("Expected two deterministic keys in one shard")
            values = {left: "Café", right: "盤"}
            for n in range(1000):
                key = f"title:{n}\tartist"
                digest = sha256(key.encode()).hexdigest()
                if digest in values:
                    writer.add(key, json.dumps(values[digest], ensure_ascii=False))
            self.assertEqual(writer.finish()["records"], 2)
            lines = (output / f"{left[:3]}.idx").read_text().splitlines()
            payload = (output / f"{left[:3]}.gz").read_bytes()
            self.assertEqual(lines, sorted(lines))
            for line in lines:
                digest, offset, length = line.split("\t")
                start, count = int(offset), int(length)
                self.assertEqual(
                    json.loads(decompress(payload[start : start + count])),
                    values[digest],
                )

    def test_duplicate_keys_are_rejected(self):
        with TemporaryDirectory() as tmp:
            writer = ShardIndex(Path(tmp))
            writer.add("group:example", "{}")
            writer.add("group:example", "{}")
            with self.assertRaisesRegex(ValueError, "Duplicate key"):
                writer.finish()


if __name__ == "__main__":
    unittest.main()
