import { createHash } from "node:crypto";

const MAX_TOOL_NAME_LENGTH = 64;

export function isMcpServerName(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name) && !["__proto__", "constructor", "prototype"].includes(name);
}

function sanitizeSegment(value: string, fallback: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : fallback;
}

/**
 * Builds a provider-safe tool name (`^[A-Za-z0-9_-]{1,64}$`) for an MCP tool.
 * When sanitization or truncation causes a collision or length overflow, a
 * deterministic hash suffix preserves uniqueness while `tools/call` still
 * sends the original MCP tool name.
 */
export function buildMcpToolName(
  serverName: string,
  rawToolName: string,
  used?: ReadonlySet<string>,
): string {
  const safeServer = sanitizeSegment(serverName, "server");
  const safeTool = sanitizeSegment(rawToolName, "tool");
  const prefix = `mcp__${safeServer}__`;
  const candidate = `${prefix}${safeTool}`;
  const needsHash =
    candidate.length > MAX_TOOL_NAME_LENGTH ||
    used?.has(candidate) === true;

  if (!needsHash) return candidate;

  const hash = createHash("sha256").update(`${serverName}\0${rawToolName}`).digest("hex").slice(0, 8);
  const baseWithHash = (suffix: string): string => {
    const budget = MAX_TOOL_NAME_LENGTH - suffix.length - 1;
    const head = candidate.slice(0, Math.max(1, budget));
    return `${head}_${suffix}`;
  };

  let resolved = baseWithHash(hash);
  let counter = 2;
  while (used?.has(resolved)) {
    resolved = baseWithHash(`${hash}_${counter}`);
    counter += 1;
  }
  return resolved;
}
