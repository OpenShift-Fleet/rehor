# Memory server

Build from the repository root with `npm exec -- nx run @rehor/memory-server:build`
(Node 22.15+). Set `DATABASE_URL` or the `PGSQL_*` variables and run
`node packages/memory-server/dist/main.js` (main HTTP on 8080, readonly HTTP on
8081, metrics on 9091).
Set `STATIC_DIR` to serve a local dashboard build. Run unit tests with
`npm exec -- nx run @rehor/memory-server:test`.

## TypeScript container

To build and run the TypeScript image from the repository root, use a
pgvector-enabled PostgreSQL database on a container network the server can reach:

```sh
docker build -f packages/memory-server/Containerfile -t memory-server-ts:dev .
# Export DATABASE_URL and READONLY_API_KEY before starting the server.
docker run --rm --network <pgvector-network> --user 12345:0 --read-only --tmpfs /tmp \
  -p 127.0.0.1:8080:8080 -p 127.0.0.1:8081:8081 -p 127.0.0.1:9091:9091 \
  -e DATABASE_URL -e READONLY_API_KEY memory-server-ts:dev
```

| Container port | Surface |
| --- | --- |
| `8080` | Dashboard, REST, MCP (`/mcp`), WebSocket events (`/ws`), `/health` |
| `8081` | Readonly routes guarded by `READONLY_API_KEY`; `/health` is public |
| `9091` | Prometheus `/metrics` |

Set `DATABASE_URL` or `PGSQL_USER`, `PGSQL_PASSWORD`, `PGSQL_DATABASE`, and
optionally `PGSQL_HOSTNAME`, `PGSQL_PORT`, `PGSQL_SSLMODE`. The server applies the
bundled `schema.sql` at startup; use a disposable database for CI and load tests.
Set `UPLOAD_MEMORY_PASSWORD` to enable bulk upload. Optional integration
settings include `JIRA_URL`, `INSTANCE_NAVIGATION`, `TRUSTED_BOT_ACCOUNTS`,
`SLACK_WEBHOOK_URL`, `KUBEARCHIVE_TOKEN`, and `KONFLUX_ALLOWED_CLUSTERS`.
`STATIC_DIR` and `MODEL_DIR` override the bundled dashboard and model directories.

The final image is digest-pinned UBI 9 Node.js 22 Minimal. It defaults to
`1001:0` and runs under an arbitrary non-root UID with GID 0, without writing to
its application tree. The build downloads and SHA-256 verifies the pinned
MiniLM model; inference never downloads model files. The image includes only
production dependencies and the target's native CPU ONNX binaries (no browser
WASM or CUDA/TensorRT providers). Build natively for Linux `amd64` or `arm64`.

## Embeddings

Run `npm exec -- nx run @rehor/memory-server:fetch-model` before unit tests to
exercise Python parity. The fetch script verifies the pinned model files in
`packages/memory-server/model`. Set `MODEL_DIR` to an absolute path to override
that directory for both the fetch and the offline runtime. Transformers.js is
configured to load only local model files; no offline environment flag is
needed. Parity skips locally if the directory is absent; CI requires it.

The embedding map uses a small, dependency-free PCA approximation; coordinates may differ from NumPy, and rank-deficient axes stay zero instead of amplifying noise.

To regenerate the Python reference vectors, run from `memory-server/`:

```sh
uv run --frozen python ../packages/memory-server/scripts/generate-embedding-golden.py
```

## Contract tests

TypeScript is the contract reference at cutover. Run these black-box tests
against a fresh database. Both the checkout and image workflows run the full
contract suite, then the write scenarios. The contract suite checks the
normalized MCP golden and probes every operation in
`shared/openapi.yaml` on the main port. The probe uses absent resource IDs and
bodies that do not create rows, and distinguishes router misses from handler
responses such as resource-not-found errors.

Findings from Trivy (fixed HIGH/CRITICAL only) and the production npm audit are
reported without blocking, as in Python CI; scanner execution errors still
fail the job.

Start PostgreSQL with pgvector, export `DATABASE_URL` and `READONLY_API_KEY`,
and start the TypeScript server as above. From the repository root (Node 22.15+):

```sh
npm install
npm exec -- nx run @rehor/memory-server:contract
```

`READONLY_API_KEY` is required and must match the server. Optional endpoint
overrides: `MEMORY_SERVER_URL` (`http://localhost:8080`),
`MEMORY_SERVER_READONLY_URL` (`http://localhost:8081`), and
`MEMORY_SERVER_METRICS_URL` (`http://localhost:9091`).
Set `UPDATE_GOLDEN=1` to regenerate the tool list from TypeScript.

