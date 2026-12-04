"""Compose the live and static workbench from the same trusted HTML files."""

from pathlib import Path
import sys


WEB_ROOT = Path(__file__).resolve().parent / "web"
PATCH_SLOT = b"<!-- PATCH_REVIEW -->"


def compose_workbench(shell, patch_panel):
    """Return the exact UTF-8 document served for the workbench."""
    if shell.count(PATCH_SLOT) != 1:
        raise ValueError("app shell must contain exactly one PATCH_REVIEW slot")
    if PATCH_SLOT in patch_panel or not patch_panel.strip():
        raise ValueError("invalid patch review fragment")
    shell.decode("utf-8")
    patch_panel.decode("utf-8")
    return shell.replace(PATCH_SLOT, patch_panel)


def load_workbench_page(web_root=WEB_ROOT):
    return compose_workbench(
        (web_root / "app-shell.html").read_bytes(),
        (web_root / "patch-panel.html").read_bytes(),
    )


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(load_workbench_page())
    except (OSError, ValueError) as error:
        print(f"workbench: {error}", file=sys.stderr)
        raise SystemExit(1) from None
