import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import devforge
import fixture_verifier as verifier


REAL_POPEN = subprocess.Popen
EXPECTED = {"tools": 7, "paper": 1}
PUBLISHED_ENTRIES = [["tools", 2], ["paper", 1], ["tools", 5]]
REPEATED_ENTRIES = [["paper", 2], ["paper", 3], ["paper", 2]]


class FixtureVerifierTests(unittest.TestCase):
    def copy_verification_files(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name)
        shutil.copytree(verifier.VERIFICATION_DIR, path, dirs_exist_ok=True)
        override = mock.patch.object(verifier, "VERIFICATION_DIR", path)
        override.start()
        self.addCleanup(override.stop)
        return path

    def assert_fault(self, result, reason, outcome="infrastructure_error"):
        self.assertEqual((result["outcome"], result["reason"], result["cases"]), (outcome, reason, []))

    def make_worker(self, command, script, kwargs, launched):
        # Replace only process creation for fault tests, never the fixture registry.
        child = REAL_POPEN([*command[:-1], "-c", script], **kwargs)
        launched.append((child, Path(kwargs["cwd"])))
        return child

    def assert_reaped(self, launched, returncode):
        child, directory = launched
        self.assertEqual(child.returncode, returncode)
        with self.assertRaises(ChildProcessError):
            os.waitpid(child.pid, os.WNOHANG)
        self.assertTrue(child.stdout.closed)
        self.assertTrue(child.stderr.closed)
        self.assertFalse(directory.exists())

    def test_frozen_response_matches_source_challenge_and_redacts_repeated_totals(self):
        manifest = devforge.read_manifest()
        self.assertEqual(manifest["example"], PUBLISHED_ENTRIES)
        self.assertEqual(manifest["expected"], EXPECTED)
        self.assertEqual(verifier.FIXTURE_IDS, ("baseline", "incomplete", "reference"))
        scenarios = (
            ("baseline", "fail", "fail", manifest["observed"], "fail", {"paper": 2}),
            ("incomplete", "fail", "pass", EXPECTED, "fail", {"paper": 5}),
            ("reference", "pass", "pass", EXPECTED, "pass", {"paper": 7}),
        )
        run_case = verifier._run_case
        for fixture_id, outcome, public_outcome, public, held_outcome, held in scenarios:
            with self.subTest(fixture_id=fixture_id):
                raw_totals = []

                def observe(*args):
                    result = run_case(*args)
                    raw_totals.append(result[0])
                    return result

                with mock.patch.object(verifier, "_run_case", side_effect=observe):
                    result = verifier.verify_fixture(fixture_id)
                self.assertEqual(raw_totals, [public, held])
                fixture = verifier.VERIFICATION_DIR / f"{fixture_id}.py"
                spec = verifier.VERIFICATION_DIR / "category-totals-v1.json"
                self.assertEqual(result, {
                    "schema_version": 1,
                    "challenge_id": "category-totals-v1",
                    "fixture_id": fixture_id,
                    "fixture_sha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
                    "spec_sha256": hashlib.sha256(spec.read_bytes()).hexdigest(),
                    "outcome": outcome,
                    "reason": None,
                    "cases": [
                        {"id": "published", "outcome": public_outcome, "expected": EXPECTED, "actual": public},
                        {"id": "repeated-pair", "outcome": held_outcome},
                    ],
                })

    def test_reference_passes_twice_with_fresh_processes_and_fixed_inputs(self):
        launches = []

        def launch(command, **kwargs):
            self.assertEqual(command, [sys.executable, "-I", "-S", "-B", "worker.py"])
            self.assertEqual(kwargs["env"], {})
            self.assertTrue(kwargs["close_fds"])
            self.assertTrue(kwargs["start_new_session"])
            directory = Path(kwargs["cwd"])
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
            stdin = kwargs["stdin"]
            entries = json.loads(os.pread(stdin.fileno(), 1024, 0))
            child = REAL_POPEN(command, **kwargs)
            launches.append((child, directory, entries))
            return child

        with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
            first = verifier.verify_fixture("reference")
            second = verifier.verify_fixture("reference")
        self.assertEqual(first, second)
        self.assertEqual(first["outcome"], "pass")
        self.assertEqual(len({child.pid for child, _, _ in launches}), 4)
        self.assertEqual([entries for _, _, entries in launches], [PUBLISHED_ENTRIES, REPEATED_ENTRIES] * 2)
        self.assertEqual(launches[0][1], launches[1][1])
        self.assertEqual(launches[2][1], launches[3][1])
        self.assertNotEqual(launches[0][1], launches[2][1])
        for child, directory, _ in launches:
            self.assert_reaped((child, directory), 0)

    def test_later_working_tree_edit_does_not_change_staged_bytes(self):
        path = self.copy_verification_files() / "reference.py"
        original = path.read_bytes()
        staging = []

        def launch(command, **kwargs):
            worker = Path(kwargs["cwd"]) / "worker.py"
            self.assertEqual(worker.read_bytes(), original)
            staging.append((worker, worker.stat().st_ino))
            path.write_bytes(b"# changed after verification\n")
            return REAL_POPEN(command, **kwargs)

        with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
            self.assertEqual(verifier.verify_fixture("reference")["outcome"], "pass")
        self.assertEqual(len(staging), 2)
        self.assertEqual(*staging)
        self.assert_fault(verifier.verify_fixture("reference"), "fixture_pin_mismatch")

    def test_unknown_ids_stop_before_file_access_or_launch(self):
        with mock.patch.object(verifier, "_read_pinned") as read, mock.patch.object(
            verifier.subprocess, "Popen"
        ) as launch:
            for invalid in ("", "Baseline", "reference.py", "../baseline", None, [], {}, True):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "unknown fixture ID"):
                    verifier.verify_fixture(invalid)
        read.assert_not_called()
        launch.assert_not_called()

    def test_changed_spec_or_selected_fixture_fails_closed_before_launch(self):
        path = self.copy_verification_files()
        with mock.patch.object(verifier.subprocess, "Popen") as launch:
            for filename, kind in ((verifier.SPEC_FILE, "spec"), ("reference.py", "fixture")):
                with self.subTest(filename=filename):
                    file = path / filename
                    original = file.read_bytes()
                    file.write_bytes(original + b"\n")
                    result = verifier.verify_fixture("reference")
                    self.assert_fault(result, f"{kind}_pin_mismatch")
                    self.assertEqual(result[f"{kind}_sha256"], hashlib.sha256(original).hexdigest())
                    file.write_bytes(original)
        launch.assert_not_called()

    def test_missing_or_non_regular_pinned_file_fails_closed(self):
        path = self.copy_verification_files() / "reference.py"
        path.unlink()
        with mock.patch.object(verifier.subprocess, "Popen") as launch:
            self.assert_fault(verifier.verify_fixture("reference"), "fixture_unreadable")
            os.mkfifo(path)
            self.assert_fault(verifier.verify_fixture("reference"), "fixture_unreadable")
        launch.assert_not_called()

    def test_invalid_spec_is_rejected_even_if_pin_matches(self):
        path = self.copy_verification_files() / verifier.SPEC_FILE
        original = path.read_bytes()
        replacements = (
            (b'"tools": 7', b'"tools": 0, "tools": 7'),
            (b'"tools": 7', b'"tools": true'),
            (b'"tools": 7', b'"tools": 7.0'),
            (b'["tools", 2]', b'["tools", true]'),
            (b'"schema_version": 1', b'"schema_version": true'),
        )
        with mock.patch.object(verifier.subprocess, "Popen") as launch:
            for existing, replacement in replacements:
                with self.subTest(replacement=replacement):
                    data = original.replace(existing, replacement)
                    path.write_bytes(data)
                    with mock.patch.object(verifier, "SPEC_SHA256", hashlib.sha256(data).hexdigest()):
                        self.assert_fault(verifier.verify_fixture("reference"), "invalid_spec")
        launch.assert_not_called()

    def test_rejects_malformed_or_non_integer_worker_output(self):
        invalid_outputs = (
            b"", b"\xff", b"[]", b'{"tools":', b'{"tools":7,"tools":7}',
            b'{"tools":true}', b'{"tools":7.0}', b'{"tools":NaN}', b'{"tools":"7"}',
            b'{"tools":null}', b'{"tools":7}{}',
        )
        for output in invalid_outputs:
            with self.subTest(output=output):
                launched = []

                def launch(command, **kwargs):
                    script = f"import sys\nsys.stdout.buffer.write({output!r})"
                    return self.make_worker(command, script, kwargs, launched)

                with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
                    self.assert_fault(verifier.verify_fixture("reference"), "invalid_output")
                self.assertEqual(len(launched), 1)
                self.assert_reaped(launched[0], 0)

    def test_launch_failure_and_abnormal_exit_return_stable_diagnostics(self):
        with mock.patch.object(verifier.subprocess, "Popen", side_effect=OSError("internal launch detail")):
            self.assert_fault(verifier.verify_fixture("reference"), "launch_failed")
        launched = []

        def launch(command, **kwargs):
            script = "import sys\nsys.stderr.write('internal worker detail')\nsys.exit(3)"
            return self.make_worker(command, script, kwargs, launched)

        with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
            self.assert_fault(verifier.verify_fixture("reference"), "abnormal_exit")
        self.assert_reaped(launched[0], 3)
        self.assertEqual(verifier.verify_fixture("reference")["outcome"], "pass")

    def test_deadline_is_shared_and_second_case_timeout_discards_first_row(self):
        for prefix in ("", "os.close(1)\nos.close(2)\n"):
            with self.subTest(close_output=bool(prefix)):
                launched = []
                deadlines = []
                run_case = verifier._run_case

                def launch(command, **kwargs):
                    if len(deadlines) == 1:
                        return REAL_POPEN(command, **kwargs)
                    script = f"import os, time\n{prefix}time.sleep(30)"
                    return self.make_worker(command, script, kwargs, launched)

                def observe(directory, entries, deadline, budget):
                    deadlines.append(deadline)
                    return run_case(directory, entries, deadline, budget)

                with mock.patch.object(verifier, "RUN_SECONDS", 1), mock.patch.object(
                    verifier.subprocess, "Popen", side_effect=launch
                ), mock.patch.object(verifier, "_run_case", side_effect=observe):
                    result = verifier.verify_fixture("reference")
                self.assert_fault(result, "deadline_exceeded", "timeout")
                self.assertEqual(len(deadlines), 2)
                self.assertEqual(*deadlines)
                self.assert_reaped(launched[0], -signal.SIGKILL)
        self.assertEqual(verifier.verify_fixture("reference")["outcome"], "pass")

    def test_combined_output_breach_kills_worker_and_allows_recovery(self):
        launched = []

        def launch(command, **kwargs):
            script = (
                "import sys, time\n"
                "sys.stdout.buffer.write(b'x' * 8192)\nsys.stdout.buffer.flush()\n"
                "sys.stderr.buffer.write(b'x' * 8193)\nsys.stderr.buffer.flush()\n"
                "time.sleep(30)"
            )
            return self.make_worker(command, script, kwargs, launched)

        with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
            self.assert_fault(verifier.verify_fixture("reference"), "output_limit")
        self.assert_reaped(launched[0], -signal.SIGKILL)
        self.assertEqual(verifier.verify_fixture("reference")["outcome"], "pass")

    def test_exact_output_limit_is_allowed_and_counts_across_cases(self):
        first, second = b'{"tools":7,"paper":1}', b'{"paper":7}'
        for overage in (0, 1):
            with self.subTest(overage=overage):
                launched = []
                padding = verifier.OUTPUT_LIMIT - len(first) - len(second) + overage

                def launch(command, **kwargs):
                    script = (
                        f"import sys\nsys.stdout.buffer.write({first!r})\nsys.stderr.buffer.write(b'x' * {padding})"
                        if not launched else f"import sys\nsys.stdout.buffer.write({second!r})"
                    )
                    return self.make_worker(command, script, kwargs, launched)

                with mock.patch.object(verifier.subprocess, "Popen", side_effect=launch):
                    result = verifier.verify_fixture("reference")
                self.assertEqual(len(launched), 2)
                if overage:
                    self.assert_fault(result, "output_limit")
                else:
                    self.assertEqual(result["outcome"], "pass")


if __name__ == "__main__":
    unittest.main()
