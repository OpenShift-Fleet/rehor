#!/bin/bash
# Bot container entrypoint — decode secrets, run env presets, launch bot.
set -e

# OpenCode talks to the shared proxy with a placeholder token; the proxy injects
# the real provider credential. PROXY_HOST is set by OpenShift; Compose uses its
# proxy service name.
export REHOR_MODEL_PROXY_URL="${REHOR_MODEL_PROXY_URL:-http://${PROXY_HOST:-proxy}:8450/v1}"
export REHOR_MODEL_PROXY_TOKEN="${REHOR_MODEL_PROXY_TOKEN:-rehor-runtime}"

# Dispatcher sandbox dispatch (REHOR-233): the runner executes one delivered
# input and exits. The sandbox uses the HTTP executor gateway rather than a
# local sidecar and keeps private keys in the proxy.
SANDBOX_DISPATCH=0
if [ "${REHOR_INPUT_SOURCE:-}" = "sandbox" ]; then
    if [ "${BOT_EXECUTION_ENGINE:-}" != "coordinator" ]; then
        echo "FATAL: sandbox dispatch requires BOT_EXECUTION_ENGINE=coordinator" >&2
        exit 64
    fi
    SANDBOX_DISPATCH=1
    echo "Sandbox dispatch mode: using gateway services"
fi

# --- Verify required CLI tools ---
MISSING=""
for tool in gh glab git gpg; do
    if ! command -v "$tool" &>/dev/null; then
        MISSING="$MISSING $tool"
    fi
done
if [ -n "$MISSING" ]; then
    echo "FATAL: Missing required tools:$MISSING" >&2
    echo "Rebuild with: docker compose build --no-cache bot" >&2
    exit 1
fi

# Kubernetes secretKeyRef auto-decodes base64, so secrets arrive as raw values
# in OpenShift. Local docker-compose still passes them base64-encoded via .env.
# This helper handles both: values starting with "-----" or "{" are not valid
# base64 and are the only two raw formats we expect, so write them as-is.
# Everything else is base64-decoded.
decode_or_raw() {
    case "$1" in
        -----*|"{"*) printf '%s' "$1" ;;
        *) echo "$1" | base64 -d 2>/dev/null ;;
    esac
}

# Legacy credential helpers. Sandbox Git authentication is configured by the
# private bootstrap; do not modify or bypass its gateway configuration.
if [ "$SANDBOX_DISPATCH" -ne 1 ]; then
    git config --global credential.https://github.com.helper '!/usr/local/bin/gh auth git-credential'
    git config --global credential.https://gitlab.cee.redhat.com.helper '!/usr/local/bin/glab credential-helper'
fi

# Optional: internal GitLab CA bundle for strict TLS in bot-side git/curl flows.
# Supports either raw PEM (GITLAB_CA_CERT_PEM) or base64 PEM (GITLAB_CA_CERT_B64).
if [ -n "${GITLAB_CA_CERT_B64:-}" ] && [ -z "${GITLAB_CA_CERT_PEM:-}" ]; then
    GITLAB_CA_CERT_PEM="$(printf '%s' "$GITLAB_CA_CERT_B64" | tr -d '[:space:]' | base64 -d 2>/dev/null || true)"
    export GITLAB_CA_CERT_PEM
fi

if [ -n "${GITLAB_CA_CERT_PEM:-}" ] && [ -z "${GITLAB_CA_CERT_FILE:-}" ]; then
    GITLAB_CA_CERT_FILE="/home/botuser/.config/gitlab-ca-cert.pem"
    [ "${REHOR_PRIVATE_RUNTIME:-}" = "1" ] && GITLAB_CA_CERT_FILE="${HOME}/.config/gitlab-ca-cert.pem"
    mkdir -p "$(dirname "$GITLAB_CA_CERT_FILE")"
    printf '%s\n' "$GITLAB_CA_CERT_PEM" > "$GITLAB_CA_CERT_FILE"
    chmod 600 "$GITLAB_CA_CERT_FILE"
    export GITLAB_CA_CERT_FILE
