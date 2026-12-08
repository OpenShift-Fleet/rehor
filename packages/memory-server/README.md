# Memory server

Build from the repository root with `npm exec -- nx run @rehor/memory-server:build`
(Node 22+). Set `DATABASE_URL` or the `PGSQL_*` variables and run
`node packages/memory-server/dist/main.js` (HTTP on 8080, metrics on 9091).
Set `STATIC_DIR` to serve a local dashboard build. Run unit tests with
`npm exec -- nx run @rehor/memory-server:test`.

## Embeddings

Run `npm exec -- nx run @rehor/memory-server:fetch-model` before unit tests to
exercise Python parity. The fetch script verifies the pinned model files in
`packages/memory-server/model`. Set `MODEL_DIR` to an absolute path to override
that directory for both the fetch and the offline runtime. Parity skips locally
if the directory is absent; CI requires it.

The embedding map uses a small, dependency-free PCA approximation; coordinates may differ from NumPy, and rank-deficient axes stay zero instead of amplifying noise.

To regenerate the Python reference vectors, run from `memory-server/`:

```sh
uv run --frozen python ../packages/memory-server/scripts/generate-embedding-golden.py
```

## Contract tests

Black-box HTTP tests for a running memory server. CI runs the full suite
against Python with an empty database and the supported subset against TypeScript,
including `/api/tasks`, `/api/locks`, `/api/session-registry`, `/api/cycle-runs`,
`/api/cycle-runs/by-task`, and the normalized tool golden subset
(`MCP_GOLDEN_SUBSET=1`).
These tests do not write server data.

Start PostgreSQL with pgvector, export `DATABASE_URL` and `READONLY_API_KEY`,
then start the Python server from `memory-server/`:

```sh
uv sync --frozen
uv run --frozen python -m bot_memory_server.server
```

From the repository root (Node 22+):

```sh
npm install
npm exec -- nx run @rehor/memory-server:contract
```

`READONLY_API_KEY` is required and must match the server. Optional endpoint
overrides: `MEMORY_SERVER_URL` (`http://localhost:8080`),
`MEMORY_SERVER_READONLY_URL` (`http://localhost:8081`), and
`MEMORY_SERVER_METRICS_URL` (`http://localhost:9091`).
Set `UPDATE_GOLDEN=1` to regenerate the tool list.

## Write scenarios

Both servers run the same MCP, REST, and `/ws` scenarios. Use a fresh disposable
PostgreSQL database: start one server, run the read-only contracts, then load the
fixtures (staged reports and notifications the scenarios cannot create through the
ported APIs, and a test-only lock race trigger). Use the same `JIRA_URL` and
`UPLOAD_MEMORY_PASSWORD` settings for the server and test process. Set a nonempty
upload password to exercise authorized bulk uploads. Run scenario files serially
so their `/ws` events don't interleave.
TypeScript caps `POST /api/memories/upload` at 64 MiB (HTTP 413); Python has no app-level limit.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/memory-server/test/scenario/fixtures.sql
CONTRACT_WRITES=1 node --test --test-concurrency=1 --test-timeout=15000 packages/memory-server/test/scenario/*.test.mjs
```

## Session coordination parity

Locks and registry are served only on the main port (8080). The dispatcher
reads status codes and response fields, not `error` text. PostgreSQL decides
lock expiry and takeover. As in Python, valid attempts emit `/ws` events even
on contention or no-op writes, including registry updates for missing runs.
TypeScript accepts only hyphenated UUIDs and uses normal JS JSON number handling
rather than preserving Python's integer and float spellings.

## Cycle-run parity

Python remains the deployed server. The TypeScript cycle-run routes are on
8080 only. Completion reuses the newest transcript-less row from the last two
hours for the instance, even if that row already finished. It preserves an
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
