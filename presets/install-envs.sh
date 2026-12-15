#!/bin/bash
# Selective env preset installer — reads instance.yaml envs lists and installs
# only the presets each instance needs. Unions across all instance configs so the
# single image can serve multiple instance configs (e.g. implementer + groomer).
#
# Falls back to installing ALL presets if no instance.yaml is found (local dev).
#
# envs lists are parsed by presets/extract-envs.sh, which accepts every form
# generate_instance.py emits (yaml.safe_dump block lists at any indentation,
# inline flow lists) plus the legacy hand-written 2-space form. Malformed
# content fails the build instead of silently selecting nothing.
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ENVS=""
FOUND_CONFIG=false
for cfg in instance/*/agent/instance.yaml; do
    [ -f "$cfg" ] || continue
    FOUND_CONFIG=true
    if ! selected=$(bash "$SCRIPT_DIR/extract-envs.sh" "$cfg"); then
        echo "[install-envs] ERROR: cannot parse envs in $cfg — aborting preset install" >&2
        exit 1
    fi
    ENVS="$ENVS $selected"
done
ENVS=$(echo "$ENVS" | tr ' ' '\n' | sort -u | xargs)

if [ "$FOUND_CONFIG" = false ]; then
    echo "[install-envs] No instance.yaml found — installing all presets (local dev)"
    shopt -s nullglob
    for script in presets/envs/*/install.sh; do
        echo "[install-envs] Running $(basename "$(dirname "$script")")"
        bash "$script"
    done
    exit 0
fi

if [ -z "$ENVS" ]; then
    echo "[install-envs] instance.yaml found but no envs specified — skipping preset install"
    exit 0
fi

echo "[install-envs] Selected envs: $ENVS"

# Fail the build on env presets the image does not carry — a silently missing
# install ships a broken image that only fails at runtime. Underscore-prefixed
# names (e.g. the `_none` no-op sentinel) are intentional skips, not errors.
UNKNOWN=""
for env in $ENVS; do
    case "$env" in
        _*) continue ;;
    esac
    [ -f "presets/envs/$env/install.sh" ] || UNKNOWN="$UNKNOWN $env"
done
if [ -n "$UNKNOWN" ]; then
    echo "[install-envs] ERROR: unknown env preset(s):$UNKNOWN" >&2
    echo "[install-envs] ERROR: no install.sh under presets/envs/ for the names above — check the instance.yaml envs lists" >&2
    exit 1
fi

run_preset() {
    local env="$1"
    local script="presets/envs/$env/install.sh"
    if [ -f "$script" ]; then
        echo "[install-envs] Installing: $env"
        bash "$script"
    else
        echo "[install-envs] Skipping no-op sentinel env: $env"
    fi
}

# Runtimes first, then tools that depend on them
ORDER="node go python browser container-scan dev-proxy patternfly-mcp slack"

for env in $ORDER; do
    echo "$ENVS" | tr ' ' '\n' | grep -qx "$env" || continue
    run_preset "$env"
done

# Run any envs not in ORDER (future custom presets)
for env in $ENVS; do
    echo "$ORDER" | tr ' ' '\n' | grep -qx "$env" && continue
    run_preset "$env"
done
