#!/bin/bash
# Go env preset — goenv (go-nv) + default Go versions + golangci-lint
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/../../lib/hermetic.sh"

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

# golangci-lint — built from the pinned module graph in
# presets/envs/go/golangci-lint (go.mod), not the upstream release archive:
# hermetic builds resolve canonical Go-registry modules from the gomod
# prefetch, so the SBOM keeps truthful package sources (Conforma rejects
# generic download_url sources). The version is pinned only in go.mod.
if ! command -v golangci-lint &>/dev/null; then
    if is_hermetic; then
        # Modules come from the cachi2 gomod prefetch; the instance must
        # declare {"type":"gomod","path":"dev-bot/presets/envs/go/golangci-lint"}
        # in its prefetch-input or the build fails here with module-not-found.
        . /cachi2/cachi2.env
        # Never fetch a newer toolchain over the network
        export GOTOOLCHAIN=local
    fi
    GOLANGCI_MOD_DIR="$SCRIPT_DIR/golangci-lint"
    GOLANGCI_VERSION="$(cd "$GOLANGCI_MOD_DIR" \
        && go list -m -f '{{.Version}}' github.com/golangci/golangci-lint/v2 | sed 's/^v//')"
    cd "$GOLANGCI_MOD_DIR"
    CGO_ENABLED=0 go build -o /usr/local/bin/golangci-lint \
        -ldflags "-X main.version=${GOLANGCI_VERSION} -X main.date=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        github.com/golangci/golangci-lint/v2/cmd/golangci-lint
fi