fi

if [ -n "${GITLAB_CA_CERT_FILE:-}" ]; then
    git config --global http."https://gitlab.cee.redhat.com/".sslCAInfo "$GITLAB_CA_CERT_FILE"
    git config --global http."https://gitlab.cee.redhat.com/".sslVerify true
fi

# Write SSO credentials file for stage auth (chrome-devtools)
if [ -n "${SSO_USERNAME:-}" ] && [ -n "${SSO_PASSWORD:-}" ]; then
    credential_path="/home/botuser/app/.credentials"
    [ "${REHOR_PRIVATE_RUNTIME:-}" = "1" ] && credential_path="${PWD}/.credentials"
    cat > "$credential_path" <<EOF
{"sso": {"username": "${SSO_USERNAME}", "password": "${SSO_PASSWORD}"}}
EOF
    chmod 600 "$credential_path"
    unset SSO_USERNAME SSO_PASSWORD
fi

# --- Wait for executor (provides gh/glab/gpg via proxy) ---
# Must be ready BEFORE GPG key lookups (gpg is a thin client to proxy)
_log_json() {
    local level="$1" msg="$2" ts escaped_msg
    ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%S+00:00")"
    escaped_msg="${msg//\\/\\\\}"
    escaped_msg="${escaped_msg//\"/\\\"}"
    escaped_msg="${escaped_msg//$'\n'/\\n}"
    escaped_msg="${escaped_msg//$'\r'/\\r}"
    escaped_msg="${escaped_msg//$'\t'/\\t}"
    printf '{"timestamp":"%s","level":"%s","logger":"entrypoint","message":"%s","run_id":null,"task_key":null,"model":null,"cost":null}\n' "$ts" "$level" "$escaped_msg"
}

EXECUTOR_ADDR="${EXECUTOR_ADDR:-unix:///var/run/devbot/executor.sock}"
if [ "$SANDBOX_DISPATCH" -eq 1 ]; then
    _log_json "INFO" "Sandbox dispatch: no executor sidecar, skipping executor wait"
