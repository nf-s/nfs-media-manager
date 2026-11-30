import json
import unittest
from gzip import decompress
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

import duckdb
from build_musicbrainz_entities import (
    ENTITY_LANE,
    ENTITY_TABLES,
    build_entity_index,
    native_service_id,
)

SPOTIFY_ID = "ABC1234567890123456789"
ARTIST_ID = str(UUID(int=100))
RECORDING_ID = str(UUID(int=200))
VIDEO_ID = str(UUID(int=201))
RECORDING_REDIRECT = str(UUID(int=202))
ARTIST_REDIRECT = str(UUID(int=101))


def read_packed(root: Path, manifest: dict, key: str):
    digest = sha256(key.encode()).hexdigest()
    shard = manifest["shards"].get(digest[:3])
    if not shard:
        return None
    name, index_start, index_size, payload_start, payload_size = shard
    pack = root / "packs" / name
    with pack.open("rb") as source:
        source.seek(index_start)
        index = source.read(index_size).decode("ascii")
        for line in index.splitlines():
            fingerprint, position, length = line.split("\t")
            if fingerprint == digest:
                start, count = int(position), int(length)
                if start + count > payload_size:
                    raise ValueError("Record extends beyond the payload range")
                source.seek(payload_start + start)
                return json.loads(decompress(source.read(count)))
    return None


def fixture_tables(directory: Path) -> dict[str, list[str]]:
    # Identifiers deliberately overlap between entity types. Relations have
    # invalid counterparts for each way a link can be ineligible.
    with duckdb.connect() as connection:
        connection.execute(f"""
            CREATE TABLE artist AS SELECT 2 AS id, '{ARTIST_ID}' AS gid, 'Café Moon' AS name;
            CREATE TABLE artist_alias AS SELECT 2 AS artist, 'Cafe Moon' AS name;
            CREATE TABLE artist_credit_name AS
            SELECT * FROM (VALUES (1, 1, 'June'), (1, 0, 'Café Moon')) x(artist_credit, position, name);
            CREATE TABLE artist_gid_redirect AS SELECT '{ARTIST_REDIRECT}' gid, 2 new_id;
            CREATE TABLE recording AS
            SELECT * FROM (VALUES
                (2, '{RECORDING_ID}', 'Blue Night', 1, 21000, false),
                (4, '{VIDEO_ID}', 'Blue Night', 1, 21000, true),
                (5, '{UUID(int=203)}', 'Excluded Sample', 1, 21000, false)
            ) r(id, gid, name, artist_credit, length, video);
            INSERT INTO recording
            SELECT n * 2, '00000000-0000-0000-0000-' || lpad(n::VARCHAR, 12, '0'),
                   'Overflow', 1, NULL, false
            FROM range(10, 31) x(n);
            CREATE TABLE recording_alias AS
            SELECT * FROM (VALUES (2, 'Ａｚｕｌ—Night'), (2, 'Ａｚｕｌ—Night'), (20, 'Overflow'))
            x(recording, name);
            CREATE TABLE recording_gid_redirect AS
            SELECT '{RECORDING_REDIRECT}' gid, 2 new_id
            UNION ALL SELECT '{UUID(int=205)}', 4;
            CREATE TABLE isrc AS
            SELECT * FROM (VALUES (2, 'au-nab-24-12345'), (2, 'AUNAB2412345'),
                                 (2, '1234'), (4, 'AUNAB2465432')) i(recording, isrc);
            CREATE TABLE link_type AS
            SELECT * FROM (VALUES
                (1, '7e41ef12-a124-4324-afdb-fdbae687a89c', 'recording', 'url'),
                (2, 'b5f3058a-666c-406f-aafb-f9249fc7b122', 'recording', 'url'),
                (3, '769085a1-c2f7-4c24-a532-2375a77693bd', 'artist', 'url'),
                (4, '63cc5d1f-f096-4c94-a43f-ecb32ea94161', 'artist', 'url'),
                (5, '08445ccf-7b99-4438-9f9a-fb9ac18099ee', 'release', 'url')
            ) t(id, gid, entity_type0, entity_type1);
            CREATE TABLE link AS
            SELECT * FROM (VALUES
                (1, 1, false, NULL, NULL, NULL), (2, 2, false, NULL, NULL, NULL),
                (3, 3, false, NULL, NULL, NULL), (4, 4, false, NULL, NULL, NULL),
                (5, 5, false, NULL, NULL, NULL), (6, 2, true, 2025, NULL, NULL),
                (7, 2, false, NULL, NULL, NULL), (8, 2, false, NULL, 3, NULL)
            ) l(id, link_type, ended, end_date_year, end_date_month, end_date_day);
            CREATE TABLE link_attribute AS SELECT 7 link, 1 attribute_type;
            CREATE TABLE link_attribute_type AS
            SELECT 1 id, '112054d5-e706-4dd8-99ea-09aabee36cd6' gid;
            CREATE TABLE url AS
            SELECT * FROM (VALUES
                (1, 'https://open.spotify.com/track/{SPOTIFY_ID}'),
                (2, 'https://listen.tidal.com/browse/track/123/'),
                (3, 'https://open.spotify.com/artist/{SPOTIFY_ID}'),
                (4, 'https://tidal.com/artist/123'),
                (5, 'https://tidal.com/track/456'),
                (6, 'https://tidal.com/track/789'),
                (7, 'https://tidal.com/track/101112'),
                (8, 'https://tidal.com/track/131415'),
                (9, 'https://tidal.com/track/161718'),
                (10, 'https://tidal.com/track/19')
            ) u(id, url);
            CREATE TABLE l_recording_url AS
            SELECT * FROM (VALUES
                (1, 2, 1), (2, 2, 2), (2, 2, 2), (1, 2, 3), (4, 2, 4),
                (5, 2, 5), (6, 2, 6), (7, 2, 7), (8, 2, 8), (2, 4, 9), (4, 2, 10)
            ) r(link, entity0, entity1);
            CREATE TABLE l_artist_url AS
            SELECT * FROM (VALUES (3, 2, 3), (4, 2, 4), (2, 2, 4)) r(link, entity0, entity1);
        """)
        tables = {}
        for table in ENTITY_TABLES:
            path = str(directory / f"{table}.parquet")
            connection.execute(f"COPY {table} TO ? (FORMAT PARQUET)", [path])
            tables[table] = [path]
        return tables


