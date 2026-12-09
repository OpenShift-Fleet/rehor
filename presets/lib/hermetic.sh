#!/bin/bash
# Shared helpers for hermetic (network-isolated) Konflux builds.
#
# When the prefetch-dependencies task runs, /cachi2/cachi2.env exists and
# /cachi2/output/deps/generic holds the artifacts declared in the
# artifacts.lock.yaml at the repository root (dev-bot/ from an instance
# repository's point of view). Source this file from preset install scripts:
#
#   . "$(dirname "${BASH_SOURCE[0]}")/../lib/hermetic.sh"
#
# then use:
#   is_hermetic          — true when the build has no network access
#   hermetic_artifact F  — prints the path of prefetched artifact F (fails
#                          loudly if it was not prefetched)

hermetic_root="/cachi2/output/deps/generic"

is_hermetic() {
    [ -f /cachi2/cachi2.env ]
}

hermetic_artifact() {
    local path="${hermetic_root}/$1"
    if [ ! -f "$path" ]; then
        echo "ERROR: hermetic build is missing prefetched artifact '$1'." >&2
        echo "       Add it to artifacts.lock.yaml (and update the matching" >&2
        echo "       version pin in this script) or keep the version in sync." >&2
        return 1
    fi
    echo "$path"
}
