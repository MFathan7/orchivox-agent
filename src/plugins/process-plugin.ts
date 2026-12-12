import { isAbsolute, resolve } from "node:path";

import { killProcessTree } from "../tools/process-tree";
import type { AgentMode, JsonSchemaObject } from "../types/schema";
import type {
  HookContext,
  HookOutcome,
  HookPhase,
  PluginAgentDefinition,
  PluginCommandContext,
  PluginCommandResult,
  PluginManifest,
} from "./types";

export interface ProcessPluginToolSpec {
  name: string;
  description: string;
  parameters?: JsonSchemaObject;
  readOnly?: boolean;
  allowInPlan?: boolean;
  concurrency?: "shared" | "exclusive";
}

export interface ProcessPluginCommandSpec {
  name: string;
  description: string;
  requiresArgs?: boolean;
}

export interface ProcessPluginAgentSpec {
  name: string;
  description: string;
  roleModel?: string;
  readOnly?: boolean;
  allowedTools?: string[];
  systemPrompt: string;
}

export interface ProcessPluginInitializeResult {
  name?: string;
  version?: string;
  description?: string;
  tools?: ProcessPluginToolSpec[];
  hooks?: HookPhase[];
  commands?: ProcessPluginCommandSpec[];
  agents?: ProcessPluginAgentSpec[];
  instructions?: string[];
}

export interface ProcessPluginHostCallbacks {
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: { mode?: AgentMode },
  ) => Promise<{ content: string; isError: boolean }>;
  notify: (message: string) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ProcessPluginClientOptions {
  pluginName: string;
  pluginDir: string;
  manifest: PluginManifest;
  workspaceRoot: string;
  dataDir: string;
  config: Record<string, unknown>;
  defaultTimeoutMs?: number;
  host: ProcessPluginHostCallbacks;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isWindowsStoreAlias(resolvedPath: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(resolvedPath);
}

/** Resolves relative or cross-platform executable commands (e.g., python3 -> python/py on Windows). */
export function resolveProcessCommand(
  command: string,
  pluginDir: string,
  options: {
    platform?: NodeJS.Platform;
    which?: (program: string) => string | null;
  } = {},
): { program: string; prefixArgs: string[] } {
  const platform = options.platform ?? process.platform;
  const which = options.which ?? ((program: string) => Bun.which(program));
  const trimmed = command.trim();

  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith(".") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return { program: resolve(pluginDir, trimmed), prefixArgs: [] };
  }

  const direct = which(trimmed);
  if (direct && !isWindowsStoreAlias(direct, platform)) {
    return { program: direct, prefixArgs: [] };
  }

  if (platform === "win32" && (trimmed === "python3" || trimmed === "python")) {
    const py = which("python");
    if (py && !isWindowsStoreAlias(py, platform)) {
      return { program: py, prefixArgs: [] };
    }
    const launcher = which("py");
    if (launcher) return { program: launcher, prefixArgs: ["-3"] };
  }

  return { program: direct ?? trimmed, prefixArgs: [] };
}

function collectEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(globalThis.process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function normalizeCommandResult(raw: unknown): PluginCommandResult {
  if (typeof raw === "string") return { kind: "message", text: raw };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (record.kind === "prompt" && typeof record.prompt === "string") {
      return {
        kind: "prompt",
        prompt: record.prompt,
        agent: typeof record.agent === "string" ? record.agent : undefined,
      };
    }
    if (record.kind === "error" && typeof record.text === "string") {
      return { kind: "error", text: record.text };
    }
    if (record.kind === "message" && typeof record.text === "string") {
      return { kind: "message", text: record.text };
    }
    if (typeof record.text === "string") return { kind: "message", text: record.text };
  }
  return { kind: "message", text: "" };
}

/**
 * External non-JS plugin client communicating over NDJSON JSON-RPC 2.0 stdio.
 */
export class ProcessPluginClient {
  private readonly options: ProcessPluginClientOptions;
  private readonly timeoutMs: number;
  private proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;
  private exitedError: Error | undefined;

