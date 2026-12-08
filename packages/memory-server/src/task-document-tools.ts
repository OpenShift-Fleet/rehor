import type { CallToolResult } from "@modelcontextprotocol/server";
import pg, { type Pool, type PoolClient, type QueryResultRow } from "pg";
import { z } from "zod";
import { databaseTypes, inTransaction } from "./db.js";
import { readDocumentJson } from "./document-json.js";
import type { createToolRegistry } from "./tools.js";

const columns = "id, name, data, revision, created_at, updated_at";
const metaColumns = "id, name, revision, created_at, updated_at";
const findTaskSql = "SELECT id FROM tasks WHERE external_key = $1 AND source_type = $2";
const documentTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format = "text") {
    if (format === "text") {
      if (oid === pg.types.builtins.JSONB) return readDocumentJson;
      if (oid === pg.types.builtins.INT8) return (id: string) => id;
    }
    return databaseTypes.getTypeParser?.(oid, format) ?? pg.types.getTypeParser(oid, format);
  },
};

const identity = { external_key: z.string(), source_type: z.string().default("jira") };
const named = { ...identity, name: z.string() };
// MCP already supplies decoded JSON. Don't rebuild arbitrary objects or strip their keys.
const data = z
  .unknown()
  .nonoptional()
  .meta({
    type: ["array", "boolean", "integer", "number", "object", "string", "null"],
  });
const strip = (value: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Python strip treats these separators as whitespace.
  value.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, "");
const expected = z
  .union([z.number().refine(Number.isInteger), z.string().regex(/^[+-]?\d+$/), z.null()])
  .prefault(null)
  .transform((value) => (value === null ? null : BigInt(value)))
  // Advertise Python's int | None schema, not Pydantic's coercion rules.
  .meta({ type: ["integer", "null"], default: null, anyOf: undefined });
const guards = { expected_id: expected, expected_revision: expected };
const externalKeyHelp = "external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345').";
const sourceTypeHelp =
  "source_type: Source system — 'jira', 'github', 'gitlab', 'manual'. Defaults to 'jira'.";
const generationHelp = `expected_revision guards the data version; expected_id guards the record generation —
delete + recreate of the same name starts a new record (new id, revision restarts at 1),
which expected_revision alone cannot detect but expected_id rejects atomically.`;

function result(value: object, wrap = false): CallToolResult {
  return {
    isError: false,
    content:
      Array.isArray(value) && !value.length ? [] : [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: wrap ? { result: value } : value,
    ...(wrap && { _meta: { fastmcp: { wrap_result: true } } }),
  };
}

function validateName(name: string): string {
  name = strip(name);
  if (!name) throw new Error("name must not be empty");
  if (Array.from(name).length > 200) throw new Error("name must be at most 200 characters");
  return name;
}

function taskIdentity({
  external_key,
  source_type,
}: {
  external_key: string;
  source_type: string;
}) {
  if (!strip(external_key)) throw new Error("external_key must not be empty");
  if (!strip(source_type)) throw new Error("source_type must not be empty");
  return { external_key, source_type };
}

type Identity = ReturnType<typeof taskIdentity>;
type NamedDocument = Identity & { name: string };
type DocumentMeta = {
  id: string;
  name: string;
  revision: number;
  created_at: string;
  updated_at: string;
};
type DocumentRow = DocumentMeta & { data: unknown };
type Guards = { expected_id: bigint | null; expected_revision: bigint | null };
const wireRow = <T extends DocumentMeta>(row: T) => ({ ...row, id: readDocumentJson(row.id) });

function dumpData(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    for (const text of typeof item === "string" ? [key, item] : [key]) {
      if (text.includes("\0"))
        throw new Error("document data contains a NUL character (U+0000), which cannot be stored");
      if (/[\uD800-\uDFFF]/u.test(text))
        throw new Error(
          "document data contains an unpaired Unicode surrogate, which cannot be stored",
        );
    }
    return item;
  });
}

const taskLabel = ({ external_key, source_type }: Identity) =>
  `${external_key} (source_type=${source_type})`;
const documentLabel = (doc: NamedDocument) =>
  `task document '${doc.name}' for task ${taskLabel(doc)}`;

