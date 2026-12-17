#!/usr/bin/env python3
"""Reconcile a generated build-requirements lockfile.

pybuild-deps resolves each build requirement group independently, so a
package required with different version ranges by different build systems
(e.g. flit-core >=3.11,<5 by pip and >=3.11,<4 by mypy-extensions) can be
emitted more than once with different pins. A pip requirements file may pin
a package only once, so this script keeps a single block per package.

When a package is emitted multiple times, the lowest version is kept: the
conflicting ranges must overlap (all of them are requirements of the same
offline build), and the lowest resolved version satisfies every range in
the observed nesting pattern. If that ever stops holding, pip fails loudly
at prefetch or install time with an unsatisfiable requirement.

Run against presets/envs/python/requirements-build.txt after regeneration:

    python3 scripts/reconcile-build-requirements.py \
        presets/envs/python/requirements-build.txt
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

PIN_RE = re.compile(r"^([A-Za-z0-9_.-]+)==([^\s\\]+) \\$")


def canonical(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} REQUIREMENTS_FILE", file=sys.stderr)
        return 64

    path = Path(sys.argv[1])
    lines = path.read_text().splitlines()
    headers: list[str] = []
    blocks: dict[str, list[str]] = {}
    order: list[str] = []
    versions: dict[str, str] = {}

    index = 0
    while index < len(lines):
        line = lines[index]
        if line.startswith("#") or not line.strip():
            headers.append(line)
            index += 1
            continue
        match = PIN_RE.match(line)
        if not match:
            print(f"ERROR: unexpected line in {path}: {line!r}", file=sys.stderr)
            return 1
        name, version = match.groups()
        key = canonical(name)
        block = [line]
        index += 1
        while index < len(lines) and lines[index].lstrip().startswith("--hash="):
            block.append(lines[index])
            index += 1
        if key not in blocks:
            blocks[key] = block
            order.append(key)
            versions[key] = version
        else:
            # PEP 440 comparison via packaging is not vendored here; build
            # requirements use plain release segments, so a tuple compare on
            # numeric components is sufficient and dependency-free.
            def version_key(value: str) -> tuple[int | str, ...]:
                return tuple(int(part) if part.isdigit() else part for part in re.split(r"[.!]", value))

            if version_key(version) < version_key(versions[key]):
                blocks[key] = block
                versions[key] = version
                print(f"reconcile: kept {name}=={version} (dropping a higher duplicate)")

    output = [*headers]
    for key in order:
        output.extend(blocks[key])
    output.append("")
    path.write_text("\n".join(output))

    print(f"reconcile: {len(order)} unique packages pinned in {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
