"""Optional deployment metadata for dashboard instance navigation."""

import json
import logging
import os
import re
from functools import lru_cache
from typing import NotRequired, TypedDict

logger = logging.getLogger(__name__)


class InstanceNavigation(TypedDict):
    handle: str
    jira_label: NotRequired[str]


def get_instance_navigation() -> dict[str, InstanceNavigation]:
    return load_instance_navigation(os.getenv("INSTANCE_NAVIGATION", ""))


@lru_cache(maxsize=1)
def load_instance_navigation(raw: str) -> dict[str, InstanceNavigation]:
    if not raw:
        return {}

    try:
        entries = json.loads(raw)
        if not isinstance(entries, list):
            raise ValueError

        result: dict[str, InstanceNavigation] = {}
        handles: set[str] = set()
        for entry in entries:
            if not isinstance(entry, dict) or entry.keys() - {"instance_id", "handle", "jira_label"}:
                raise ValueError
            instance_id = entry.get("instance_id")
            handle = entry.get("handle")
            if not isinstance(instance_id, str) or not instance_id.strip() or instance_id in result:
                raise ValueError
            if (
                not isinstance(handle, str)
                or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", handle)
                or handle in handles
            ):
                raise ValueError

            metadata: InstanceNavigation = {"handle": handle}
            if "jira_label" in entry:
                label = entry["jira_label"]
                if not isinstance(label, str) or not label.strip():
                    raise ValueError
                metadata["jira_label"] = label
            result[instance_id] = metadata
            handles.add(handle)
    except ValueError:
        logger.error("Invalid INSTANCE_NAVIGATION configuration; handle and Jira label lookup disabled")
        return {}

    return result
