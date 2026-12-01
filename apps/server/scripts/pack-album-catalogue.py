"""Pack a checked MusicBrainz index for Node or the production Worker."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().with_name("album-catalogue")))
from catalogue_packs import CORE_ENTITY_LANE, EDITION_URL_LANE, pack_shards, verify_entity_packs


def pack(source: Path, destination: Path) -> dict:
    manifest = json.loads((source / "manifest.json").read_text())
    return pack_shards(source, destination, manifest)


def upload_object(key: str, path: Path) -> None:
    command = [
        "corepack",
        "pnpm",
        "exec",
        "wrangler",
        "r2",
        "object",
        "put",
        f"nfs-media-reference/{key}",
        "--remote",
        "--file",
        str(path.resolve()),
        "--config",
        str(Path(__file__).resolve().parents[1] / "wrangler.jsonc"),
    ]
    for attempt in range(3):
        result = subprocess.run(
            command,
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if result.returncode == 0:
            return
        if attempt < 2:
            time.sleep(2**attempt)
    raise RuntimeError(f"Could not confirm upload of {key}")


def publish(
    root: Path, manifest: dict, current: Path, *, lane="albums", upload=upload_object
) -> None:
    if lane in (CORE_ENTITY_LANE, "series-members", EDITION_URL_LANE):
        verify_entity_packs(root, manifest, lane=lane)
        if lane == EDITION_URL_LANE:
            revision = manifest["revision"]
            snapshot = manifest["snapshotDate"]
            source = manifest["source"]["mirrorCommit"]
        if lane == "series-members":
            coverage = manifest.get("coverage", {})
            commit = manifest.get("source", {}).get("mirrorCommit", "")
            if (not re.fullmatch(r"[a-f0-9]{40}", commit)
                or any(type(coverage.get(k)) is not int or coverage[k] < 1
                       for k in ("series", "members", "pages"))
                or coverage["pages"] < coverage["series"]):
                raise ValueError("Invalid source series coverage")
        prefix = f"{lane}/"
    elif lane == "album-details" and manifest.get("lane") == lane:
        source = manifest.get("source", {}).get("mirrorCommit", "")
        coverage = manifest.get("coverage", {})
        revision = manifest["revision"]
        snapshot = manifest["snapshotDate"]
        if (not re.fullmatch(r"[a-f0-9]{40}", source)
            or not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", revision)
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", snapshot)
            or manifest.get("format") != 1
            or coverage.get("kind") not in ("selection", "snapshot")
            or not coverage.get("canonicalGroups")
            or not manifest.get("shards")):
            raise ValueError("Invalid album detail coverage or source")
        immutable = root / "manifests" / (revision + ".json")
        if immutable.read_bytes() != current.read_bytes():
            raise ValueError("Album detail pointer differs from its verified manifest")
        packs = {row[0] for row in manifest["shards"].values()}
        for digest in packs:
            if not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise ValueError("Invalid detail pack name")
            with (root / "packs" / digest).open("rb") as handle:
                if hashlib.file_digest(handle, "sha256").hexdigest() != digest:
                    raise ValueError("Album detail pack checksum mismatch")
        prefix = "album-details/"
    elif lane == "albums" and manifest.get("lane") in (None, "albums"):
        if not manifest["complete"] or len(manifest["shards"]) != 4096:
            raise ValueError("Only complete catalogues can be published")
        prefix = ""
    else:
        raise ValueError("Catalogue manifest does not match the requested publish lane")

    def upload_pack(digest: str) -> None:
        upload(f"{prefix}packs/{digest}", root / "packs" / digest)

    digests = sorted({entry[0] for entry in manifest["shards"].values()})
    with ThreadPoolExecutor(max_workers=4) as workers:
        for completed, _ in enumerate(workers.map(upload_pack, digests), start=1):
            if completed % 32 == 0 or completed == len(digests):
                print(
                    f"Uploaded {completed}/{len(digests)} catalogue packs", flush=True
                )
    # Each lookup pins this pointer once. Readers already using the former
    # manifest can finish against its immutable packs.
    if lane in ("album-details", EDITION_URL_LANE):
        upload(f"{prefix}manifests/{revision}.json", current)
        upload(f"{prefix}snapshots/{snapshot}-{source[:12]}.json", current)
    upload(f"{prefix}current.json", current)


def publish_packed_entities(root: Path, *, lane=CORE_ENTITY_LANE, upload=upload_object) -> None:
    with (root / "current.json").open("rb") as file:
        pointer = file.read(1024 * 1024 + 1)
    if len(pointer) > 1024 * 1024:
        raise ValueError("Core entity manifest exceeds the runtime read limit")
    manifest = json.loads(pointer)
    if not isinstance(manifest, dict):
        raise ValueError("Core entity manifest must be a JSON object")
    # Pin these exact bytes so a concurrent local pointer refresh cannot change
    # the published manifest after its packs have been verified.
    with tempfile.TemporaryDirectory(prefix="core-entity-pointer-") as temporary:
        current = Path(temporary) / "current.json"
        current.write_bytes(pointer)
        publish(root, manifest, current, lane=lane, upload=upload)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "source",
        type=Path,
        help="Unpacked album revision or the already packed core-entities directory",
    )
    parser.add_argument(
        "destination", nargs="?", type=Path, help="Local directory for packed albums"
    )
    parser.add_argument(
        "--lane",
        choices=("albums", CORE_ENTITY_LANE, "album-details", "series-members", EDITION_URL_LANE),
        default="albums",
        help="Catalogue lane for publication",
    )
    parser.add_argument(
        "--publish",
        action="store_true",
        help="Upload to the private production reference bucket",
    )
    args = parser.parse_args()
    if args.lane != "albums":
        if not args.publish or args.destination:
            parser.error("Core entities require --publish and one packed source directory")
        publish_packed_entities(args.source, lane=args.lane)
        return
    if not args.destination:
        parser.error("Albums require a destination directory")
    manifest = pack(args.source, args.destination)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=args.destination, delete=False
    ) as file:
        json.dump(manifest, file, separators=(",", ":"))
        temporary = Path(file.name)
    try:
        if args.publish:
            publish(args.destination, manifest, temporary)
        os.replace(temporary, args.destination / "current.json")
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
