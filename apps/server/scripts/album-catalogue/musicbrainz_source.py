"""Read only the core tables needed from a pinned MusicBrainz Parquet mirror."""

import json
import re
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from hashlib import file_digest, sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen

MIRROR = "https://huggingface.co/datasets/tompipe/musicbrainz"
PINNED_REVISION = "b14e528dae8c46c081d663b27a90319611432d84"

TABLES = (
    "artist",
    "artist_credit_name",
    "iso_3166_1",
    "l_release_group_series",
    "l_release_group_url",
    "l_release_url",
    "link",
    "link_attribute",
    "link_attribute_text_value",
    "link_attribute_type",
    "link_type",
    "medium",
    "release",
    "release_country",
    "release_unknown_country",
    "release_gid_redirect",
    "release_group",
    "release_group_alias",
    "release_group_alias_type",
    "release_group_gid_redirect",
    "release_group_primary_type",
    "release_group_secondary_type",
    "release_group_secondary_type_join",
    "series",
    "series_type",
    "url",
)


@dataclass(frozen=True)
class File:
    path: str
    digest: str
    size: int


def download(cache: Path, revision: str, file: File) -> Path:
    target = cache / file.path
    if target.is_file() and target.stat().st_size == file.size:
        with target.open("rb") as source:
            if file_digest(source, "sha256").hexdigest() == file.digest:
                return target
    target.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=target.parent, delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            digest = sha256()
            count = 0
            with urlopen(
                f"{MIRROR}/resolve/{revision}/{file.path}?download=true", timeout=120
            ) as response:
                while data := response.read(1024 * 1024):
                    digest.update(data)
                    count += len(data)
                    if count > file.size:
                        raise ValueError(f"Unexpected source size for {file.path}")
                    temp.write(data)
            if count != file.size or digest.hexdigest() != file.digest:
                raise ValueError(f"Source checksum mismatch for {file.path}")
            temp.close()
            temp_path.replace(target)
        finally:
            temp_path.unlink(missing_ok=True)
    return target


def catalog_files(revision: str, table: str) -> list[File]:
    with urlopen(
        f"https://huggingface.co/api/datasets/tompipe/musicbrainz/tree/{revision}/data/{table}",
        timeout=30,
    ) as response:
        files = json.load(response)
        # Refuse a partial table rather than publishing a silent false negative.
        if response.headers.get("Link"):
            raise ValueError(f"Source has more file pages for {table}")
    result = []
    for entry in files:
        path = entry["path"]
        if not re.fullmatch(rf"data/{table}/{table}-\d+\.parquet", path):
            raise ValueError(f"Unexpected source path for {table}")
        digest = entry["lfs"]["oid"]
        size = entry["lfs"]["size"]
        if (
            not re.fullmatch(r"[a-f0-9]{64}", digest)
            or not isinstance(size, int)
            or size <= 0
        ):
            raise ValueError(f"Invalid source metadata for {table}")
        result.append(File(path, digest, size))
    if not result:
        raise ValueError(f"No source files for {table}")
    if sorted(file.path for file in result) != [
        f"data/{table}/{table}-{i:05}.parquet" for i in range(len(result))
    ]:
        raise ValueError(f"Source is missing file numbers for {table}")
    return result


def source_snapshot(revision: str) -> str:
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Use a full 40-character mirror commit")
    with urlopen(f"{MIRROR}/raw/{revision}/README.md", timeout=30) as response:
        card = response.read(1024 * 1024).decode("utf-8")
    stamp = re.search(r'^musicbrainz_dump: "(\d{8}-\d{6})"$', card, flags=re.MULTILINE)
    if stamp is None:
        raise ValueError("Source has no official MusicBrainz dump timestamp")
    return datetime.strptime(stamp[1], "%Y%m%d-%H%M%S").date().isoformat()


def fetch_source(
    cache: Path, revision: str, table_names: tuple[str, ...] = TABLES
) -> tuple[str, dict[str, list[str]]]:
    snapshot = source_snapshot(revision)
    with ThreadPoolExecutor(max_workers=5) as executor:
        files = [
            file
            for table_files in executor.map(
                lambda table: catalog_files(revision, table), table_names
            )
            for file in table_files
        ]
        tables = defaultdict(list)
        for local in executor.map(
            lambda file: download(cache / revision, revision, file), files
        ):
            tables[local.parent.name].append(str(local.resolve()))
    return snapshot, dict(tables)
