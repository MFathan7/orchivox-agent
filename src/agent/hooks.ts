import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { HooksConfig } from "../config/loader";
import type {
  HookContext,
  HookHandler,
  HookOutcome,
  HookPhase,
  PluginDefinition,
  PluginLoadReport,
  PluginStatusRecord,
} from "../plugins/types";
import { killProcessTree } from "../tools/process-tree";
import type { AgentTool, ToolRegistry } from "../tools/registry";
import {
  detectShell,
  ShellAdapterError,
  type ShellAdapter,
} from "../tools/shell-adapter";

export type {
  HookContext,
  HookHandler,
  HookOutcome,
  HookPhase,
  PluginDefinition,
  PluginLoadReport,
};

const HOOK_PHASES: HookPhase[] = [
  "PreToolUse",
  "PostToolUse",
  "BeforeTurn",
  "AfterTurn",
  "BeforeModelCall",
  "AfterModelCall",
  "OnStop",
  "OnError",
  "SessionStart",
  "SessionEnd",
  "OnCompaction",
];

const BLOCKABLE_PHASES = new Set<HookPhase>([
  "PreToolUse",
  "BeforeTurn",
  "BeforeModelCall",
]);

const CONFIG_KEYS: Record<HookPhase, keyof HooksConfig> = {
  PreToolUse: "pre_tool_use",
  PostToolUse: "post_tool_use",
  BeforeTurn: "before_turn",
  AfterTurn: "after_turn",
  BeforeModelCall: "before_model_call",
  AfterModelCall: "after_model_call",
  OnStop: "on_stop",
  OnError: "on_error",
  SessionStart: "session_start",
  SessionEnd: "session_end",
  OnCompaction: "on_compaction",
};

