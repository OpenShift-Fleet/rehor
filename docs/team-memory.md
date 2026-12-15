# Team Memory

The read-only Team Memory MCP (`memory_search` and `memory_list` on the readonly port) shipped with the retired Python memory server and was removed with it (REHOR-305). The TypeScript memory server does not expose it: the readonly port (`:8081`) serves only `GET /health` and the `/api/task-outcomes/*` endpoints, and the latter require the `X-API-Key` header matching `READONLY_API_KEY` (see `packages/memory-server/src/readonly.ts`).

The memory tools themselves (`memory_search`, `memory_list`, `memory_store`, `memory_delete`) are still available, but only on the internal bot MCP on the main port (`:8080`):

- **Full bot MCP** (`:8080`): ClusterIP only; NetworkPolicy allows bot pods. No auth (trusted network). The checked-in dashboard Route reaches this port only through an oauth-proxy sidecar, so human traffic arrives via SSO, never raw `:8080`. Do **not** point human sessions at it — that surface also includes write and task tools.
- Start it locally with `make memory-server` (root compose: `postgres` + `memory-server`). The MCP endpoint is streamable HTTP at `http://localhost:8080/mcp`, the same surface the bot uses via `BOT_MEMORY_URL`.
- Migrating from the pre-REHOR-305 standalone stack: stop the old project first (`docker compose -p memory-server down`, without `-v`) or its Postgres keeps holding the `memory-server_pgdata` volume and its memory server keeps ports 8080/8081. The volume is now owned by the root compose project under the same name, so `docker compose down -v` from the root project deletes it; plain `down` keeps it.
