# Hermetic Konflux builds for runner instance images

The runner image (`Dockerfile.runner`, built from each instance repository)
supports [Konflux hermetic builds](https://konflux-ci.dev/docs/building/hermetic-builds/):
the `buildah` step runs with no network access, and every dependency is
prefetched and checksum-verified by [Hermeto](https://hermetoproject.github.io/hermeto/)
(the `prefetch-dependencies` task) before the build starts.

This is what RHCLOUD-51421 (FIND-009 / CWE-494) requires for SLSA Build L3:
no `RUN` step may fetch packages live at build time.

## Enabling hermetic builds in an instance repository

In **both** `.tekton/*-pull-request.yaml` and `.tekton/*-push.yaml`:

1. Set the `hermetic` param to `"true"`:

```yaml
spec:
  params:
    - name: hermetic
      value: "true"
```

2. Point `prefetch-input` at the submodule (paths are identical for every
instance repository because they all build `dev-bot/Dockerfile.runner` from
the repository root):

```yaml
    - name: prefetch-input
      value: '[ {"type":"gomod","path":"dev-bot/proxy/executor"},
                {"type":"pip","path":"dev-bot",
                 "requirements_files":["requirements.txt","requirements-tools.txt"],
                 "requirements_build_files":["requirements-build.txt"],"binary":{}},
                {"type":"npm","path":"dev-bot/coordinator"},
                {"type":"npm","path":"dev-bot/opencode"},
                {"type":"generic","path":"dev-bot"},
                {"type":"rpm","path":"dev-bot"} ]'
```

(`binary: {}` fetches wheels alongside sdists; the equivalent deprecated
spelling is `"allow_binary": "true"`. Without it, packages like pydantic-core
would have to compile from source inside the build.)

| Entry | What it prefetches |
| --- | --- |
| `gomod dev-bot/proxy/executor` | executor client deps **and kustomize v5.7.1** (pinned in `proxy/executor/tools.go`) |
| `pip dev-bot` (`allow_binary`) | bot runtime deps (`requirements.txt`), the uv runtime tool (`requirements-tools.txt`), and image-build-time tools (`requirements-build.txt`) |
| `npm dev-bot/coordinator` | coordinator bundle dependencies |
| `npm dev-bot/opencode` | OpenCode CLI native binaries, both architectures |
| `generic dev-bot` | tini, bubblewrap source, nvm, Node.js, goenv, Go toolchains, golangci-lint, grype (`artifacts.lock.yaml`) |
| `rpm dev-bot` | every `dnf install` of the runtime stage and the container-scan preset (`rpms.lock.yaml`) |

Use a `prefetch-dependencies` task version that supports the `rpm` backend
(≥ 0.10.0 injects the fetched `repos.d` so the build's `/etc/yum.repos.d`
points at the local repositories).

Non-hermetic builds are unaffected: local `docker/podman build -f
dev-bot/Dockerfile.runner .` still works exactly as before — every hermetic
path in the Dockerfile and presets has a network fallback.

## How each former network step is covered

| Former network step | Now |
| --- | --- |
| `dnf upgrade` (both stages) | **Skipped under hermetic** (kept for non-hermetic builds). Not expressible in a lockfile. Hermetic base RPM updates come from Mintmaker digest bumps of the pinned `FROM` images; `deprecated-base-image-check` flags stale bases. |
| `dnf install …` | Resolved offline from `rpms.lock.yaml`; hermeto's local repos keep the `ubi-*` repo ids so the existing `--enablerepo='ubi-*'` flags work unchanged. |
| `pip install meson ninja` (bubblewrap build) | `requirements-build.txt`, hash-pinned, prefetched via the pip entry. |
| `git clone bubblewrap` | Source tarball from `artifacts.lock.yaml` (fallback: clone). |
| `curl tini` | Checksummed binary from `artifacts.lock.yaml` (fallback: curl). |
| `go install kustomize@v5.7.1` | Still built from source with the patched toolchain; the module is pinned in `proxy/executor/tools.go` so the gomod prefetch includes it in the local module cache. |
| `npm install --global @opencode/cli` | `dev-bot/opencode` npm root installs the arch-specific `@opencode/cli-linux-{x64,arm64}` packages with `--ignore-scripts`; the runtime stage selects its own arch and still verifies the exact version. |
| `pip install uv` + `uv sync` | uv stays (image contract: e2e tool checks, entrypoint fallback) but is now pinned+hashed in `requirements-tools.txt`. The venv itself is built with `python3.12 -m venv` and installed from the hashed `requirements.txt` plus `pip install --no-deps .` — cachi2 has no uv support, and `uv sync` would resolve over the network. |
| `presets/envs/{node,go,container-scan}` downloads | Prefetched via `artifacts.lock.yaml` (see `presets/lib/hermetic.sh`). |
| `presets/install-buildah.sh` | Unchanged — `dnf` resolves from `rpms.lock.yaml`. |

## Exceptions (documented, with timelines)

The following are **not yet hermetic-compatible** and fail loudly when a
hermetic build selects them (see `presets/lib/hermetic.sh`). Instance
repositories using these envs must keep `hermetic: "false"` until they are
migrated:

- **`browser`** — Playwright downloads the Chromium build from the Playwright
  CDN and installs `chrome-devtools-mcp@latest` (unpinned).
- **`python`** — pyenv clones from GitHub and compiles Python from source;
  `get-pip.py` bootstrap is also a live download.
- **`dev-proxy`** — `go build` of Caddy resolves modules over the network;
  needs a `gomod dev-bot/dev-proxy` prefetch entry first.
- **`patternfly-mcp`** — `npm install -g` of an unpinned package.
- **Instance `setup.sh` with `dnf install`** — an instance-specific package
  set is outside the shared `rpms.lock.yaml`; such instances need their own
  lockfile or must stay non-hermetic.

## Maintenance

- **RPMs**: regenerate `rpms.lock.yaml` after changing any `dnf install` list
  or the UBI9 base image digest: `make rpm-lockfile` (requires podman; builds
  the [konflux-ci/rpm-lockfile-prototype](https://github.com/konflux-ci/rpm-lockfile-prototype)
  tool image on first use). The dependency-audit workflow runs
  `make rpm-lockfile-check` on relevant changes and weekly — the UBI CDN keeps
  no old package versions, so the lockfile URLs rot even with no repo change,
  and the drift job surfaces that here instead of as a prefetch 404 in an
  instance repo.
- **Generic artifacts**: after bumping tini/bubblewrap/Node/Go/golangci-lint/
  grype/goenv, update the matching pin in `artifacts.lock.yaml` **and** the
  version in the consuming script/Dockerfile ARG, then refresh the `sha256`
  checksums by downloading the URLs.
- **Python**: `requirements.txt` regenerates from `uv.lock`
  (`make requirements`); the export is Linux-only (`--no-emit-package
  pywin32 --no-emit-package colorama`) because hermeto fetches every declared
  package regardless of platform markers and the win32-only entries have no
  Linux distributions. `requirements-build.txt` and `requirements-tools.txt`
  regenerate with `uv pip compile` (header comment in each file).
- **OpenCode**: bump the version in `opencode/package.json`,
  `opencode/package-lock.json`, and the `OPENCODE_EXPECTED_VERSION` /
  version-check regex in `Dockerfile.runner` together.

## Local end-to-end test

Reproduce a Konflux hermetic build locally (requires podman). Run from the
INSTANCE repository root, with dev-bot pointing at the branch under test:

```bash
HERMETO=quay.io/konflux-ci/hermeto:0.63.0   # match the prefetch task's image
INPUT='[{"type":"gomod","path":"dev-bot/proxy/executor"},{"type":"pip","path":"dev-bot","binary":{}},{"type":"npm","path":"dev-bot/coordinator"},{"type":"npm","path":"dev-bot/opencode"},{"type":"generic","path":"dev-bot"},{"type":"rpm","path":"dev-bot"}]'

# 1-3: prefetch, env file, and source injection (rewrites package-lock.json
#      resolved URLs to file:///cachi2/output/deps/npm/*.tgz — check git diff)
mkdir -p ../hermeto-out
podman run --rm -v "$PWD:/workspace:Z" -w /workspace $HERMETO \
    fetch-deps --source /workspace --output /workspace/../hermeto-out/deps-root "$INPUT"
podman run --rm -v "$PWD:/workspace:Z" -w /workspace $HERMETO \
    generate-env /workspace/../hermeto-out/deps-root -o ../hermeto-out/cachi2.env --for-output-dir /cachi2/output
podman run --rm -v "$PWD:/workspace:Z" -w /workspace $HERMETO \
    inject-files /workspace/../hermeto-out/deps-root --for-output-dir /cachi2/output

# 4: build with no network, mounting the output the way the Konflux buildah
#    task does (--prefetch-output-mount /cachi2/output, --prefetch-env-mount
#    /cachi2/cachi2.env, and the fetched repos.d over /etc/yum.repos.d)
podman build \
  --volume "$(realpath ../hermeto-out/deps-root)":/cachi2/output:Z \
  --volume "$(realpath ../hermeto-out/cachi2.env)":/cachi2/cachi2.env \
  --volume "$(realpath ../hermeto-out/deps-root/deps/rpm/$(uname -m)/repos.d)":/etc/yum.repos.d:Z \
  --network none \
  -f dev-bot/Dockerfile.runner -t runner-hermetic-test .
```

Notes:
- The git remotes of the instance repo and the dev-bot submodule must be
  canonical URLs (hermeto records them in the SBOM purls); a clone from a
  local path fails with "Could not canonicalize repository origin url".
- Keep the hermeto output directory out of the build context.
- hermeto ≥ 0.63 must accept the pip `binary` option; the equivalent
  deprecated spelling is `allow_binary: true`.
