import { dirname, join, resolve } from "node:path";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import {
  McpConfigSchema,
  McpLifecycleConfigSchema,
  McpServerConfigSchema,
  normalizeRawMcpServer,
  type McpLifecycleConfig,
  type McpServerConfig,
} from "../config/loader";
import type { ResolvedConfigPaths } from "../config/paths";
import { updateMcpServer } from "../config/writer";
import { isMcpServerName } from "./names";

export type McpConfigScope = "global" | "project" | "config" | "external";
export type McpWritableScope = "global" | "project" | "config";
export const MCP_SCOPE_LABELS: Record<McpConfigScope, string> = {
  global: "Global",
  project: "Project",
  config: "Config file",
  external: "External",
};

type LayerFormat =
  | "orchivox-yaml"
  | "orchivox-json"
  | "mcp-servers"
  | "vscode-servers"
  | "opencode"
  | "claude-json";

interface Layer {
  path: string;
  scope: McpConfigScope;
  writable: boolean;
  label: string;
  format: LayerFormat;
  projectLevel: boolean;
}

interface Entry {
  config: McpServerConfig;
  raw: Record<string, unknown>;
  layer: Layer;
  missingEnv: string[];
}

export interface McpConfigDiagnostic {
  source: string;
  server?: string;
  message: string;
}

interface Snapshot {
  entries: Map<string, Entry>;
  lifecycle: McpLifecycleConfig;
  autoDiscover: boolean;
  diagnostics: McpConfigDiagnostic[];
}

type McpEdit = "add" | "configure" | "remove" | "enable" | "disable";

/** Strips `//` comments, `/* ... *\/` comments, and trailing commas outside JSON string literals. */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        out += ch;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  // Second pass: drop trailing commas immediately before } or ] outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const EXACT_ENV_RE = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/;

function resolveMcpEnvValue(
  value: unknown,
  cwd: string,
  env: Record<string, string | undefined>,
  missing: Set<string>,
): unknown {
  if (typeof value === "string") {
    const exact = EXACT_ENV_RE.exec(value);
    if (exact) {
      const name = exact[1] ?? exact[3]!;
      const fallback = exact[2];
      if (name === "workspaceFolder") return cwd;
      const resolved = env[name];
      if (resolved && resolved.length > 0) return resolved;
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return undefined;
    }
    return value.replace(PLACEHOLDER_RE, (_match, brName?: string, fallback?: string, openCodeName?: string) => {
      const name = brName ?? openCodeName ?? "";
      if (name === "workspaceFolder") return cwd;
      const resolved = env[name];
      if (resolved && resolved.length > 0) return resolved;
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return "";
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveMcpEnvValue(item, cwd, env, missing) ?? "");
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const resolved = resolveMcpEnvValue(entry, cwd, env, missing);
      if (resolved !== undefined) result[key] = resolved;
    }
    return result;
  }
  return value;
}

function sameFsPath(a: string, b: string): boolean {
  const normA = resolve(a).replace(/[\\/]+$/, "");
  const normB = resolve(b).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function extractRawServerMap(
  raw: unknown,
  format: LayerFormat,
  cwd: string,
): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  switch (format) {
    case "orchivox-yaml": {
      const mcp = raw.mcp;
      if (isRecord(mcp) && isRecord(mcp.servers)) return mcp.servers;
      return undefined;
    }
    case "orchivox-json": {
      if (isRecord(raw.mcpServers)) return raw.mcpServers;
      if (isRecord(raw.mcp) && isRecord(raw.mcp.servers)) return raw.mcp.servers;
      if (isRecord(raw.servers)) return raw.servers;
      return undefined;
    }
    case "mcp-servers": {
      if (isRecord(raw.mcpServers)) return raw.mcpServers;
      if (isRecord(raw.mcp) && isRecord(raw.mcp.servers)) return raw.mcp.servers;
      return undefined;
    }
    case "vscode-servers": {
      if (isRecord(raw.servers)) return raw.servers;
      if (isRecord(raw.mcpServers)) return raw.mcpServers;
      return undefined;
    }
    case "opencode": {
      const mcp = raw.mcp;
      if (!isRecord(mcp)) return undefined;
      if (isRecord(mcp.servers)) return mcp.servers;
      return mcp;
    }
    case "claude-json": {
      const combined: Record<string, unknown> = {};
      if (isRecord(raw.mcpServers)) Object.assign(combined, raw.mcpServers);
      if (isRecord(raw.projects)) {
        for (const [projectPath, projectEntry] of Object.entries(raw.projects)) {
          if (sameFsPath(projectPath, cwd) && isRecord(projectEntry) && isRecord(projectEntry.mcpServers)) {
            Object.assign(combined, projectEntry.mcpServers);
          }
        }
      }
      return Object.keys(combined).length > 0 ? combined : undefined;
    }
  }
}

