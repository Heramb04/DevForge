"""Serve the pinned DevForge challenge over a local or authenticated preview."""

import argparse
from contextlib import contextmanager
import errno
import fcntl
import hashlib
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

import devforge

try:
    from fixture_verifier import verify_fixture
except ModuleNotFoundError as error:
    if error.name != "fixture_verifier":
        raise
    verify_fixture = None


FIXTURE_IDS = ("baseline", "incomplete", "reference")
CHALLENGE_ROUTE = "/api/v1/challenge"
COMPREHENSION_ROUTE = "/api/v1/comprehension"
VERIFY_ROUTE = "/api/v1/verify"
REVISION_HEADER = "X-DevForge-App-Revision"
COMPREHENSION_ITEM = devforge.ROOT / "comprehension" / "category-order-transfer-v1.json"
ITEM_SHA256 = "121636eacbc8ef8ddb4d28f6efd8fe6487aafe0d14e60c03e4b29cb42d9255d4"
RUBRIC_SHA256 = "f5bb61576ed2735620e3c5b9fadd8d23861f14d4f8a8ee17b3ecf91ffdb602c8"
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/workspace.css": ("workspace.css", "text/css; charset=utf-8"),
    "/workspace.js": ("workspace.js", "text/javascript; charset=utf-8"),
}
ROUTES = {
    **dict.fromkeys(ASSETS, "GET"), CHALLENGE_ROUTE: "GET",
    COMPREHENSION_ROUTE: "GET", VERIFY_ROUTE: "POST",
}
HEADER_LIMIT = 16 * 1024
BODY_LIMIT = 256
READ_SECONDS = 2
MAX_CONNECTIONS = 16
START_SECONDS = 12
STOP_SECONDS = 12
PLATFORM_FORWARDING_FLAG = "--authenticated-platform-forwarding"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")


def challenge_bytes(revision):
    try:
        manifest = devforge.read_manifest()
        excerpts = devforge.verified_excerpts(manifest)
    except devforge.ChallengeError:
        return None
    citations = [
        {**citation, "excerpt": excerpt.decode("utf-8")}
        for citation, excerpt in zip(manifest["citations"], excerpts)
    ]
    return json_bytes({
        **manifest, "citations": citations, "fixture_ids": FIXTURE_IDS, "app_revision": revision,
    })


def comprehension_bytes(challenge):
    if challenge is None:
        return None
    try:
        with COMPREHENSION_ITEM.open("rb") as item_file:
            raw = item_file.read(8193)
        if len(raw) > 8192 or hashlib.sha256(raw).hexdigest() != ITEM_SHA256:
            return None
        item = json.loads(raw.decode("utf-8"), object_pairs_hook=devforge.unique_fields)
        rubric = json.dumps(
            item["rubric"], sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False,
        ).encode("utf-8")
    except (OSError, ValueError, KeyError, TypeError, RecursionError, devforge.ChallengeError):
        return None

    verified = json.loads(challenge)
    source_revision = verified.get("commit")
    if (
        hashlib.sha256(rubric).hexdigest() != RUBRIC_SHA256
        or type(item.get("schema_version")) is not int
        or item.get("schema_version") != 1
        or item.get("challenge_id") != verified["challenge_id"]
        or not isinstance(source_revision, str)
        or not re.fullmatch(r"[0-9a-f]{40}", source_revision)
    ):
        return None
    cited_sources = [
        {**{key: value for key, value in citation.items() if key != "excerpt"}, "commit": source_revision}
        for citation in verified["citations"]
    ]
    if item.get("source") not in cited_sources:
        return None
    return json_bytes({
        **item, "app_revision": verified["app_revision"],
        "item_sha256": ITEM_SHA256, "rubric_sha256": RUBRIC_SHA256,
    })


def origin_authority(origin):
    parsed = urlsplit(origin)
    host = parsed.hostname
    if (
        parsed.scheme not in {"http", "https"} or not host
        or not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host)
    ):
        raise ValueError("expected an HTTP(S) browser origin")
    if re.fullmatch(r"(?:[0-9]+|0x[0-9a-f]*)", host.rsplit(".", maxsplit=1)[-1]):
        # Browsers normalize alternate numeric spellings to dotted IPv4.
        host = str(IPv4Address(host))
    port = parsed.port
    default_port = 80 if parsed.scheme == "http" else 443
    authority = host if port in (None, default_port) else f"{host}:{port}"
    if port == 0 or origin != f"{parsed.scheme}://{authority}":
        raise ValueError("use the exact browser origin, without a trailing slash")
    return authority


