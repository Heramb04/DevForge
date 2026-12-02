import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from devforge import source_lines


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = Path("challenges/category-totals-v1.json")
FIXTURE = Path("fixtures/category_totals.py")
CHALLENGE = "category-totals-v1"
PINNED_FIXTURE_COMMIT = "211c54c90d3bc3021771f67b65c107e720e1fb4e"
PINNED_EXCERPTS = (
    (1, 2, b"def category_totals(entries):\n    totals = {}\n",
     "a96ee91a58e0b83bcf47244f11fa5a0ff5746682b7c2f48c43d8a2032358ee23"),
    (3, 4, b"    for category, amount in entries:\n        totals[category] = amount\n",
     "95ac911544668558bf277440ff3053a42f66d2d582482e10a6a67e9897b41cb6"),
    (5, 5, b"    return totals\n",
     "5e02bd5807bc9d97f26fa364c050d1fc724cdb2a7183978dbf427e7ae71b7ab8"),
)


def run_cli(root, challenge=CHALLENGE, env=None):
    return subprocess.run(
        [sys.executable, "-I", "devforge.py", "issue", challenge],
        cwd=root,
        env=env,
        capture_output=True,
    )


def git(root, *args):
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    env.update(
        GIT_ALLOW_PROTOCOL="",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_NO_LAZY_FETCH="1",
        GIT_AUTHOR_NAME="DevForge Tests",
        GIT_AUTHOR_EMAIL="devforge@example.invalid",
        GIT_COMMITTER_NAME="DevForge Tests",
        GIT_COMMITTER_EMAIL="devforge@example.invalid",
    )
    return subprocess.run(
        ["git", "-c", "core.hooksPath=" + os.devnull, *args],
        cwd=root,
        env=env,
        check=True,
        capture_output=True,
    ).stdout


def citation_label(commit, first, last, digest):
    return (
        f"github.com/Heramb04/DevForge@{commit}:{FIXTURE.as_posix()}:"
        f"{first}-{last} (sha256 {digest})\n"
    ).encode("ascii")


class ChallengeTests(unittest.TestCase):
    def assert_failure(self, result, diagnostic):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertIn(diagnostic, result.stderr)


class PublishedChallengeTests(ChallengeTests):
    def test_repeatable_output_contains_exact_excerpts(self):
        first = run_cli(ROOT)
        second = run_cli(ROOT)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(first.stderr, b"")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stderr, b"")
        self.assertEqual(first.stdout, second.stdout)
        summary = (
            b"Challenge category-totals-v1 (version 1)\n"
            b"Which line explains why the first tools amount (2) is lost when tools appears again?\n"
            b"Example: tools 2, paper 1, tools 5\n"
            b"Observed: tools 5, paper 1\n"
            b"Expected: tools 7, paper 1\n"
        )
        evidence = b"".join(
            b"\n" + citation_label(PINNED_FIXTURE_COMMIT, start, end, digest) + excerpt
            for start, end, excerpt, digest in PINNED_EXCERPTS
        )
        self.assertEqual(first.stdout, summary + evidence)

    def test_reconstruct_pinned_citations_directly_with_git(self):
        manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
        commit = PINNED_FIXTURE_COMMIT
        self.assertEqual(manifest["commit"], commit)
        self.assertEqual(git(ROOT, "cat-file", "-t", commit), b"commit\n")
        tree = git(ROOT, "ls-tree", "-z", commit, "--", FIXTURE.as_posix())
        metadata, path = tree.split(b"\t")
        mode, kind, oid = metadata.split(b" ")
        self.assertEqual((mode, kind, path), (b"100644", b"blob", b"fixtures/category_totals.py\0"))
        blob = git(ROOT, "cat-file", "blob", oid.decode("ascii"))
        # The pinned fixture contains only LF-terminated ASCII source.
        lines = blob.splitlines(keepends=True)
        self.assertEqual(manifest["citations"][-1]["end_line"], len(lines))
        for citation, (first, last, expected, digest) in zip(
            manifest["citations"], PINNED_EXCERPTS, strict=True
        ):
            excerpt = b"".join(lines[first - 1:last])
            self.assertEqual(excerpt, expected)
            self.assertEqual(hashlib.sha256(excerpt).hexdigest(), digest)
            self.assertEqual(citation, {
                "path": FIXTURE.as_posix(), "start_line": first, "end_line": last, "sha256": digest,
            })

    def test_unknown_challenge(self):
        self.assert_failure(run_cli(ROOT, "unknown"), b"invalid choice")


