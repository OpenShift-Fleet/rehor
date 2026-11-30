#!/bin/bash
# Node.js env preset — nvm + Node.js 24 LTS
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

export NVM_DIR="${NVM_DIR:-/usr/local/nvm}"
NODE_VERSION=24.21.0

if is_hermetic; then
    # No network: install nvm and the Node tarball from the prefetched
    # artifacts (artifacts.lock.yaml) directly into nvm's version layout.
    NODE_ARCH=$(uname -m | sed 's/x86_64/x64/' | sed 's/aarch64/arm64/')
    mkdir -p "$NVM_DIR"
    tar -xzf "$(hermetic_artifact nvm-0.40.3.tar.gz)" -C "$NVM_DIR" --strip-components=1
    mkdir -p "$NVM_DIR/versions/node/v${NODE_VERSION}"
    # .tar.gz: the image ships no xz (nvm's online path makes the same choice)
    tar -xzf "$(hermetic_artifact "node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.gz")" \
        -C "$NVM_DIR/versions/node/v${NODE_VERSION}" --strip-components=1
    . "$NVM_DIR/nvm.sh"
    nvm alias default "${NODE_VERSION}"
else
    # Install nvm
    mkdir -p "$NVM_DIR"
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash

    # Source nvm and install default Node version
    . "$NVM_DIR/nvm.sh"
    nvm install "${NODE_VERSION}"
    nvm alias default "${NODE_VERSION}"
    nvm use default
fi

# Make node/npm available system-wide (symlink for non-interactive shells)
NODE_PATH=$(nvm which default)
NODE_DIR=$(dirname "$NODE_PATH")
ln -sf "$NODE_DIR/node" /usr/local/bin/node
ln -sf "$NODE_DIR/npm" /usr/local/bin/npm
ln -sf "$NODE_DIR/npx" /usr/local/bin/npx

# Add nvm init to profile so interactive shells get nvm
cat > /etc/profile.d/nvm.sh << 'PROFILE'
export NVM_DIR="/usr/local/nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
PROFILE