def listener_authority(bind, origin, authenticated_platform_forwarding=False):
    authority = origin_authority(origin)
    if bind not in {"127.0.0.1", "0.0.0.0"}:
        raise ValueError("unsupported preview bind address")
    if bind != "127.0.0.1" and not (
        origin.startswith("https://") and authenticated_platform_forwarding
    ):
        raise ValueError(
            f"non-loopback preview requires an explicit HTTPS origin and {PLATFORM_FORWARDING_FLAG}"
        )
    return authority


class RequestReader(io.RawIOBase):
    """Bound socket reads by elapsed time, including slow partial lines."""

    def __init__(self, connection):
        super().__init__()
        self.connection = connection
        self.begin(HEADER_LIMIT)

    def begin(self, limit):
        self.remaining = limit
        self.deadline = time.monotonic() + READ_SECONDS

    def readable(self):
        return True

    def readinto(self, buffer):
        if self.remaining <= 0:
            raise OSError("request read limit reached")
        seconds = self.deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("request read deadline reached")
        self.connection.settimeout(seconds)
        count = self.connection.recv_into(memoryview(buffer)[:self.remaining])
        self.remaining -= count
        return count


class PreviewServer(ThreadingHTTPServer):
    daemon_threads = False

    def __init__(self, address, origin, revision, *, authenticated_platform_forwarding=False):
        self.origin = origin
        self.authority = listener_authority(address[0], origin, authenticated_platform_forwarding)
        self.revision = revision
        self.challenge = challenge_bytes(revision)
        self.comprehension = comprehension_bytes(self.challenge)
        self.assets = {
            route: (content_type, (devforge.ROOT / "web" / name).read_bytes())
            for route, (name, content_type) in ASSETS.items()
        }
        self.verifier_slot = threading.Lock()
        self.connections = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(address, PreviewHandler)

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()


class PreviewHandler(BaseHTTPRequestHandler):
    def handle(self):
        try:
            super().handle()
        except OSError:
            # A dropped connection or request read beyond its bounds has no response.
            self.close_connection = True

    def setup(self):
        super().setup()
        self.rfile.close()
        self.reader = RequestReader(self.connection)
        self.rfile = io.BufferedReader(self.reader)

    def log_message(self, format, *args):
        # Avoid persisting raw request data in launch logs.
        pass

    def respond(self, status, content_type, body, allow=None):
        self.connection.settimeout(READ_SECONDS)
        self.send_response_only(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if allow:
            self.send_header("Allow", allow)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def respond_json(self, status, payload, allow=None):
        self.respond(status, "application/json; charset=utf-8", json_bytes(payload), allow)

    def reject(self, status, code, allow=None):
        self.respond_json(status, {"error": {"code": code}}, allow)

    def send_error(self, code, message=None, explain=None):
        self.reject(code, "invalid_input")

    def parse_request(self):
        if not super().parse_request():
            return False
        if self.headers.defects:
            self.reject(400, "invalid_input")
            return False
        if self.headers.get_all("Host") != [self.server.authority]:
            self.reject(403, "rejected_host")
            return False

        # Compare the original request target: HTTP's base handler normalizes leading slashes.
        fields = self.requestline.split()
        if len(fields) != 3:
            self.reject(400, "invalid_input")
            return False
        self.route = fields[1]
        method = ROUTES.get(self.route)
        if method is None:
            self.reject(404, "not_found")
            return False
        if self.command != method:
            self.reject(405, "method_not_allowed", allow=method)
            return False
        return True

    def do_GET(self):
        if self.route in self.server.assets:
            content_type, body = self.server.assets[self.route]
            self.respond(200, content_type, body)
        elif self.route == COMPREHENSION_ROUTE:
            if self.server.comprehension is None:
                self.reject(503, "comprehension_unavailable")
            else:
                self.respond(200, "application/json; charset=utf-8", self.server.comprehension)
        elif self.server.challenge is None:
            self.reject(503, "challenge_unavailable")
        else:
            self.respond(200, "application/json; charset=utf-8", self.server.challenge)

    def read_fixture_id(self):
        if self.headers.get_all("Origin") != [self.server.origin]:
            self.reject(403, "rejected_origin")
            return None

        media_types = [value.lower() for value in self.headers.get_all("Content-Type", ())]
        if media_types not in (["application/json"], ["application/json; charset=utf-8"]):
            self.reject(415, "unsupported_media_type")
            return None

        lengths = self.headers.get_all("Content-Length", ())
        if (
            len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0])
            or "Transfer-Encoding" in self.headers or "Content-Encoding" in self.headers
            or "Expect" in self.headers
        ):
            self.reject(400, "invalid_input")
            return None

        digits = lengths[0].lstrip("0") or "0"
        if len(digits) > len(str(BODY_LIMIT)) or int(digits) > BODY_LIMIT:
            self.reject(413, "body_too_large")
            return None
        length = int(digits)
        self.reader.begin(length)
        try:
            body = bytearray()
            while len(body) < length:
                chunk = self.rfile.read1(length - len(body))
                if not chunk:
                    raise ValueError
                body.extend(chunk)
            payload = json.loads(body.decode("utf-8"), object_pairs_hook=devforge.unique_fields)
            if not isinstance(payload, dict) or payload.keys() != {"fixture_id"}:
                raise ValueError
            fixture_id = payload["fixture_id"]
            if not isinstance(fixture_id, str) or fixture_id not in FIXTURE_IDS:
                raise ValueError
        except (OSError, ValueError, RecursionError, devforge.ChallengeError):
            self.reject(400, "invalid_input")
            return None
        return fixture_id

    def do_POST(self):
        fixture_id = self.read_fixture_id()
        if fixture_id is None:
            return
        revisions = self.headers.get_all(REVISION_HEADER, ())
        if not revisions:
            self.reject(428, "app_revision_required")
        elif len(revisions) != 1 or not re.fullmatch(r"[0-9a-f]{40}", revisions[0]):
            self.reject(400, "invalid_app_revision")
        elif revisions[0] != self.server.revision:
            self.reject(409, "stale_app_revision")
        elif self.server.challenge is None:
            self.reject(503, "challenge_unavailable")
        elif verify_fixture is None:
            self.reject(503, "verifier_unavailable")
        elif not self.server.verifier_slot.acquire(blocking=False):
            self.reject(429, "busy")
        else:
            try:
                result = json_bytes({**verify_fixture(fixture_id), "app_revision": self.server.revision})
            except Exception:
                self.reject(503, "verifier_unavailable")
                return
            finally:
                self.server.verifier_slot.release()
            self.respond(200, "application/json; charset=utf-8", result)


