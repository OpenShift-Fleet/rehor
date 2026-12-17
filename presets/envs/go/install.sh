#!/bin/bash
# Go env preset — goenv (go-nv) + default Go versions + golangci-lint
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

export GOENV_ROOT="${GOENV_ROOT:-/usr/local/goenv}"
ARCH=$(uname -m | sed 's/x86_64/amd64/' | sed 's/aarch64/arm64/')
GOVERSIONS="${GOVERSIONS:-1.26.10 1.27.3}"
DEFAULT=$(echo $GOVERSIONS | awk '{print $1}')

if is_hermetic; then
    # No network: goenv and the Go toolchain tarballs come from the prefetched
    # artifacts (artifacts.lock.yaml) and are unpacked straight into goenv's
    # version layout — goenv then manages them like any installed version.
    mkdir -p "$GOENV_ROOT"
    tar -xzf "$(hermetic_artifact goenv-951fa39.tar.gz)" -C "$GOENV_ROOT" --strip-components=1
    for v in $GOVERSIONS; do
        mkdir -p "$GOENV_ROOT/versions/$v"
        tar -xzf "$(hermetic_artifact "go${v}.linux-${ARCH}.tar.gz")" \
            -C "$GOENV_ROOT/versions/$v" --strip-components=1
    done
else
    # Install goenv
    if [ ! -d "$GOENV_ROOT" ]; then
        git clone --depth 1 https://github.com/go-nv/goenv.git "$GOENV_ROOT"
    fi
fi

# goenv is on disk either way (cloned or extracted) — put it on PATH before
# any goenv command runs.
export PATH="$GOENV_ROOT/bin:$PATH"
eval "$(goenv init -)"

if ! is_hermetic; then
    # Pre-install default Go versions
    for v in $GOVERSIONS; do
        if goenv versions --bare 2>/dev/null | grep -q "^${v}$"; then
            echo "Go ${v} already installed, skipping"
            continue
        fi
        echo "Installing Go ${v}..."
        goenv install "${v}"
    done
fi

# Set default (global) version
goenv global "${DEFAULT}"

# Add goenv init to profile so interactive shells get goenv
cat > /etc/profile.d/goenv.sh << 'PROFILE'
export GOENV_ROOT="/usr/local/goenv"
export GOENV_PATH_ORDER=front
export PATH="$GOENV_ROOT/bin:$PATH"
# || true: goenv rehash inside init output can exit non-zero (e.g. in containers).
# This is benign — PATH, shims, and the goenv function are set up before rehash runs.
eval "$(goenv init -)" || true
PROFILE

# Symlink go to /usr/local/bin for non-interactive shells
GO_BIN="$(goenv prefix)/bin/go"
if [ -f "$GO_BIN" ]; then
    ln -sf "$GO_BIN" /usr/local/bin/go
    ln -sf "$(goenv prefix)/bin/gofmt" /usr/local/bin/gofmt
fi

# golangci-lint v2.13.2 (pinned in artifacts.lock.yaml for hermetic builds)
if ! command -v golangci-lint &>/dev/null; then
    if is_hermetic; then
        tar -xz -C /usr/local/bin --strip-components=1 --wildcards '*/golangci-lint' \
            -f "$(hermetic_artifact "golangci-lint-2.13.2-linux-${ARCH}.tar.gz")"
    else
        curl -fsSL "https://github.com/golangci/golangci-lint/releases/download/v2.13.2/golangci-lint-2.13.2-linux-${ARCH}.tar.gz" \
            | tar -xz -C /usr/local/bin --strip-components=1 --wildcards '*/golangci-lint'
    fi
fi
