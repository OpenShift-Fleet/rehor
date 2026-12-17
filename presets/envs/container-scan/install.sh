#!/bin/bash
# Container-scan env preset — grype + buildah
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/../../lib/hermetic.sh"

# Grype is built from the pinned module graph in presets/envs/container-scan/
# grype (go.mod), not an upstream release archive. The runner Dockerfile's
# trusted Go builder stage should build it from Hermeto-prefetched modules and
# copy it here; this keeps container-scan independently selectable without
# requiring the go preset in the runtime image. Direct preset invocation may
# build from source when Go is available.
GRYPE_BUILDER_BINARY="${GRYPE_BUILDER_BINARY:-/usr/local/share/rehor/grype}"
if [ -f "$GRYPE_BUILDER_BINARY" ]; then
    install -m 0755 "$GRYPE_BUILDER_BINARY" /usr/local/bin/grype
elif is_hermetic; then
    echo "ERROR: hermetic container-scan build requires trusted Go builder artifact at $GRYPE_BUILDER_BINARY" >&2
    exit 1
elif command -v go &>/dev/null; then
    # Standalone non-hermetic use can build the same pinned source module.
    GRYPE_MOD_DIR="$SCRIPT_DIR/grype"
    cd "$GRYPE_MOD_DIR"
    GRYPE_VERSION="$(go list -m -f '{{.Version}}' github.com/anchore/grype | sed 's/^v//')"
    CGO_ENABLED=0 go build -o /usr/local/bin/grype \
        -tags "containers_image_openpgp,exclude_graphdriver_btrfs" \
        -ldflags "-X main.version=${GRYPE_VERSION} -X main.gitDescription=v${GRYPE_VERSION} -X main.buildDate=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        github.com/anchore/grype/cmd/grype
else
    # Preserve direct/non-hermetic preset use without Go. Hashes are the
    # previously verified artifacts.lock.yaml pins; hermetic builds never
    # use this upstream archive path.
    GRYPE_VERSION="$(awk '$1 == "require" && $2 == "github.com/anchore/grype" { sub(/^v/, "", $3); print $3 }' \
        "$SCRIPT_DIR/grype/go.mod")"
    ARCH="$(uname -m)"
    case "$ARCH" in
        x86_64)
            ARCH=amd64
            GRYPE_SHA256=f1ba7e2917ee1395618de20a98da0aa7c0fb1788927797651047c50502a37538
            ;;
        aarch64)
            ARCH=arm64
            GRYPE_SHA256=819e5be3d9516432fedb7b6b56df7306c3a16607606dfc05826eefbb00e471da
            ;;
        *)
            echo "ERROR: unsupported architecture for grype: $ARCH" >&2
            exit 1
            ;;
    esac
    GRYPE_ARCHIVE="$(mktemp)"
    trap 'rm -f "$GRYPE_ARCHIVE"' EXIT
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 \
        -o "$GRYPE_ARCHIVE" \
        "https://github.com/anchore/grype/releases/download/v${GRYPE_VERSION}/grype_${GRYPE_VERSION}_linux_${ARCH}.tar.gz"
    echo "${GRYPE_SHA256}  ${GRYPE_ARCHIVE}" | sha256sum --check --status \
        || { echo "ERROR: grype v${GRYPE_VERSION} archive checksum mismatch" >&2; exit 1; }
    tar -xzf "$GRYPE_ARCHIVE" -C /usr/local/bin grype
fi

# Buildah (rootless container builder) — shared installer handles the UBI9
# appstream epoch-skew workaround (see presets/install-buildah.sh). Hermetic
# builds resolve these RPMs from rpms.lock.yaml via the local hermeto repos.
bash "$SCRIPT_DIR/../../install-buildah.sh"

# BUILDAH_ISOLATION for all shells
cat > /etc/profile.d/buildah.sh << 'PROFILE'
export BUILDAH_ISOLATION=chroot
PROFILE
