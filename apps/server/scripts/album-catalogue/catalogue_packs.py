"""Pack checked catalogue shards without changing their read ranges."""

import hashlib
import json
import os
import re
import shutil
import tempfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

CORE_ENTITY_LANE = "core-entities"
EDITION_URL_LANE = "album-edition-urls"
MAX_SIDECAR_BYTES = 4 * 1024 * 1024


def pack_shards(
    source: Path, destination: Path, manifest: dict, *, consume: bool = False
) -> dict:
    if manifest["format"] != 1 or not re.fullmatch(
        r"[A-Za-z0-9_-]{1,96}", manifest["revision"]
    ):
        raise ValueError("Unsupported catalogue revision or format")
    indexes = sorted(source.glob("*.idx"))
    if not indexes or {p.stem for p in indexes} != {
        p.stem for p in source.glob("*.gz")
    }:
        raise ValueError("Missing catalogue shard pairs")
    prefixes = defaultdict(list)
    for index in indexes:
        if not re.fullmatch(r"[0-9a-f]{3}", index.stem):
            raise ValueError("Invalid shard name")
        prefixes[index.stem[:2]].append(index)
    complete = manifest.get("complete") is True
    if complete and manifest.get("lane") not in ("series-members", EDITION_URL_LANE) and len(indexes) != 4096:
        raise ValueError("Incomplete catalogue shard set")

    packs = destination / "packs"
    packs.mkdir(parents=True, exist_ok=True)
    shards = {}
    # Sixteen shards per object keeps uploads small and lookups range-readable.
    for group in prefixes.values():
        positions = {}
        parts = []
        with tempfile.NamedTemporaryFile(dir=packs, delete=False) as combined:
            temporary = Path(combined.name)
            try:
                for index in group:
                    offsets = []
                    for part in [index, index.with_suffix(".gz")]:
                        start = combined.tell()
                        with part.open("rb") as input_file:
                            shutil.copyfileobj(input_file, combined)
                        offsets.extend([start, combined.tell() - start])
                        parts.append(part)
                    if offsets[1] > MAX_SIDECAR_BYTES:
                        raise ValueError("Sidecar exceeds the runtime read limit")
                    positions[index.stem] = offsets
                combined.flush()
                with temporary.open("rb") as content:
                    digest = hashlib.file_digest(content, "sha256").hexdigest()
                os.replace(temporary, packs / digest)
            finally:
                temporary.unlink(missing_ok=True)
        # Only a builder's disposable staging directory may be consumed.
        if consume:
            for part in parts:
                part.unlink()
        for shard, offsets in positions.items():
            shards[shard] = [digest, *offsets]

    return {
        "format": 1,
        "revision": manifest["revision"],
        "snapshotDate": manifest["snapshotDate"],
        "complete": complete,
        **{key: manifest[key] for key in ("lane", "source") if key in manifest},
        "shards": shards,
    }


def write_pointer(destination: Path, manifest: dict) -> None:
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=destination, delete=False
    ) as file:
        temporary = Path(file.name)
        try:
            json.dump(manifest, file, separators=(",", ":"))
            file.close()
            os.replace(temporary, destination / "current.json")
        finally:
            temporary.unlink(missing_ok=True)


def verify_entity_packs(root: Path, manifest: dict, *, lane=CORE_ENTITY_LANE) -> None:
    revision = manifest.get("revision")
    snapshot = manifest.get("snapshotDate")
    if (
        lane not in (CORE_ENTITY_LANE, "series-members", EDITION_URL_LANE)
        or manifest.get("lane") != lane
        or type(manifest.get("format")) is not int
        or manifest["format"] != 1
        or not isinstance(revision, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", revision)
        or not isinstance(snapshot, str)
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", snapshot)
    ):
        raise ValueError("Unsupported Core entity manifest lane or format")
    date.fromisoformat(snapshot)
    shards = manifest.get("shards")
    if (
        manifest.get("complete") is not True
        or not isinstance(shards, dict)
        or not shards
        or any(not re.fullmatch(r"[a-f0-9]{3}", shard) for shard in shards)
        or (lane == CORE_ENTITY_LANE and len(shards) != 4096)
    ):
        raise ValueError("Only a complete Core entity shard set can be published")

    ranges = defaultdict(list)
    for shard, entry in sorted(shards.items()):
        if (
            not isinstance(entry, list)
            or len(entry) != 5
            or not isinstance(entry[0], str)
            or not re.fullmatch(r"[a-f0-9]{64}", entry[0])
            or any(type(value) is not int for value in entry[1:])
        ):
            raise ValueError(f"Invalid Core entity shard range for {shard}")
        digest, index_start, index_size, payload_start, payload_size = entry
        if (
            index_start < 0
            or not 0 < index_size <= MAX_SIDECAR_BYTES
            or payload_start != index_start + index_size
            or payload_size <= 0
        ):
            raise ValueError(f"Invalid Core entity shard range for {shard}")
        ranges[digest].append((shard, index_start, payload_start + payload_size))

    if lane == CORE_ENTITY_LANE and len(ranges) != 256:
        raise ValueError("Core entities require 256 complete packs")
    if lane == EDITION_URL_LANE:
        source = manifest.get("source", {}).get("mirrorCommit", "")
        coverage = manifest.get("coverage", {})
        if (not re.fullmatch(r"[a-f0-9]{40}", source)
                or not re.fullmatch(rf"core-edition-urls-{snapshot}-{source[:12]}-v[1-9]\d*", revision)
                or any(type(coverage.get(key)) is not int or coverage[key] < 0
                       for key in ("records", "editions", "redirects"))
                or not coverage["editions"]
                or coverage["records"] != coverage["editions"] + coverage["redirects"]):
            raise ValueError("Invalid pinned edition URL coverage")

    def verify_pack(item):
        digest, entries = item
        prefix = entries[0][0][:2]
        expected_shards = [prefix + char for char in "0123456789abcdef"]
        if [shard for shard, _, _ in entries] != [s for s in expected_shards if s in shards]:
            raise ValueError(f"Invalid shard set for Core entity pack {digest}")
        offset = 0
        for _, start, end in entries:
            if start != offset:
                raise ValueError(f"Noncontiguous ranges in Core entity pack {digest}")
            offset = end
        try:
            with (root / "packs" / digest).open("rb") as source:
                if os.fstat(source.fileno()).st_size != offset:
                    raise ValueError(f"Wrong byte length for Core entity pack {digest}")
                if hashlib.file_digest(source, "sha256").hexdigest() != digest:
                    raise ValueError(f"Checksum mismatch for Core entity pack {digest}")
                pages = 0
                if lane in ("series-members", EDITION_URL_LANE):
                    for shard, start, _ in entries:
                        source.seek(start)
                        pages += source.read(shards[shard][2]).count(b"\n")
                return pages
        except FileNotFoundError as error:
            raise ValueError(f"Missing Core entity pack {digest}") from error

    with ThreadPoolExecutor(max_workers=3) as workers:
        pages = sum(workers.map(verify_pack, ranges.items()))
    if lane == "series-members" and pages != manifest.get("coverage", {}).get("pages"):
        raise ValueError("Packed pages differ from source series coverage")
    if lane == EDITION_URL_LANE and pages != manifest["coverage"]["records"]:
        raise ValueError("Packed records differ from source edition URL coverage")
