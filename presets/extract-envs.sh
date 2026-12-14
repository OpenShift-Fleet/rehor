#!/bin/bash
# Extract the top-level `envs` preset list from an instance.yaml profile.
#
# Usage: bash extract-envs.sh <path-to-instance.yaml>
#
# Prints one env preset name per line and exits 0. A profile without an
# `envs` key, with `envs: null`, or with `envs: []` prints nothing and
# exits 0 — callers decide what "no envs" means (the installer skips
# installs, the entrypoint falls back to all presets).
#
# Accepted representations (deterministic YAML subset):
#   - block lists at any indentation, including the column-zero items
#     yaml.safe_dump emits (`- node`) and the legacy hand-written
#     two-space form (`  - node`)
#   - inline flow lists: `envs: [node, go]`
#   - explicit empty/null: `envs: []`, `envs: null`, bare `envs:`
#
# Anything else inside the envs block is malformed: the script exits 3 with
# a file:line error. Malformed input must fail the build visibly — a
# silently empty selection installs nothing and ships a broken image.
#
# Names must match ^[a-z_][a-z0-9_-]*$ (the generate-instance schema pattern
# plus the `_none` no-op sentinel used by hand-maintained profiles).
#
# Runs in build containers with bash only; no Python/PyYAML dependency.

set -u

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
    echo "[extract-envs] ERROR: not a readable file: ${FILE:-<missing argument>}" >&2
    exit 3
fi

die() {
    echo "[extract-envs] ERROR: $FILE:$1: $2" >&2
    exit 3
}

valid_name() {
    [[ "$1" =~ ^[a-z_][a-z0-9_-]*$ ]]
}

trim() {
    local value="$1"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value"
}

# Strip a trailing comment, surrounding whitespace, and one layer of
# matching quotes from a list item or flow-list element.
clean_item() {
    local value="$1"
    value="${value%%[[:space:]]#*}"
    value="$(trim "$value")"
    case "$value" in
        \"*\") value="${value:1:${#value}-2}" ;;
        \'*\') value="${value:1:${#value}-2}" ;;
    esac
    printf '%s' "$value"
}

# Handle an inline value on the `envs:` line. Exits the script.
emit_inline() {
    local value="$1" line="$2" inner part
    local -a parts
    case "$value" in
        null|Null|NULL|'~')
            exit 0
            ;;
        \[*\])
            inner="${value:1:${#value}-2}"
            inner="${inner%%#*}"
            if [ -z "$(trim "$inner")" ]; then
                exit 0
            fi
            local IFS=','
            read -ra parts <<<"$inner"
            for part in "${parts[@]}"; do
                part="$(clean_item "$part")"
                if ! valid_name "$part"; then
                    die "$line" "invalid env preset name in flow list: '$part'"
                fi
                echo "$part"
            done
            exit 0
            ;;
        *)
            die "$line" "envs must be a list, got: $value"
            ;;
    esac
}

LINE_NUM=0
IN_BLOCK=false

while IFS= read -r line || [ -n "$line" ]; do
    LINE_NUM=$((LINE_NUM + 1))
    if [ "$IN_BLOCK" = false ]; then
        # Only a column-zero `envs:` key is the profile envs list; nested
        # keys (for example under preflights) never match this anchor.
        [[ "$line" =~ ^envs: ]] || continue
        rest="$(trim "${line#envs:}")"
        if [ -n "$rest" ]; then
            emit_inline "$rest" "$LINE_NUM"
        fi
        IN_BLOCK=true
        continue
    fi

    # Inside the envs block: skip blanks and comments.
    if [[ "$line" =~ ^[[:space:]]*$ ]] || [[ "$line" =~ ^[[:space:]]*# ]]; then
        continue
    fi
    # The next top-level key ends the block.
    if [[ "$line" =~ ^[^[:space:]#-] ]]; then
        break
    fi
    if [[ "$line" =~ ^[[:space:]]*-[[:space:]]*(.*)$ ]]; then
        item="$(clean_item "${BASH_REMATCH[1]}")"
        valid_name "$item" || die "$LINE_NUM" "invalid env preset name: '$item'"
        echo "$item"
        continue
    fi
    die "$LINE_NUM" "unrecognized content in envs block: $line"
done < "$FILE"

exit 0