During the soak, `rollback-compatibility` starts the pinned pre-cutover Python
image on the current schema with seeded data and runs only a read-only smoke.
It runs on schema or contract workflow changes, or by manual dispatch.

## Write scenarios

Run the MCP, REST, and `/ws` scenarios against TypeScript on a fresh disposable
PostgreSQL database. Keep `SLACK_WEBHOOK_URL` unset and set
`TRUSTED_BOT_ACCOUNTS=' , Integration-Bot[bot] , '` before starting the server.
Use the same `JIRA_URL`, `INSTANCE_NAVIGATION`, `UPLOAD_MEMORY_PASSWORD`, and
database settings for the server and tests, with `TZ=UTC` (see
`.github/workflows/memory-server-contract.yml`). Set a nonempty upload password
to exercise authorized bulk uploads.

From the repository root, load the schema and gauge fixture before starting the
server so the initial scrape tests lifetime totals without waiting 60 seconds:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f memory-server/bot_memory_server/schema.sql \
  -f packages/memory-server/test/scenario/cost-gauges.sql
```

Start one server and run the read-only contracts, then load the remaining
fixtures (staged reports and notifications the scenarios cannot create through
the ported APIs, and a test-only lock race trigger). Run scenario files serially
so their `/ws` events don't interleave. The first scenario validates populated
REST responses against OpenAPI and reports known schema mismatches:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/memory-server/test/scenario/fixtures.sql
CONTRACT_WRITES=1 npm exec -- nx run @rehor/memory-server:scenario
```

Slack scenarios supply a `webhook_url` served by an in-process loopback HTTP
fixture. The Slack timeout case takes about 10 seconds. Org member
scenarios use the configured trusted bot. Konflux uses fake HTTP responses in
`test/unit/konflux-tools.test.mjs`; no proxy, test CA, or real timeout wait.
`POST /api/memories/upload` is capped at 64 MiB (HTTP 413).

## Mixed-load comparison

