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
                {"type":"gomod","path":"dev-bot/presets/envs/go/golangci-lint"},
                {"type":"gomod","path":"dev-bot/presets/envs/container-scan/grype"},
                {"type":"pip","path":"dev-bot",
                 "requirements_files":["requirements.txt","requirements-tools.txt"],
                 "requirements_build_files":["requirements-build.txt","requirements-build-source.txt"]},
                {"type":"pip","path":"dev-bot/presets/envs/python",
                 "requirements_files":["requirements-python-tools.txt"],
                 "requirements_build_files":["requirements-build.txt"]},
                {"type":"npm","path":"dev-bot/coordinator"},
                {"type":"npm","path":"dev-bot/opencode"},
                {"type":"generic","path":"dev-bot"},
                {"type":"rpm","path":"dev-bot"} ]'
```

Both pip entries omit the `binary` filter, so Hermeto prefetches source
distributions only. The Python preset declares its build dependencies
offline (`requirements-build.txt`, generated with `pybuild-deps` and
reconciled by `scripts/reconcile-build-requirements.py`). Hermeto also
vendors the Rust crate dependencies of sdists whose build system needs
maturin or setuptools-rust (currently `ast-serialize` and its `maturin`
build backend) and exports a `CARGO_HOME` pointing at the vendored sources,
so the offline image build must have `rustc`/`cargo` installed — the runtime
stage resolves `rust-toolset` from `rpms.lock.yaml` for that. mypy is
compiled from source with mypyc during the image build, which needs `gcc`
and takes several minutes per architecture. The runner's runtime packages
and uv use a separate source-build closure, `requirements-build-source.txt`.

| Entry | What it prefetches |
| --- | --- |
| `gomod dev-bot/proxy/executor` | executor client deps **and kustomize v5.7.1** (pinned in `proxy/executor/tools.go`) |
| `gomod` for golangci-lint and Grype | pinned source graphs for both tools |
| `pip dev-bot` | bot runtime deps (`requirements.txt`), uv (`requirements-tools.txt`), image-build-time tools (`requirements-build.txt`), and their source-build closure (`requirements-build-source.txt`) |
| `pip dev-bot/presets/envs/python` | Python preset tools (`requirements-python-tools.txt`) and their build requirements (`requirements-build.txt`), source distributions only |
| `npm dev-bot/coordinator` | coordinator bundle dependencies |
| `npm dev-bot/opencode` | OpenCode CLI native binaries, both architectures |
| `generic dev-bot` | tini, bubblewrap source, nvm, Node.js, goenv/Go, pyenv/CPython and the pip bootstrap (`artifacts.lock.yaml`) |
| `rpm dev-bot` | every `dnf install` of the runtime stage and the container-scan preset (`rpms.lock.yaml`) |

Instances using the **dev-proxy** preset must additionally declare:

```yaml
                {"type":"gomod","path":"dev-bot/dev-proxy"}'
