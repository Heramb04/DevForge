# DevForge
An agentic engineering mentor that helps developers understand, improve, verify and showcase their software engineering capabilities. OpenAIxGFG

## Issue a source-backed challenge

From the root of a full Git checkout, use Python 3.10 or later and Git:

```sh
python3 -I devforge.py issue category-totals-v1
```

The command asks why the second `tools` entry overwrites the first. It prints
the example, observed and expected totals, and three verified excerpts in
manifest order. Every citation includes the repository label, full fixture
commit ID, source path, inclusive line range, and SHA-256 digest.

The challenge manifest is `challenges/category-totals-v1.json`. It pins the
fixture commit and allowlisted path. The repository label identifies the
release and works with any checkout URL. The CLI reads the source as data
from local Git objects. The fixture in the working tree can be edited or
deleted without changing the result. Git object replacements and lazy
fetching are disabled. If any citation fails verification, the command
exits nonzero with a diagnostic on stderr and leaves stdout empty.

### Verify the evidence

```sh
python3 -B -m unittest discover -s tests -v
```

The command and suite run offline in a full checkout. To reconstruct the
evidence, read the fixture commit ID from the manifest. Use
`git --no-replace-objects cat-file -t <commit>` to confirm it is a commit, then use
`git --no-replace-objects ls-tree <commit> -- fixtures/category_totals.py` to confirm
the regular blob entry and get its object ID. Read the bytes with
`git --no-replace-objects cat-file blob <object-id>` and hash each manifest range.

Lines are one-based and inclusive. Each LF byte (`0A`) ends a line and belongs
to that line. CRLF retains both bytes. A nonempty unterminated final line
counts once, a trailing LF adds no extra line, and an empty blob has zero
lines. SHA-256 covers the exact selected bytes, including original line
terminators. The CLI verifies the digest before validating the excerpt as
UTF-8 and displaying its bytes.

Changes to the exercise or citation contract require a new challenge version.

## Open the workbench

Use a clean, full Git checkout with Git and Python 3.10 or later on Linux or
macOS. From the repository root:

```sh
./scripts/preview start
```

Open `http://127.0.0.1:3000/` on the machine running the server. Select the
lines containing the assignment, choose a trusted fixture, and run it. The
workbench shows expected and actual totals for the published example and the
outcome of the held-back case. Fixture verification is unavailable in a
checkout that lacks the verifier.

To refresh the running app after checking out a new revision:

```sh
./scripts/preview restart
```

Restart uses a private control socket scoped to this checkout and port. It
lets active requests finish, leaves unrelated listeners alone, and checks
that the new challenge response reports the checkout's full Git revision.
Both commands listen only on loopback by default.

Verification requires the revision loaded by the tab. Reload an open tab
after a revision change to run fixtures again.

### Comprehension practice

Open the practice section to predict the totals for the same cited source in
a different example. Predictions and the rule choice are checked separately
in the browser. You can check the exercise before running a fixture.

Answers leave browser memory only when you choose **Save practice** or
**Replace saved practice**. One origin-scoped browser record stores the
versioned exercise and rubric IDs and hashes, app and source revisions,
normalized answers and both judgments. It has no automatic expiration.
**Delete saved practice** removes that record, even when the exercise is
unavailable. If the browser record changes in another tab, reload the page
before replacing or deleting it. Shared Cloud Chrome uses the remote browser
profile.

Run the offline browser-state unit tests with `node --test tests/test_practice_ui.cjs`
(Node.js 18+).

### Owner access from Codex Cloud

On a serving environment with SSH access, use an authenticated private
forward from local port 3000 to the serving machine's `127.0.0.1:3000`.
Open `http://127.0.0.1:3000/` on the forwarding machine. Cloud Chrome on
the serving machine can also use the loopback address directly.

For an authenticated HTTP preview, the owner can open **Edit Environment →
HTTP Previews**, add port **3000**, and choose **Apply to this chat**. Before
using a non-loopback bind, confirm that the provider isolates the listener
from direct access and restricts access through the preview forwarder to the
authenticated owner. Keep the loopback setup if either condition is unverified.
Set `APP_PREVIEW_ORIGIN` to the exact platform-issued HTTPS origin without a
trailing slash. The flag below confirms the provider precondition, and the
shell guard requires the origin before invoking restart.

```sh
./scripts/preview restart --bind 0.0.0.0 --authenticated-platform-forwarding \
  --origin "${APP_PREVIEW_ORIGIN:?Set the platform-issued HTTPS origin}"
```

The authenticated forwarder must preserve that authority in `Host` and the
browser's origin on POST. Verify the issued URL loads the challenge and
can run the baseline. The Cloud machine must be running for either
connection to work.