class LocalObjectTests(ChallengeTests):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.repo = Path(temporary.name)
        git(self.repo, "init", "-q", "--object-format=sha1")
        (self.repo / MANIFEST.parent).mkdir()
        shutil.copyfile(ROOT / "devforge.py", self.repo / "devforge.py")
        self.manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))

    def commit(self):
        git(self.repo, "commit", "-qm", "Synthetic source", "--allow-empty")
        return git(self.repo, "rev-parse", "HEAD").decode("ascii").strip()

    def commit_source(self, source=None):
        fixture = self.repo / FIXTURE
        fixture.parent.mkdir(exist_ok=True)
        if source is None:
            source = b"".join(excerpt for _, _, excerpt, _ in PINNED_EXCERPTS)
        fixture.write_bytes(source)
        git(self.repo, "add", "--", FIXTURE.as_posix())
        self.manifest["commit"] = self.commit()
        return fixture

    def issue(self, env=None):
        (self.repo / MANIFEST).write_text(json.dumps(self.manifest), encoding="utf-8")
        return run_cli(self.repo, env=env)

    def test_working_tree_edit_and_delete_do_not_change_output(self):
        fixture = self.commit_source()
        issued = self.issue()
        self.assertEqual(issued.returncode, 0, issued.stderr)
        fixture.write_bytes(b"raise RuntimeError('working tree')\n")
        edited = self.issue()
        fixture.unlink()
        deleted = self.issue()
        for result in (edited, deleted):
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, issued.stdout)

    def test_third_digest_mismatch_emits_no_output(self):
        self.commit_source()
        self.manifest["citations"][2]["sha256"] = "0" * 64
        self.assert_failure(self.issue(), b"citation 3 SHA-256 mismatch")

    def test_bad_manifest_schema_identity_and_digest(self):
        self.commit_source()
        for key, bad_value, diagnostic in (
            ("schema_version", True, b"unsupported manifest schema version"),
            ("schema_version", 2, b"unsupported manifest schema version"),
            ("challenge_id", "different-v1", b"invalid challenge ID or version"),
            ("challenge_version", 2, b"invalid challenge ID or version"),
            ("repository", "github.com/someone/DevForge", b"invalid repository identity"),
            ("example", [["tools", True]], b"invalid challenge example"),
            ("observed", {"tools": 5}, b"invalid observed totals"),
            ("citations", [], b"must contain three citations"),
        ):
            with self.subTest(key=key, bad_value=bad_value):
                original = self.manifest[key]
                self.manifest[key] = bad_value
                self.assert_failure(self.issue(), diagnostic)
                self.manifest[key] = original
        self.manifest["citations"][1]["sha256"] = "failure"
        self.assert_failure(self.issue(), b"citation 2 SHA-256 must be 64 lowercase hex digits")

    def test_duplicate_manifest_field(self):
        (self.repo / MANIFEST).write_text('{"commit": "a", "commit": "b"}', encoding="utf-8")
        self.assert_failure(run_cli(self.repo), b"duplicate field")

    def test_missing_commit_abbreviation_branch_tag_and_tag_object(self):
        self.commit_source()
        commit = self.manifest["commit"]
        git(self.repo, "branch", "synthetic")
        git(self.repo, "branch", "f" * 40)
        git(self.repo, "tag", "-am", "Annotated tag", "v-test")
        annotated_tag = git(self.repo, "rev-parse", "v-test").decode("ascii").strip()
        for revision, diagnostic in (
            ("f" * 40, b"unavailable locally"),
            (commit[:12], b"full 40-hex object ID"),
            ("synthetic", b"full 40-hex object ID"),
            ("v-test", b"full 40-hex object ID"),
            (annotated_tag, b"is not a commit"),
        ):
            with self.subTest(revision=revision):
                self.manifest["commit"] = revision
                self.assert_failure(self.issue(), diagnostic)

    def test_missing_blob_fails_closed(self):
        self.commit_source()
        commit = self.manifest["commit"]
        blob = git(self.repo, "rev-parse", f"{commit}:{FIXTURE.as_posix()}").decode("ascii").strip()
        (self.repo / ".git" / "objects" / blob[:2] / blob[2:]).unlink()
        self.assert_failure(self.issue(), b"source blob " + blob.encode("ascii") + b" is unavailable locally")

    def test_missing_and_unlisted_paths(self):
        sibling = self.repo / "fixtures/sibling.py"
        sibling.parent.mkdir()
        sibling.write_bytes(b"# sibling\n")
        git(self.repo, "add", "fixtures/sibling.py")
        self.manifest["commit"] = self.commit()
        self.assert_failure(self.issue(), b"source path fixtures/category_totals.py is missing")
        for path in (
            "fixtures/sibling.py", "/fixtures/category_totals.py", "../fixtures/category_totals.py",
            "fixtures/../fixtures/category_totals.py", "./fixtures/category_totals.py",
        ):
            with self.subTest(path=path):
                self.manifest["citations"][2]["path"] = path
                self.assert_failure(self.issue(), b"citation 3 path is outside the source allowlist")

    def test_leaf_symlink(self):
        fixture = self.repo / FIXTURE
        fixture.parent.mkdir()
        fixture.symlink_to("sibling.py")
        git(self.repo, "add", "--", FIXTURE.as_posix())
        self.manifest["commit"] = self.commit()
        self.assert_failure(self.issue(), b"must be one exact regular Git blob")

    def test_ancestor_symlink(self):
        other = self.repo / "other"
        other.mkdir()
        (other / FIXTURE.name).write_bytes(b"# other\n")
        (self.repo / FIXTURE.parent).symlink_to(other.name, target_is_directory=True)
        git(self.repo, "add", "--", FIXTURE.parent.as_posix(), other.name)
        self.manifest["commit"] = self.commit()
        self.assert_failure(self.issue(), b"source path fixtures/category_totals.py is missing")

    def test_tree_at_fixture_path(self):
        tree = self.repo / FIXTURE
        tree.mkdir(parents=True)
        (tree / "leaf").write_bytes(b"# leaf\n")
        git(self.repo, "add", "--", FIXTURE.as_posix())
        self.manifest["commit"] = self.commit()
        self.assert_failure(self.issue(), b"must be one exact regular Git blob")

    def test_gitlink_at_fixture_path(self):
        target = self.commit()
        git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{target},{FIXTURE.as_posix()}")
        self.manifest["commit"] = self.commit()
        self.assert_failure(self.issue(), b"must be one exact regular Git blob")

    def test_invalid_and_past_eof_line_ranges(self):
        self.commit_source()
        citation = self.manifest["citations"][2]
        for start, end in ((0, 1), (-1, 1), (4, 3), (1, 1.5), ("1", 2), (True, 2), (1, False)):
            with self.subTest(start=start, end=end):
                citation.update(start_line=start, end_line=end)
                self.assert_failure(self.issue(), b"citation 3 has an invalid line range")
        citation.update(start_line=5, end_line=6)
        self.assert_failure(self.issue(), b"citation 3 ends past EOF (5 lines)")

    def test_inert_source_crlf_blank_utf8_and_unterminated_eof(self):
        excerpts = (b"raise RuntimeError('inert source')\r\n", b"\r\n# caf\xc3\xa9\r\n", b"# EOF")
        self.commit_source(b"".join(excerpts))
        expected = []
        for citation, (first, last), excerpt in zip(
            self.manifest["citations"], ((1, 1), (2, 3), (4, 4)), excerpts, strict=True
        ):
            digest = hashlib.sha256(excerpt).hexdigest()
            citation.update(start_line=first, end_line=last, sha256=digest)
            expected.extend((b"\n", citation_label(self.manifest["commit"], first, last, digest), excerpt))
        issued = self.issue()
        self.assertEqual(issued.returncode, 0, issued.stderr)
        self.assertTrue(issued.stdout.endswith(b"".join(expected)))

    def test_empty_and_non_utf8_blobs_fail_closed(self):
        self.commit_source(b"")
        self.assert_failure(self.issue(), b"citation 1 ends past EOF (0 lines)")
        self.commit_source(b"\xff\n")
        self.manifest["citations"][0].update(end_line=1, sha256=hashlib.sha256(b"\xff\n").hexdigest())
        self.assert_failure(self.issue(), b"citation 1 excerpt is not valid UTF-8")

    def test_replace_refs_and_inherited_git_overrides_are_ignored(self):
        self.commit_source()
        pinned = self.manifest["commit"]
        expected = self.issue()
        self.assertEqual(expected.returncode, 0, expected.stderr)
        self.commit_source(b"# different\n")
        git(self.repo, "replace", pinned, self.manifest["commit"])
        self.manifest["commit"] = pinned
        result = self.issue(env=dict(os.environ, GIT_DIR="./missing.git", GIT_NO_REPLACE_OBJECTS="0"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, expected.stdout)


class ByteBoundaryTests(unittest.TestCase):
    def test_only_lf_ends_a_line(self):
        for blob, expected in (
            (b"", []),
            (b"\n", [b"\n"]),
            (b"a\n\n", [b"a\n", b"\n"]),
            (b"a\r\nb\r", [b"a\r\n", b"b\r"]),
            (b"a\rb\n", [b"a\rb\n"]),
            (b"caf\xc3\xa9", [b"caf\xc3\xa9"]),
        ):
            with self.subTest(blob=blob):
                self.assertEqual(source_lines(blob), expected)