function validateGuards({ expected_id, expected_revision }: Guards): void {
  for (const [key, value] of Object.entries({ expected_id, expected_revision })) {
    if (value !== null && value < 1n) throw new Error(`${key} must be a positive integer`);
  }
}

function checkExpected(
  row: DocumentMeta,
  doc: NamedDocument,
  { expected_id, expected_revision }: Guards,
): void {
  const retry = "; re-read with task_document_get and retry";
  if (expected_id !== null && BigInt(row.id) !== expected_id) {
    throw documentError(
      `Document conflict on ${documentLabel(doc)}: expected id ${expected_id}, current id is ${row.id} (the document was deleted and recreated)${retry}`,
    );
  }
  if (expected_revision !== null && BigInt(row.revision) !== expected_revision) {
    throw documentError(
      `Revision conflict on ${documentLabel(doc)}: expected revision ${expected_revision}, current revision is ${row.revision}${retry}`,
    );
  }
}

const { DatabaseError } = pg;
const domainErrors = new WeakSet<Error>();

function documentError(message: string): Error {
  const error = new Error(message);
  domainErrors.add(error);
  return error;
}

// PostgreSQL errors can include fragments of JSONB. Never retain the cause.
async function databaseCall<T>(work: () => Promise<T>, create?: NamedDocument): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && domainErrors.has(error)) throw error;
    if (create && error instanceof DatabaseError && error.code === "23505") {
      throw new Error(
        `Task document '${create.name}' already exists for task ${taskLabel(create)}; use task_document_update to replace its data`,
      );
    }
    throw new Error("Internal Server Error");
  }
}

function query<Row extends QueryResultRow>(
  conn: Pool | PoolClient,
  text: string,
  values: unknown[],
) {
  return conn.query<Row>({ text, values, types: documentTypes });
}

async function findTask(conn: Pool | PoolClient, task: Identity, lock = false): Promise<number> {
  const {
    rows: [row],
  } = await query<{ id: number }>(
    conn,
    lock
      ? "SELECT id FROM tasks WHERE external_key = $1 AND source_type = $2 FOR UPDATE"
      : findTaskSql,
    [task.external_key, task.source_type],
  );
  if (!row)
    throw documentError(`Task ${task.external_key} not found (source_type=${task.source_type})`);
  return row.id;
}

async function mutateDocument<T>(
  pool: Pool,
  doc: NamedDocument,
  guards: Guards,
  mutate: (conn: PoolClient, taskId: number) => Promise<T>,
): Promise<T> {
  return databaseCall(() =>
    inTransaction(pool, async (conn) => {
      const taskId = await findTask(conn, doc, true);
      const {
        rows: [row],
      } = await query<DocumentMeta>(
        conn,
        `SELECT ${metaColumns} FROM task_documents WHERE task_id = $1 AND name = $2 FOR UPDATE`,
        [taskId, doc.name],
      );
      if (!row)
        throw documentError(`Task document '${doc.name}' not found for task ${taskLabel(doc)}`);
      checkExpected(row, doc, guards);
      return mutate(conn, taskId);
    }),
  );
}

