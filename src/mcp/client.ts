import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import { McpLifecycleConfigSchema, type McpLifecycleConfig, type McpServerConfig } from "../config/loader";
import type { AgentTool, ToolRegistry } from "../tools/registry";
import type { JsonSchemaObject } from "../types/schema";
import { McpSchemaValidator } from "./schema-validator";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import {
  McpError,
  ErrorCode,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { McpToolResultEnvelopeSchema, mcpToolOutput } from "./tool-result";
import { catalogTools, queryMcpCatalog, mcpRequestFailure, type McpCapabilities, type McpCatalogQuery } from "./catalog";
import { currentTurnContext } from "../agent/turn-context";
import type { ToolOutput, ToolProgress } from "../types/tool-output";
import type { SkillRegistry } from "../agent/skills";
import { DEFAULT_MAX_BYTES } from "../tools/output-budget";
import { McpAuthManager, McpLoginRequired } from "./auth";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { McpCatalogCache, McpToolInfoSchema, catalogHash, mcpCacheIdentity, type McpToolInfo } from "./cache";
import { McpConnectionPool, McpConnectionReplaced, McpConnectionTimeout, McpProgressRelay, McpManagedTransport } from "./lifecycle";
import { buildMcpToolName } from "./names";
import { normalizeMcpInputSchema } from "./schema-normalize";
export { mcpToolOutput } from "./tool-result";

export interface McpConnectionReport {
  connected: Array<{ server: string; tools: string[] }>;
  failed: Array<{ server: string; error: string }>;
}

export interface McpPublishedToolInfo {
  publishedName: string;
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchemaObject;
  annotations?: McpToolInfo["annotations"];
  readOnly: boolean;
  allowInPlan: boolean;
}

interface Connection {
  name: string; config: McpServerConfig; identity: string; group: string; client: Client; controller: AbortController;
  phase: "connecting" | "connected" | "reconnecting" | "failed" | "disconnected";
  desired: boolean; attempt: number; toolsEpoch: number; resourcesEpoch: number; promptsEpoch: number; toolsStale: boolean;
  schemas: Map<string, string>; toolInfos: McpPublishedToolInfo[];
  timer?: ReturnType<typeof setTimeout>; refreshTimer?: ReturnType<typeof setTimeout>;
  connecting?: Promise<string[]>; refreshing?: Promise<void>; closing?: Promise<void>;
  transportFailed?: boolean;
}

const MAX_LOG_LINES = 120;
const MAX_LOG_BYTES = 16_384;

const McpListToolsEnvelopeSchema = z.object({
  tools: z.array(z.unknown()).default([]),
  nextCursor: z.string().optional(),
}).passthrough();

function matchesToolPatternList(patterns: readonly string[] | undefined, rawName: string, publishedName: string): boolean {
  if (!patterns || patterns.length === 0) return false;
  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    if (trimmed === rawName || trimmed === publishedName) return true;
    if (trimmed.includes("*")) {
      const escaped = trimmed.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      const regex = new RegExp(`^${escaped}$`);
      if (regex.test(rawName) || regex.test(publishedName)) return true;
    }
  }
  return false;
}

function isAuthFailureError(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    error instanceof McpLoginRequired ||
    Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 401)
  );
}

function isStreamableFallbackEligible(error: unknown): boolean {
  if (isAuthFailureError(error)) return false;
  if (error instanceof McpConnectionTimeout || error instanceof McpConnectionReplaced) return false;
  if (error instanceof StreamableHTTPError) {
    return error.code !== undefined && [400, 404, 405, 406, 415, 501].includes(error.code);
  }
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "number") {
    const code = (error as { code: number }).code;
    if ([400, 404, 405, 406, 415, 501].includes(code)) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(400|404|405|406|415|501)\b|invalid content[- ]type|method not allowed|not acceptable/i.test(message);
}

export type McpChangeKind = "lifecycle" | "log";

export class McpClientManager {
  private readonly registry: ToolRegistry;
  private readonly clients = new Map<string, Client>();
  private readonly tools = new Map<string, string[]>();
  private readonly failures = new Map<string, string>();
  private readonly pending = new Set<Client>();
  private readonly connections = new Map<string, Connection>();
  private readonly listeners = new Set<(kind: McpChangeKind) => void>();
  private readonly logBuffers = new Map<string, string[]>();
  private readonly pool: McpConnectionPool;
  private readonly cache: McpCatalogCache;
  private readonly scope: string;
  private readonly repoRoot: string;
  private readonly version: string;
  private readonly lifecycle: McpLifecycleConfig;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private pendingChangeKind?: McpChangeKind;
  private closed = false;
  private readonly validator = new McpSchemaValidator();
  private catalogRegistered = false;
  private readonly skills?: SkillRegistry;
  private readonly auth?: McpAuthManager;
  private readonly configs = new Map<string, McpServerConfig>();

