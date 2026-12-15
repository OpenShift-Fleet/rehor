#!/usr/bin/env python3
"""Make pg_dump --data-only restores safe for the memory database.

pg_dump restores sequence state with SELECT pg_catalog.setval(...), which is
not transactional: if the surrounding transaction aborts, the data rolls back
but the sequences stay rewound, and the next insert collides with surviving
rows. This filter rewrites those calls and leaves every other line unchanged:

  reset:  ALTER SEQUENCE ... RESTART WITH <next>  — transactional DDL, correct
          because the wipe empties every table before the restore runs.
  import: setval(GREATEST(<current>, <dump value>), true) — the sequence only
          ever moves forward, so an aborted import can at worst leave a
          harmless gap. Sequences unused at dump time are left untouched.

Usage:
  memory-restore.py --mode reset  < dump.sql
  memory-restore.py --mode import < dump.sql
"""

import argparse
import re
import sys

SETVAL_RE = re.compile(r"^SELECT pg_catalog\.setval\('([^']+)', (\d+), (true|false)\);$")


def transform(line: str, mode: str) -> str:
    match = SETVAL_RE.match(line)
    if match is None:
        return line
    seq, value, called = match.group(1), int(match.group(2)), match.group(3)
    if mode == "reset":
        restart = value + 1 if called == "true" else value
        return f"ALTER SEQUENCE {seq} RESTART WITH {restart};\n"
    if called == "false":
        # The sequence was unused at dump time; the target may already be past it.
        return ""
    # Never rewind below what the target database already reached.
    return f"SELECT pg_catalog.setval('{seq}', GREATEST((SELECT last_value FROM {seq}), {value}), true);\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("reset", "import"), required=True)
    args = parser.parse_args()
    for line in sys.stdin:
        sys.stdout.write(transform(line, args.mode))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