Run the same fixture and load against each image, one at a time, with the same
PostgreSQL instance and a fresh database per run. The fixture creates 1,000
Jira tasks and 5,000 384-dimensional memory vectors. The load script updates
existing fixture tasks but does not add rows. **Do not run it against a shared
or production database.** Start the server and wait for `/health` first:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/memory-server/scripts/load-fixture.sql
export MEMORY_SERVER_URL=http://127.0.0.1:8080
LOAD_SECONDS=5 node packages/memory-server/scripts/mixed-load.mjs # model/DB warm-up
sleep 5 # settle before taking the idle RSS and CPU counter baseline
node packages/memory-server/scripts/mixed-load.mjs
```

The default is 60 seconds at 16 requests/s, evenly split across a 20-task REST
page, REST vector search (`limit=10` by default), MCP `task_get`, and MCP
`task_update`. `LOAD_SECONDS` and `LOAD_RPS` override the duration and total rate
(the rate must be a multiple of four). Results include latency percentiles and
error counts per operation. The script exits nonzero on request or dispatch
errors. Measure the server process's warm-idle `VmRSS` and peak `VmHWM` from
`/proc/1/status`. The delta in container `usage_usec` from
`/sys/fs/cgroup/cpu.stat`, divided by elapsed wall time in microseconds, gives
average loaded CPU cores, excluding PostgreSQL and the load generator.

### Local arm64 results

One run per image on an Apple M4 Pro with Podman (Linux arm64 VM, 8 GiB RAM).
Both used the same PostgreSQL 17/pgvector service, starting at 19,355,315 bytes
with the fixture loaded. Each completed 960 requests with zero errors. Image
sizes are uncompressed, as reported by Podman.

| Image | Size | Warm-idle RSS | Peak RSS | Mean CPU under load |
| --- | ---: | ---: | ---: | ---: |
| Python (`memory-server/Dockerfile`) | 10,528 MiB | 878 MiB | 878 MiB | 277m |
| TypeScript before ONNX pruning | 848 MiB | — | — | — |
| TypeScript after ONNX pruning | 503 MiB | 308 MiB | 357 MiB | 393m |

| Operation | Python p50 / p95 (ms) | TypeScript p50 / p95 (ms) |
| --- | ---: | ---: |
| REST task list | 7.72 / 11.17 | 7.58 / 10.86 |
| REST memory search | 21.30 / 41.39 | 14.92 / 21.32 |
| MCP `task_get` | 6.02 / 8.49 | 5.66 / 7.78 |
| MCP `task_update` | 8.94 / 12.52 | 7.57 / 10.55 |

| Resources | CPU request | CPU limit | Memory request | Memory limit |
| --- | ---: | ---: | ---: | ---: |
| Current Python deployment | 100m | 500m | 2Gi | 4Gi |
| Proposed TypeScript starting point for stage | 500m | 1 CPU | 512Mi | 1Gi |

The proposed request leaves room above the measured 393m CPU and 357 MiB
process RSS; the limits leave additional room for bursts, container overhead,
and concurrent embedding requests. This is a short, uncapped local comparison,
not a capacity test. Re-measure on stage with production-like data, concurrency,
and resource limits before changing deployment.

## Session coordination parity

Locks and registry are served only on the main port (8080). The dispatcher
reads status codes and response fields, not `error` text. Keep validation error
text exact for API compatibility. PostgreSQL decides lock expiry and takeover.
As in Python, valid attempts emit `/ws` events even
on contention or no-op writes, including registry updates for missing runs.
TypeScript accepts only hyphenated UUIDs and uses normal JS JSON number handling
rather than preserving Python's integer and float spellings.

## Costs and analytics parity

Python remains the deployed server. `/api/costs`, `/api/analytics`, and
`/api/stats` are main-port routes. A successful cost POST emits `cycle_recorded`
with the entire response. Grafana's six `devbot_db_*` gauges are lifetime sums by
`model,label`, refreshed at startup and every 60 seconds.

The port preserves these Python behaviors:

- The `days` parameter is parsed even with date bounds.
- `limit` applies to cost items, not daily aggregates. `cost_incomplete` uses
  Python truthiness (the string `"false"` is true). Raw cost POST rejects
  string booleans and integers except that `cost_incomplete` is a truth test,
  not a typed field. Unknown costs are stored as zero and incomplete.
- Analytics joins tasks by external key only, can return duplicate lifecycle
  entries, and counts archived tasks fleet-wide with a 365-day window when an
  absolute date is supplied. It does not distinguish unknown costs from zero
  in averages, or exclude error cycles from averages unless they are idle.
- For `/api/stats`, a literal repo named `unset` can collide with the separate
  NULL repo group. The later row wins rather than combining the counts.

TypeScript applies date bounds in UTC; Python returns HTTP 500 for nonempty `to` because its upper-bound SQL leaves the date uncast.

TypeScript accepts conventional YYYY-MM-DD dates and ASCII query integers. It
uses the shared UTC DB session, safe-integer output, and Fastify request-size
limits, and does not emulate Python's special numeric literals or driver
exception details. Numbers and object keys may be serialized differently
without changing the JSON values.

## Cycle-run parity

The TypeScript cycle-run routes are on port 8080 only. Completion reuses the
newest transcript-less row from the last two hours for the instance, even if
that row already finished. It preserves an
existing task link and nonzero counters on zero updates, keeps the earliest
start, and lets `error` override the cycle type. The POST response reports
whether this request supplied a transcript; the list reports what is stored.
A missing or raced task ID does not discard a transcript. Only Jira keys are
eligible for fallback, and by-task grouping still combines runs by external key
(not task ID or source type).

Transcript uploads contain standard base64. GET serves the stored bytes as
`application/zstd`, or decodes the stored frame (including size-less frames)
as `application/x-ndjson` for `decompress=true`, `1`, or `yes`, case-insensitive.
Corrupt data can produce different decoder detail after `Decompression failed:`.
TypeScript does not emulate Python's permissive base64, timestamp, or integer
spellings, driver/validation wording, exact integers outside JS's safe range,
or the absence of an app-level upload limit (TypeScript caps cycle-run POST
bodies at 32 MiB).

## Integration security divergences from Python

- Slack tool schemas always advertise `webhook_url: null`; omitted or null inputs resolve `SLACK_WEBHOOK_URL` at execution so credentials never appear in `tools/list`.
- Unparseable Konflux URLs return `{error: "could not parse details_url"}` without echoing the input, which may contain credentials.
- Konflux sends KubeArchive requests only for exact, case-insensitive cluster hosts in `KONFLUX_ALLOWED_CLUSTERS` (comma-separated; defaults to `stone-prd-rh01.pg1f.p1.openshiftapps.com` when unset).
- KubeArchive HTTP errors keep `HTTP <status>`, the `message` field (empty), and `isError: false`; failed-step logs keep `[log fetch failed: HTTP <status>]`. Upstream error bodies can contain credentials and are never included.

Slack failure reasons keep `Webhook error:` and any HTTP status, but omit the
request URL and raw client exception.
