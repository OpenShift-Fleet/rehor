#!/bin/bash
# Container-scan env preset — grype + buildah
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

# Grype (vulnerability scanner) v0.122.1 — pinned in artifacts.lock.yaml for
# hermetic builds
ARCH=$(uname -m | sed 's/x86_64/amd64/' | sed 's/aarch64/arm64/')
if is_hermetic; then
    tar -xz -C /usr/local/bin grype \
        -f "$(hermetic_artifact "grype_0.122.1_linux_${ARCH}.tar.gz")"
else
    curl -fsSL "https://github.com/anchore/grype/releases/download/v0.122.1/grype_0.122.1_linux_${ARCH}.tar.gz" \
        | tar -xz -C /usr/local/bin grype
fi

# Buildah (rootless container builder) — shared installer handles the UBI9
# appstream epoch-skew workaround (see presets/install-buildah.sh). Hermetic
# builds resolve these RPMs from rpms.lock.yaml via the local hermeto repos.
bash "$(dirname "${BASH_SOURCE[0]}")/../../install-buildah.sh"

# BUILDAH_ISOLATION for all shells
cat > /etc/profile.d/buildah.sh << 'PROFILE'
export BUILDAH_ISOLATION=chroot
PROFILE
