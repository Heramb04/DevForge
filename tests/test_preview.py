"""Exercise the workbench adapter over loopback without executing fixtures."""

import hashlib
from http.client import HTTPConnection
import json
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import devforge
import preview


REVISION = "1" * 40
HISTORICAL_COMMIT = "211c54c90d3bc3021771f67b65c107e720e1fb4e"
ORIGIN = "http://127.0.0.1:3000"
AUTHORITY = "127.0.0.1:3000"
JSON_TYPE = "application/json"
REQUEST = b'{"fixture_id":"baseline"}'


def fixture_result(fixture_id, outcome="fail"):
    cases = []
    if outcome in {"pass", "fail"}:
        cases = [
            {
                "id": "published",
                "outcome": outcome,
                "expected": {"tools": 7, "paper": 1},
                "actual": {"tools": 7 if outcome == "pass" else 5, "paper": 1},
            },
            {"id": "repeated-pair", "outcome": outcome},
        ]
    return {
        "schema_version": 1,
        "challenge_id": devforge.CHALLENGE_ID,
        "fixture_id": fixture_id,
        "fixture_sha256": "2" * 64,
        "spec_sha256": "3" * 64,
        "outcome": outcome,
        "reason": None if cases else "test_fault",
        "cases": cases,
    }


class PreviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = preview.PreviewServer(("127.0.0.1", 0), ORIGIN, REVISION)
        cls.worker = threading.Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.01})
        cls.worker.start()
        cls.addClassCleanup(cls.worker.join)
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        self.verifier = Mock(side_effect=fixture_result)
        patcher = patch.object(preview, "verify_fixture", self.verifier)
        patcher.start()
        self.addCleanup(patcher.stop)

    def request(self, method, path, body=None, **headers):
        client = HTTPConnection(*self.server.server_address, timeout=3)
        try:
            client.request(method, path, body, headers={"Host": AUTHORITY, **headers})
            response = client.getresponse()
            return response.status, response.headers, response.read()
        finally:
            client.close()

    def verify(self, body=REQUEST, **headers):
        defaults = {"Origin": ORIGIN, "Content-Type": JSON_TYPE, preview.REVISION_HEADER: REVISION}
        return self.request("POST", preview.VERIFY_ROUTE, body, **{**defaults, **headers})

    def assert_error(self, response, status, code):
        actual, _, body = response
        self.assertEqual(actual, status)
        self.assertEqual(json.loads(body), {"error": {"code": code}})

    def test_get_verified_challenge_separates_running_and_source_revisions(self):
        status, headers, body = self.request("GET", preview.CHALLENGE_ROUTE)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertIsNone(headers["Access-Control-Allow-Origin"])
        challenge = json.loads(body)
        manifest = devforge.read_manifest()
        self.assertEqual(challenge.keys(), manifest.keys() | {"app_revision", "fixture_ids"})
        self.assertEqual(challenge["schema_version"], 1)
        self.assertEqual(challenge["app_revision"], REVISION)
        self.assertEqual(challenge["commit"], HISTORICAL_COMMIT)
        self.assertEqual(challenge["fixture_ids"], ["baseline", "incomplete", "reference"])
        excerpts = []
        for citation, expected in zip(challenge["citations"], manifest["citations"], strict=True):
            excerpt = citation.pop("excerpt")
            self.assertEqual(citation, expected)
            self.assertEqual(hashlib.sha256(excerpt.encode()).hexdigest(), citation["sha256"])
            excerpts.append(excerpt)
        self.assertIn("        totals[category] = amount\n", excerpts[1])
        self.verifier.assert_not_called()

    def test_only_exact_routes_and_methods_are_served(self):
        for path, media_type in [
            ("/", "text/html"),
            ("/workspace.css", "text/css"),
            ("/workspace.js", "text/javascript"),
        ]:
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertTrue(headers["Content-Type"].startswith(media_type))
                self.assertEqual(headers["Content-Security-Policy"], preview.CSP)
                self.assertTrue(body)
        for path in ("/fixtures/category_totals.py", "/?x=1", "//", "/%2e", "/favicon.ico"):
            with self.subTest(path=path):
                self.assert_error(self.request("GET", path), 404, "not_found")
        self.assert_error(self.request("PUT", preview.VERIFY_ROUTE), 405, "method_not_allowed")
        preflight = self.request("OPTIONS", preview.VERIFY_ROUTE, Origin=ORIGIN)
        self.assert_error(preflight, 405, "method_not_allowed")
        self.assertEqual(preflight[1]["Allow"], "POST")
        self.assertIsNone(preflight[1]["Access-Control-Allow-Origin"])
        self.assert_error(self.request("POST", "/", REQUEST), 405, "method_not_allowed")
        self.verifier.assert_not_called()

    def test_comprehension_binds_the_frozen_item_rubric_and_cited_source(self):
        status, headers, body = self.request("GET", preview.COMPREHENSION_ROUTE)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Content-Security-Policy"], preview.CSP)
        item = json.loads(body)
        self.assertEqual(item["app_revision"], REVISION)
        raw = preview.COMPREHENSION_ITEM.read_bytes()
        rubric = json.dumps(item["rubric"], sort_keys=True, separators=(",", ":")).encode()
        self.assertEqual(item["item_sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(item["rubric_sha256"], hashlib.sha256(rubric).hexdigest())
        self.assertEqual(item["rubric_sha256"], "f5bb61576ed2735620e3c5b9fadd8d23861f14d4f8a8ee17b3ecf91ffdb602c8")
        source = item["source"]
        cited = devforge.read_manifest()["citations"][1]
        self.assertEqual(source, {**cited, "commit": HISTORICAL_COMMIT})
        ink = [amount for category, amount in item["records"] if category == "ink"]
        self.assertEqual(item["rubric"]["criteria"], {"prediction": [ink[-1], ink[0], sum(ink)], "rule": "B"})
        self.verifier.assert_not_called()

    def test_comprehension_fails_closed_on_changed_item_rubric_or_cited_source(self):
        challenge = self.server.challenge
        self.assertIsNone(preview.comprehension_bytes(None))
        wrong_source = json.loads(challenge)
        wrong_source["commit"] = REVISION
        self.assertIsNone(preview.comprehension_bytes(preview.json_bytes(wrong_source)))
        with TemporaryDirectory() as directory:
            item_path = Path(directory) / "item.json"
            with patch.object(preview, "COMPREHENSION_ITEM", item_path):
                self.assertIsNone(preview.comprehension_bytes(challenge))
                item_path.write_bytes(b"{}")
                self.assertIsNone(preview.comprehension_bytes(challenge))

                frozen = json.loads(self.server.comprehension)
                frozen["rubric"]["criteria"]["rule"] = "A"
                changed = preview.json_bytes(frozen)
                item_path.write_bytes(changed)
                with patch.object(preview, "ITEM_SHA256", hashlib.sha256(changed).hexdigest()):
                    self.assertIsNone(preview.comprehension_bytes(challenge))
        self.verifier.assert_not_called()

    def test_comprehension_requires_an_explicit_canonical_source_revision(self):
        verified = json.loads(self.server.challenge)
        for commit in (None, HISTORICAL_COMMIT.upper(), HISTORICAL_COMMIT[:-1], f"{HISTORICAL_COMMIT}\n"):
            with self.subTest(commit=commit):
                invalid = {**verified, "commit": commit}
                self.assertIsNone(preview.comprehension_bytes(preview.json_bytes(invalid)))
        del verified["commit"]
        self.assertIsNone(preview.comprehension_bytes(preview.json_bytes(verified)))
        self.verifier.assert_not_called()

    def test_comprehension_is_read_only_and_unavailability_leaves_verification_available(self):
        post = self.request("POST", preview.COMPREHENSION_ROUTE, b"{}", Origin=ORIGIN)
        self.assert_error(post, 405, "method_not_allowed")
        self.assertEqual(post[1]["Allow"], "GET")
        self.assert_error(
            self.request("GET", preview.COMPREHENSION_ROUTE, Host="other.invalid"),
            403, "rejected_host",
        )
        self.assert_error(
            self.request("GET", "/comprehension/category-order-transfer-v1.json"), 404, "not_found",
        )
        with patch.object(self.server, "comprehension", None):
            self.assert_error(
                self.request("GET", preview.COMPREHENSION_ROUTE), 503, "comprehension_unavailable",
            )
            self.assertEqual(self.request("GET", preview.CHALLENGE_ROUTE)[0], 200)
            self.verifier.assert_not_called()
            self.assertEqual(self.verify()[0], 200)
        self.verifier.assert_called_once_with("baseline")

    def test_host_and_origin_are_checked_before_execution(self):
        self.assert_error(self.request("GET", "/", Host="localhost:3000"), 403, "rejected_host")
        self.assert_error(self.verify(Host="example.invalid"), 403, "rejected_host")
        self.assert_error(self.verify(Origin="https://example.invalid"), 403, "rejected_origin")
        self.assert_error(self.verify(Origin="null"), 403, "rejected_origin")
        self.assert_error(self.verify(Origin=f"{ORIGIN}/"), 403, "rejected_origin")
        missing_origin = self.request("POST", preview.VERIFY_ROUTE, REQUEST, **{"Content-Type": JSON_TYPE})
        self.assert_error(missing_origin, 403, "rejected_origin")
        self.verifier.assert_not_called()

    def test_json_media_size_and_shape_are_checked_before_execution(self):
        response = self.verify(**{"Content-Type": "text/plain"})
        self.assert_error(response, 415, "unsupported_media_type")
        self.assert_error(self.verify(b" " * 257), 413, "body_too_large")
        for body in (
            b"", b"null", b"[]", b'{"fixture_id":false}', b'{"fixture_id":"unknown"}',
            b'{"fixture_id":"baseline","extra":1}', b'{"fixture_id":"baseline","fixture_id":"reference"}',
            b'{"fixture_id":"baseline"}{}', b'{"fixture_id":"\xff"}', b'{"fixture_id":NaN}',
        ):
            with self.subTest(body=body):
                self.assert_error(self.verify(body), 400, "invalid_input")
        self.verifier.assert_not_called()
        self.assertEqual(self.verify(REQUEST.ljust(256, b" "))[0], 200)
        self.verifier.assert_called_once_with("baseline")

    def test_duplicate_and_ambiguous_framing_headers_are_rejected(self):
        headers = [
            f"Host: {AUTHORITY}", f"Origin: {ORIGIN}", f"Content-Type: {JSON_TYPE}",
            f"Content-Length: {len(REQUEST)}", f"{preview.REVISION_HEADER}: {REVISION}",
        ]
        for extra, status, code in (
            (f"Host: {AUTHORITY}", 403, "rejected_host"),
            (f"Origin: {ORIGIN}", 403, "rejected_origin"),
            (f"Content-Type: {JSON_TYPE}", 415, "unsupported_media_type"),
            (f"Content-Length: {len(REQUEST)}", 400, "invalid_input"),
            (f"{preview.REVISION_HEADER}: {REVISION}", 400, "invalid_app_revision"),
            ("Transfer-Encoding: chunked", 400, "invalid_input"),
            ("Expect: 100-continue", 400, "invalid_input"),
        ):
            with self.subTest(extra=extra):
                client = HTTPConnection(*self.server.server_address, timeout=3)
                try:
                    client.putrequest("POST", preview.VERIFY_ROUTE, skip_host=True)
                    for header in [*headers, extra]:
                        name, value = header.split(": ", maxsplit=1)
                        client.putheader(name, value)
                    client.endheaders(REQUEST)
                    response = client.getresponse()
                    self.assert_error((response.status, response.headers, response.read()), status, code)
                finally:
                    client.close()
        self.verifier.assert_not_called()

    def test_verification_requires_the_current_revision_before_calling_the_verifier(self):
        legacy_headers = {"Origin": ORIGIN, "Content-Type": JSON_TYPE}
        self.assert_error(
            self.request("POST", preview.VERIFY_ROUTE, REQUEST, **legacy_headers),
            428, "app_revision_required",
        )
        for value in ("", REVISION[:-1], "z" * 40, f"{REVISION}, {REVISION}"):
            with self.subTest(value=value):
                self.assert_error(
                    self.verify(**{preview.REVISION_HEADER: value}), 400, "invalid_app_revision",
                )
        self.assert_error(
            self.verify(**{preview.REVISION_HEADER: HISTORICAL_COMMIT}), 409, "stale_app_revision",
        )
        self.verifier.assert_not_called()
        self.assertEqual(self.verify()[0], 200)
        self.verifier.assert_called_once_with("baseline")

    def test_trickled_body_cannot_extend_its_read_deadline(self):
        with patch.object(preview, "READ_SECONDS", 0.35):
            client = socket.create_connection(self.server.server_address, timeout=2)
            with client:
                headers = (
                    f"POST {preview.VERIFY_ROUTE} HTTP/1.1\r\nHost: {AUTHORITY}\r\n"
                    f"Origin: {ORIGIN}\r\nContent-Type: {JSON_TYPE}\r\n"
                    f"{preview.REVISION_HEADER}: {REVISION}\r\n"
                    f"Content-Length: {len(REQUEST)}\r\n\r\n"
                )
                started = time.monotonic()
                client.sendall(headers.encode("ascii") + REQUEST[:1])
                time.sleep(0.13)
                client.sendall(REQUEST[1:2])
                time.sleep(0.13)
                client.sendall(REQUEST[2:3])
                with client.makefile("rb") as response:
                    self.assertIn(b" 400 ", response.readline())
                self.assertLess(time.monotonic() - started, 0.55)
        self.verifier.assert_not_called()
        self.assertEqual(self.verify()[0], 200)

    def test_busy_is_returned_while_exactly_one_verification_is_active(self):
        entered = threading.Event()
        release = threading.Event()
        responses = []

        def gated_run(fixture_id):
            entered.set()
            if not release.wait(2):
                raise RuntimeError("test did not release verifier")
            return fixture_result(fixture_id)

        self.verifier.side_effect = gated_run
        client = threading.Thread(target=lambda: responses.append(self.verify()))
        client.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assert_error(self.verify(), 429, "busy")
            self.assertEqual(self.request("GET", preview.CHALLENGE_ROUTE)[0], 200)
        finally:
            release.set()
            client.join(3)
        self.assertEqual(responses[0][0], 200)
        self.verifier.assert_called_once_with("baseline")
        self.assertEqual(self.verify()[0], 200)

    def test_classified_outcomes_use_http_200_and_pass_through_the_contract(self):
        for fixture_id, outcome in (
            ("baseline", "fail"), ("incomplete", "timeout"),
            ("reference", "pass"), ("reference", "infrastructure_error"),
        ):
            with self.subTest(fixture_id=fixture_id, outcome=outcome):
                expected = fixture_result(fixture_id, outcome)
                self.verifier.side_effect = None
                self.verifier.return_value = expected
                body = json.dumps({"fixture_id": fixture_id}).encode()
                status, _, raw = self.verify(body, **{"Content-Type": "application/json; charset=utf-8"})
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(raw), {**expected, "app_revision": REVISION})
                self.verifier.assert_called_with(fixture_id)

    def test_unavailable_challenge_or_verifier_does_not_show_results(self):
        with patch.object(devforge, "verified_excerpts", side_effect=devforge.ChallengeError("bad digest")):
            self.assertIsNone(preview.challenge_bytes(REVISION))
        with patch.object(self.server, "challenge", None):
            self.assert_error(
                self.request("GET", preview.CHALLENGE_ROUTE), 503, "challenge_unavailable",
            )
            self.assert_error(self.verify(), 503, "challenge_unavailable")
        self.verifier.assert_not_called()
        with patch.object(preview, "verify_fixture", None):
            self.assert_error(self.verify(), 503, "verifier_unavailable")
        self.verifier.side_effect = RuntimeError("private subprocess data")
        self.assert_error(self.verify(), 503, "verifier_unavailable")
        self.verifier.side_effect = fixture_result
        self.assertEqual(self.verify()[0], 200)

    def test_exact_private_origin_does_not_fall_back_to_browser_supplied_hosts(self):
        origin = "https://preview.example.invalid"
        with patch.object(self.server, "origin", origin), patch.object(
            self.server, "authority", preview.origin_authority(origin)
        ):
            self.assert_error(self.verify(), 403, "rejected_host")
            self.assert_error(
                self.verify(Host="preview.example.invalid", **{"X-Forwarded-Host": AUTHORITY}),
                403,
                "rejected_origin",
            )
            self.assertEqual(self.verify(Host="preview.example.invalid", Origin=origin)[0], 200)
        self.verifier.assert_called_once_with("baseline")


class ListenerValidationTests(unittest.TestCase):
    def test_non_loopback_requires_both_explicit_platform_confirmation_and_https(self):
        self.assertEqual(preview.listener_authority("127.0.0.1", ORIGIN), AUTHORITY)
        origin = "https://preview.example.invalid"
        self.assertEqual(
            preview.listener_authority("0.0.0.0", origin, True), "preview.example.invalid",
        )
        with patch.object(preview.ThreadingHTTPServer, "__init__") as initialize:
            for invalid_origin, confirmed in (
                (origin, False), ("http://preview.example.invalid", True),
                (f"{origin}/", True), (f"{origin}:443", True), ("https://127.1", True),
            ):
                with self.subTest(origin=invalid_origin, confirmed=confirmed):
                    with self.assertRaises(ValueError):
                        preview.PreviewServer(
                            ("0.0.0.0", 3000), invalid_origin, REVISION,
                            authenticated_platform_forwarding=confirmed,
                        )
            initialize.assert_not_called()

    def test_non_loopback_restart_without_origin_never_touches_the_running_preview(self):
        arguments = SimpleNamespace(
            action="restart", port=3000, bind="0.0.0.0", origin=None,
            authenticated_platform_forwarding=True,
        )
        with patch.object(preview, "preview_state") as state:
            with self.assertRaisesRegex(ValueError, "explicit HTTPS origin"):
                preview.manage(arguments)
            state.assert_not_called()


if __name__ == "__main__":
    unittest.main()