def clean_revision():
    revision = devforge.git_read(["rev-parse", "--verify", "HEAD^{commit}"], "cannot resolve HEAD")
    if not devforge.OBJECT_ID.fullmatch(revision.decode("ascii").strip()):
        raise ValueError("expected a full Git revision")
    shallow = devforge.git_read(["rev-parse", "--is-shallow-repository"], "cannot inspect Git history")
    if shallow != b"false\n":
        raise ValueError("preview requires a full Git checkout")
    status = devforge.git_read(
        ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
        "cannot inspect checkout status",
    )
    if status:
        raise ValueError("preview requires a clean Git checkout")
    return revision.decode("ascii").strip()


@contextmanager
def preview_state(port):
    root_hash = hashlib.sha256(os.fsencode(devforge.ROOT)).hexdigest()[:24]
    state = Path("/tmp") / f"devforge-{os.getuid()}-{root_hash}-{port}"
    state.mkdir(mode=0o700, exist_ok=True)
    owner = state.lstat()
    if not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid() or owner.st_mode & 0o077:
        raise ValueError("preview state must be a private directory owned by the current user")
    with (state / "lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield state


def control_request(endpoint, command, timeout=READ_SECONDS):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        try:
            client.connect(str(endpoint))
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ECONNREFUSED):
                return None
            raise
        client.sendall(command)
        client.shutdown(socket.SHUT_WR)
        with client.makefile("rb") as reply:
            return reply.readline(2048)


def preview_identity(port):
    return {"service": "devforge-preview-v1", "checkout": str(devforge.ROOT), "port": port}


def serve(port, bind, origin, revision, endpoint, *, authenticated_platform_forwarding=False):
    if clean_revision() != revision:
        raise ValueError("checkout revision changed before preview startup")
    with PreviewServer(
        (bind, port), origin, revision,
        authenticated_platform_forwarding=authenticated_platform_forwarding,
    ) as server:
        if clean_revision() != revision:
            raise ValueError("checkout revision changed during preview startup")
        info = json_bytes({
            **preview_identity(port), "revision": revision, "origin": origin, "bind": bind,
        }) + b"\n"

        # The private control socket belongs to this checkout and listening port.
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
            control.bind(str(endpoint))
            linked = True
            try:
                control.listen()
                worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1})
                worker.start()
                try:
                    while True:
                        connection, _ = control.accept()
                        with connection, connection.makefile("rb") as message:
                            connection.settimeout(READ_SECONDS)
                            try:
                                command = message.read(8)
                                if command == b"status":
                                    connection.sendall(info)
                                elif command == b"stop":
                                    server.shutdown()
                                    server.server_close()
                                    endpoint.unlink()
                                    linked = False
                                    connection.sendall(b"stopped\n")
                                    return
                            except OSError:
                                # A failed status client must not stop the preview.
                                if not worker.is_alive():
                                    return
                finally:
                    server.shutdown()
                    worker.join()
            finally:
                if linked:
                    endpoint.unlink(missing_ok=True)


