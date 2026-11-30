"""Pack a checked MusicBrainz index for Node or the production Worker."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def pack(source: Path, destination: Path) -> dict:
    manifest = json.loads((source / "manifest.json").read_text())
    if manifest["format"] != 1 or not re.fullmatch(
        r"[A-Za-z0-9_-]{1,96}", manifest["revision"]
    ):
        raise ValueError("Unsupported catalogue revision or format")
    indexes = sorted(source.glob("*.idx"))
    if not indexes or {p.stem for p in indexes} != {
        p.stem for p in source.glob("*.gz")
    }:
        raise ValueError("Missing catalogue shard pairs")
    packs = destination / "packs"
    packs.mkdir(parents=True, exist_ok=True)
    shards = {}
    # Sixteen shards per object keeps uploads small and lookups range-readable.
    for prefix in sorted({p.stem[:2] for p in indexes}):
        positions = {}
        with tempfile.NamedTemporaryFile(dir=packs, delete=False) as combined:
            temporary = Path(combined.name)
            try:
                for index in (p for p in indexes if p.stem.startswith(prefix)):
                    if not re.fullmatch(r"[0-9a-f]{3}", index.stem):
                        raise ValueError("Invalid shard name")
                    offsets = []
                    for part in [index, index.with_suffix(".gz")]:
                        start = combined.tell()
                        with part.open("rb") as input_file:
                            shutil.copyfileobj(input_file, combined)
                        offsets.extend([start, combined.tell() - start])
                    if offsets[1] > 4 * 1024 * 1024:
                        raise ValueError("Sidecar exceeds the runtime read limit")
                    positions[index.stem] = offsets
                combined.flush()
                with temporary.open("rb") as content:
                    digest = hashlib.file_digest(content, "sha256").hexdigest()
                os.replace(temporary, packs / digest)
            finally:
                temporary.unlink(missing_ok=True)
        for shard, offsets in positions.items():
            shards[shard] = [digest, *offsets]
    return {
        "format": 1,
        "revision": manifest["revision"],
        "snapshotDate": manifest["snapshotDate"],
        "complete": manifest.get("complete") is True,
        "shards": shards,
    }


def publish(root: Path, manifest: dict, current: Path) -> None:
    if not manifest["complete"] or len(manifest["shards"]) != 4096:
        raise ValueError("Only complete catalogues can be published")

    def upload(key: str, path: Path) -> None:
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

    def upload_pack(digest: str) -> None:
        upload(f"packs/{digest}", root / "packs" / digest)

    digests = sorted({entry[0] for entry in manifest["shards"].values()})
    with ThreadPoolExecutor(max_workers=4) as workers:
        for completed, _ in enumerate(workers.map(upload_pack, digests), start=1):
            if completed % 32 == 0 or completed == len(digests):
                print(
                    f"Uploaded {completed}/{len(digests)} catalogue packs", flush=True
                )
    # Each lookup pins this pointer once. Readers already using the former
    # manifest can finish against its immutable packs.
    upload("current.json", current)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "source", type=Path, help="Finished builder output containing manifest.json"
    )
    parser.add_argument(
        "destination", type=Path, help="Local directory for the packed index"
    )
    parser.add_argument(
        "--publish",
        action="store_true",
        help="Upload to the private production reference bucket",
    )
    args = parser.parse_args()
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