export function registerTaskDocumentTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
): void {
  tools.register({
    name: "task_document_create",
    description: `Store a durable JSON document on a task. Persists through archival; never auto-expired.
Fails if a document with the same name already exists — use task_document_update to change it.
${externalKeyHelp}
name: Document name, unique per task (max 200 chars).
data: Arbitrary valid JSON — object, array, string, number, boolean or null.
    Integers are exact (arbitrary precision); floats must be exactly representable
    as IEEE 754 doubles — others (1e400, 1e-400, beyond-double-precision decimals)
    are rejected at the transport boundary. Send precision-sensitive values as strings.
${sourceTypeHelp}
Never store credentials, tokens or secrets in documents.`,
    schema: z.strictObject({ ...named, data }),
    async handler(args) {
      const name = validateName(args.name);
      const task = taskIdentity(args);
      const payload = dumpData(args.data);
      const row = await databaseCall(
        () =>
          inTransaction(pool, async (conn) => {
            const id = await findTask(conn, task, true);
            const { rows } = await query<DocumentRow>(
              conn,
              `INSERT INTO task_documents (task_id, name, data) VALUES ($1, $2, $3::jsonb) RETURNING ${columns}`,
              [id, name, payload],
            );
            return rows[0];
          }),
        { ...task, name },
      );
      return result({ ...wireRow(row), ...task });
    },
  });
  tools.register({
    name: "task_document_get",
    description: `Read one task document, including its full data content.
${externalKeyHelp}
name: Document name.
${sourceTypeHelp}`,
    schema: z.strictObject(named),
    async handler(args) {
      const name = validateName(args.name);
      const task = taskIdentity(args);
      return databaseCall(async () => {
        const {
          rows: [row],
        } = await query<DocumentRow>(
          pool,
          `SELECT ${columns} FROM task_documents WHERE task_id = (SELECT id FROM tasks WHERE external_key = $1 AND source_type = $2) AND name = $3`,
          [task.external_key, task.source_type, name],
        );
        if (!row) {
          await findTask(pool, task);
          throw documentError(`Task document '${name}' not found for task ${taskLabel(task)}`);
        }
        return result({ ...wireRow(row), ...task });
      });
    },
  });
  tools.register({
    name: "task_document_list",
    description: `List document names and metadata for a task — no data content. Use task_document_get to read one.
${externalKeyHelp}
${sourceTypeHelp}`,
    schema: z.strictObject(identity),
    handler(args) {
      const task = taskIdentity(args);
      return databaseCall(async () => {
        const id = await findTask(pool, task);
        const { rows } = await query<DocumentMeta>(
          pool,
          "SELECT id, name, revision, created_at, updated_at FROM task_documents WHERE task_id = $1 ORDER BY name",
          [id],
        );
        return result(rows.map(wireRow), true);
      });
    },
  });
  tools.register({
    name: "task_document_update",
    description: `Replace a task document's data wholesale (no merge). Revision increments on every update.
Omit expected_revision/expected_id for plain last-writer-wins update; pass both from your
last read to fail instead of silently overwriting a concurrent writer's change.
${generationHelp}
${externalKeyHelp}
name: Document name.
data: Arbitrary valid JSON replacing the previous content.
    Integers exact; floats must be exactly representable IEEE 754 doubles (others
    rejected at the transport boundary); send precision-sensitive values as strings.
${sourceTypeHelp}
expected_revision: Optional revision you last read; update fails on mismatch.
expected_id: Optional record id you last read; update fails if the record was recreated.
Never store credentials, tokens or secrets in documents.`,
    schema: z.strictObject({ ...named, ...guards, data }),
    async handler(args) {
      validateGuards(args);
      const name = validateName(args.name);
      const task = taskIdentity(args);
      const payload = dumpData(args.data);
      const row = await mutateDocument(pool, { ...task, name }, args, async (conn, id) => {
        const { rows } = await query<DocumentRow>(
          conn,
          `UPDATE task_documents SET data = $3::jsonb, revision = revision + 1, updated_at = NOW() WHERE task_id = $1 AND name = $2 RETURNING ${columns}`,
          [id, name, payload],
        );
        return rows[0];
      });
      return result({ ...wireRow(row), ...task });
    },
  });
  tools.register({
    name: "task_document_delete",
    description: `Explicitly delete a task document. Not performed automatically on archival.
Omit expected_revision/expected_id for plain delete; pass both from your last read to fail
instead of deleting data changed by a concurrent writer.
${generationHelp}
${externalKeyHelp}
name: Document name.
${sourceTypeHelp}
expected_revision: Optional revision you last read; delete fails on mismatch.
expected_id: Optional record id you last read; delete fails if the record was recreated.`,
    schema: z.strictObject({ ...named, ...guards }),
    async handler(args) {
      validateGuards(args);
      const name = validateName(args.name);
      const task = taskIdentity(args);
      const row = await mutateDocument(pool, { ...task, name }, args, async (conn, id) => {
        const { rows } = await query<DocumentMeta>(
          conn,
          "DELETE FROM task_documents WHERE task_id = $1 AND name = $2 RETURNING id, name, revision, created_at, updated_at",
          [id, name],
        );
        return rows[0];
      });
      return result({ ...wireRow(row), ...task, deleted: true });
    },
  });
}
