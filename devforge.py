"""Issue a source-backed DevForge challenge from local Git objects."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
CHALLENGE_ID = "category-totals-v1"
REPOSITORY = "github.com/Heramb04/DevForge"
SOURCE_PATH = "fixtures/category_totals.py"
MANIFEST = ROOT / "challenges" / "category-totals-v1.json"
OBJECT_ID = re.compile(r"[0-9a-fA-F]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
MANIFEST_FIELDS = {
    "schema_version", "challenge_id", "challenge_version", "repository", "commit",
    "prompt", "example", "observed", "expected", "citations",
}
CITATION_FIELDS = {"path", "start_line", "end_line", "sha256"}


class ChallengeError(Exception):
    """The challenge could not be verified."""


def unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ChallengeError("duplicate field in challenge manifest")
        fields[key] = value
    return fields


def read_manifest():
    try:
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    except OSError as error:
        raise ChallengeError("cannot read challenge manifest") from error
    except (ValueError, RecursionError) as error:
        raise ChallengeError("challenge manifest is not valid UTF-8 JSON") from error

    if not isinstance(manifest, dict) or manifest.keys() != MANIFEST_FIELDS:
        raise ChallengeError("invalid challenge manifest fields")
    if type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1:
        raise ChallengeError("unsupported manifest schema version")
    if (manifest["challenge_id"] != CHALLENGE_ID
            or type(manifest["challenge_version"]) is not int
            or manifest["challenge_version"] != 1):
        raise ChallengeError("invalid challenge ID or version in manifest")
    if manifest["repository"] != REPOSITORY:
        raise ChallengeError("invalid repository identity in manifest")
    commit = manifest["commit"]
    if not isinstance(commit, str) or not OBJECT_ID.fullmatch(commit):
        raise ChallengeError("source commit must be a full 40-hex object ID")
    if not isinstance(manifest["prompt"], str) or not manifest["prompt"].strip():
        raise ChallengeError("invalid challenge prompt")

    example = manifest["example"]
    if not isinstance(example, list) or not example or any(
        not isinstance(entry, list) or len(entry) != 2
        or not isinstance(entry[0], str) or not entry[0] or type(entry[1]) is not int
        for entry in example
    ):
        raise ChallengeError("invalid challenge example")
    categories = {category for category, _ in example}
    for field in ("observed", "expected"):
        totals = manifest[field]
        if (not isinstance(totals, dict) or totals.keys() != categories
                or any(type(amount) is not int for amount in totals.values())):
            raise ChallengeError(f"invalid {field} totals")

    citations = manifest["citations"]
    if not isinstance(citations, list) or len(citations) != 3:
        raise ChallengeError("manifest must contain three citations")
    for number, citation in enumerate(citations, start=1):
        if not isinstance(citation, dict) or citation.keys() != CITATION_FIELDS:
            raise ChallengeError(f"citation {number} has invalid fields")
        if citation["path"] != SOURCE_PATH:
            raise ChallengeError(f"citation {number} path is outside the source allowlist")
        first, last = citation["start_line"], citation["end_line"]
        if type(first) is not int or type(last) is not int or not 1 <= first <= last:
            raise ChallengeError(f"citation {number} has an invalid line range")
        if not isinstance(citation["sha256"], str) or not DIGEST.fullmatch(citation["sha256"]):
            raise ChallengeError(f"citation {number} SHA-256 must be 64 lowercase hex digits")
    return manifest


def git_read(args, failure_message):
    # Ignore inherited Git overrides and Git config outside this checkout.
    # Deny every transport even if a Git version tries to fetch a missing object.
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    env.update(
        GIT_ALLOW_PROTOCOL="",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_NO_LAZY_FETCH="1",
        GIT_NO_REPLACE_OBJECTS="1",
    )
    try:
        result = subprocess.run(
            ["git", "--git-dir=.git", "--literal-pathspecs", *args],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as error:
        raise ChallengeError("cannot start Git for local source lookup") from error
    if result.returncode:
        raise ChallengeError(failure_message)
    return result.stdout


def read_source(commit):
    kind = git_read(
        ["cat-file", "-t", "--", commit], f"source commit {commit} is unavailable locally"
    )
    if kind != b"commit\n":
        raise ChallengeError(f"source object {commit} is not a commit")

    entry = git_read(
        ["ls-tree", "--full-tree", "-z", commit, "--", SOURCE_PATH],
        f"cannot read the source tree at {commit}",
    )
    if not entry:
        raise ChallengeError(f"source path {SOURCE_PATH} is missing at {commit}")

    metadata, _, path = entry.partition(b"\t")
    fields = metadata.split(b" ")
    if (path != SOURCE_PATH.encode("ascii") + b"\0" or len(fields) != 3
            or fields[0] not in {b"100644", b"100755"} or fields[1] != b"blob"
            or not OBJECT_ID.fullmatch(fields[2].decode("ascii", errors="replace"))):
        raise ChallengeError(f"source path {SOURCE_PATH} must be one exact regular Git blob")

    blob = fields[2].decode("ascii")
    unavailable = f"source blob {blob} is unavailable locally"
    if git_read(["cat-file", "-t", "--", blob], unavailable) != b"blob\n":
        raise ChallengeError(f"source object {blob} is not a blob")
    return git_read(["cat-file", "blob", "--", blob], unavailable)


def source_lines(source):
    # Split only on LF and keep every original byte, including CR before LF.
    *terminated, tail = source.split(b"\n")
    lines = [line + b"\n" for line in terminated]
    if tail:
        lines.append(tail)
    return lines


def verified_excerpts(manifest):
    lines = source_lines(read_source(manifest["commit"]))
    excerpts = []
    for number, citation in enumerate(manifest["citations"], start=1):
        first, last = citation["start_line"], citation["end_line"]
        if last > len(lines):
            raise ChallengeError(f"citation {number} ends past EOF ({len(lines)} lines)")
        excerpt = b"".join(lines[first - 1:last])
        if hashlib.sha256(excerpt).hexdigest() != citation["sha256"]:
            raise ChallengeError(f"citation {number} SHA-256 mismatch")
        try:
            excerpt.decode("utf-8")
        except UnicodeError as error:
            raise ChallengeError(f"citation {number} excerpt is not valid UTF-8") from error
        excerpts.append(excerpt)
    return excerpts


def render_challenge(manifest, excerpts):
    def format_amounts(entries):
        return ", ".join(f"{category} {amount}" for category, amount in entries)

    summary = (
        f"Challenge {manifest['challenge_id']} (version {manifest['challenge_version']})\n"
        f"{manifest['prompt']}\n"
        f"Example: {format_amounts(manifest['example'])}\n"
        f"Observed: {format_amounts(manifest['observed'].items())}\n"
        f"Expected: {format_amounts(manifest['expected'].items())}\n"
    )
    output = [summary.encode("utf-8")]
    for citation, excerpt in zip(manifest["citations"], excerpts):
        label = (
            f"{manifest['repository']}@{manifest['commit']}:{citation['path']}:"
            f"{citation['start_line']}-{citation['end_line']} "
            f"(sha256 {citation['sha256']})\n"
        )
        # Separate citations even if the previous excerpt ends without a newline.
        separator = b"\n" if output[-1].endswith(b"\n") else b"\n\n"
        output.extend([separator, label.encode("ascii"), excerpt])
    return b"".join(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["issue"])
    parser.add_argument("challenge_id", choices=[CHALLENGE_ID])
    parser.parse_args()

    try:
        manifest = read_manifest()
        excerpts = verified_excerpts(manifest)
        output = render_challenge(manifest, excerpts)
    except (ChallengeError, UnicodeError) as error:
        print(f"devforge: {error}", file=sys.stderr)
        return 1
    sys.stdout.buffer.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
