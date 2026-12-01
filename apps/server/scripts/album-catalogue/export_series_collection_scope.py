"""Join the pinned series directory and approved scope to verified roster pages."""

import argparse
from contextlib import ExitStack
from functools import lru_cache
from gzip import GzipFile
from hashlib import file_digest, sha256
from io import BytesIO
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

from build_series_members import LANE, MAX_PAGE_BYTES, MEMBERSHIP_TYPES, PAGE_SIZE
from catalogue_packs import verify_entity_packs


UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
ALBUM_TYPES = {"release", "release_group"}
MEMBER_FIELDS = (
    "relationId",
    "sourcePosition",
    "entityType",
    "id",
    "title",
    "artist",
    "number",
    "sourceOrder",
    "ended",
)


def pinned_scope(directory, eligibility):
    types = {item["id"]: item["entityType"] for item in directory["series"]}
    if len(types) != len(directory["series"]) or not types:
        raise ValueError("Missing or repeated series in the pinned directory")
    approvals = {}
    for line in eligibility.splitlines():
        item = json.loads(line)
        if not isinstance(item, dict) or set(item) != {
            "seriesId",
            "entityType",
            "eligible",
            "reason",
        }:
            raise ValueError("Unexpected series approval shape")
        identifier = item["seriesId"]
        if (
            not isinstance(identifier, str)
            or not UUID.fullmatch(identifier)
            or identifier in approvals
            or item["entityType"] not in MEMBERSHIP_TYPES
            or item["entityType"] != types.get(identifier)
            or type(item["eligible"]) is not bool
            or not isinstance(item["reason"], str)
            or not item["reason"].strip()
        ):
            raise ValueError("Invalid or repeated series approval")
        approvals[identifier] = item
    if approvals.keys() != types.keys():
        raise ValueError("Series approval does not cover the whole pinned directory")
    return [approvals[identifier] for identifier in sorted(approvals)]


def packed_roster_reader(root, manifest):
    @lru_cache(maxsize=256)
    def index(shard):
        pack, start, length, _, _ = manifest["shards"][shard]
        with (root / "packs" / pack).open("rb") as handle:
            handle.seek(start)
            return {
                fields[0].decode(): tuple(map(int, fields[1:]))
                for line in handle.read(length).splitlines()
                if (fields := line.split(b"\t"))
            }

    def read(series_id, page):
        digest = sha256(f"series:{series_id}:{page}".encode()).hexdigest()
        shard = digest[:3]
        pack, _, _, body, body_size = manifest["shards"][shard]
        offset, size = index(shard)[digest]
        if offset < 0 or not 0 < size <= body_size - offset:
            raise ValueError("Invalid pinned page range")
        with (root / "packs" / pack).open("rb") as handle:
            handle.seek(body + offset)
            compressed = handle.read(size)
        with GzipFile(fileobj=BytesIO(compressed)) as handle:
            payload = handle.read(MAX_PAGE_BYTES + 1)
        if len(payload) > MAX_PAGE_BYTES:
            raise ValueError("Pinned page exceeds read limit")
        value = json.loads(payload)
        total = value["total"]
        if (
            value["seriesId"] != series_id
            or value["page"] != page
            or value["pageSize"] != PAGE_SIZE
            or type(total) is not int
            or total < 0
            or len(value["members"]) != min(PAGE_SIZE, total - PAGE_SIZE * (page - 1))
        ):
            raise ValueError("Invalid pinned roster page")
        return value

    return read


