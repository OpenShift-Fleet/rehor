#!/bin/bash
# Browser env preset — Chromium + Playwright + chrome-devtools MCP
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

# Pins pair with artifacts.lock.yaml: the playwright version selects a
# browsers.json, which fixes the chromium/headless-shell revisions, the
# Chrome-for-Testing build and the ffmpeg revision. scripts/update-artifacts.py
# moves all of them together; tests/test_image_security.py verifies the sync.
PLAYWRIGHT_VERSION=1.65.2
CHROMIUM_REVISION=1255
FFMPEG_REVISION=1013
CFT_VERSION=159.0.8154.6  # Chromium build id baked into the lock URLs

if ! command -v npx &>/dev/null; then
    echo "ERROR: browser preset requires node preset (npx not found)" >&2
    exit 1
fi

# Chromium runtime libraries (unzip extracts the prefetched browser zips).
# Hermetic builds resolve these from rpms.lock.yaml like every other dnf.
dnf --disableplugin=subscription-manager --disablerepo='*' --enablerepo='ubi-*' install -y --nodocs \
    alsa-lib atk at-spi2-atk at-spi2-core cairo cups-libs dbus-libs \
    libdrm mesa-libgbm glib2 nspr nss pango \
    libX11 libxcb libXcomposite libXdamage libXext libXfixes \
    libxkbcommon libXrandr \
    unzip \
    && dnf clean all

# Headless Chromium via Playwright
export PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
if is_hermetic; then
    # file:// mirrors do not work (playwright downloads out-of-process), so
    # the zips unzip straight into playwright's registry layout instead:
    # <browser>-<revision>/<zip top dir>/<executable>, plus an empty
    # INSTALLATION_COMPLETE marker per directory — exactly what
    # `playwright install` would have produced.
    case "$(uname -m)" in
        x86_64)  ARCH=linux64 ;;
        aarch64) ARCH=linux-arm64 ;;
        *) echo "ERROR: unsupported arch $(uname -m) for browser preset" >&2; exit 1 ;;
    esac
    mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"
    install_pair() {
        # $1 = registry dir (chromium-<rev> etc.), $2 = prefetched zip
        local dir="$1" zip="$2"
        mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/$dir"
        unzip -q "$(hermetic_artifact "$zip")" -d "$PLAYWRIGHT_BROWSERS_PATH/$dir"
        touch "$PLAYWRIGHT_BROWSERS_PATH/$dir/INSTALLATION_COMPLETE"
    }
    install_pair "chromium-${CHROMIUM_REVISION}" "chromium-${ARCH}-${CHROMIUM_REVISION}.zip"
    install_pair "chromium_headless_shell-${CHROMIUM_REVISION}" "headless-shell-${ARCH}-${CHROMIUM_REVISION}.zip"
    install_pair "ffmpeg-${FFMPEG_REVISION}" "ffmpeg-linux-${FFMPEG_REVISION}.zip"
else
    npx -y "playwright@${PLAYWRIGHT_VERSION}" install chromium
fi

# chrome-devtools MCP server — pinned in the dev-bot/browser-mcp npm root
# (prefetched via the npm entry; installed into /opt/browser-mcp by the image
# build for both hermetic and non-hermetic paths).
ln -sf /opt/browser-mcp/node_modules/.bin/chrome-devtools-mcp /usr/local/bin/chrome-devtools-mcp

# Helper script: align playwright browsers with a repo's pinned version.
# Repos may pin a different playwright version than what was used at build time.
# Usage: align-playwright-browsers <repo-dir>
# Symlinks the installed browser dirs to the version the repo's playwright expects.
cat > /usr/local/bin/align-playwright-browsers << 'SCRIPT'
#!/bin/bash
set -e
REPO_DIR="${1:-.}"
PW_BROWSERS="${PLAYWRIGHT_BROWSERS_PATH:-/opt/pw-browsers}"
USER_CACHE="${HOME}/.cache/ms-playwright"

WANTED=$(cd "$REPO_DIR" && npx playwright install --dry-run 2>&1 | grep -oP 'chromium-\K\d+' | head -1)
INSTALLED=$(ls -d "$PW_BROWSERS"/chromium-* 2>/dev/null | grep -oP 'chromium-\K\d+' | head -1)

if [ -z "$WANTED" ] || [ -z "$INSTALLED" ]; then
    echo "[align-pw] Could not determine versions (wanted=$WANTED installed=$INSTALLED)" >&2
    exit 1
fi

if [ "$WANTED" = "$INSTALLED" ]; then
    echo "[align-pw] Versions match (chromium-$INSTALLED), no alignment needed"
    exit 0
fi

echo "[align-pw] Aligning: repo wants chromium-$WANTED, image has chromium-$INSTALLED"
mkdir -p "$USER_CACHE"
for dir in "$PW_BROWSERS"/*/; do
    base=$(basename "$dir")
    target_name=$(echo "$base" | sed "s/-${INSTALLED}/-${WANTED}/")
    if [ "$base" != "$target_name" ]; then
        ln -sfn "$dir" "$USER_CACHE/$target_name"
        echo "[align-pw] Linked $target_name -> $dir"
    else
        ln -sfn "$dir" "$USER_CACHE/$base"
    fi
done
SCRIPT
chmod +x /usr/local/bin/align-playwright-browsers

# Persist env vars for runtime (Playwright path needed to find Chromium)
NODE_BIN_DIR="$(dirname "$(which node)")"
cat > /etc/profile.d/browser-env.sh << PROFILE
export PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
export PATH="${NODE_BIN_DIR}:\$PATH"
PROFILE
