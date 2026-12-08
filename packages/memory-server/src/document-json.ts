// Node 22 exposes these JSON APIs even though our TS lib target is ES2022.
const json = JSON as unknown as {
  parse(
    text: string,
    reviver: (this: object, key: string, value: unknown, context: { source?: string }) => unknown,
  ): unknown;
  rawJSON(text: string): object;
};

export function readDocumentJson(text: string): unknown {
  // JSONB written by Python can contain integers beyond Number's precision.
  // Keep the database's number tokens intact when the SDK serializes the reply.
  return json.parse(text, (_key, value, { source }) =>
    typeof value === "number" && source !== undefined ? json.rawJSON(source) : value,
  );
}

const maxExactInteger = 2 ** 53;
const floatToken = /[.eE]/;

function exactInteger(value: number, source: string): boolean {
  return Math.abs(value) <= maxExactInteger && (source === String(value) || source === "-0");
}

function decimalKey(token: string): string {
  const [mantissa, exponent = "0"] = token.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [whole, fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  return `${negative ? "-" : ""}${coefficient}e${Number(exponent) - fraction.length + digits.length - coefficient.length}`;
}

function pythonFloat(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 1e16 || (magnitude > 0 && magnitude < 1e-4)) return value.toExponential();
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseMcpJson(text: string) {
  // Track tokens by their immediate holder, preserving last-key-wins for duplicate keys.
  const sources = new WeakMap<object, Map<string, string>>();
  const body = json.parse(text, function (key, value, { source }) {
    if (typeof value === "number" && source !== undefined) {
      const numbers = sources.get(this) ?? new Map<string, string>();
      numbers.set(key, source);
      sources.set(this, numbers);
    }
    return value;
  });

  function check(message: unknown): string | undefined {
    if (!isObject(message) || message.jsonrpc !== "2.0" || message.method !== "tools/call") return;
    const { params } = message;
    if (!isObject(params) || !isObject(params.arguments)) return;
    const name = params.name;
    if (
      name !== "task_document_create" &&
      name !== "task_document_update" &&
      name !== "task_document_delete"
    )
      return;
    const args = params.arguments;
    const reject = (detail: string) => `Invalid request parameters for ${name}: ${detail}`;
    for (const key of name === "task_document_create" ? [] : ["expected_id", "expected_revision"]) {
      const source = sources.get(args)?.get(key);
      if (source === undefined) continue;
      if (floatToken.test(source)) return reject(`${key} must be an integer`);
      if (!exactInteger(Number(source), source))
        return reject(`${key} must be an integer within ±2^53`);
    }
    if (name === "task_document_delete") return;
    // The Python guard visits all arguments (even unknown ones), not just data.
    // Walk iteratively so nested payloads cannot overflow this check's stack.
    const pending: object[] = [args];
    while (pending.length) {
      const holder = pending.pop() as Record<string, unknown>;
      for (const [key, value] of Object.entries(holder)) {
        if (value && typeof value === "object") pending.push(value);
        const source = sources.get(holder)?.get(key);
        if (source === undefined) continue;
        const number = Number(source);
        if (!floatToken.test(source)) {
          if (!exactInteger(number, source))
            return reject(
              "integers in document data must be within ±2^53; send precision-sensitive values as strings",
            );
          continue;
        }
        const roundTrip = pythonFloat(number);
        if (!Number.isFinite(number) || decimalKey(source) !== decimalKey(roundTrip)) {
          return reject(
            "numbers in document data must round-trip exactly through IEEE 754 doubles as decimal values (values like 1e400, 1e-400 or beyond-double-precision decimals would be silently changed); send precision-sensitive values as strings",
          );
        }
        // Preserve Python's JSONB numeric scale, including integral floats.
        holder[key] = json.rawJSON(roundTrip);
      }
    }
  }
  for (const message of Array.isArray(body) ? body : [body]) {
    const rejection = check(message);
    if (rejection) return { body, rejection };
  }
  return { body, rejection: undefined };
}
