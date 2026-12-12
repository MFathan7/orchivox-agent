import type { JsonSchemaObject } from "../types/schema";

const STRIPPED_KEYS = new Set(["$schema", "$id"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSchemaNode(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return [];
    seen.add(value);
    return value.map((entry) => sanitizeSchemaNode(entry, seen));
  }
  if (!isPlainRecord(value)) return value;
  if (seen.has(value)) return {};
  seen.add(value);

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (STRIPPED_KEYS.has(key) || entry === undefined) continue;
    output[key] = sanitizeSchemaNode(entry, seen);
  }
  return output;
}

/**
 * Normalizes an MCP tool `inputSchema` so OpenAI, Anthropic, Gemini, and Ollama
 * tool definitions always receive a valid object JSON Schema without `$schema`/`$id`
 * metadata that strict provider validators reject.
 */
export function normalizeMcpInputSchema(schema: unknown): JsonSchemaObject {
  const sanitized = isPlainRecord(schema) ? (sanitizeSchemaNode(schema, new WeakSet()) as JsonSchemaObject) : {};
  const result: JsonSchemaObject = { ...sanitized };
  if (result.type === undefined) {
    result.type = "object";
  }
  if (result.type === "object" && !isPlainRecord(result.properties)) {
    result.properties = {};
  }
  return result;
}