else
    _log_json "INFO" "Waiting for executor at ${EXECUTOR_ADDR}..."
    elapsed=0
    if [[ "$EXECUTOR_ADDR" == unix://* ]]; then
        SOCK_PATH="${EXECUTOR_ADDR#unix://}"
        until [ -S "$SOCK_PATH" ]; do
            elapsed=$((elapsed + 1))
            [ "$elapsed" -ge 30 ] && { _log_json "ERROR" "FATAL: executor socket not ready after 30s"; exit 1; }
            sleep 1
        done
    else
        EXEC_HOST="${EXECUTOR_ADDR%%:*}"
        EXEC_PORT="${EXECUTOR_ADDR##*:}"
        until bash -c "echo > /dev/tcp/${EXEC_HOST}/${EXEC_PORT}" 2>/dev/null; do
            elapsed=$((elapsed + 1))
            [ "$elapsed" -ge 30 ] && { _log_json "ERROR" "FATAL: executor at ${EXECUTOR_ADDR} not ready after 30s"; exit 1; }
            sleep 1
        done
    fi
    _log_json "INFO" "Executor ready."
fi

# Per-platform git identity via includeIf (git 2.36+)
# Each platform gets its own name, email, and GPG signing key.
if [ "$SANDBOX_DISPATCH" -eq 1 ]; then
    # Never let the shim fall back to its in-cluster default in a sandbox.
    if [ -n "${EXECUTOR_HTTP_URL:-}${GH_USER_NAME:-}${GH_USER_EMAIL:-}${GL_USER_NAME:-}${GL_USER_EMAIL:-}" ]; then
        if [ "${REHOR_PRIVATE_RUNTIME:-}" != "1" ]; then
            echo "FATAL: sandbox Git signing requires the private runtime" >&2
            exit 1
        fi
        if [[ "${EXECUTOR_HTTP_URL:-}" != https://* ]]; then
            echo "FATAL: sandbox Git signing requires the HTTPS executor gateway" >&2
            exit 1
        fi
        for platform in GH GL; do
            name_var="${platform}_USER_NAME"
            email_var="${platform}_USER_EMAIL"
            if [ -z "${!name_var:-}" ] || [ -z "${!email_var:-}" ]; then
                echo "FATAL: sandbox Git identity is incomplete for ${platform}" >&2
                exit 1
            fi
        done
    fi
else
    GH_GPG_KEY="$(gpg --list-secret-keys --keyid-format long "${GH_USER_EMAIL}" 2>/dev/null | grep -oP '(?<=/)[A-F0-9]{16}' | head -1)"
    GL_GPG_KEY="$(gpg --list-secret-keys --keyid-format long "${GL_USER_EMAIL}" 2>/dev/null | grep -oP '(?<=/)[A-F0-9]{16}' | head -1)"

    # Export so run.py's setup_git() writes them into GIT_CONFIG_GLOBAL gitconfig
    export GH_GPG_SIGNING_KEY="$GH_GPG_KEY"
    export GL_GPG_SIGNING_KEY="$GL_GPG_KEY"

    cat > /home/botuser/.gitconfig-gh <<EOF
[user]
	name = ${GH_USER_NAME}
	email = ${GH_USER_EMAIL}
	signingkey = ${GH_GPG_KEY}
EOF

    cat > /home/botuser/.gitconfig-gl <<EOF
[user]
	name = ${GL_USER_NAME}
	email = ${GL_USER_EMAIL}
	signingkey = ${GL_GPG_KEY}
EOF

    git config --global 'includeIf.hasconfig:remote.*.url:https://github.com/**.path' /home/botuser/.gitconfig-gh
    git config --global 'includeIf.hasconfig:remote.*.url:https://gitlab.cee.redhat.com/**.path' /home/botuser/.gitconfig-gl

    # Verify per-platform identity + GPG signing (warn-only, never fatal)
    verify_platform_signing() {
        local platform="$1" url="$2" expected_email="$3"
        local tmpdir
        tmpdir=$(mktemp -d)
        git init -q "$tmpdir"
        git -C "$tmpdir" remote add origin "$url"
        local resolved_email resolved_key
        resolved_email=$(git -C "$tmpdir" config user.email)
        resolved_key=$(git -C "$tmpdir" config user.signingkey)
        rm -rf "$tmpdir"

        if [ -z "$resolved_email" ]; then
            echo "WARNING: ${platform} — includeIf did not resolve identity"
            return
        fi
        if [ "$resolved_email" != "$expected_email" ]; then
            echo "WARNING: ${platform} — email mismatch: got ${resolved_email}, expected ${expected_email}"
            return
        fi
        if [ -z "$resolved_key" ]; then
            echo "WARNING: ${platform} — no GPG signing key resolved"
            return
        fi
        if echo "test" | gpg --local-user "$resolved_key" --sign > /dev/null 2>&1; then
            echo "${platform} identity + GPG signing OK (${resolved_email})"
        else
            echo "WARNING: ${platform} — GPG key cannot sign (missing or expired)"
        fi
    }
    verify_platform_signing "GitHub" "https://github.com/test/repo.git" "${GH_USER_EMAIL}"
    verify_platform_signing "GitLab" "https://gitlab.cee.redhat.com/test/repo.git" "${GL_USER_EMAIL}"
fi

# Jira credentials are in the proxy container (mcp-atlassian on port 8444).
# Python skills use JIRA_MCP_URL env var to connect via MCP protocol.

# Point MCP config to the memory server
# Skipped for sandbox dispatch: the bootstrap sandbox policy keeps the app
# directory read-only, so .mcp.json cannot be rewritten in place.
if [ "$SANDBOX_DISPATCH" -eq 1 ]; then
    _log_json "INFO" "Sandbox dispatch: keeping baked .mcp.json"
else
    sed -i "s|http://localhost:8080/mcp|${BOT_MEMORY_URL}|" .mcp.json

    # Bind bot instance identity to the MCP connection (REHOR-235): the memory
    # server reads X-Bot-Instance-Id from the connection instead of trusting an
    # LLM-echoed instance_id tool parameter. Runs alongside the .mcp.json
    # rewrite above: sandbox dispatch keeps the app directory read-only.
    if [ -n "${BOT_INSTANCE_ID:-}" ]; then
        python3 - <<'PYEOF' || echo "WARNING: failed to inject X-Bot-Instance-Id into .mcp.json"
import json
import os

path = ".mcp.json"
with open(path, encoding="utf-8") as f:
    config = json.load(f)

server = config.get("mcpServers", {}).get("bot-memory")
if server is not None:
    # Node sends Latin-1 header strings as bytes; the server decodes them as UTF-8.
    server.setdefault("headers", {})["X-Bot-Instance-Id"] = os.environ["BOT_INSTANCE_ID"].encode("utf-8").decode("latin-1")

with open(path, "w", encoding="utf-8") as f:
    json.dump(config, f, indent=2, ensure_ascii=False)
    f.write("\n")
PYEOF
    fi
fi

if [ "$SANDBOX_DISPATCH" -eq 1 ]; then
    _log_json "INFO" "Sandbox dispatch: skipping gh/glab auth verification"
else
    # --- Verify auth (via thin client → proxy) ---
    echo "Verifying GitHub auth..."
    gh auth status 2>&1 | head -3 || { echo "WARNING: gh auth failed"; }
    echo "Verifying GitLab auth..."
    glab auth status --hostname gitlab.cee.redhat.com 2>&1 | head -3 || { echo "WARNING: glab auth failed"; }
fi

# --- Wait for dependent services (OpenShift deploys all pods concurrently) ---
wait_for_http() {
    local name="$1" url="$2" timeout="${3:-120}"
    echo "Waiting for ${name} at ${url} (timeout=${timeout}s)..."
    local elapsed=0
    until curl -sf --noproxy '*' "$url" > /dev/null 2>&1; do
        elapsed=$((elapsed + 2))
        if [ "$elapsed" -ge "$timeout" ]; then
            echo "FATAL: ${name} not ready after ${timeout}s" >&2
            exit 1
        fi
        sleep 2
    done
    echo "${name} is ready."
}

wait_for_tcp() {
    local name="$1" host="$2" port="$3" timeout="${4:-120}"
    echo "Waiting for ${name} at ${host}:${port} (timeout=${timeout}s)..."
    local elapsed=0
    until bash -c "echo > /dev/tcp/${host}/${port}" 2>/dev/null; do
        elapsed=$((elapsed + 2))
        if [ "$elapsed" -ge "$timeout" ]; then
            echo "FATAL: ${name} not ready after ${timeout}s" >&2
            exit 1
        fi
        sleep 2
    done
    echo "${name} is ready."
}

# Proxy must be up before Chromium (which routes through it)
# Uses TCP check — Squid doesn't serve HTTP on its proxy port
# TODO: update template to replace BOT_PROXY_HEALTH_URL with PROXY_HOST/PROXY_PORT
if [ -n "${PROXY_HOST:-}" ]; then
    wait_for_tcp "proxy" "$PROXY_HOST" "${PROXY_PORT:-3128}" "${BOT_PROXY_HEALTH_TIMEOUT:-60}"
fi

# Memory server must be up before the bot connects via MCP
if [ -n "${BOT_MEMORY_HEALTH_URL:-}" ]; then
    wait_for_http "memory-server" "$BOT_MEMORY_HEALTH_URL" "${BOT_MEMORY_HEALTH_TIMEOUT:-120}"
fi


# Source env preset profile scripts (persist env vars from install time)
# || true: profile scripts may return non-zero (e.g. goenv warnings) which
# must not be fatal under set -e
for pf in /etc/profile.d/*.sh; do [ -f "$pf" ] && . "$pf" || true; done

# Run env preset entrypoint scripts — only for installed envs.
# Parsing is shared with presets/install-envs.sh (extract-envs.sh) so build-time
# selection and runtime entrypoints always agree on which envs a profile lists.
# Malformed envs content is fatal: guessing (or running everything) hides the
# defect until the bot misbehaves in production.
INSTALLED_ENVS=""
for cfg in instance/*/agent/instance.yaml; do
    [ -f "$cfg" ] || continue
    if ! selected=$(bash presets/extract-envs.sh "$cfg"); then
        echo "FATAL: cannot parse envs in $cfg — cannot determine installed presets" >&2
        exit 1
    fi
    INSTALLED_ENVS="$INSTALLED_ENVS $selected"
done
INSTALLED_ENVS=$(echo "$INSTALLED_ENVS" | tr ' ' '\n' | sort -u | xargs)
shopt -s nullglob
if [ -z "$INSTALLED_ENVS" ]; then
    for script in presets/envs/*/entrypoint.d/*.sh; do bash "$script"; done
else
    for env in $INSTALLED_ENVS; do
        for script in presets/envs/$env/entrypoint.d/*.sh; do bash "$script"; done
    done
fi
shopt -u nullglob

if [ "$SANDBOX_DISPATCH" -eq 1 ] && [ "${BOT_EXECUTION_ENGINE:-}" != "coordinator" ]; then
    echo "FATAL: sandbox dispatch requires BOT_EXECUTION_ENGINE=coordinator" >&2
    exit 64
fi

echo "Credentials configured. Starting bot with label: ${BOT_LABEL}"
case "${BOT_EXECUTION_ENGINE:-python}" in
    python)
        if [ "${REHOR_PRIVATE_RUNTIME:-}" = "1" ]; then
            exec .venv/bin/python -c 'from bot.run import main; main()' --label "$BOT_LABEL"
        elif [ -x .venv/bin/dev-bot ]; then
            # Image builds install the bot package directly into .venv with
            # pip (never uv sync).
            exec .venv/bin/dev-bot --label "$BOT_LABEL"
        elif command -v uv >/dev/null 2>&1; then
            # Local development workflow only.
            exec uv run dev-bot --label "$BOT_LABEL"
        else
            echo "FATAL: .venv/bin/dev-bot is missing (broken image build?) and uv is not installed" >&2
            exit 1
        fi
        ;;
    coordinator)
        COORDINATOR_CLI="/home/botuser/app/coordinator/dist/cli.js"
        [ "${REHOR_PRIVATE_RUNTIME:-}" = "1" ] && COORDINATOR_CLI="${PWD}/coordinator/dist/cli.js"
        if [ ! -f "$COORDINATOR_CLI" ]; then
            echo "FATAL: coordinator bundle is not installed" >&2
            exit 1
        fi
        # Dispatcher sandbox dispatches (REHOR_INPUT_SOURCE=sandbox) run
        # exactly one cycle and exit; the CLI loads the delivered envelope.
        COORDINATOR_ARGS=(--label "$BOT_LABEL")
        if [ "${REHOR_INPUT_SOURCE:-}" = "sandbox" ]; then
            COORDINATOR_ARGS+=(--once)
        fi
        exec node "$COORDINATOR_CLI" "${COORDINATOR_ARGS[@]}"
        ;;
    *)
        echo "FATAL: unsupported BOT_EXECUTION_ENGINE=${BOT_EXECUTION_ENGINE}" >&2
        echo "Supported engines: python, coordinator" >&2
        exit 64
        ;;
esac
