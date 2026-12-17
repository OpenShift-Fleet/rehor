#!/bin/bash
# PatternFly MCP env preset — hcc-pf-mcp server for PatternFly component guidance
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

# Not yet hermetic-compatible — fail loudly instead of hanging on a network
# call that cannot succeed (see docs/hermetic-builds.md, exceptions).
if is_hermetic; then
    echo "ERROR: the patternfly-mcp preset is not yet hermetic-compatible" >&2
    exit 1
fi

# Requires node preset (npm must be available)
if ! command -v npm &>/dev/null; then
    echo "ERROR: patternfly-mcp preset requires node preset (npm not found)" >&2
    exit 1
fi

npm install -g @redhat-cloud-services/hcc-pf-mcp
