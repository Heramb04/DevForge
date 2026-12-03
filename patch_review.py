"""Load a fixed written review and its pinned source without executing the source."""

import hashlib
import json

import devforge


SOURCE_COMMIT = "b78267d819aae9ee6a61b64de320b8fb133ab56a"
ORIGINAL_COMMIT = "211c54c90d3bc3021771f67b65c107e720e1fb4e"
SOURCE_PATH = "verification/incomplete.py"
SOURCE_SHA256 = "2cf01585bb4fa39d76403fb99270fa1e42c5008dbce6be7213cd862a78a71705"
EXCERPT_SHA256 = "cd0afef05303023e8d1da6837f5d1a8175a45ba14072c93179b7bd6b5505de1b"
FOCUS_SHA256 = "409c42e5a6f9e03709c56ef433b6b0df86b846aba39cfc0faaa6bb14431c7774"
SPEC_SHA256 = "635d74f2027c3585c4d6350e51b6a82b835da5a5f4b0a42c5487e647bb5903e5"
ITEM_FILE = devforge.ROOT / "reviews" / "category-totals-review-v2.json"
ITEM_SHA256 = "6b312072f5401e2daa22c1c02d3fc0c5da8c4337a651f4c096be40431f4d3e4b"
RUBRIC_SHA256 = "0887c1d854442fbd57a4517ecb21c935662242c6a2ef645e23ca45abf29347ec"
ITEM_LIMIT = 8192


def digest(data):
    return hashlib.sha256(data).hexdigest()


def candidate_source():
    error = "candidate source is unavailable"
    if devforge.git_read(["cat-file", "-t", "--", SOURCE_COMMIT], error) != b"commit\n":
        raise devforge.ChallengeError(error)
    entry = devforge.git_read(["ls-tree", "--full-tree", "-z", SOURCE_COMMIT, "--", SOURCE_PATH], error)
    metadata, _, path = entry.partition(b"\t")
    fields = metadata.split(b" ")
    if (
        len(fields) != 3 or fields[:2] != [b"100644", b"blob"]
        or path != SOURCE_PATH.encode("ascii") + b"\0"
        or not devforge.OBJECT_ID.fullmatch(fields[2].decode("ascii", errors="replace"))
    ):
        raise devforge.ChallengeError(error)
    source = devforge.git_read(["cat-file", "blob", "--", fields[2].decode("ascii")], error)
    lines = devforge.source_lines(source)
    excerpt = b"".join(lines[6:15])
    focus = b"".join(lines[10:14])
    if (digest(source), digest(excerpt), digest(focus)) != (SOURCE_SHA256, EXCERPT_SHA256, FOCUS_SHA256):
        raise devforge.ChallengeError(error)
    return {
        "commit": SOURCE_COMMIT, "path": SOURCE_PATH, "sha256": SOURCE_SHA256,
        "start_line": 7, "end_line": 15, "excerpt_sha256": EXCERPT_SHA256,
        "excerpt": excerpt.decode("utf-8"),
        "focus": {"start_line": 11, "end_line": 14, "sha256": FOCUS_SHA256},
    }


def load_review(challenge):
    if challenge is None:
        return None
    try:
        with ITEM_FILE.open("rb") as file:
            raw = file.read(ITEM_LIMIT + 1)
        if len(raw) > ITEM_LIMIT or digest(raw) != ITEM_SHA256:
            return None
        item = json.loads(raw.decode("utf-8"), object_pairs_hook=devforge.unique_fields)
        rubric = json.dumps(
            item["rubric"], sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False,
        ).encode("utf-8")
        if (
            digest(rubric) != RUBRIC_SHA256 or item["challenge_id"] != challenge["challenge_id"]
            or challenge["commit"] != ORIGINAL_COMMIT
        ):
            return None
        return {
            **item, "app_revision": challenge["app_revision"], "original_commit": ORIGINAL_COMMIT,
            "item_sha256": ITEM_SHA256, "rubric_sha256": RUBRIC_SHA256, "rubric_id": item["rubric"]["id"],
            "source": candidate_source(),
            "fixture": {"id": "incomplete", "sha256": SOURCE_SHA256, "spec_sha256": SPEC_SHA256},
        }
    except (OSError, ValueError, TypeError, KeyError, RecursionError, devforge.ChallengeError):
        return None
