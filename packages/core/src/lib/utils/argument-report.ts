/**
 * Tool-argument refusal text.
 *
 * pi validates a tool call against its schema and reports the failure in
 * schema terms: an out-of-list value says "must be equal to one of the allowed
 * values", a missing required field says "must have required properties
 * decision". Neither names the values, so the model that guessed one learns
 * nothing it can act on and guesses again.
 *
 * The accepted values, and the sentence explaining a required field, are
 * already in the schema. This module reads them from there at the moment the
 * refusal is built: no list is written twice, so no copy can drift from the
 * one the validator enforces.
 *
 * Seat: a tool's `prepareArguments`. pi calls it first, inside the same
 * guarded block as its own schema validation, so a throw here is what the
 * model reads — and the schema stays exactly as strict as it was. The checks
 * below are equivalences, not relaxations: a call refused here is one pi would
 * have refused too, only with a message the model can use.
 *
 * Scope is the top level of the argument object. A nested list is left to pi
 * rather than described from a guess about its parent.
 */

/** A schema node, as far as this module needs to read it. */
interface SchemaNode {
  const?: unknown;
  enum?: unknown;
  anyOf?: unknown;
  oneOf?: unknown;
  description?: unknown;
  properties?: unknown;
  required?: unknown;
  [keyword: string]: unknown;
}

function nodeOf(value: unknown): SchemaNode | undefined {
  return value && typeof value === "object" ? (value as SchemaNode) : undefined;
}

/**
 * The values a schema node accepts, read from the node.
 *
 * A single-valued node (`const`, which is what `Type.Literal` builds) yields
 * one value; an `enum` yields its list; a union of those yields all of them.
 * A node that constrains nothing yields no values, and the caller then leaves
 * the message to pi.
 */
export function acceptedValues(node: unknown): string[] {
  const schema = nodeOf(node);
  if (!schema) return [];
  if (typeof schema.const === "string") return [schema.const];
  if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string")) {
    return [...new Set(schema.enum as string[])];
  }
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (!branches) return [];
  return [...new Set(branches.flatMap((branch) => acceptedValues(branch)))];
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

/** The type label a schema node declares, reading a union as `a | b`. */
function schemaType(node: unknown): string {
  const schema = nodeOf(node);
  if (!schema) return "unknown";
  if (typeof schema.type === "string") return schema.type;
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (branches) {
    const types = [...new Set(branches.map((branch) => schemaType(branch)))];
    return types.length > 0 ? types.join(" | ") : "unknown";
  }
  if (Array.isArray(schema.enum)) {
    const types = [...new Set(schema.enum.map((value) => typeof value))];
    return types.join(" | ") || "unknown";
  }
  if (schema.const !== undefined) return typeof schema.const;
  return "unknown";
}

/**
 * One line naming every parameter the schema declares, as
 * `name: type (required|optional)`, read from its `properties` and `required`.
 * A tool's schema is the only copy of this list, so a refusal built from it
 * never names a parameter the validator would reject or omits one it accepts.
 */
export function expectedParameters(schema: unknown): string {
  const root = nodeOf(schema);
  const properties = nodeOf(root?.properties);
  if (!root || !properties) return "none";
  const required = new Set(
    Array.isArray(root.required)
      ? root.required.filter((key): key is string => typeof key === "string")
      : [],
  );
  const names = Object.keys(properties);
  if (names.length === 0) return "none";
  return names
    .map(
      (name) =>
        `${name}: ${schemaType(properties[name])} (${required.has(name) ? "required" : "optional"})`,
    )
    .join(", ");
}

/**
 * Throw the refusal a model can act on, when this module can say more than the
 * validator does. Returns silently otherwise, leaving pi's own message intact.
 *
 * `schema` is the same object the tool declares as its `parameters`, and
 * `args` the arguments the call carried.
 */
export function checkArgumentValues(toolName: string, schema: unknown, args: unknown): void {
  const root = nodeOf(schema);
  const properties = nodeOf(root?.properties);
  const input = nodeOf(args);
  if (!root || !properties || !input) return;

  // A required field with a stated purpose: say both, once, and name every
  // parameter the tool declares so the model can correct the whole call.
  if (Array.isArray(root.required)) {
    for (const key of root.required) {
      if (typeof key !== "string") continue;
      const value = (input as Record<string, unknown>)[key];
      if (value !== undefined && value !== null) continue;
      const purpose = nodeOf(properties[key])?.description;
      const purposeText = typeof purpose === "string" && purpose.length > 0 ? ` (${purpose})` : "";
      throw new Error(
        `${toolName}: ${key} is required${purposeText}. Parameters: ${expectedParameters(schema)}`,
      );
    }
  }

  // A key the schema does not declare: name it and every parameter it does.
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
    throw new Error(
      `${toolName}: unknown argument ${key}. Parameters: ${expectedParameters(schema)}`,
    );
  }

  // A value outside its declared list: name the list.
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (typeof raw !== "string") continue;
    const values = acceptedValues(properties[key]);
    if (values.length === 0 || values.includes(raw)) continue;
    throw new Error(
      `${toolName}: ${key} ${quoted(raw)} is not accepted. Accepted: ${values
        .map(quoted)
        .join(", ")}`,
    );
  }
}