export function parseMcpImportDocument(
  text: string,
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): {
  servers: Record<string, McpServerConfig>;
  rawEntries: Record<string, Record<string, unknown>>;
  errors: Array<{ server: string; message: string }>;
} {
  let raw: unknown;
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) raw = JSON.parse(stripJsonc(text));
  else raw = parseYaml(text);

  if (!isRecord(raw)) throw new Error("MCP import file must contain a JSON or YAML object.");
  let serverMap: Record<string, unknown> | undefined;
  if (isRecord(raw.mcpServers)) serverMap = raw.mcpServers;
  else if (isRecord(raw.servers)) serverMap = raw.servers;
  else if (isRecord(raw.mcp) && isRecord(raw.mcp.servers)) serverMap = raw.mcp.servers;
  else if (isRecord(raw.mcp)) serverMap = raw.mcp;
  else serverMap = raw;

  const servers: Record<string, McpServerConfig> = {};
  const rawEntries: Record<string, Record<string, unknown>> = {};
  const errors: Array<{ server: string; message: string }> = [];

  for (const [name, entry] of Object.entries(serverMap)) {
    if (name === "$schema" || !isRecord(entry)) continue;
    if (!isMcpServerName(name)) {
      errors.push({ server: name, message: "Invalid server name; use letters, numbers, _ or -." });
      continue;
    }
    const normalizedRaw = normalizeRawMcpServer(entry) ?? entry;
    const missing = new Set<string>();
    const substituted = resolveMcpEnvValue(normalizedRaw, cwd, env, missing);
    const parsed = McpServerConfigSchema.safeParse(substituted);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((issue) => `${issue.path.join(".") || "server"}: ${issue.message}`).join("; ");
      errors.push({ server: name, message: msg });
      continue;
    }
    servers[name] = parsed.data;
    rawEntries[name] = normalizedRaw;
  }
  return { servers, rawEntries, errors };
}

