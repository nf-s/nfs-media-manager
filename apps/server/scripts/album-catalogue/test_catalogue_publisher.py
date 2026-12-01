import importlib.util
import json
import unittest
from gzip import compress
from hashlib import sha256
from pathlib import Path
from threading import Lock
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "pack-album-catalogue.py"
spec = importlib.util.spec_from_file_location("catalogue_publisher", SCRIPT)
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


def write_core_fixture(lane: Path) -> dict:
    body = compress(b'{"kind":"identities","ids":[],"truncated":false}', mtime=0)
    manifest = {
        "format": 1,
        "lane": "core-entities",
        "revision": "publisher-fixture",
        "snapshotDate": "2026-11-28",
        "complete": True,
        "shards": {},
    }
    packs = lane / "packs"
    packs.mkdir()
    for prefix in range(256):
        contents = bytearray()
        shard_entries = {}
        for n in range(16):
            shard = f"{prefix * 16 + n:03x}"
            index = f"{shard:<064}\t0\t{len(body)}\n".encode("ascii")
            shard_entries[shard] = [
                len(contents),
                len(index),
                len(contents) + len(index),
                len(body),
            ]
            contents.extend(index)
            contents.extend(body)
        digest = sha256(contents).hexdigest()
        (packs / digest).write_bytes(contents)
        manifest["shards"].update(
            {shard: [digest, *entry] for shard, entry in shard_entries.items()}
        )
    (lane / "current.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


class CataloguePublisherTest(unittest.TestCase):
    def test_edition_url_publication_checks_counts_and_publishes_the_snapshot_first(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            fixture = write_core_fixture(root)
            lane = "album-edition-urls"
            revision = "core-edition-urls-2026-11-28-aaaaaaaaaaaa-v2"
            coverage = {"records": 16, "editions": 14, "redirects": 2}
            pointer = fixture | {
                "lane": lane, "revision": revision, "coverage": coverage,
                "source": {"mirrorCommit": "a" * 40},
                "shards": {key: value for key, value in fixture["shards"].items() if key.startswith("00")},
            }
            current = root / "current.json"
            current.write_text(json.dumps(pointer))
            upload = Mock()
            with patch("builtins.print"):
                publisher.publish_packed_entities(root, lane=lane, upload=upload)
            self.assertEqual([call.args[0] for call in upload.call_args_list[-3:]], [
                f"{lane}/manifests/{revision}.json", f"{lane}/snapshots/2026-11-28-aaaaaaaaaaaa.json",
                f"{lane}/current.json",
            ])
            current.write_text(json.dumps(pointer | {"coverage": coverage | {"records": 15, "editions": 13}}))
            upload.reset_mock()
            with self.assertRaisesRegex(ValueError, "Packed records differ"):
                publisher.publish_packed_entities(root, lane=lane, upload=upload)
            upload.assert_not_called()

    def test_series_member_count_is_checked_before_pointer_activation(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            fixture = write_core_fixture(root)
            entries = {k: v for k, v in fixture["shards"].items() if k.startswith("00")}
            source = {"mirrorCommit": "a" * 40}
            coverage = {"pages": 16, "members": 18, "series": 16}
            pointer = fixture | {"lane": "series-members", "shards": entries,
                                 "source": source, "coverage": coverage}
            current = root / "current.json"
            current.write_text(json.dumps(pointer))
            upload = Mock()
            with patch("builtins.print"):
                publisher.publish_packed_entities(root, lane="series-members", upload=upload)
            self.assertEqual(upload.call_args_list[-1].args[0], "series-members/current.json")
            current.write_text(json.dumps(pointer | {"coverage": coverage | {"pages": 17}}))
            upload.reset_mock()
            with self.assertRaisesRegex(ValueError, "Packed pages differ"):
                publisher.publish_packed_entities(root, lane="series-members", upload=upload)
            upload.assert_not_called()

    def test_core_pack_refresh_writes_only_its_own_lane_and_pointer_last(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = write_core_fixture(root)
            current = root / "current.json"
            uploaded = {}
            refreshed = manifest | {"revision": "new-local-revision"}
            lock = Lock()

            def upload(key, path):
                with lock:
                    if not uploaded:
                        current.write_text(json.dumps(refreshed))
                    if key == "core-entities/current.json":
                        self.assertEqual(len(uploaded), 256)
                        self.assertEqual(json.loads(path.read_bytes()), manifest)
                    uploaded[key] = path.name

            with patch("builtins.print"):
                publisher.publish_packed_entities(root, upload=upload)
            digests = {entry[0] for entry in manifest["shards"].values()}
            self.assertEqual(
                set(uploaded),
                {"core-entities/current.json"}
                | {f"core-entities/packs/{digest}" for digest in digests},
            )
            self.assertEqual(next(reversed(uploaded)), "core-entities/current.json")
            self.assertEqual(json.loads(current.read_bytes()), refreshed)

    def test_core_publication_checks_lane_shards_and_digest_before_uploads(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = write_core_fixture(root)
            current = root / "current.json"
            upload = Mock()
            current.write_text(json.dumps(manifest | {"lane": "albums"}))
            with self.assertRaisesRegex(ValueError, "manifest lane"):
                publisher.publish_packed_entities(root, upload=upload)
            upload.assert_not_called()

            current.write_text(json.dumps(manifest | {"complete": False}))
            with self.assertRaisesRegex(ValueError, "complete Core entity shard set"):
                publisher.publish_packed_entities(root, upload=upload)
            upload.assert_not_called()

            sparse = {key: entry for key, entry in manifest["shards"].items() if key != "123"}
            current.write_text(json.dumps(manifest | {"shards": sparse}))
            with self.assertRaisesRegex(ValueError, "complete Core entity shard set"):
                publisher.publish_packed_entities(root, upload=upload)
            upload.assert_not_called()

            current.write_text(json.dumps(manifest))
            digest = manifest["shards"]["000"][0]
            pack = root / "packs" / digest
            contents = pack.read_bytes()
            pack.write_bytes(b"!" + contents[1:])
            with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                publisher.publish_packed_entities(root, upload=upload)
            upload.assert_not_called()

    def test_core_pointer_stays_unpublished_when_a_pack_upload_fails(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            write_core_fixture(root)
            attempted = []

            def upload(key, path):
                attempted.append(key)
                raise RuntimeError("Mock pack upload failed")

            with self.assertRaisesRegex(RuntimeError, "Mock pack upload failed"):
                publisher.publish_packed_entities(root, upload=upload)
            self.assertTrue(attempted)
            self.assertTrue(
                all(key.startswith("core-entities/packs/") for key in attempted)
            )


if __name__ == "__main__":
    unittest.main()