def typed_members(read, header, first, *, albums=False):
    total = header["sourceCount"]
    members = []
    relations = set()
    for page in range(1, 1 + (total + PAGE_SIZE - 1) // PAGE_SIZE):
        value = first if page == 1 else read(header["seriesId"], page)
        if value["total"] != total:
            raise ValueError("Pinned series count changed between pages")
        for row in value["members"]:
            member = {key: row[key] for key in MEMBER_FIELDS}
            if (
                type(member["relationId"]) is not int
                or not 1 <= member["relationId"] <= 2_147_483_647
                or member["relationId"] in relations
                or member["sourcePosition"] != len(members) + 1
                or member["entityType"] != header["entityType"]
                or not UUID.fullmatch(member["id"])
                or not isinstance(member["title"], str)
                or (
                    member["artist"] is not None
                    and not isinstance(member["artist"], str)
                )
                or (
                    member["number"] is not None
                    and not isinstance(member["number"], str)
                )
                or type(member["sourceOrder"]) is not int
                or not -(2**31) <= member["sourceOrder"] < 2**31
                or type(member["ended"]) is not bool
            ):
                raise ValueError("Invalid typed series member")
            relations.add(member["relationId"])
            if albums:
                group = row.get("groupId")
                eligible_text = (
                    member["entityType"] == "release_group"
                    and row.get("uniqueCreditTitle") is True
                    and member["artist"]
                    and member["artist"].strip()
                )
                member = dict(
                    relationId=member["relationId"],
                    sourcePosition=member["sourcePosition"],
                    id=member["id"],
                    groupId=group,
                    matchTitle=member["title"] if eligible_text else None,
                    matchArtist=member["artist"] if eligible_text else None,
                )
            members.append(member)
    if len(members) != total:
        raise ValueError("Incomplete typed series roster")
    return members


def export(
    directory,
    eligibility,
    root,
    *,
    mirror,
    snapshot,
    eligibility_sha,
    members_out=None,
    albums_out=None,
):
    if sha256(eligibility).hexdigest() != eligibility_sha:
        raise ValueError("Approval checksum does not match the supplied manifest")
    pack = json.loads((root / "current.json").read_text())
    expected_revision = f"core-series-members-{snapshot}-{mirror[:12]}-v4"
    if (
        directory["revision"] != mirror
        or directory["snapshotDate"] != snapshot
        or pack["revision"] != expected_revision
        or pack["source"]["mirrorCommit"] != mirror
        or pack["snapshotDate"] != snapshot
    ):
        raise ValueError("The directory and roster must use the approved snapshot")
    approvals = pinned_scope(directory, eligibility)
    if len(approvals) != pack["coverage"]["series"]:
        raise ValueError(
            "Roster pack and approved directory have different series counts"
        )
    verify_entity_packs(root, pack, lane=LANE)
    read = packed_roster_reader(root, pack)
    headers = []
    for approval in approvals:
        first = read(approval["seriesId"], 1)
        header = {**approval, "sourceCount": first["total"]}
        headers.append(header)
        albums = header["entityType"] in ALBUM_TYPES
        target = albums_out if albums else members_out
        if target and header["eligible"]:
            target.write(
                json.dumps(
                    {
                        "seriesId": header["seriesId"],
                        "entityType": header["entityType"],
                        "members": typed_members(read, header, first, albums=albums),
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                + "\n"
            )
    if sum(row["sourceCount"] for row in headers) != pack["coverage"]["members"]:
        raise ValueError(
            "Roster first-page counts do not reconcile to the pinned total"
        )
    return dict(
        mirrorCommit=mirror,
        snapshotDate=snapshot,
        packRevision=expected_revision,
        eligibilitySha256=eligibility_sha,
        headers=headers,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--eligibility", type=Path, required=True)
    parser.add_argument("--eligibility-sha256", required=True)
    parser.add_argument("--mirror-commit", required=True)
    parser.add_argument("--snapshot-date", required=True)
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--headers", type=Path, required=True)
    parser.add_argument("--members", type=Path)
    parser.add_argument("--album-occurrences", type=Path)
    args = parser.parse_args()
    arguments = (
        json.loads(args.directory.read_text()),
        args.eligibility.read_bytes(),
        args.pack,
    )
    options = dict(
        mirror=args.mirror_commit,
        snapshot=args.snapshot_date,
        eligibility_sha=args.eligibility_sha256,
    )
    with ExitStack() as stack:
        staged = {}
        for keyword, digest, destination in (
            ("members_out", "membersSha256", args.members),
            ("albums_out", "albumOccurrencesSha256", args.album_occurrences),
        ):
            if destination:
                stage = stack.enter_context(
                    NamedTemporaryFile(
                        mode="w", encoding="utf-8", dir=destination.parent, delete=False
                    )
                )
                temporary = Path(stage.name)
                stack.callback(temporary.unlink, missing_ok=True)
                options[keyword] = stage
                staged[digest] = (stage, temporary, destination)
        result = export(*arguments, **options)
        for digest, (stage, temporary, destination) in staged.items():
            stage.close()
            with temporary.open("rb") as members:
                result[digest] = file_digest(members, "sha256").hexdigest()
            temporary.replace(destination)
    with NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=args.headers.parent, delete=False
    ) as stage:
        temporary = Path(stage.name)
        try:
            json.dump(result, stage, ensure_ascii=False, separators=(",", ":"))
            stage.close()
            temporary.replace(args.headers)
        finally:
            temporary.unlink(missing_ok=True)
    print(
        json.dumps(
            {
                "headers": len(result["headers"]),
                "eligible": sum(row["eligible"] for row in result["headers"]),
            }
        )
    )


if __name__ == "__main__":
    main()