interface RegisteredHandler {
  owner?: string;
  handler: HookHandler;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class HookRunner {
  private readonly hooksConfig: Partial<HooksConfig>;
  private readonly pluginsDir: string;
  private readonly cwd: string;
  private readonly adapter: ShellAdapter | undefined;
  private readonly onHookError: ((owner: string | undefined, phase: HookPhase, error: string) => void) | undefined;
  private readonly handlers = new Map<HookPhase, RegisteredHandler[]>();

  constructor(
    options: {
      hooks?: Partial<HooksConfig>;
      pluginsDir?: string;
      cwd?: string;
      adapter?: ShellAdapter;
      onHookError?: (owner: string | undefined, phase: HookPhase, error: string) => void;
    } = {},
  ) {
    this.hooksConfig = options.hooks ?? {};
    this.cwd = options.cwd ?? globalThis.process.cwd();
    this.pluginsDir = options.pluginsDir ?? resolve(this.cwd, ".agent", "plugins");
    this.adapter = options.adapter;
    this.onHookError = options.onHookError;
    for (const phase of HOOK_PHASES) this.handlers.set(phase, []);
  }

  registerHandler(phase: HookPhase, handler: HookHandler, owner?: string): void {
    this.handlers.get(phase)?.push({ owner, handler });
  }

  unregisterOwner(owner: string): void {
    for (const phase of HOOK_PHASES) {
      const list = this.handlers.get(phase);
      if (!list || list.length === 0) continue;
      this.handlers.set(
        phase,
        list.filter((entry) => entry.owner !== owner),
      );
    }
  }

  registerPlugin(definition: PluginDefinition, registry: ToolRegistry): void {
    const owner = `plugin:${definition.name}`;
    for (const tool of definition.tools ?? []) {
      registry.register(tool as AgentTool);
    }
    for (const phase of HOOK_PHASES) {
      for (const handler of definition.hooks?.[phase] ?? []) {
        this.registerHandler(phase, handler, owner);
      }
    }
  }

  async loadUserPlugins(registry: ToolRegistry): Promise<PluginLoadReport> {
    const report: PluginLoadReport = {
      loaded: [],
      failed: [],
      deferred: [],
      disabled: [],
      records: [],
    };
    let entries: Dirent[];
    try {
      entries = await readdir(this.pluginsDir, { withFileTypes: true });
    } catch {
      return report;
    }
    const files = entries
      .filter((entry) => entry.isFile() && /\.(ts|js|mjs|cjs)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const file of files) {
      const fullPath = resolve(this.pluginsDir, file);
      try {
        const loaded = (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
        const definition = (loaded.plugin ?? loaded.default) as PluginDefinition | undefined;
        if (!definition || typeof definition.name !== "string") {
          throw new Error("plugin must export `plugin` or `default` as a PluginDefinition with a name");
        }
        this.registerPlugin(definition, registry);
        report.loaded.push(definition.name);
        const record: PluginStatusRecord = {
          name: definition.name,
          version: definition.version,
          description: definition.description,
          scope: "project",
          runtime: "js",
          path: fullPath,
          status: "active",
          tools: (definition.tools ?? []).map((t) => t.name),
          commands: (definition.commands ?? []).map((c) => c.name),
          agents: (definition.agents ?? []).map((a) => a.name),
          hooks: HOOK_PHASES.filter((phase) => (definition.hooks?.[phase]?.length ?? 0) > 0),
          instructionsCount: 0,
          logs: [],
        };
        report.records.push(record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.failed.push({ file, error: message });
      }
    }
    return report;
  }

  runPreToolUse(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("PreToolUse", context);
  }

  runPostToolUse(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("PostToolUse", context);
  }

  runBeforeTurn(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("BeforeTurn", context);
  }

  runAfterTurn(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("AfterTurn", context);
  }

  runBeforeModelCall(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("BeforeModelCall", context);
  }

  runAfterModelCall(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("AfterModelCall", context);
  }

  runOnStop(context: Omit<HookContext, "phase"> = {}): Promise<HookOutcome> {
    return this.runPhase("OnStop", context);
  }

  runOnError(context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    return this.runPhase("OnError", context);
  }

  runSessionStart(context: Omit<HookContext, "phase"> = {}): Promise<HookOutcome> {
    return this.runPhase("SessionStart", context);
  }

  runSessionEnd(context: Omit<HookContext, "phase"> = {}): Promise<HookOutcome> {
    return this.runPhase("SessionEnd", context);
  }

  runOnCompaction(context: Omit<HookContext, "phase"> = {}): Promise<HookOutcome> {
    return this.runPhase("OnCompaction", context);
  }

  private async runPhase(phase: HookPhase, context: Omit<HookContext, "phase">): Promise<HookOutcome> {
    let scoped: HookContext = { ...context, phase };
    const outcome: HookOutcome = { allowed: true, notes: [] };

    const commands = this.hooksConfig[CONFIG_KEYS[phase]] ?? [];
    for (const hook of commands) {
      if (scoped.toolName && !new Bun.Glob(hook.match).match(scoped.toolName)) continue;
      const commandOutcome = await this.runCommandHook(hook.command, hook.timeout_ms, scoped);
      scoped = this.merge(outcome, phase, scoped, commandOutcome);
    }

    for (const entry of [...(this.handlers.get(phase) ?? [])]) {
      try {
        const result = await entry.handler(scoped);
        scoped = this.merge(outcome, phase, scoped, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const label = entry.owner ?? "inline";
        outcome.notes?.push(`[hook error (${label}): ${message}]`);
        this.onHookError?.(entry.owner, phase, message);
      }
    }
    return outcome;
  }

  private merge(
    outcome: HookOutcome,
    phase: HookPhase,
    scoped: HookContext,
    result: HookOutcome | void,
  ): HookContext {
    if (!result) return scoped;
    let nextContext = scoped;

    if (BLOCKABLE_PHASES.has(phase) && result.allowed === false) {
      outcome.allowed = false;
      if (!outcome.reason) {
        outcome.reason = result.reason ?? `blocked by ${phase} hook`;
      }
    }

    if (phase === "PreToolUse" && isPlainRecord(result.args)) {
      outcome.args = result.args;
      nextContext = { ...nextContext, args: result.args };
    }

    if (phase === "PostToolUse" && typeof result.resultContent === "string") {
      outcome.resultContent = result.resultContent;
      nextContext = { ...nextContext, resultContent: result.resultContent };
    }

    if (result.notes?.length) {
      outcome.notes?.push(...result.notes);
    }

    return nextContext;
  }

  private async runCommandHook(
    command: string,
    timeoutMs: number | undefined,
    context: HookContext,
  ): Promise<HookOutcome> {
    const timeout =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : 30_000;
    const env = {
      ...collectEnv(),
      ORCHIVOX_HOOK_PHASE: context.phase,
      ORCHIVOX_TOOL_NAME: context.toolName ?? "",
      ORCHIVOX_FILE_PATH: context.filePath ?? "",
    };
    let adapter: ShellAdapter;
    try {
      adapter = this.adapter ?? detectShell({ env });
    } catch (error) {
      const detail = error instanceof ShellAdapterError ? error.message : String(error);
      return {
        allowed: false,
        reason: `hook shell unavailable: ${detail}`,
        notes: [`hook failed (${command}): ${detail}`],
      };
    }

    const [program, ...programArgs] = adapter.command(command);
    const spawn = () =>
      Bun.spawn([program, ...programArgs], {
        cwd: this.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
        detached: process.platform !== "win32",
      });
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        allowed: false,
        reason: `hook command failed to start: ${detail}`,
        notes: [`hook failed (${command}): ${detail}`],
      };
    }

    const timeoutSignal = AbortSignal.timeout(timeout);
    const kill = (): void => killProcessTree(proc, { force: true });
    timeoutSignal.addEventListener("abort", kill, { once: true });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    timeoutSignal.removeEventListener("abort", kill);

    if (timeoutSignal.aborted) {
      return {
        allowed: false,
        reason: `hook command timed out after ${timeout}ms`,
        notes: [`hook timed out: ${command}`],
      };
    }
    if (exitCode !== 0) {
      const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
      return {
        allowed: false,
        reason: `hook command failed: ${detail}`,
        notes: [`hook failed (${command}): ${detail}`],
      };
    }
    const note = stdout.trim();
    return { allowed: true, notes: note.length > 0 ? [note] : [] };
  }
}

function collectEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(globalThis.process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}
