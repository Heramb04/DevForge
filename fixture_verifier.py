"""Verify the three pinned, maintainer-authored fixtures on POSIX.

This verifier is not safe for untrusted code. Its interpreter flags, temporary
directory, and subprocess limits do not provide a sandbox.
"""

import hashlib
import json
import os
from pathlib import Path
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import time
from types import MappingProxyType

from devforge import CHALLENGE_ID, ChallengeError, unique_fields


VERIFICATION_DIR = Path(__file__).resolve().parent / "verification"
SPEC_FILE = "category-totals-v1.json"
SPEC_SHA256 = "635d74f2027c3585c4d6350e51b6a82b835da5a5f4b0a42c5487e647bb5903e5"
_FIXTURES = MappingProxyType({
    "baseline": ("baseline.py", "fc984dc92cda07f46e379f058e3ebb4d25b593f3b4a31dcbe0ea243e8896183f"),
    "incomplete": ("incomplete.py", "2cf01585bb4fa39d76403fb99270fa1e42c5008dbce6be7213cd862a78a71705"),
    "reference": ("reference.py", "b1f4c143cfb5387c22dd17169b204c12a0cab3a767a8a5157676d7c670df96dd"),
})
FIXTURE_IDS = tuple(_FIXTURES)
CASE_IDS = ("published", "repeated-pair")
# Both cases share the run's deadline and stdout/stderr budget.
RUN_SECONDS = 5
OUTPUT_LIMIT = 16 * 1024
PINNED_FILE_LIMIT = 16 * 1024


class _InfrastructureError(Exception):
    """A stable diagnostic code without paths, values, or child logs."""


class _DeadlineExceeded(Exception):
    """The verification run used its wall-clock budget."""


def _time_left(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise _DeadlineExceeded
    return remaining


def _read_pinned(filename, sha256, kind):
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(VERIFICATION_DIR / filename, flags), "rb") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise _InfrastructureError(f"{kind}_unreadable")
            data = source.read(PINNED_FILE_LIMIT + 1)
    except OSError as error:
        raise _InfrastructureError(f"{kind}_unreadable") from error
    if len(data) > PINNED_FILE_LIMIT or hashlib.sha256(data).hexdigest() != sha256:
        raise _InfrastructureError(f"{kind}_pin_mismatch")
    return data


def _is_total_map(value):
    return isinstance(value, dict) and all(
        key and type(amount) is int for key, amount in value.items()
    )


def _read_cases():
    data = _read_pinned(SPEC_FILE, SPEC_SHA256, "spec")
    try:
        spec = json.loads(data.decode("utf-8"), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError, ChallengeError) as error:
        raise _InfrastructureError("invalid_spec") from error
    if (not isinstance(spec, dict) or spec.keys() != {"schema_version", "challenge_id", "cases"}
            or type(spec["schema_version"]) is not int or spec["schema_version"] != 1
            or spec["challenge_id"] != CHALLENGE_ID):
        raise _InfrastructureError("invalid_spec")

    cases = spec["cases"]
    if not isinstance(cases, list) or len(cases) != len(CASE_IDS):
        raise _InfrastructureError("invalid_spec")
    for case_id, case in zip(CASE_IDS, cases):
        if (not isinstance(case, dict) or case.keys() != {"id", "entries", "expected"}
                or case["id"] != case_id):
            raise _InfrastructureError("invalid_spec")
        entries = case["entries"]
        if not isinstance(entries, list) or not entries or any(
            not isinstance(entry, list) or len(entry) != 2
            or not isinstance(entry[0], str) or not entry[0] or type(entry[1]) is not int
            for entry in entries
        ):
            raise _InfrastructureError("invalid_spec")
        expected = case["expected"]
        if not _is_total_map(expected) or expected.keys() != {category for category, _ in entries}:
            raise _InfrastructureError("invalid_spec")
    return cases