  constructor(options: ProcessPluginClientOptions) {
    this.options = options;
    this.timeoutMs = options.manifest.timeout_ms ?? options.defaultTimeoutMs ?? 30_000;
  }

  async initialize(): Promise<ProcessPluginInitializeResult> {
    this.spawnProcess();
    const result = await this.request<ProcessPluginInitializeResult>("initialize", {
      protocolVersion: 1,
      pluginName: this.options.pluginName,
      workspaceRoot: this.options.workspaceRoot,
      dataDir: this.options.dataDir,
      config: this.options.config,
    });
    return result && typeof result === "object" ? result : {};
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      throw new Error("Tool execution cancelled.");
    }
    const callPromise = this.request<unknown>("tool/execute", { name, args });
    if (!signal) return this.stringifyToolResult(await callPromise);

    let abortHandler: (() => void) | undefined;
    try {
      const result = await Promise.race([
        callPromise,
        new Promise<never>((_, reject) => {
          abortHandler = () => {
            this.notifyChild("notifications/cancelled", { method: "tool/execute", name });
            reject(new Error("Tool execution cancelled."));
          };
          signal.addEventListener("abort", abortHandler, { once: true });
        }),
      ]);
      return this.stringifyToolResult(result);
    } finally {
      if (abortHandler) signal.removeEventListener("abort", abortHandler);
    }
  }

  async invokeHook(phase: HookPhase, context: HookContext): Promise<HookOutcome> {
    const result = await this.request<unknown>("hook/invoke", { phase, context });
    if (!result || typeof result !== "object" || Array.isArray(result)) return {};
    const record = result as Record<string, unknown>;
    return {
      allowed: typeof record.allowed === "boolean" ? record.allowed : undefined,
      reason: typeof record.reason === "string" ? record.reason : undefined,
      notes: Array.isArray(record.notes)
        ? record.notes.filter((n): n is string => typeof n === "string")
        : undefined,
      args:
        record.args && typeof record.args === "object" && !Array.isArray(record.args)
          ? (record.args as Record<string, unknown>)
          : undefined,
      resultContent:
        typeof record.resultContent === "string" ? record.resultContent : undefined,
    };
  }

  async executeCommand(
    name: string,
    args: string,
    ctx: PluginCommandContext,
  ): Promise<PluginCommandResult> {
    const result = await this.request<unknown>("command/execute", {
      name,
      args,
      workspaceRoot: ctx.workspaceRoot,
      mode: ctx.mode,
      sessionId: ctx.sessionId,
    });
    return normalizeCommandResult(result);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const proc = this.proc;
    if (!proc) return;

    try {
      await Promise.race([
        this.request("shutdown", {}, 1_500),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]);
    } catch {
      // Child might already be gone or unresponsive during shutdown.
    }

    try {
      proc.stdin.end();
    } catch {
      // Ignore closed stdin pipe.
    }

    const exitedCleanly = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    if (!exitedCleanly) {
      killProcessTree(proc, { force: true });
    }

    this.rejectAll(new Error(`Plugin "${this.options.pluginName}" disposed.`));
    this.proc = undefined;
  }

  toAgentProfiles(specs: readonly ProcessPluginAgentSpec[] = []): PluginAgentDefinition[] {
    return specs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      roleModel: spec.roleModel,
      readOnly: spec.readOnly,
      allowedTools: spec.allowedTools,
      systemPrompt: spec.systemPrompt,
    }));
  }

  private stringifyToolResult(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record.text === "string") return record.text;
      if (typeof record.content === "string") return record.content;
    }
    return JSON.stringify(value ?? "");
  }

  private spawnProcess(): void {
    const rawCommand = this.options.manifest.command;
    if (!rawCommand) {
      throw new Error(`Process plugin "${this.options.pluginName}" is missing manifest.command.`);
    }
    const { program, prefixArgs } = resolveProcessCommand(rawCommand, this.options.pluginDir);
    const args = [...prefixArgs, ...(this.options.manifest.args ?? [])];
    const env: Record<string, string> = {
      ...collectEnv(),
      ORCHIVOX_WORKSPACE_ROOT: this.options.workspaceRoot,
      ORCHIVOX_PLUGIN_NAME: this.options.pluginName,
      ORCHIVOX_PLUGIN_DATA_DIR: this.options.dataDir,
      ORCHIVOX_PLUGIN_CONFIG: JSON.stringify(this.options.config),
      ...(this.options.manifest.env ?? {}),
    };

    const proc = Bun.spawn([program, ...args], {
      cwd: this.options.pluginDir,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
      detached: process.platform !== "win32",
    });
    this.proc = proc;

    void this.drainStdout(proc.stdout);
    void this.drainStderr(proc.stderr);
    void proc.exited.then((code) => {
      if (this.disposed) return;
      const err = new Error(
        `Process plugin "${this.options.pluginName}" exited unexpectedly (code ${code}).`,
      );
      this.exitedError = err;
      this.options.host.log("error", err.message);
      this.rejectAll(err);
    });
  }

  private async drainStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline === -1) break;
          const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
          buffer = buffer.slice(newline + 1);
          if (line) this.handleLine(line);
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail) this.handleLine(tail);
    } catch {
      // Process stream closed on shutdown/termination.
    }
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline === -1) break;
          const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
          buffer = buffer.slice(newline + 1);
          if (line) this.options.host.log("warn", line);
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail) this.options.host.log("warn", tail);
    } catch {
      // Ignore stderr stream close on teardown.
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        this.options.host.log("info", line);
        return;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      this.options.host.log("info", line);
      return;
    }

    if (typeof parsed.method === "string") {
      void this.handleHostCall(parsed.id, parsed.method, parsed.params);
      return;
    }

    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as { message?: unknown };
        entry.reject(
          new Error(
            typeof errObj.message === "string"
              ? errObj.message
              : `RPC error from plugin "${this.options.pluginName}"`,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  private async handleHostCall(
    id: unknown,
    method: string,
    params: unknown,
  ): Promise<void> {
    const respond = (payload: Record<string, unknown>) => {
      if (id === undefined || id === null) return;
      this.writeMessage({ jsonrpc: "2.0", id, ...payload });
    };

    const obj =
      params && typeof params === "object" && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {};

    try {
      if (method === "host/callTool") {
        const name = typeof obj.name === "string" ? obj.name : "";
        const args =
          obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)
            ? (obj.args as Record<string, unknown>)
            : {};
        if (!name) {
          respond({ error: { code: -32602, message: "host/callTool requires tool name" } });
          return;
        }
        const result = await this.options.host.callTool(name, args);
        respond({ result });
        return;
      }
      if (method === "host/notify") {
        const message = typeof obj.message === "string" ? obj.message : String(obj.message ?? "");
        this.options.host.notify(message);
        respond({ result: { ok: true } });
        return;
      }
      if (method === "host/log") {
        const level = obj.level === "warn" || obj.level === "error" ? obj.level : "info";
        const message = typeof obj.message === "string" ? obj.message : String(obj.message ?? "");
        this.options.host.log(level, message);
        respond({ result: { ok: true } });
        return;
      }
      respond({ error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (error) {
      respond({
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private request<T>(method: string, params: unknown, timeout = this.timeoutMs): Promise<T> {
    if (this.exitedError) return Promise.reject(this.exitedError);
    if (!this.proc) {
      return Promise.reject(new Error(`Plugin "${this.options.pluginName}" is not running.`));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Plugin "${this.options.pluginName}" timed out on ${method} after ${timeout}ms.`,
          ),
        );
      }, timeout);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notifyChild(method: string, params: unknown): void {
    if (!this.proc || this.disposed) return;
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.proc) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      this.options.host.log(
        "error",
        `Failed writing RPC frame: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