  constructor(options: {
    registry: ToolRegistry;
    skills?: SkillRegistry;
    auth?: McpAuthManager;
    lifecycle?: Partial<McpLifecycleConfig>;
    cacheDirectory?: string;
    scope?: string;
    repoRoot?: string;
    version?: string;
  }) {
    this.registry = options.registry;
    this.skills = options.skills;
    this.auth = options.auth;
    this.lifecycle = McpLifecycleConfigSchema.parse(options.lifecycle ?? {});
    this.pool = new McpConnectionPool(this.lifecycle.connect_concurrency);
    this.cache = new McpCatalogCache(options.cacheDirectory);
    this.scope = options.scope ?? process.cwd();
    this.repoRoot = options.repoRoot ?? process.cwd();
    this.version = options.version ?? "1.2.1";
  }

  subscribe(listener: (kind: McpChangeKind) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(kind: McpChangeKind = "lifecycle") {
    if (this.closed) return;
    if (this.pendingChangeKind !== "lifecycle") this.pendingChangeKind = kind;
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      const emitted = this.pendingChangeKind ?? "lifecycle";
      this.pendingChangeKind = undefined;
      if (!this.closed) for (const listener of this.listeners) listener(emitted);
    }, 50);
  }
  configureLifecycle(value: Partial<McpLifecycleConfig>) { Object.assign(this.lifecycle, McpLifecycleConfigSchema.parse(value)); this.pool.setLimit(this.lifecycle.connect_concurrency); }

  private appendLog(server: string, rawLine: string): void {
    const cleaned = Bun.stripANSI(this.clean(rawLine)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").trim();
    if (!cleaned) return;
    const buffer = this.logBuffers.get(server) ?? [];
    buffer.push(cleaned.slice(0, 1024));
    while (buffer.length > MAX_LOG_LINES) buffer.shift();
    let total = buffer.reduce((sum, entry) => sum + entry.length + 1, 0);
    while (total > MAX_LOG_BYTES && buffer.length > 1) {
      total -= (buffer.shift()?.length ?? 0) + 1;
    }
    this.logBuffers.set(server, buffer);
    this.changed("log");
  }

  logs(server: string): string[] {
    return [...(this.logBuffers.get(server) ?? [])];
  }

  toolInfos(server: string): McpPublishedToolInfo[] {
    return [...(this.connections.get(server)?.toolInfos ?? [])];
  }

  status(server: string) {
    const connection = this.connections.get(server), cached = connection ? this.cache.get(connection.identity) : undefined;
    const usedCached = new Set<string>();
    const cachedTools = cached?.tools.map((tool) => {
      const name = buildMcpToolName(server, tool.name, usedCached);
      usedCached.add(name);
      return name;
    }) ?? [];
    return {
      phase: connection?.phase ?? "disconnected",
      attempt: connection?.attempt ?? 0,
      stale: !this.clients.has(server) || connection?.toolsStale === true,
      cachedTools,
      cachedCapabilities: cached?.capabilities,
      serverVersion: cached?.server.version,
      fingerprint: cached?.fingerprint,
      revision: connection ? `${connection.group}:${connection.toolsEpoch}:${connection.resourcesEpoch}:${connection.promptsEpoch}` : "none",
    };
  }

  private current(connection: Connection) { return !this.closed && this.connections.get(connection.name) === connection; }
  private live(connection: Connection) { return this.current(connection) && !connection.controller.signal.aborted && this.clients.get(connection.name) === connection.client; }
  private assertCurrent(connection: Connection) { if (!this.current(connection) || connection.controller.signal.aborted) throw new McpConnectionReplaced(); }
  authStatus(server: string, config: McpServerConfig) { return this.auth?.status(server, config); }
  onAuthChange(listener: () => void) { return this.auth?.subscribe(listener) ?? (() => {}); }
  private clean<T>(value: T): T { return this.auth?.redactor.sanitize(value) ?? value; }

  async authenticate(server: string, config: McpServerConfig, action: "login" | "logout" | "refresh" | "cancel" | "open", storage?: "native" | "session", signal?: AbortSignal): Promise<string> {
    if (this.closed) throw new Error("MCP manager is closed.");
    if (!this.auth) throw new Error("OAuth is unavailable in this MCP host.");
    if (action === "cancel") return this.auth.cancelLogin(server, config);
    if (action === "open") return this.auth.openLogin(server, config);
    if (this.auth.status(server, config).state === "manual") {
      if (action === "logout") return "This server uses manual credentials. OAuth logout does not change its headers/env; configure or disable the server instead.";
      throw new Error("This server uses stdio or a manual Authorization header. Manage those credentials outside OAuth login.");
    }
    if (action === "logout") { await this.disconnect(server); return this.auth.logout(server, config); }
    if (!config.enabled) throw new Error("Enable the server before signing in or refreshing credentials.");
    if (action === "login" && !storage) throw new Error("Choose native or session credential storage before login.");
    await this.disconnect(server);
    const result = action === "login" ? await this.auth.login(server, config, storage!, signal) : await this.auth.refresh(server, config, signal);
    try { await this.connect(server, config); return `${result} Server connected.`; }
    catch { return `${result} Connection failed; reconnect from /mcp when the server is available.`; }
  }

  listServers(): string[] {
    return [...this.clients.keys()];
  }

  toolNames(server: string): string[] { return [...(this.tools.get(server) ?? [])]; }
  failure(server: string): string | undefined { return this.failures.get(server); }
  capabilities(server: string): McpCapabilities {
    const value = this.clients.get(server)?.getServerCapabilities();
    return { tools: !!value?.tools, resources: !!value?.resources, prompts: !!value?.prompts };
  }

  async query(query: McpCatalogQuery, signal?: AbortSignal, progress?: (value: ToolProgress) => void): Promise<ToolOutput> {
    if (signal?.aborted) return mcpRequestFailure(signal.reason, signal);
    const connection = this.connections.get(query.server);
    const pageKey = query.action === "list" || query.action === "templates" ? `${query.kind}:${JSON.stringify([query.action, query.cursor ?? null])}` : undefined;
    const cached = connection ? this.cache.get(connection.identity) : undefined, page = pageKey ? cached?.pages[pageKey] : undefined;
    if (page && (!connection || !this.live(connection) || Date.now() - page.capturedAt < this.lifecycle.cache_ttl_ms)) {
      const stale = !connection || !this.live(connection) || connection.toolsStale;
      return this.clean({ ...page.output, ...(stale ? { status: "partial" as const, reason: "Cached MCP metadata is stale; it does not establish a live connection or grant tool access." } : {}),
        text: `${page.output.text ?? ""}\nMetadata cache captured at ${new Date(page.capturedAt).toISOString()}${stale ? "; server metadata is stale" : ""}.`,
        metadata: { mcp_catalog: { cached: true, stale, capturedAt: page.capturedAt, revision: this.status(query.server).revision } } });
    }
    const client = this.clients.get(query.server);
    if (!client) return { status: "unavailable", code: "mcp_disconnected", text: `MCP server ${JSON.stringify(query.server)} is not connected.` };
    if (!this.capabilities(query.server)[query.kind]) return { status: "unavailable", code: "mcp_capability_unavailable", text: `MCP server ${JSON.stringify(query.server)} does not provide ${query.kind}.` };
    try {
      const epoch = query.kind === "resources" ? connection!.resourcesEpoch : connection!.promptsEpoch;
      const output = this.clean(await this.request(connection!, signal, progress, (options) => queryMcpCatalog(client, query, options.signal, options)));
      if (pageKey) {
        const stale = epoch !== (query.kind === "resources" ? connection!.resourcesEpoch : connection!.promptsEpoch), capturedAt = Date.now();
        if (stale) { output.status = "partial"; output.reason = "MCP metadata changed during this request; this page is a snapshot and may be stale."; }
        else {
          const cache = this.cache.get(connection!.identity);
          if (cache) this.cache.set({ ...cache, pages: Object.fromEntries([...Object.entries(cache.pages).filter(([key]) => key !== pageKey).slice(-63), [pageKey, { output, capturedAt }]]) });
        }
        output.metadata = { mcp_catalog: { cached: false, stale, capturedAt, revision: this.status(query.server).revision } };
      }
      return output;
    }
    catch (error) { this.authFailure(query.server, error); return this.clean({ ...mcpRequestFailure(error, signal), sources: [{ uri: `mcp://${encodeURIComponent(query.server)}/${query.kind}`, title: `MCP server ${query.server}` }] }); }
  }

  async selectSkill(server: string, uri: string, signal?: AbortSignal): Promise<string> {
    if (!this.skills) throw new Error("MCP resource skills are unavailable in this host.");
    const absolute = new URL(uri).href;
    const document = await this.skills.selectResource({ server, uri: absolute, read: async (signal) => {
      const client = this.clients.get(server);
      if (!client) throw new Error(`MCP server ${JSON.stringify(server)} is not connected.`);
      if (!this.capabilities(server).resources) throw new Error(`MCP server ${JSON.stringify(server)} does not provide resources.`);
      signal?.throwIfAborted();
      const turn = currentTurnContext();
      const progress = turn?.toolCallId ? (value: ToolProgress) => turn.onToolProgress?.({ id: turn.toolCallId!, name: "skill", progress: value }) : undefined;
      const result = await this.request(this.connections.get(server)!, signal, progress, (options) => client.readResource({ uri: absolute }, options));
      signal?.throwIfAborted();
      if (this.clients.get(server) !== client) throw new Error("MCP server disconnected while loading the resource skill.");
      if (result.contents.length !== 1 || !("text" in result.contents[0]!) || result.contents[0]!.uri !== absolute) throw new Error("A resource skill must return one complete text document at the requested URI.");
      const raw = result.contents[0]!.text as string;
      if (Buffer.byteLength(raw) > DEFAULT_MAX_BYTES) throw new Error(`Resource skill exceeds the ${DEFAULT_MAX_BYTES}-byte skill loading limit. Read it as a resource instead.`);
      return this.clean(raw);
    } }, signal);
    return `Selected external skill ${document.id} from MCP server ${JSON.stringify(server)} (${absolute}). Load it with /skill:${document.id}. Selection does not execute its workflow or change permissions. Selection lasts until disconnect or process exit.`;
  }

  async disconnect(server: string): Promise<void> {
    const connection = this.connections.get(server);
    if (connection) {
      connection.desired = false; if (connection.timer) clearTimeout(connection.timer); if (connection.refreshTimer) clearTimeout(connection.refreshTimer);
      connection.controller.abort(new McpConnectionReplaced()); connection.phase = "disconnected"; this.unpublish(connection);
      await this.closeClient(connection); await connection.connecting?.catch(() => {});
    }
    this.failures.delete(server);
    this.skills?.removeResources(server);
    this.changed();
  }

  async connectAll(servers: Record<string, McpServerConfig>): Promise<McpConnectionReport> {
    const report: McpConnectionReport = { connected: [], failed: [] };
    await Promise.all(Object.entries(servers).map(async ([name, config]) => {
      if (config.enabled === false) return;
      try {
        const tools = await this.connect(name, config);
        report.connected.push({ server: name, tools });
      } catch (error) {
        report.failed.push({ server: name, error: error instanceof Error ? error.message : String(error) });
      }
    }));
    const order = new Map(Object.keys(servers).map((name, index) => [name, index]));
    report.connected.sort((a, b) => order.get(a.server)! - order.get(b.server)!); report.failed.sort((a, b) => order.get(a.server)! - order.get(b.server)!);
    return report;
  }

  async connect(name: string, config: McpServerConfig, signal?: AbortSignal): Promise<string[]> {
    if (this.closed) throw new Error("MCP manager is closed");
    if (this.clients.has(name)) throw new Error(`mcp server "${name}" is already connected`);
    if (this.connections.get(name)?.connecting) throw new Error(`mcp server "${name}" is already connecting`);
    return this.startConnection(name, config, 0, signal);
  }

  private createClient(): Client {
    return new Client(
      { name: "orchivox-agent", version: this.version },
      { capabilities: { roots: { listChanged: true } }, jsonSchemaValidator: this.validator },
    );
  }

  private formatConnectionError(name: string, error: unknown): string {
    const base = this.clean(error instanceof Error ? error.message : String(error));
    const stderrLines = (this.logBuffers.get(name) ?? [])
      .filter((entry) => entry.startsWith("[stderr] "))
      .map((entry) => entry.slice("[stderr] ".length).trim())
      .filter(Boolean);
    if (stderrLines.length === 0) return base;
    const tail = stderrLines.slice(-3).join(" | ");
    return base.includes(tail) ? base : `${base} (stderr: ${tail})`;
  }

  private startConnection(name: string, config: McpServerConfig, attempt: number, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    const previous = this.connections.get(name); if (previous?.timer) clearTimeout(previous.timer);
    if (attempt === 0) this.logBuffers.delete(name);
    const client = this.createClient();
    const connection: Connection = {
      name,
      config,
      identity: mcpCacheIdentity(this.scope, name, config),
      group: crypto.randomUUID(),
      client,
      controller: new AbortController(),
      phase: attempt ? "reconnecting" : "connecting",
      desired: true,
      attempt,
      toolsEpoch: 0,
      resourcesEpoch: 0,
      promptsEpoch: 0,
      toolsStale: true,
      schemas: new Map(),
      toolInfos: [],
    };
    this.connections.set(name, connection); this.pending.add(client); this.installNotifications(connection); this.changed();
    const aborted = () => connection.controller.abort(signal?.reason); signal?.addEventListener("abort", aborted, { once: true });
    const connecting = this.pool.run(connection.controller.signal, async () => {
      const connectTimeout = config.connect_timeout_ms ?? this.lifecycle.connect_timeout_ms;
      const deadline = Date.now() + connectTimeout;
      const timeout = setTimeout(() => connection.controller.abort(new McpConnectionTimeout()), connectTimeout);
      let rejectAbort!: (error: unknown) => void;
      const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
      const stop = () => { void this.closeClient(connection); rejectAbort(connection.controller.signal.reason ?? new McpConnectionReplaced()); };
      connection.controller.signal.addEventListener("abort", stop, { once: true });
      try {
        return await Promise.race([cancelled, (async () => {
          await this.cache.load(connection.identity); this.assertCurrent(connection); this.changed();
          this.auth?.rememberConfig(config); const provider = await this.auth?.provider(name, config); this.assertCurrent(connection);
          let fallbackProbe = config.transport === "http";
          const attachTransport = (transportOverride?: "sse") => {
            let activeTransport = true;
            const managed = new McpManagedTransport(this.buildTransport(name, config, provider, transportOverride), (error) => {
              if (!activeTransport || fallbackProbe) return;
              if (!this.current(connection) || !connection.desired || connection.controller.signal.aborted) return;
              const code = "code" in error ? error.code : undefined;
              if (code === 400 || code === 422) return;
              this.authFailure(name, error, config); connection.transportFailed = true;
              if (this.live(connection)) this.connectionLost(connection); else connection.controller.abort(error);
              void this.closeClient(connection);
            });
            return { managed, deactivate: () => { activeTransport = false; } };
          };

          const primary = attachTransport();
          try {
            await connection.client.connect(primary.managed, { signal: connection.controller.signal, timeout: connectTimeout });
            fallbackProbe = false;
          } catch (primaryError) {
            primary.deactivate();
            if (!fallbackProbe || !isStreamableFallbackEligible(primaryError)) {
              fallbackProbe = false;
              throw primaryError;
            }
            fallbackProbe = false;
            this.assertCurrent(connection);
            this.appendLog(name, "[transport] Streamable HTTP rejected by endpoint; falling back to SSE transport.");
            await connection.client.close().catch(() => {});
            this.pending.delete(connection.client);
            const sseClient = this.createClient();
            connection.client = sseClient;
            this.pending.add(sseClient);
            this.installNotifications(connection);
            const remaining = Math.max(1000, deadline - Date.now());
            const sse = attachTransport("sse");
            await sseClient.connect(sse.managed, { signal: connection.controller.signal, timeout: remaining });
          }

          this.assertCurrent(connection);
          const tools = await this.discoverTools(connection); this.assertCurrent(connection);
          this.publish(connection, tools); this.clients.set(name, connection.client); this.configs.set(name, config); connection.phase = "connected";
          this.ensureCatalogTools(); this.saveTools(connection, tools); this.failures.delete(name); this.changed(); return this.toolNames(name);
        })()]);
      } finally { clearTimeout(timeout); connection.controller.signal.removeEventListener("abort", stop); }
    }).catch(async (error) => {
      this.authFailure(name, error, config); this.unpublish(connection); await this.closeClient(connection);
      const formatted = this.formatConnectionError(name, error);
      if (this.current(connection) && connection.desired) {
        connection.phase = "failed"; this.failures.set(name, formatted);
        const transportFailure = connection.transportFailed || error instanceof McpConnectionTimeout || error instanceof McpError && error.code === ErrorCode.ConnectionClosed;
        if (!signal?.aborted && (attempt > 0 || transportFailure)) this.scheduleReconnect(connection);
        this.changed();
      }
      throw new Error(formatted);
    }).finally(() => { this.pending.delete(connection.client); connection.connecting = undefined; signal?.removeEventListener("abort", aborted); });
    connection.connecting = connecting; return connecting;
  }

  private closeClient(connection: Connection) { return connection.closing ??= connection.client.close().catch(() => {}); }
  private unpublish(connection: Connection) {
    this.registry.unregisterGroup(connection.group);
    if (this.clients.get(connection.name) === connection.client) { this.clients.delete(connection.name); this.configs.delete(connection.name); this.tools.delete(connection.name); }
    connection.toolInfos = [];
  }
  private ensureCatalogTools() {
    if (this.catalogRegistered || !this.listServers().some((name) => this.capabilities(name).resources || this.capabilities(name).prompts)) return;
    const registered: string[] = [];
    try {
      for (const tool of catalogTools({ servers: (kind) => this.listServers().filter((server) => this.capabilities(server)[kind]), query: (query, signal, progress) => this.query(query, signal, progress) })) { this.registry.register(tool); registered.push(tool.name); }
      this.catalogRegistered = true;
    } catch (error) { for (const name of registered) this.registry.unregister(name); throw error; }
  }
  private async discoverTools(connection: Connection, signal = connection.controller.signal): Promise<McpToolInfo[]> {
    if (!connection.client.getServerCapabilities()?.tools) return [];
    for (let round = 0; round < 3; round++) {
      const epoch = connection.toolsEpoch, tools: McpToolInfo[] = [], cursors = new Set<string>(); let cursor: string | undefined;
      for (let page = 0; page < this.lifecycle.max_catalog_pages; page++) {
        signal.throwIfAborted();
        const result = await connection.client.request(
          { method: "tools/list", params: cursor !== undefined ? { cursor } : {} },
          McpListToolsEnvelopeSchema,
          { signal, timeout: connection.config.request_timeout_ms ?? this.lifecycle.request_timeout_ms },
        );
        this.assertCurrent(connection); signal.throwIfAborted();
        tools.push(...result.tools.map((tool) => this.clean(McpToolInfoSchema.parse(tool))));
        cursor = result.nextCursor; if (cursor === undefined) break;
        if (cursors.has(cursor)) throw new Error("MCP tools/list repeated a pagination cursor."); cursors.add(cursor);
        if (page + 1 === this.lifecycle.max_catalog_pages) throw new Error("MCP tool catalog exceeded max_catalog_pages; no partial catalog was registered.");
      }
      if (epoch === connection.toolsEpoch) return tools;
    }
    throw new Error("MCP catalog changed repeatedly during discovery; reconnect when it settles.");
  }

  private publish(connection: Connection, tools: McpToolInfo[]) {
    this.assertCurrent(connection);
    const used = new Set<string>();
    const wrapped: AgentTool[] = [];
    const infos: McpPublishedToolInfo[] = [];
    const { include_tools: includeTools, exclude_tools: excludeTools } = connection.config;

    for (const tool of tools) {
      const candidate = buildMcpToolName(connection.name, tool.name, used);
      if (includeTools && includeTools.length > 0 && !matchesToolPatternList(includeTools, tool.name, candidate)) {
        continue;
      }
      if (excludeTools && excludeTools.length > 0 && matchesToolPatternList(excludeTools, tool.name, candidate)) {
        continue;
      }
      used.add(candidate);
      const { agentTool, info } = this.wrapTool(connection, tool, candidate);
      wrapped.push(agentTool);
      infos.push(info);
    }

    this.registry.replaceGroup(connection.group, wrapped);
    connection.schemas = new Map(tools.map((tool) => [tool.name, catalogHash(tool)]));
    connection.toolInfos = infos;
    connection.toolsStale = false;
    this.tools.set(connection.name, wrapped.map((tool) => tool.name));
  }

  private saveTools(connection: Connection, tools: McpToolInfo[], preservePages = false) {
    const rawServer = connection.client.getServerVersion();
    const server = {
      name: rawServer?.name ?? connection.name,
      version: rawServer?.version ?? "unknown",
    };
    const fingerprint = catalogHash([server.name, server.version, tools]);
    const previous = this.cache.get(connection.identity);
    this.cache.set({ format: 1, identity: connection.identity, server, fingerprint,
      capabilities: this.capabilities(connection.name), tools, capturedAt: Date.now(), pages: preservePages && previous?.fingerprint === fingerprint ? previous.pages : {} });
  }
  private scheduleReconnect(connection: Connection) {
    if (!this.current(connection) || !connection.desired || connection.attempt >= this.lifecycle.reconnect_attempts || this.auth?.status(connection.name, connection.config).state === "login_required") return;
    connection.phase = "reconnecting";
    connection.timer = setTimeout(() => {
      if (this.current(connection) && connection.desired) void this.startConnection(connection.name, connection.config, connection.attempt + 1).catch(() => {});
    }, Math.min(5000, this.lifecycle.reconnect_delay_ms * 2 ** connection.attempt));
  }
  private installNotifications(connection: Connection) {
    connection.client.onclose = () => this.connectionLost(connection);
    const invalidate = (kind: "tools" | "resources" | "prompts") => {
      if (!this.current(connection) || !connection.desired) return;
      if (kind === "tools") { connection.toolsEpoch++; connection.toolsStale = true; if (this.live(connection)) this.refreshTools(connection); }
      else {
        if (kind === "resources") connection.resourcesEpoch++; else connection.promptsEpoch++;
        const cache = this.cache.get(connection.identity);
        if (cache) this.cache.set({ ...cache, pages: Object.fromEntries(Object.entries(cache.pages).filter(([key]) => !key.startsWith(`${kind}:`))) });
      }
      this.changed();
    };
    connection.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { if (connection.client.getServerCapabilities()?.tools?.listChanged) invalidate("tools"); });
    connection.client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { if (connection.client.getServerCapabilities()?.resources?.listChanged) invalidate("resources"); });
    connection.client.setNotificationHandler(PromptListChangedNotificationSchema, () => { if (connection.client.getServerCapabilities()?.prompts?.listChanged) invalidate("prompts"); });
    connection.client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      if (!this.current(connection)) return;
      const { level, logger, data } = notification.params;
      const body = typeof data === "string" ? data : JSON.stringify(data);
      this.appendLog(connection.name, `[${level}]${logger ? ` (${logger})` : ""} ${body}`);
    });
    connection.client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(this.repoRoot).href, name: basename(this.repoRoot) || "workspace" }],
    }));
  }
  private connectionLost(connection: Connection) {
    if (!this.live(connection)) return;
    this.unpublish(connection); connection.controller.abort(new McpConnectionReplaced()); connection.phase = "failed"; connection.toolsStale = true;
    this.skills?.removeResources(connection.name); this.failures.set(connection.name, this.formatConnectionError(connection.name, "MCP connection closed. In-flight tool calls were not replayed.")); this.scheduleReconnect(connection); this.changed();
  }
  private refreshTools(connection: Connection) {
    if (connection.refreshTimer) clearTimeout(connection.refreshTimer);
    connection.refreshTimer = setTimeout(() => {
      if (!this.live(connection) || connection.refreshing) return;
      connection.refreshing = (async () => {
        try { const tools = await this.discoverTools(connection, AbortSignal.any([connection.controller.signal, AbortSignal.timeout(connection.config.connect_timeout_ms ?? this.lifecycle.connect_timeout_ms)])); this.assertCurrent(connection); this.publish(connection, tools); this.saveTools(connection, tools, true); this.failures.delete(connection.name); }
        catch (error) { if (this.live(connection)) { this.authFailure(connection.name, error); this.failures.set(connection.name, this.formatConnectionError(connection.name, error)); } }
        finally { connection.refreshing = undefined; if (this.live(connection)) this.changed(); }
      })();
    }, 100);
  }

  private async request<T>(connection: Connection, signal: AbortSignal | undefined, progress: ((value: ToolProgress) => void) | undefined, operation: (options: RequestOptions) => Promise<T>): Promise<T> {
    this.assertCurrent(connection); const combined = signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal;
    let active = true;
    const relay = new McpProgressRelay(progress, () => active && !combined.aborted && this.live(connection), (value) => this.clean(value));
    try {
      const timeout = connection.config.request_timeout_ms ?? this.lifecycle.request_timeout_ms;
      combined.throwIfAborted(); const result = await operation({ signal: combined, timeout, maxTotalTimeout: timeout, onprogress: (value) => relay.accept(value) });
      this.assertCurrent(connection); combined.throwIfAborted(); return result;
    } finally { relay.close(!combined.aborted); active = false; }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.listeners.clear();
    for (const connection of this.connections.values()) { connection.desired = false; connection.controller.abort(); if (connection.timer) clearTimeout(connection.timer); if (connection.refreshTimer) clearTimeout(connection.refreshTimer); }
    await this.auth?.close();
    await Promise.all([...this.connections.keys()].map((server) => this.disconnect(server)));
    await this.cache.flush();
    if (this.catalogRegistered) { this.registry.unregister("mcp_resources"); this.registry.unregister("mcp_prompts"); this.catalogRegistered = false; }
  }

  private authFailure(server: string, error: unknown, config = this.configs.get(server)) {
    if (config && isAuthFailureError(error)) this.auth?.required(server, config);
  }

  private buildTransport(name: string, config: McpServerConfig, authProvider?: OAuthClientProvider, transportOverride?: "sse") {
    const transportKind = transportOverride ?? config.transport;
    if (transportKind === "stdio") {
      if (!config.command) throw new Error(`mcp server "${name}" needs a command for stdio transport`);
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        env: { ...collectEnv(), ...config.env },
        stderr: "pipe",
      });
      const stderr = transport.stderr;
      if (stderr) {
        let partial = "";
        stderr.on("data", (chunk: Buffer | string) => {
          partial += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const lines = partial.split(/\r?\n/);
          partial = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim()) this.appendLog(name, `[stderr] ${line}`);
          }
        });
        stderr.on("end", () => {
          if (partial.trim()) this.appendLog(name, `[stderr] ${partial}`);
          partial = "";
        });
        stderr.on("error", () => {});
      }
      return transport;
    }
    if (!config.url) throw new Error(`mcp server "${name}" needs a url for ${transportKind} transport`);
    const url = new URL(config.url);
    const requestInit =
      !authProvider && config.headers && Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined;
    const authOptions = authProvider ? { authProvider, fetch: this.auth!.transportFetch(config) } : {};
    if (transportKind === "sse") {
      return new SSEClientTransport(url, { ...authOptions, ...(requestInit ? { requestInit } : {}) });
    }
    return new StreamableHTTPClientTransport(url, { ...authOptions, ...(requestInit ? { requestInit } : {}), reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1, maxReconnectionDelay: 1, reconnectionDelayGrowFactor: 1 } });
  }

  private wrapTool(connection: Connection, tool: McpToolInfo, publishedName: string): { agentTool: AgentTool; info: McpPublishedToolInfo } {
    const { name: serverName, client, config } = connection;
    const fingerprint = catalogHash(tool);
    const validateStructured = tool.outputSchema ? this.validator.getValidator(tool.outputSchema as JsonSchemaType) : undefined;
    const normalizedSchema = normalizeMcpInputSchema(this.clean(tool.inputSchema));
    const isExplicitlyReadOnly =
      tool.annotations?.readOnlyHint === true ||
      matchesToolPatternList(config.read_only_tools, tool.name, publishedName);
    const isExplicitlyMutating =
      tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false;
    const allowInPlan =
      config.allow_in_plan === false
        ? false
        : config.allow_in_plan === true || isExplicitlyReadOnly || !isExplicitlyMutating;

    const description = this.clean(`(MCP server ${serverName}) ${tool.description ?? tool.title ?? tool.name}`);
    const info: McpPublishedToolInfo = {
      publishedName,
      name: tool.name,
      ...(tool.title ? { title: this.clean(tool.title) } : {}),
      ...(tool.description ? { description: this.clean(tool.description) } : {}),
      inputSchema: normalizedSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      readOnly: isExplicitlyReadOnly,
      allowInPlan,
    };

    const agentTool: AgentTool = {
      name: publishedName,
      description,
      parameters: z.record(z.string(), z.unknown()),
      parametersJsonSchema: normalizedSchema,
      readOnly: isExplicitlyReadOnly,
      allowInPlan,
      resolveWorkspaceArgs: false,
      concurrency: isExplicitlyReadOnly ? "shared" : "exclusive",
      enabled: () => this.live(connection) && !connection.toolsStale,
      execute: async (args, context) => {
        if (!this.live(connection) || connection.toolsStale || connection.schemas.get(tool.name) !== fingerprint) return { status: "unavailable", code: "mcp_catalog_changed", text: "MCP connection or tool definition changed since this request's catalog snapshot. This call was not sent." };
        if (tool.execution?.taskSupport === "required") return { status: "unavailable", code: "mcp_task_required", text: "This MCP tool requires task-based execution, which is not supported by this tool bridge." };
        try {
          context?.signal?.throwIfAborted();
          // Keep known content when a future MCP block is unsupported, while validating the declared structured output below.
          const result = await this.request(connection, context?.signal, context?.onProgress, (options) => client.request({ method: "tools/call", params: { name: tool.name, arguments: args as Record<string, unknown> } }, McpToolResultEnvelopeSchema, options));
          context?.signal?.throwIfAborted();
          return this.clean(mcpToolOutput(result, { server: serverName, tool: tool.name, validateStructured }));
        } catch (error) {
          this.authFailure(serverName, error);
          return this.clean({ status: context?.signal?.aborted ? "cancelled" : "error", code: context?.signal?.aborted ? "mcp_cancelled" : error instanceof McpError && error.code === ErrorCode.RequestTimeout ? "mcp_timeout" : "mcp_request_failed",
            text: error instanceof Error ? error.message : String(error), sources: [{ uri: `mcp://${encodeURIComponent(serverName)}/tools/${encodeURIComponent(tool.name)}`, title: "MCP tool request" }] });
        }
      },
    };
    return { agentTool, info };
  }
}

function collectEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(globalThis.process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}