def _read_worker(child, deadline, budget):
    stdout = bytearray()
    with selectors.DefaultSelector() as reader:
        reader.register(child.stdout, selectors.EVENT_READ)
        reader.register(child.stderr, selectors.EVENT_READ)
        while reader.get_map():
            for key, _ in reader.select(_time_left(deadline)):
                _time_left(deadline)
                chunk = os.read(key.fd, min(4096, budget + 1))
                if not chunk:
                    reader.unregister(key.fileobj)
                    continue
                budget -= len(chunk)
                if budget < 0:
                    raise _InfrastructureError("output_limit")
                if key.fileobj is child.stdout:
                    stdout.extend(chunk)
    return stdout, budget


def _run_case(directory, entries, deadline, budget):
    # One small, supervisor-owned document per child. The child receives no
    # expected totals, case IDs, or inherited environment variables.
    with tempfile.TemporaryFile(dir=directory) as stdin:
        stdin.write(json.dumps(entries, separators=(",", ":")).encode("ascii"))
        stdin.seek(0)
        _time_left(deadline)
        try:
            child = subprocess.Popen(
                [sys.executable, "-I", "-S", "-B", "worker.py"],
                cwd=directory, env={}, stdin=stdin, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, close_fds=True, start_new_session=True,
            )
        except OSError as error:
            raise _InfrastructureError("launch_failed") from error

        with child:
            try:
                stdout, budget = _read_worker(child, deadline, budget)
                returncode = child.wait(timeout=_time_left(deadline))
                _time_left(deadline)
            except subprocess.TimeoutExpired as error:
                raise _DeadlineExceeded from error
            except OSError as error:
                raise _InfrastructureError("worker_io_error") from error
            finally:
                if child.returncode is None:
                    # Signal before reaping so the child's PID still identifies its group.
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    finally:
                        child.wait()

    if returncode != 0:
        raise _InfrastructureError("abnormal_exit")
    try:
        actual = json.loads(stdout.decode("utf-8"), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError, ChallengeError) as error:
        raise _InfrastructureError("invalid_output") from error
    if not _is_total_map(actual):
        raise _InfrastructureError("invalid_output")
    return actual, budget


def verify_fixture(fixture_id):
    """Return the versioned verification result, or raise ValueError for an unknown ID."""
    if type(fixture_id) is not str or fixture_id not in _FIXTURES:
        raise ValueError("unknown fixture ID")

    deadline = time.monotonic() + RUN_SECONDS
    filename, fixture_sha256 = _FIXTURES[fixture_id]
    result = {
        "schema_version": 1,
        "challenge_id": CHALLENGE_ID,
        "fixture_id": fixture_id,
        "fixture_sha256": fixture_sha256,
        "spec_sha256": SPEC_SHA256,
        "outcome": "infrastructure_error",
        "reason": None,
        "cases": [],
    }
    try:
        cases = _read_cases()
        worker = _read_pinned(filename, fixture_sha256, "fixture")
        _time_left(deadline)
        rows = []
        budget = OUTPUT_LIMIT
        with tempfile.TemporaryDirectory(prefix="devforge-verification-") as directory:
            (Path(directory) / "worker.py").write_bytes(worker)
            for case in cases:
                actual, budget = _run_case(directory, case["entries"], deadline, budget)
                expected = case["expected"]
                row = {"id": case["id"], "outcome": "pass" if actual == expected else "fail"}
                if case["id"] == "published":
                    row.update(expected=expected, actual=actual)
                rows.append(row)
        _time_left(deadline)
    except _DeadlineExceeded:
        result.update(outcome="timeout", reason="deadline_exceeded")
    except _InfrastructureError as error:
        result["reason"] = str(error)
    except OSError:
        result["reason"] = "staging_failed"
    else:
        outcome = "pass" if all(row["outcome"] == "pass" for row in rows) else "fail"
        result.update(outcome=outcome, cases=rows)
    return result