class MusicBrainzEntitiesTest(unittest.TestCase):
    def test_typed_native_url_requires_a_known_host_service_and_entity(self):
        self.assertEqual(
            native_service_id(f"recording:spotify:https://open.spotify.com/track/{SPOTIFY_ID}?si=1"),
            SPOTIFY_ID,
        )
        for address in (
            "https://listen.tidal.com/video/123",
            "https://listen.tidal.com/track/123/more",
            "https://listen.tidal.com/artist/123",
            "https://listen.tidal.com.example/track/123",
            "https://test@listen.tidal.com/track/123",
            "https://listen.tidal.com:443/track/123",
            "https://listen.tidal.com/track/123 456",
        ):
            with self.subTest(address=address):
                self.assertIsNone(native_service_id(f"recording:tidal:{address}"))

    def test_projection_keeps_credits_and_typed_ambiguity_in_packed_ranges(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            tables = fixture_tables(directory)
            target = directory / "output"
            original_albums = target / "current.json"
            target.mkdir()
            original_albums.write_text('{"sentinel": true}')
            report = build_entity_index(
                tables, "a" * 40, "2026-11-28", "fictional", 2, target, directory
            )
            lane = target / ENTITY_LANE
            manifest = json.loads((lane / "current.json").read_text())

            def read(key):
                return read_packed(lane, manifest, key)

            self.assertEqual(original_albums.read_text(), '{"sentinel": true}')
            self.assertEqual(manifest["snapshotDate"], "2026-11-28")
            self.assertEqual(manifest["source"]["mirrorCommit"], "a" * 40)
            self.assertFalse(manifest["complete"])
            self.assertEqual(report["counts"]["recordings"], 22)
            self.assertEqual(report["counts"]["recordingRedirects"], 1)
            self.assertEqual(report["counts"]["artists"], 1)
            self.assertEqual(report["counts"]["artistRedirects"], 1)
            self.assertEqual(len(set(p[0] for p in manifest["shards"].values())), len(list((lane / "packs").iterdir())))

            artist = read("artist:" + ARTIST_ID)
            recording = read("recording:" + RECORDING_ID)
            self.assertEqual(recording["artists"], ["Café Moon", "June"])
            self.assertEqual(recording["aliases"], ["Ａｚｕｌ—Night"])
            self.assertEqual(recording["isrcs"], ["AUNAB2412345"])
            self.assertEqual(recording["durationMs"], 21000)
            self.assertEqual(recording["services"], [
                {"provider": "spotify", "id": SPOTIFY_ID},
                {"provider": "tidal", "id": "123"},
            ])
            self.assertEqual(artist["kind"], "artist")
            self.assertEqual(artist["services"], recording["services"])
            self.assertEqual(read("recording:" + RECORDING_REDIRECT), recording)
            self.assertEqual(read("artist:" + ARTIST_REDIRECT), artist)

            for key, mbid in (
                ("tidal-track:123", RECORDING_ID),
                ("spotify-track:" + SPOTIFY_ID, RECORDING_ID),
                ("recording-title:blue night\tcafé moon", RECORDING_ID),
                ("recording-title:azul night\tcafé moon", RECORDING_ID),
                ("isrc:AUNAB2412345", RECORDING_ID),
                ("tidal-artist:123", ARTIST_ID),
                ("spotify-artist:" + SPOTIFY_ID, ARTIST_ID),
                ("artist-name:cafe moon", ARTIST_ID),
                ("artist-name:café moon", ARTIST_ID),
            ):
                with self.subTest(key=key):
                    self.assertEqual(read(key), {"kind": "identities", "ids": [mbid], "truncated": False})
            for key in (
                "tidal-track:19", "tidal-track:456", "tidal-track:789",
                "tidal-track:101112", "tidal-track:131415", "tidal-track:161718",
                "isrc:AUNAB2465432", "recording:" + VIDEO_ID, "artist:" + RECORDING_ID,
                "group:" + RECORDING_ID, "recording-title:excluded sample\tcafé moon",
            ):
                with self.subTest(key=key):
                    self.assertIsNone(read(key))
            self.assertEqual(
                read("recording-title:overflow\tcafé moon"),
                {
                    "kind": "identities",
                    "ids": [f"00000000-0000-0000-0000-{n:012}" for n in range(10, 30)],
                    "truncated": True,
                },
            )
            self.assertEqual(
                {entry.name for entry in lane.iterdir()}, {"current.json", "packs"}
            )

    def test_sample_preserves_the_complete_local_pointer(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            lane = root / ENTITY_LANE
            lane.mkdir()
            current = lane / "current.json"
            active = '{"complete": true, "revision": "full-fixture"}'
            current.write_text(active)
            with self.assertRaisesRegex(ValueError, "cannot replace a complete"):
                build_entity_index(
                    {}, "a" * 40, "2026-11-28", "sample-fixture", 2, root, root
                )
            self.assertEqual(current.read_text(), active)


if __name__ == "__main__":
    unittest.main()