def check_http(port, origin, revision):
    client = HTTPConnection("127.0.0.1", port, timeout=READ_SECONDS)
    try:
        client.request("GET", CHALLENGE_ROUTE, headers={"Host": origin_authority(origin)})
        response = client.getresponse()
        if response.status != 200:
            raise ValueError(f"preview challenge returned HTTP {response.status}")
        payload = json.loads(response.read(128 * 1024))
        if payload.get("app_revision") != revision or payload.get("challenge_id") != devforge.CHALLENGE_ID:
            raise ValueError("preview response does not match the checkout revision and challenge")
    finally:
        client.close()


def start(port, bind, origin, revision, state, endpoint, *, authenticated_platform_forwarding=False):
    if endpoint.exists() or endpoint.is_symlink():
        if not stat.S_ISSOCK(endpoint.lstat().st_mode):
            raise ValueError("unexpected file at the checkout preview control path")
        endpoint.unlink()
    child_args = [
        sys.executable, "-E", "-s", "-B", str(Path(__file__).resolve()), "_serve",
        str(port), bind, origin, revision, str(endpoint),
    ]
    if authenticated_platform_forwarding:
        child_args.append(PLATFORM_FORWARDING_FLAG)
    with (state / "startup.log").open("wb") as log:
        child = subprocess.Popen(
            child_args, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True, cwd=devforge.ROOT,
        )
        expected = {**preview_identity(port), "revision": revision, "origin": origin, "bind": bind}
        try:
            deadline = time.monotonic() + START_SECONDS
            while time.monotonic() < deadline:
                if child.poll() is not None:
                    startup = (state / "startup.log").read_text(errors="replace").strip()
                    raise ValueError(startup or "preview process exited before startup")
                status = control_request(endpoint, b"status")
                if status and json.loads(status) == expected:
                    check_http(port, origin, revision)
                    return
                time.sleep(0.05)
            raise ValueError("preview startup timed out")
        except BaseException:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=5)
            raise


def manage(args):
    host = "127.0.0.1" if args.port == 80 else f"127.0.0.1:{args.port}"
    origin = f"http://{host}" if args.origin is None else args.origin
    listener_authority(args.bind, origin, args.authenticated_platform_forwarding)
    revision = clean_revision()

    with preview_state(args.port) as state:
        endpoint = state / "control.sock"
        existing = control_request(endpoint, b"status")
        if existing is not None:
            info = json.loads(existing)
            identity = preview_identity(args.port)
            if not isinstance(info, dict) or any(info.get(key) != value for key, value in identity.items()):
                raise ValueError("the control endpoint does not identify this checkout preview")
            if args.action == "restart":
                if control_request(endpoint, b"stop", STOP_SECONDS) != b"stopped\n":
                    raise ValueError("could not confirm the checkout preview stopped")
            else:
                expected = {**identity, "revision": revision, "origin": origin, "bind": args.bind}
                if info != expected:
                    raise ValueError("checkout preview already runs with different settings; use restart")
                check_http(args.port, origin, revision)
                print(f"DevForge preview already running at {origin}/ ({revision})")
                return
        start(
            args.port, args.bind, origin, revision, state, endpoint,
            authenticated_platform_forwarding=args.authenticated_platform_forwarding,
        )
    print(f"DevForge preview ready at {origin}/ ({revision})")


def main():
    try:
        if len(sys.argv) in (7, 8) and sys.argv[1] == "_serve":
            _, _, port, bind, origin, revision, endpoint, *flags = sys.argv
            if flags not in ([], [PLATFORM_FORWARDING_FLAG]):
                raise ValueError("invalid preview service options")
            serve(
                int(port), bind, origin, revision, Path(endpoint),
                authenticated_platform_forwarding=bool(flags),
            )
            return 0

        parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
        parser.add_argument("action", choices=("start", "restart"))
        parser.add_argument("--port", type=int, default=3000)
        parser.add_argument("--bind", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1")
        parser.add_argument("--origin", help="exact approved browser origin")
        parser.add_argument(
            PLATFORM_FORWARDING_FLAG, action="store_true",
            help="confirm the platform isolates the listener behind owner-authenticated forwarding",
        )
        args = parser.parse_args()
        if not 1 <= args.port <= 65535:
            parser.error("port must be between 1 and 65535")
        manage(args)
    except (devforge.ChallengeError, ValueError, OSError, HTTPException, subprocess.SubprocessError) as error:
        print(f"preview: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
