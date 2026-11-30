#!/bin/bash
# Dev-proxy env preset — custom Caddy for local UI verification against stage
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

# Not yet hermetic-compatible — fail loudly instead of hanging on a network
# call that cannot succeed (see docs/hermetic-builds.md, exceptions).
if is_hermetic; then
    echo "ERROR: the dev-proxy preset is not yet hermetic-compatible" >&2
    exit 1
fi

if ! command -v go &>/dev/null; then
    echo "ERROR: dev-proxy preset requires go preset (go not found)" >&2
    exit 1
fi

# Build Caddy from source
if [ -d /home/botuser/app/dev-proxy ]; then
    cd /home/botuser/app/dev-proxy
    go build -o /usr/local/bin/caddy .
    mkdir -p /etc/caddy
    cp Caddyfile /etc/caddy/Caddyfile
    cp start-proxy.sh /usr/local/bin/start-dev-proxy.sh
    chmod +x /usr/local/bin/start-dev-proxy.sh
    echo "[dev-proxy] Caddy built and installed"
else
    echo "WARNING: dev-proxy source not found at /home/botuser/app/dev-proxy" >&2
fi