async function updateJsonMcpServer(
  filePath: string,
  name: string,
  update: (current: unknown) => Record<string, unknown> | undefined,
): Promise<void> {
  const file = Bun.file(filePath);
  let root: Record<string, unknown> = {};
  if (await file.exists()) {
    const parsed = JSON.parse(stripJsonc(await file.text()));
    if (!isRecord(parsed)) throw new Error(`Invalid JSON object in ${filePath}.`);
    root = parsed;
  }
  const containerKey = isRecord(root.mcpServers) || !isRecord(root.mcp) ? "mcpServers" : "mcp";
  let currentMap: Record<string, unknown>;
  if (containerKey === "mcpServers") {
    currentMap = isRecord(root.mcpServers) ? { ...root.mcpServers } : {};
  } else {
    const mcp = isRecord(root.mcp) ? { ...root.mcp } : {};
    currentMap = isRecord(mcp.servers) ? { ...mcp.servers } : {};
  }

  const nextValue = update(Object.hasOwn(currentMap, name) ? currentMap[name] : undefined);
  if (nextValue) currentMap[name] = nextValue;
  else delete currentMap[name];

  if (containerKey === "mcpServers") {
    root.mcpServers = currentMap;
  } else {
    const mcp = isRecord(root.mcp) ? { ...root.mcp } : {};
    mcp.servers = currentMap;
    root.mcp = mcp;
  }

  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(root, null, 2)}\n`, { encoding: "utf8" });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
}

export class McpConfigStore {
  readonly servers: Record<string, McpServerConfig> = Object.create(null);
  readonly addScopes: readonly McpWritableScope[];
  diagnostics: McpConfigDiagnostic[] = [];

  private readonly layers: Layer[];
  private readonly activePath: string;
  private readonly cwd: string;
  private readonly explicit: boolean;
  private readonly entries = new Map<string, Entry>();
  private readonly origins = new WeakMap<McpServerConfig, string>();

  constructor(
    paths: Pick<ResolvedConfigPaths, "configPath" | "configSource" | "globalConfigPath" | "globalMcpPath" | "projectMcpPath"> &
      Partial<Pick<ResolvedConfigPaths, "cwd" | "home" | "appData" | "configDir">>,
  ) {
    this.activePath = paths.configPath;
    this.cwd = paths.cwd ?? process.cwd();
    const home = paths.home ?? dirname(dirname(paths.globalConfigPath));
    const appData = paths.appData ?? (process.platform === "win32" ? join(home, "AppData", "Roaming") : process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config"));
    const configDir = paths.configDir ?? join(home, ".config");
    this.explicit = paths.configSource === "flag" || paths.configSource === "env";
    this.addScopes = this.explicit ? ["config"] : ["global", "project"];

    if (this.explicit) {
      this.layers = [
        {
          path: paths.configPath,
          scope: "config",
          writable: true,
          label: "Config file",
          format: paths.configPath.toLowerCase().endsWith(".json") ? "orchivox-json" : "orchivox-yaml",
          projectLevel: false,
        },
      ];
      return;
    }

    const rawLayers: Layer[] = [
      // External global layers (lowest precedence, read-only)
      { path: join(appData, "Claude", "claude_desktop_config.json"), scope: "external", writable: false, label: "External · Claude Desktop", format: "mcp-servers", projectLevel: false },
      { path: join(home, ".claude.json"), scope: "external", writable: false, label: "External · Claude Code", format: "claude-json", projectLevel: false },
      { path: join(home, ".cursor", "mcp.json"), scope: "external", writable: false, label: "External · Cursor", format: "mcp-servers", projectLevel: false },
      { path: join(configDir, "opencode", "opencode.json"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: false },
      { path: join(configDir, "opencode", "opencode.jsonc"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: false },
      { path: join(home, ".pi", "agent", "mcp.json"), scope: "external", writable: false, label: "External · Pi", format: "mcp-servers", projectLevel: false },
      { path: join(home, ".omp", "agent", "mcp.json"), scope: "external", writable: false, label: "External · OMP", format: "mcp-servers", projectLevel: false },
      { path: join(home, ".gemini", "antigravity", "mcp_config.json"), scope: "external", writable: false, label: "External · Antigravity", format: "mcp-servers", projectLevel: false },
      { path: join(home, ".gemini", "settings.json"), scope: "external", writable: false, label: "External · Gemini", format: "mcp-servers", projectLevel: false },
      { path: join(home, ".mcp.json"), scope: "external", writable: false, label: "External · .mcp.json", format: "mcp-servers", projectLevel: false },

      // Orchivox global layers (writable; globalMcpPath must remain last global layer for `add`)
      { path: paths.globalConfigPath, scope: "global", writable: true, label: "Global", format: "orchivox-yaml", projectLevel: false },
      { path: join(dirname(paths.globalMcpPath), "mcp.json"), scope: "global", writable: true, label: "Global", format: "orchivox-json", projectLevel: false },
      { path: paths.globalMcpPath, scope: "global", writable: true, label: "Global", format: "orchivox-yaml", projectLevel: false },

      // External project layers (read-only)
      { path: join(this.cwd, ".vscode", "mcp.json"), scope: "external", writable: false, label: "External · VS Code", format: "vscode-servers", projectLevel: true },
      { path: join(this.cwd, ".cursor", "mcp.json"), scope: "external", writable: false, label: "External · Cursor", format: "mcp-servers", projectLevel: true },
      { path: join(this.cwd, "opencode.json"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: true },
      { path: join(this.cwd, "opencode.jsonc"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: true },
      { path: join(this.cwd, ".opencode", "opencode.json"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: true },
      { path: join(this.cwd, ".opencode", "opencode.jsonc"), scope: "external", writable: false, label: "External · OpenCode", format: "opencode", projectLevel: true },
      { path: join(this.cwd, ".pi", "mcp.json"), scope: "external", writable: false, label: "External · Pi", format: "mcp-servers", projectLevel: true },
      { path: join(this.cwd, ".omp", "mcp.json"), scope: "external", writable: false, label: "External · OMP", format: "mcp-servers", projectLevel: true },
      { path: join(this.cwd, ".mcp.json"), scope: "external", writable: false, label: "External · .mcp.json", format: "mcp-servers", projectLevel: true },

      // Orchivox project layers (writable; projectMcpPath must remain last project layer for `add --project`)
      ...(paths.configSource === "project" && paths.configPath !== paths.globalConfigPath
        ? [{ path: paths.configPath, scope: "project" as const, writable: true, label: "Project", format: "orchivox-yaml" as const, projectLevel: true }]
        : []),
      { path: join(dirname(paths.projectMcpPath), "mcp.json"), scope: "project", writable: true, label: "Project", format: "orchivox-json", projectLevel: true },
      { path: paths.projectMcpPath, scope: "project", writable: true, label: "Project", format: "orchivox-yaml", projectLevel: true },
    ];

    // Deduplicate identical filesystem paths while keeping the later (higher-precedence) descriptor.
    const deduped: Layer[] = [];
    for (const layer of rawLayers) {
      const existingIndex = deduped.findIndex((candidate) => sameFsPath(candidate.path, layer.path));
      if (existingIndex >= 0) deduped.splice(existingIndex, 1);
      deduped.push(layer);
    }
    this.layers = deduped;
  }

  scope(name: string): McpConfigScope | undefined { return this.entries.get(name)?.layer.scope; }
  sourceLabel(name: string): string { return this.entries.get(name)?.layer.label ?? "Config"; }
  sourcePath(name: string): string | undefined { return this.entries.get(name)?.layer.path; }
  missingEnvVars(name: string): string[] { return [...(this.entries.get(name)?.missingEnv ?? [])]; }
  pathFor(config: McpServerConfig): string | undefined { return this.origins.get(config); }

  async read(env: Record<string, string | undefined> = process.env): Promise<Snapshot> {
    const diagnostics: McpConfigDiagnostic[] = [];
    const layerDocs = await Promise.all(
      this.layers.map(async (layer) => {
        const file = Bun.file(layer.path);
        if (!(await file.exists())) return undefined;
        let text: string;
        try {
          text = await file.text();
        } catch (error) {
          diagnostics.push({ source: layer.path, message: error instanceof Error ? error.message : String(error) });
          return undefined;
        }
        let raw: unknown;
        try {
          if (layer.format === "orchivox-yaml") raw = parseYaml(text);
          else raw = JSON.parse(stripJsonc(text));
        } catch (error) {
          diagnostics.push({
            source: layer.path,
            message: `Invalid ${layer.format === "orchivox-yaml" ? "YAML" : "JSON"} in ${layer.path}: ${error instanceof Error ? error.message : String(error)}`,
          });
          return undefined;
        }
        return raw;
      }),
    );

    let autoDiscover = true;
    for (const [index, layer] of this.layers.entries()) {
      if (layer.scope === "external") continue;
      const raw = layerDocs[index];
      if (!isRecord(raw)) continue;
      const mcp = isRecord(raw.mcp) ? raw.mcp : undefined;
      if (mcp && typeof mcp.auto_discover === "boolean") autoDiscover = mcp.auto_discover;
      else if (typeof raw.auto_discover === "boolean") autoDiscover = raw.auto_discover;
    }

    const entries = new Map<string, Entry>();
    let lifecycle = McpLifecycleConfigSchema.parse({});

    for (const [index, layer] of this.layers.entries()) {
      if (layer.scope === "external" && !autoDiscover) continue;
      const raw = layerDocs[index];
      if (raw === undefined) continue;

      if (layer.path === this.activePath && isRecord(raw) && isRecord(raw.mcp) && raw.mcp.lifecycle !== undefined) {
        const parsedLifecycle = McpConfigSchema.shape.lifecycle.safeParse(raw.mcp.lifecycle);
        if (parsedLifecycle.success) lifecycle = parsedLifecycle.data;
        else diagnostics.push({ source: layer.path, message: "Invalid mcp.lifecycle configuration; using defaults." });
      }

      const rawMap = extractRawServerMap(raw, layer.format, this.cwd);
      if (!rawMap) continue;

      for (const [name, rawEntry] of Object.entries(rawMap)) {
        if (name === "$schema" || !isRecord(rawEntry)) continue;
        if (!isMcpServerName(name)) {
          diagnostics.push({
            source: layer.path,
            server: name,
            message: `Skipped MCP server "${name}": name must use letters, numbers, _ or -.`,
          });
          continue;
        }
        const normalizedRaw = normalizeRawMcpServer(rawEntry) ?? rawEntry;
        const missing = new Set<string>();
        const substituted = resolveMcpEnvValue(normalizedRaw, this.cwd, env, missing);
        const result = McpServerConfigSchema.safeParse(substituted);
        if (!result.success) {
          const fields = result.error.issues.map((issue) => `${issue.path.join(".") || "mcp"}: ${issue.message}`).join("; ");
          diagnostics.push({
            source: layer.path,
            server: name,
            message: `Invalid MCP server "${name}" in ${layer.path} (${fields}).`,
          });
          continue;
        }
        this.origins.set(result.data, layer.path);
        entries.set(name, {
          config: result.data,
          raw: normalizedRaw,
          layer,
          missingEnv: [...missing].sort(),
        });
      }
    }

    return { entries, lifecycle, autoDiscover, diagnostics };
  }

  apply(snapshot: Snapshot, names = [...new Set([...this.entries.keys(), ...snapshot.entries.keys()])]): void {
    this.diagnostics = snapshot.diagnostics;
    for (const name of names) {
      const entry = snapshot.entries.get(name);
      if (entry) {
        this.entries.set(name, entry);
        this.servers[name] = entry.config;
      } else {
        this.entries.delete(name);
        delete this.servers[name];
      }
    }
  }

  async edit(action: McpEdit, name: string, options: {
    scope?: McpConfigScope;
    patch?: Record<string, unknown>;
  } = {}): Promise<Layer> {
    const requestedScope: McpWritableScope =
      options.scope && options.scope !== "external" ? options.scope : this.addScopes[0];
    const existing = this.entries.get(name);
    let layer: Layer | undefined;

    if (action === "add") {
      layer = this.layers.findLast((candidate) => candidate.scope === requestedScope && candidate.writable);
      if (existing?.layer.scope === requestedScope) throw alreadyExists(name, requestedScope);
    } else if (existing?.layer.scope === "external") {
      if (action === "remove") {
        throw new Error(
          `MCP server ${name} is configured in ${existing.layer.label} (${existing.layer.path}). Use /mcp disable ${name} to disable it in Orchivox, or remove it from that file.`,
        );
      }
      // Override external entries inside Orchivox's own config without modifying the external harness file.
      const targetScope: McpWritableScope = this.explicit
        ? "config"
        : existing.layer.projectLevel
          ? "project"
          : "global";
      layer = this.layers.findLast((candidate) => candidate.scope === targetScope && candidate.writable);
    } else {
      layer = existing?.layer;
    }

    if (!layer || !layer.writable) {
      throw new Error(action === "add" ? "That MCP scope is unavailable with the selected config file." : `Unknown MCP server: ${name}`);
    }

    const computeNext = (current: unknown): Record<string, unknown> | undefined => {
      if (action === "add" && current !== undefined) throw alreadyExists(name, requestedScope);
      if (action !== "add" && existing?.layer.scope !== "external" && (!current || typeof current !== "object" || Array.isArray(current))) {
        throw new Error(`MCP server ${name} changed on disk. Run /mcp reload ${name}.`);
      }
      if (action === "remove") return undefined;

      const base =
        existing?.layer.scope === "external" && current === undefined
          ? buildOverrideSeed(existing.raw)
          : (current as Record<string, unknown> | undefined);

      const next = {
        ...base,
        ...(action === "enable" || action === "disable" ? { enabled: action === "enable" } : options.patch),
      };
      if (next.transport === undefined && typeof next.url === "string" && next.command === undefined) next.transport = "http";
      const missing = new Set<string>();
      const substituted = resolveMcpEnvValue(normalizeRawMcpServer(next) ?? next, this.cwd, process.env, missing);
      if (!McpServerConfigSchema.safeParse(substituted).success) {
        throw new Error("Use an HTTP/SSE URL or a stdio command with an optional array of arguments.");
      }
      return next;
    };

    if (layer.format === "orchivox-json") {
      await updateJsonMcpServer(layer.path, name, computeNext);
    } else {
      await updateMcpServer(layer.path, name, computeNext);
    }
    return layer;
  }
}

function buildOverrideSeed(raw: Record<string, unknown>): Record<string, unknown> {
  const allowed = [
    "transport",
    "command",
    "args",
    "cwd",
    "url",
    "headers",
    "env",
    "connect_timeout_ms",
    "request_timeout_ms",
    "enabled",
    "include_tools",
    "exclude_tools",
    "allow_in_plan",
    "read_only_tools",
    "oauth",
  ] as const;
  const seed: Record<string, unknown> = {};
  for (const key of allowed) {
    if (raw[key] !== undefined) seed[key] = raw[key];
  }
  return seed;
}

function alreadyExists(name: string, scope: McpWritableScope): Error {
  return new Error(`MCP server ${name} already exists in ${MCP_SCOPE_LABELS[scope]}. Use /mcp configure ${name} <JSON>.`);
}
