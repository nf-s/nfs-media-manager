"""Write immutable catalogue shards for one hash lookup and one gzip range."""

from dataclasses import dataclass, field
from gzip import compress
from hashlib import sha256
from itertools import pairwise
from pathlib import Path


@dataclass
class Shard:
    offset: int = 0
    entries: int = 0
    body: bytearray = field(default_factory=bytearray)
    index: bytearray = field(default_factory=bytearray)


class ShardIndex:
    def __init__(self, path: Path):
        self.path = path
        self.shards: dict[str, Shard] = {}
        self.buffered = 0

    def add(self, key: str, payload: str) -> None:
        digest = sha256(key.encode()).hexdigest()
        prefix = digest[:3]
        shard = self.shards.setdefault(prefix, Shard())
        data = compress(payload.encode(), compresslevel=1, mtime=0)
        line = f"{digest}\t{shard.offset}\t{len(data)}\n".encode("ascii")
        shard.body.extend(data)
        shard.index.extend(line)
        shard.offset += len(data)
        shard.entries += 1
        self.buffered += len(data) + len(line)
        if len(shard.body) >= 64 * 1024:
            self.flush(prefix, shard)
        if self.buffered >= 64 * 1024 * 1024:
            for other_prefix, other_shard in self.shards.items():
                self.flush(other_prefix, other_shard)

    def flush(self, prefix: str, shard: Shard) -> None:
        if not shard.body:
            return
        with (self.path / f"{prefix}.gz").open("ab") as output:
            output.write(shard.body)
        with (self.path / f"{prefix}.idx").open("ab") as output:
            output.write(shard.index)
        self.buffered -= len(shard.body) + len(shard.index)
        shard.body.clear()
        shard.index.clear()

    def finish(self) -> dict[str, int]:
        if not self.shards:
            raise ValueError("Catalogue contains no records")
        payload_bytes = index_bytes = records = 0
        for prefix, shard in self.shards.items():
            self.flush(prefix, shard)
            index = self.path / f"{prefix}.idx"
            with index.open("rb") as source:
                lines = source.readlines()
            cursor = 0
            for line in lines:
                digest, position, length = line.split(b"\t")
                if (
                    len(digest) != 64
                    or not digest.startswith(prefix.encode())
                    or int(position) != cursor
                    or int(length) <= 0
                ):
                    raise ValueError(f"Invalid shard range for {prefix}")
                cursor += int(length)
            if (
                cursor != shard.offset
                or cursor != (self.path / f"{prefix}.gz").stat().st_size
                or len(lines) != shard.entries
            ):
                raise ValueError(f"Incomplete shard for {prefix}")
            lines.sort()
            if any(left[:64] == right[:64] for left, right in pairwise(lines)):
                raise ValueError(f"Duplicate key in shard {prefix}")
            with index.open("wb") as output:
                output.writelines(lines)
            payload_bytes += cursor
            index_bytes += index.stat().st_size
            records += shard.entries
        return {
            "records": records,
            "shards": len(self.shards),
            "payloadBytes": payload_bytes,
            "indexBytes": index_bytes,
        }