```

(prefetches Caddy's module tree from `dev-proxy/go.mod`; every other preset
resolves without it, so only declare it when the preset is in the envs list)

Use a `prefetch-dependencies` task version that supports the `rpm` backend
(≥ 0.10.0 injects the fetched `repos.d` so the build's `/etc/yum.repos.d`
points at the local repositories).

Non-hermetic builds remain supported: local `docker/podman build -f
dev-bot/Dockerfile.runner .` retains network fallbacks. The Python preset uses
pyenv in both modes; hermetic builds source pyenv and CPython from prefetched
artifacts and install tools from the hash-pinned requirements.

## How each former network step is covered

| Former network step | Now |
| --- | --- |
| `dnf upgrade` (both stages) | **Skipped under hermetic** (kept for non-hermetic builds). Not expressible in a lockfile. Hermetic base RPM updates come from Mintmaker digest bumps of the pinned `FROM` images; `deprecated-base-image-check` flags stale bases. |
| `dnf install …` | Resolved offline from `rpms.lock.yaml`; hermeto's local repos keep the `ubi-*` repo ids so the existing `--enablerepo='ubi-*'` flags work unchanged. The lockfile uses architecture-specific UBI9 ids (`ubi-9-for-$basearch-{appstream,baseos}-rpms`, expanded per arch by rpm-lockfile) recognized by the Enterprise Contract `rpm_repos.ids_known` policy. |
| `pip install meson ninja` (bubblewrap build) | `requirements-build.txt`, hash-pinned and prefetched via the pip entry. Ninja bootstraps directly from its verified source archive. |
| `git clone bubblewrap` | Source tarball from `artifacts.lock.yaml` (fallback: clone). |
| `curl tini` | Checksummed binary from `artifacts.lock.yaml` (fallback: curl). |
| `go install kustomize@v5.7.1` | Still built from source with the patched toolchain; the module is pinned in `proxy/executor/tools.go` so the gomod prefetch includes it in the local module cache. |
| `npm install --global @opencode/cli` | `dev-bot/opencode` npm root installs the arch-specific `@opencode/cli-linux-{x64,arm64}` packages with `--ignore-scripts`; the runtime stage selects its own arch and still verifies the exact version. |
| `pip install uv` + `uv sync` | uv stays (image contract: e2e tool checks, entrypoint fallback) but is now pinned+hashed in `requirements-tools.txt`. The venv itself is built with `python3.12 -m venv` and installed from the hashed `requirements.txt` plus `pip install --no-deps .` — cachi2 has no uv support, and `uv sync` would resolve over the network. |
| Python preset | pyenv, CPython 3.12.8, and the pip bootstrap are checksummed generic artifacts; pyenv builds from its local source cache. Pinned mypy and dependencies are prefetched as source distributions from `requirements-python-tools.txt`, with their build requirements in `requirements-build.txt`; pip builds them offline during the image build (mypy is compiled with mypyc, `ast-serialize` with maturin — `rust-toolset` comes from `rpms.lock.yaml`). |
| Node and Go toolchain downloads | Prefetched via `artifacts.lock.yaml` (see `presets/lib/hermetic.sh`). golangci-lint and Grype are built from their prefetched Go modules. |
| `presets/envs/dev-proxy` Caddy build | Modules prefetched via the opt-in `gomod dev-bot/dev-proxy` entry; `GOTOOLCHAIN=local` keeps the goenv toolchain from downloading. |
| `presets/install-buildah.sh` | Unchanged — `dnf` resolves from `rpms.lock.yaml`. |

## Exceptions (documented, with timelines)

The following are **not yet hermetic-compatible** and fail loudly when a
hermetic build selects them (see `presets/lib/hermetic.sh`). Instance
repositories using these envs must keep `hermetic: "false"` until they are
migrated:

- **`browser`** — Playwright downloads the Chromium build from the Playwright
  CDN and installs `chrome-devtools-mcp@latest` (unpinned).
- **`patternfly-mcp`** — `npm install -g` of an unpinned package.
- **Instance `setup.sh` with `dnf install`** — an instance-specific package
  set is outside the shared `rpms.lock.yaml`; such instances need their own
  lockfile or must stay non-hermetic.

## Maintenance

Mostly robots:

- **Weekly refresh PR** — the `dependency-refresh` workflow (activates on
  master after this lands) regenerates everything that can rot and opens or
  updates a single PR: `rpms.lock.yaml` against the pinned UBI9 base,
  `artifacts.lock.yaml` pins + checksums against upstream releases, and
  `requirements-build.txt` / `requirements-tools.txt` / `presets/envs/python/requirements-python-tools.txt` / `presets/envs/python/requirements-build.txt`. It runs the pin-sync
  test before opening the PR; PRs created with the default token don't
  trigger CI, which is why the check runs in the job itself. Merge the
  refresh PR when convenient — the drift jobs below keep anything stale loud
  in the meantime.
- **`requirements.txt`** — Mintmaker bumps `uv.lock`, the pre-commit hook and
  `make requirements-check` regenerate the export. The export is Linux-only
  (`--no-emit-package pywin32 --no-emit-package colorama`): hermeto fetches
  every declared package regardless of platform markers and the win32-only
  entries have no Linux distributions.
- **Drift alarms** — `make rpm-lockfile-check` runs in the dependency-audit
  workflow on relevant changes and weekly (the UBI CDN keeps no old package
  versions, so the lockfile URLs rot even with no repo change);
  `test_hermetic_artifact_pins_match_artifacts_lock` fails when
  `artifacts.lock.yaml` and the consuming pins disagree.

Manual, by design:

- **goenv** — pinned to a commit; rolling master is not a release. Bump by
  hand: update the codeload URL + checksum and the pin in
  `presets/envs/go/install.sh`.
- **pyenv and CPython** — pinned source archives and their consumer versions
  must be updated together. Add each prebuilt interpreter to `PYTHONVERSIONS`
  and `artifacts.lock.yaml`; runtime switching is limited to bundled versions
  plus system Python.
- **OpenCode** — the version is deliberately pinned to the release the
  coordinator bundle was integration-tested against. Bump in three places
  together: `opencode/package.json`, `opencode/package-lock.json`, and
  `OPENCODE_EXPECTED_VERSION` + the version check in `Dockerfile.runner`.

Local regeneration commands: `make rpm-lockfile`, `make artifacts-update`
(`--check` via `make artifacts-update-check`), `make requirements-build`,
`make requirements-tools`, `make requirements-python-tools`,
`make requirements-python-tools-build`, `make requirements`.

## Local end-to-end test

Reproduce a Konflux hermetic build locally (requires podman). Run from the
INSTANCE repository root, with dev-bot pointing at the branch under test:

```bash
HERMETO=quay.io/konflux-ci/hermeto:0.63.0   # match the prefetch task's image
INPUT='[{"type":"gomod","path":"dev-bot/proxy/executor"},{"type":"gomod","path":"dev-bot/presets/envs/go/golangci-lint"},{"type":"gomod","path":"dev-bot/presets/envs/container-scan/grype"},{"type":"pip","path":"dev-bot","requirements_files":["requirements.txt","requirements-tools.txt"],"requirements_build_files":["requirements-build.txt","requirements-build-source.txt"]},{"type":"pip","path":"dev-bot/presets/envs/python","requirements_files":["requirements-python-tools.txt"],"requirements_build_files":["requirements-build.txt"]},{"type":"npm","path":"dev-bot/coordinator"},{"type":"npm","path":"dev-bot/opencode"},{"type":"generic","path":"dev-bot"},{"type":"rpm","path":"dev-bot"}]'
mkdir -p ../hermeto-out/deps-root ../hermeto-out/cachi2-root

