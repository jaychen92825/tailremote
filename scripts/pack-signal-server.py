#!/usr/bin/env python3
"""Puts the signaling server for Cloudflare into a folder of its own.

In the repository the Worker takes its hub and the remote page from folders
next to it. The app brings a copy that stands alone, so it can be deployed
from anywhere without the repository:

    worker.mjs  core.mjs  turn.mjs  wrangler.toml  LICENSE  page/

Usage: pack-signal-server.py <new folder>
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "signaling" / "cloudflare"


def rewrite(source: Path, target: Path, changes: list[tuple[str, str]]) -> None:
    text = source.read_text(encoding="utf-8")
    for old, new in changes:
        if text.count(old) != 1:
            raise SystemExit(f"{source}: expected exactly once: {old}")
        text = text.replace(old, new)
    target.write_text(text, encoding="utf-8")


def pack(target: Path) -> None:
    if target.exists():
        raise SystemExit(f"{target} is already there")
    target.mkdir(parents=True)
    rewrite(WORKER / "worker.mjs", target / "worker.mjs", [
        ("from '../core.mjs'", "from './core.mjs'"),
        ("from '../turn.mjs'", "from './turn.mjs'"),
    ])
    rewrite(WORKER / "wrangler.toml", target / "wrangler.toml", [
        ('directory = "../../web-remote"', 'directory = "./page"'),
        (" See README.md here.", ""),
    ])
    for name in ("core.mjs", "turn.mjs"):
        shutil.copyfile(ROOT / "signaling" / name, target / name)
    shutil.copyfile(ROOT / "LICENSE", target / "LICENSE")
    shutil.copytree(ROOT / "web-remote", target / "page", copy_function=shutil.copyfile,
                    ignore=shutil.ignore_patterns(".DS_Store"))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    pack(Path(sys.argv[1]))
