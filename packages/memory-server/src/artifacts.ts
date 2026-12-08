type JsonObject = Record<string, unknown>;
export type Artifact = { name: unknown; url: unknown; type: unknown };

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function pythonTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function pythonType(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (isObject(value)) return "dict";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "str";
  return Number.isInteger(value) ? "int" : "float";
}

function iterable(value: unknown): Iterable<unknown> {
  if (Array.isArray(value) || typeof value === "string") return value;
  if (isObject(value)) return Object.keys(value);
  throw new Error(`'${pythonType(value)}' object is not iterable`);
}

export function buildArtifacts(metadata: JsonObject): Artifact[] {
  const artifacts: Artifact[] = [];
  const seen = new Set();
  function newUrl(url: unknown): boolean {
    if (!pythonTruthy(url)) return false;
    if (typeof url === "object") throw new Error(`unhashable type: '${pythonType(url)}'`);
    const key = typeof url === "boolean" ? Number(url) : url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  for (const item of iterable(
    Object.hasOwn(metadata, "related_items") ? metadata.related_items : [],
  )) {
    if (!isObject(item) || !newUrl(item.url)) continue;
    artifacts.push({
      name: Object.hasOwn(item, "name") ? item.name : item.url,
      url: item.url,
      type: Object.hasOwn(item, "type") ? item.type : "related",
    });
  }
  for (const pr of iterable(Object.hasOwn(metadata, "prs") ? metadata.prs : [])) {
    if (!isObject(pr)) throw new Error(`'${pythonType(pr)}' object has no attribute 'get'`);
    if (!newUrl(pr.url)) continue;
    const mr = pr.host === "gitlab";
    const number =
      pr.number === null
        ? "None"
        : pr.number === true
          ? "True"
          : pr.number === false
            ? "False"
            : (pr.number ?? "?");
    artifacts.push({
      name: `${mr ? "MR" : "PR"} #${number}`,
      url: pr.url,
      type: mr ? "merge_request" : "pull_request",
    });
  }
  return artifacts;
}
