#!/bin/bash
# Dev-proxy env preset — custom Caddy for local UI verification against stage
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

if ! command -v go &>/dev/null; then
    echo "ERROR: dev-proxy preset requires go preset (go not found)" >&2
    exit 1
fi

if [ ! -d /home/botuser/app/dev-proxy ]; then
    echo "WARNING: dev-proxy source not found at /home/botuser/app/dev-proxy" >&2
    exit 0
fi

cd /home/botuser/app/dev-proxy

if is_hermetic; then
    # Modules come from the cachi2 gomod prefetch; the instance must declare
    # {"type":"gomod","path":"dev-bot/dev-proxy"} in its prefetch-input or the
    # build fails here with module-not-found.
    . /cachi2/cachi2.env
    # go.mod requires go 1.26.7; never fetch a newer toolchain over the network
    export GOTOOLCHAIN=local
fi

go build -o /usr/local/bin/caddy .
mkdir -p /etc/caddy
cp Caddyfile /etc/caddy/Caddyfile
cp start-proxy.sh /usr/local/bin/start-dev-proxy.sh
chmod +x /usr/local/bin/start-dev-proxy.sh
echo "[dev-proxy] Caddy built and installed"
