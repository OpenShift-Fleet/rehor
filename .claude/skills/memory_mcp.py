"""Expose the client in bot/memory_mcp.py to skill scripts."""

import sys
from pathlib import Path

app_root = str(Path(__file__).resolve().parents[2])
if app_root not in sys.path:
    sys.path.insert(0, app_root)

from bot.memory_mcp import memory_call, memory_cleanup  # noqa: E402

__all__ = ["memory_call", "memory_cleanup"]