# 1-3: prefetch, env file, and source injection (rewrites package-lock.json
#      resolved URLs to file:///cachi2/output/deps/npm/*.tgz — check git diff).
# The output dir MUST be its own mount: hermeto copies the source tree to a
# temp dir first, and an output path inside the source (or any path not
# mounted into the container) is written into that copy and deleted with it.
podman run --rm -v "$PWD":/workspace:Z \
    -v "$(realpath ../hermeto-out/deps-root)":/workspace/hermeto-output:Z \
    -w /workspace $HERMETO \
    fetch-deps --source /workspace --output /workspace/hermeto-output "$INPUT"
podman run --rm -v "$PWD":/workspace:Z \
    -v "$(realpath ../hermeto-out/deps-root)":/workspace/hermeto-output:Z \
    -w /workspace $HERMETO \
    generate-env /workspace/hermeto-output -o /workspace/cachi2.env --for-output-dir /cachi2/output
mv cachi2.env ../hermeto-out/cachi2-root/cachi2.env
podman run --rm -v "$PWD":/workspace:Z \
    -v "$(realpath ../hermeto-out/deps-root)":/workspace/hermeto-output:Z \
    -w /workspace $HERMETO \
    inject-files /workspace/hermeto-output --for-output-dir /cachi2/output

# 4: build with no network, mounting the output the way the Konflux buildah
#    task does (--prefetch-output-mount /cachi2/output, --prefetch-env-mount
#    /cachi2/cachi2.env, and the fetched repos.d over /etc/yum.repos.d)
podman build \
  --volume "$(realpath ../hermeto-out/cachi2-root)":/cachi2:Z \
  --volume "$(realpath ../hermeto-out/deps-root)":/cachi2/output:Z \
  --volume "$(realpath ../hermeto-out/deps-root/deps/rpm/$(uname -m)/repos.d)":/etc/yum.repos.d:Z \
  --network none \
  -f dev-bot/Dockerfile.runner -t runner-hermetic-test .
```

Notes:
- The git remotes of the instance repo and the dev-bot submodule must be
  canonical, anonymously fetchable URLs (hermeto fetches tags from origin for
  the SBOM); an ssh origin fails with "Could not read from remote repository"
  and a local-path origin with "Could not canonicalize repository origin url"
  — switch to the https URL for the run.
- Mount the hermeto output as its own volume and keep it out of the build
  context; an output path inside the source tree is silently lost (see the
  comment above).
- Every `:Z`-labeled volume must contain all the paths it needs — a
  single-file mount of `cachi2.env` next to a differently-labeled directory
  fails with a confusing `Permission denied`. Mounting a directory containing
  `cachi2.env` at `/cachi2` (as above) avoids the whole class of problem.
- The Python preset entry intentionally omits Hermeto's `binary` filter:
  source distributions are required for policy compliance. Build requirements
  and Rust crates must therefore be fully prefetched before the offline image
  build.
