import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const pluginRequire = createRequire(import.meta.url);

function normalizeCachePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function invalidateModuleCache(entryPath: string, packageDir?: string): void {
  const normalizedEntry = normalizeCachePath(entryPath);
  for (const cacheKey of Object.keys(pluginRequire.cache)) {
    if (packageDir) {
      if (isWithinDirectory(cacheKey, packageDir)) {
        delete pluginRequire.cache[cacheKey];
      }
      continue;
    }
    if (normalizeCachePath(cacheKey) === normalizedEntry) {
      delete pluginRequire.cache[cacheKey];
    }
  }
}

import type { HookRunner } from "../agent/hooks";
import type { SpecialistAgentRegistry } from "../agent/specialist-agents";
import type { PluginsConfig } from "../config/loader";
import type { AgentTool, ToolExecutionContext, ToolRegistry } from "../tools/registry";
import type { AgentMode, JsonSchemaObject } from "../types/schema";
import type { ToolExecutionOutput } from "../types/tool-output";
import { ProcessPluginClient } from "./process-plugin";
import type {
  HookHandler,
  HookPhase,
  PluginAgentDefinition,
  PluginCommandContext,
  PluginCommandDefinition,
  PluginCommandResult,
  PluginContext,
  PluginDefinition,
  PluginDisposer,
  PluginLoadReport,
  PluginManifest,
  PluginRuntimeKind,
  PluginScope,
  PluginStatusRecord,
  PluginToolInput,
} from "./types";

const JS_ENTRY_NAMES = ["index.ts", "index.js", "index.mjs", "index.cjs"];
const JS_FILE_PATTERN = /\.(ts|js|mjs|cjs)$/;
const IGNORED_JS_PATTERN = /(\.d\.ts|\.(test|spec)\.[tj]s)$/;
const MAX_PLUGIN_LOGS = 80;

interface DiscoveredCandidate {
  inferredName: string;
  scope: PluginScope;
  runtime: PluginRuntimeKind;
  path: string;
  dir: string;
  isPackageDir?: boolean;
  manifest?: PluginManifest;
}

interface RegisteredPluginCommand {
  owner: string;
  pluginName: string;
  definition: PluginCommandDefinition;
}

interface LoadedPluginEntry {
  name: string;
  owner: string;
  scope: PluginScope;
  runtime: PluginRuntimeKind;
  path: string;
  disposers: PluginDisposer[];
}

export interface PluginManagerOptions {
  registry: ToolRegistry;
  hooks: HookRunner;
  specialistAgents: SpecialistAgentRegistry;
  config?: Partial<PluginsConfig>;
  workspaceRoot: string;
  globalPluginsDir?: string;
  projectPluginsDir?: string;
  dataDirRoot?: string;
  onNotify?: (message: string) => void;
}

function isZodSchemaLike(value: unknown): value is z.ZodTypeAny {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { safeParse?: unknown }).safeParse === "function",
  );
}

function normalizeJsonSchema(raw: unknown): JsonSchemaObject {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  return {
    ...obj,
    type: typeof obj.type === "string" ? obj.type : "object",
    properties:
      obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
        ? (obj.properties as Record<string, unknown>)
        : {},
  } as JsonSchemaObject;
}

function wrapPluginToolOutput(raw: unknown): ToolExecutionOutput {
  if (typeof raw === "string") {
    return { status: "success", text: raw };
  }
  return raw as ToolExecutionOutput;
}

/** Converts either a Zod-based `AgentTool` or plain JSON-Schema `PluginToolInput` into an `AgentTool`. */
export function adaptPluginTool(input: AgentTool | PluginToolInput): AgentTool {
  const params = input.parameters;
  const hasZod = isZodSchemaLike(params);
  const zodSchema = hasZod ? params : z.record(z.string(), z.unknown());
  const jsonSchema = hasZod
    ? (input as AgentTool).parametersJsonSchema
    : normalizeJsonSchema(params);

  return {
    name: input.name,
    description: input.description,
    parameters: zodSchema,
    ...(jsonSchema ? { parametersJsonSchema: jsonSchema } : {}),
    readOnly: input.readOnly ?? false,
    allowInPlan: input.allowInPlan,
    resolveWorkspaceArgs: input.resolveWorkspaceArgs,
    concurrency: input.concurrency,
    resourceAccess: (input as AgentTool).resourceAccess,
    enabled: (input as AgentTool).enabled,
    execute: async (args, context) => {
      const output = await input.execute(args as Record<string, unknown>, context);
      return wrapPluginToolOutput(output);
    },
  };
}

function normalizeCommandOutput(raw: PluginCommandResult | string | void): PluginCommandResult {
  if (typeof raw === "string") return { kind: "message", text: raw };
  if (raw && typeof raw === "object") return raw;
  return { kind: "message", text: "" };
}

function isWithinDirectory(targetPath: string, baseDir: string): boolean {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  const a = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const b = process.platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
  const rel = relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function sanitizeDirSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "plugin";
}

function normalizeRepoName(source: string): string {
  const cleaned = source.replace(/\.git$/i, "").replace(/[\\/]+$/, "");
  const base = basename(cleaned).toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return /^[a-z0-9][a-z0-9_-]*$/.test(base) ? base.slice(0, 48) : `plugin-${Date.now()}`;
}

export class PluginManager {
  private readonly registry: ToolRegistry;
  private readonly hooks: HookRunner;
  private readonly specialistAgents: SpecialistAgentRegistry;
  private readonly workspaceRoot: string;
  private readonly globalPluginsDir: string;
  private readonly projectPluginsDir: string;
  private readonly dataDirRoot: string;
  private readonly onNotify: ((message: string) => void) | undefined;

  private config: PluginsConfig;
  private disabledNames: Set<string>;
  private projectTrusted = false;
  private reloadCounter = 0;

  private readonly loadedPlugins = new Map<string, LoadedPluginEntry>();
  private readonly commands = new Map<string, RegisteredPluginCommand>();
  private readonly instructions: Array<{ owner: string; key: string; text: string }> = [];
  private records: PluginStatusRecord[] = [];
  private deferredCandidates: DiscoveredCandidate[] = [];
  private failedDiscoveries: Array<{ file: string; error: string }> = [];

  constructor(options: PluginManagerOptions) {
    this.registry = options.registry;
    this.hooks = options.hooks;
    this.specialistAgents = options.specialistAgents;
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.globalPluginsDir = options.globalPluginsDir
      ? resolve(options.globalPluginsDir)
      : resolve(this.workspaceRoot, ".orchivox-global", "plugins");
    this.projectPluginsDir = options.projectPluginsDir
      ? resolve(options.projectPluginsDir)
      : resolve(this.workspaceRoot, ".agent", "plugins");
    this.dataDirRoot = options.dataDirRoot
      ? resolve(options.dataDirRoot)
      : resolve(this.workspaceRoot, ".agent", "plugin-data");
    this.onNotify = options.onNotify;
    this.config = {
      enabled: options.config?.enabled ?? true,
      paths: options.config?.paths ?? [],
      disabled: options.config?.disabled ?? [],
      config: options.config?.config ?? {},
      process_timeout_ms: options.config?.process_timeout_ms ?? 30_000,
    };
    this.disabledNames = new Set(this.config.disabled);
  }

  getGlobalPluginsDir(): string {
    return this.globalPluginsDir;
  }

  getProjectPluginsDir(): string {
    return this.projectPluginsDir;
  }

  isProjectTrusted(): boolean {
    return this.projectTrusted;
  }

  updateConfig(config: Partial<PluginsConfig>): void {
    this.config = {
      enabled: config.enabled ?? this.config.enabled,
      paths: config.paths ?? this.config.paths,
      disabled: config.disabled ?? this.config.disabled,
      config: config.config ?? this.config.config,
      process_timeout_ms: config.process_timeout_ms ?? this.config.process_timeout_ms,
    };
    this.disabledNames = new Set(this.config.disabled);
  }

  async loadAll(options: { trustProject?: boolean } = {}): Promise<PluginLoadReport> {
    if (options.trustProject !== undefined) {
      this.projectTrusted = options.trustProject;
    }

    await this.unloadAll();
    this.records = [];
    this.deferredCandidates = [];
    this.failedDiscoveries = [];

    const { candidates, discoveryErrors } = await this.discoverCandidates();
    for (const err of discoveryErrors) {
      this.failedDiscoveries.push(err);
      this.records.push({
        name: basename(err.file),
        scope: "configured",
        runtime: "js",
        path: err.file,
        status: "failed",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        error: err.error,
        logs: [],
      });
    }

    for (const candidate of candidates) {
      await this.processCandidate(candidate);
    }

    return this.getReport();
  }

  /** Activates deferred project plugins after the workspace has been trusted. */
  async loadProjectPlugins(): Promise<PluginLoadReport> {
    this.projectTrusted = true;
    if (this.deferredCandidates.length === 0) {
      return this.reload({ trustProject: true });
    }
    const pending = [...this.deferredCandidates];
    this.deferredCandidates = [];
    this.records = this.records.filter((r) => r.status !== "deferred_untrusted");

    for (const candidate of pending) {
      await this.processCandidate(candidate);
    }
    return this.getReport();
  }

  async reload(options: { trustProject?: boolean } = {}): Promise<PluginLoadReport> {
    this.reloadCounter += 1;
    return this.loadAll(options);
  }

  async setDisabled(name: string, disabled: boolean): Promise<PluginLoadReport> {
    if (disabled) this.disabledNames.add(name);
    else this.disabledNames.delete(name);
    return this.reload();
  }

  async install(
    source: string,
    options: { scope: "global" | "project" },
  ): Promise<{ name: string; path: string; report: PluginLoadReport }> {
    const trimmed = source.trim();
    if (!trimmed) throw new Error("Plugin install source is required.");
    const targetRoot = options.scope === "global" ? this.globalPluginsDir : this.projectPluginsDir;
    await mkdir(targetRoot, { recursive: true });

    let destPath: string;
    let inferredName: string;

    const isGitSource =
      /^(https?:\/\/|ssh:\/\/|git@)/i.test(trimmed) || /\.git$/i.test(trimmed);

    if (isGitSource) {
      inferredName = normalizeRepoName(trimmed);
      destPath = resolve(targetRoot, inferredName);
      if (!isWithinDirectory(destPath, targetRoot) || destPath === resolve(targetRoot)) {
        throw new Error(`Unsafe plugin destination path: ${destPath}`);
      }
      if (existsSync(destPath)) {
        throw new Error(`Target plugin already exists at ${destPath}`);
      }
      const proc = Bun.spawn(["git", "clone", "--depth", "1", trimmed, destPath], {
        cwd: this.workspaceRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        throw new Error(stderr.trim() || `git clone failed with exit code ${exitCode}`);
      }
    } else {
      const sourcePath = isAbsolute(trimmed)
        ? resolve(trimmed)
        : resolve(this.workspaceRoot, trimmed);
      const info = await stat(sourcePath).catch(() => undefined);
      if (!info) throw new Error(`Plugin source not found: ${sourcePath}`);

      if (info.isFile()) {
        if (!JS_FILE_PATTERN.test(sourcePath)) {
          throw new Error("Single-file plugin must end in .ts, .js, .mjs, or .cjs");
        }
        const fileName = basename(sourcePath);
        inferredName = fileName.replace(extname(fileName), "");
        destPath = resolve(targetRoot, fileName);
        if (!isWithinDirectory(destPath, targetRoot) || destPath === resolve(targetRoot)) {
          throw new Error(`Unsafe plugin destination path: ${destPath}`);
        }
        await cp(sourcePath, destPath);
      } else if (info.isDirectory()) {
        const manifest = await this.readManifest(join(sourcePath, "plugin.json")).catch(() => undefined);
        inferredName = manifest?.name?.trim() || basename(sourcePath);
        destPath = resolve(targetRoot, sanitizeDirSegment(inferredName));
        if (!isWithinDirectory(destPath, targetRoot) || destPath === resolve(targetRoot)) {
          throw new Error(`Unsafe plugin destination path: ${destPath}`);
        }
        await cp(sourcePath, destPath, { recursive: true });
      } else {
        throw new Error(`Unsupported plugin source type: ${sourcePath}`);
      }
    }

    const report = await this.reload({
      trustProject: options.scope === "project" ? true : undefined,
    });
    return { name: inferredName, path: destPath, report };
  }

  async remove(name: string): Promise<{ removedPath: string; report: PluginLoadReport }> {
    const target = this.getRecord(name);
    if (!target) {
      throw new Error(`Unknown plugin "${name}".`);
    }
    if (target.scope === "configured") {
      throw new Error(
        `Plugin "${name}" is configured in plugins.paths; remove it from config.yaml instead.`,
      );
    }

    const baseDir = target.scope === "global" ? this.globalPluginsDir : this.projectPluginsDir;
    const resolvedEntry = resolve(target.path);
    const resolvedBase = resolve(baseDir);
    if (!isWithinDirectory(resolvedEntry, resolvedBase)) {
      throw new Error(`Refusing to delete plugin outside ${resolvedBase}`);
    }

    const rel = relative(resolvedBase, resolvedEntry);
    const topSegment = rel.split(/[\\/]/)[0];
    if (!topSegment) {
      throw new Error(`Cannot determine plugin path to remove for "${name}".`);
    }
    const removeTarget = resolve(resolvedBase, topSegment);

    await this.unloadPlugin(target.name);
    await rm(removeTarget, { recursive: true, force: true });
    const report = await this.reload();
    return { removedPath: removeTarget, report };
  }

  getCommand(name: string): PluginCommandDefinition | undefined {
    const clean = name.startsWith("/") ? name.slice(1) : name;
    return (
      this.commands.get(clean)?.definition ??
      this.commands.get(clean.toLowerCase())?.definition
    );
  }

  listCommands(): Array<PluginCommandDefinition & { pluginName: string }> {
    return [...this.commands.values()].map((entry) => ({
      ...entry.definition,
      pluginName: entry.pluginName,
    }));
  }

  async executeCommand(
    name: string,
    rawArgs: string,
    context: Omit<PluginCommandContext, "callTool" | "notify">,
  ): Promise<PluginCommandResult | undefined> {
    const cmd = this.getCommand(name);
    if (!cmd) return undefined;
    const fullContext: PluginCommandContext = {
      ...context,
      callTool: (toolName, toolArgs, opts) => this.invokeTool(toolName, toolArgs, opts),
      notify: (message) => this.onNotify?.(message),
    };
    const result = await cmd.execute(rawArgs, fullContext);
    return normalizeCommandOutput(result);
  }

  getInstructions(): Array<{ key: string; text: string }> {
    return this.instructions.map(({ key, text }) => ({ key, text }));
  }

  listRecords(): PluginStatusRecord[] {
    return this.records.map((record) => ({
      ...record,
      tools: [...record.tools],
      commands: [...record.commands],
      agents: [...record.agents],
      hooks: [...record.hooks],
      logs: [...record.logs],
    }));
  }

  getRecord(name: string): PluginStatusRecord | undefined {
    return this.records.find((r) => r.name === name);
  }

  getReport(): PluginLoadReport {
    const loaded: string[] = [];
    const failed = [...this.failedDiscoveries];
    const deferred: string[] = [];
    const disabled: string[] = [];

    for (const record of this.records) {
      if (record.status === "active") loaded.push(record.name);
      else if (record.status === "deferred_untrusted") deferred.push(record.name);
      else if (record.status === "disabled") disabled.push(record.name);
      else if (
        record.status === "failed" &&
        !this.failedDiscoveries.some((d) => d.file === record.path)
      ) {
        failed.push({ file: record.path, error: record.error ?? "Failed to load plugin" });
      }
    }

    return {
      loaded,
      failed,
      deferred,
      disabled,
      records: this.listRecords(),
    };
  }

  async dispose(): Promise<void> {
    await this.hooks.runSessionEnd({}).catch(() => undefined);
    await this.unloadAll();
  }

  private async unloadAll(): Promise<void> {
    const names = [...this.loadedPlugins.keys()];
    for (const name of names) {
      await this.unloadPlugin(name);
    }
  }

  private async unloadPlugin(name: string): Promise<void> {
    const loaded = this.loadedPlugins.get(name);
    if (!loaded) return;
    this.loadedPlugins.delete(name);

    const { owner, disposers } = loaded;
    for (const disposer of disposers.reverse()) {
      try {
        await disposer();
      } catch {
        // Keep tearing down remaining resources cleanly.
      }
    }

    this.registry.unregisterGroup(owner);
    this.hooks.unregisterOwner(owner);
    this.specialistAgents.unregisterPluginAgents(owner);
    for (const [cmdName, cmd] of this.commands) {
      if (cmd.owner === owner) this.commands.delete(cmdName);
    }
    for (let index = this.instructions.length - 1; index >= 0; index -= 1) {
      if (this.instructions[index].owner === owner) {
        this.instructions.splice(index, 1);
      }
    }
  }

  private async invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    options: { mode?: AgentMode; signal?: AbortSignal } = {},
  ): Promise<{ content: string; isError: boolean }> {
    const result = await this.registry.run(
      { id: `plugin-call-${Date.now().toString(36)}`, name: toolName, arguments: args },
      options.mode ?? "build",
      options.signal,
    );
    const content =
      typeof result.content === "string"
        ? result.content
        : result.content
            .map((block) => (block.type === "text" ? block.text : "[image]"))
            .join("\n");
    return { content, isError: result.is_error };
  }

  private async discoverCandidates(): Promise<{
    candidates: DiscoveredCandidate[];
    discoveryErrors: Array<{ file: string; error: string }>;
  }> {
    const candidates: DiscoveredCandidate[] = [];
    const discoveryErrors: Array<{ file: string; error: string }> = [];

    const scanDir = async (dir: string, scope: PluginScope) => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const fullPath = resolve(dir, entry.name);
        if (entry.isFile() && JS_FILE_PATTERN.test(entry.name) && !IGNORED_JS_PATTERN.test(entry.name)) {
          candidates.push({
            inferredName: entry.name.replace(extname(entry.name), ""),
            scope,
            runtime: "js",
            path: fullPath,
            dir,
          });
        } else if (entry.isDirectory()) {
          const candidate = await this.resolveDirectoryCandidate(fullPath, scope);
          if (candidate instanceof Error) {
            discoveryErrors.push({ file: fullPath, error: candidate.message });
          } else if (candidate) {
            candidates.push(candidate);
          }
        }
      }
    };

    await scanDir(this.globalPluginsDir, "global");

    for (const rawPath of this.config.paths) {
      const resolvedPath = isAbsolute(rawPath)
        ? resolve(rawPath)
        : resolve(this.workspaceRoot, rawPath);
      const info = await stat(resolvedPath).catch(() => undefined);
      if (!info) {
        discoveryErrors.push({ file: resolvedPath, error: `Configured plugin path not found: ${resolvedPath}` });
        continue;
      }
      if (info.isFile()) {
        candidates.push({
          inferredName: basename(resolvedPath).replace(extname(resolvedPath), ""),
          scope: "configured",
          runtime: "js",
          path: resolvedPath,
          dir: resolve(resolvedPath, ".."),
        });
      } else if (info.isDirectory()) {
        const asPlugin = await this.resolveDirectoryCandidate(resolvedPath, "configured");
        if (asPlugin instanceof Error) {
          discoveryErrors.push({ file: resolvedPath, error: asPlugin.message });
        } else if (asPlugin) {
          candidates.push(asPlugin);
        } else {
          await scanDir(resolvedPath, "configured");
        }
      }
    }

    await scanDir(this.projectPluginsDir, "project");

    return { candidates, discoveryErrors };
  }

  private async resolveDirectoryCandidate(
    dirPath: string,
    scope: PluginScope,
  ): Promise<DiscoveredCandidate | Error | undefined> {
    const manifestPath = join(dirPath, "plugin.json");
    if (existsSync(manifestPath)) {
      let manifest: PluginManifest;
      try {
        manifest = await this.readManifest(manifestPath);
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }

      const inferredName = manifest.name.trim() || basename(dirPath);
      const isProcess =
        manifest.runtime === "process" ||
        (typeof manifest.command === "string" && manifest.command.trim().length > 0);
      if (isProcess) {
        return {
          inferredName,
          scope,
          runtime: "process",
          path: manifestPath,
          dir: dirPath,
          manifest,
        };
      }

      const entryName =
        manifest.entry?.trim() ??
        JS_ENTRY_NAMES.find((file) => existsSync(join(dirPath, file)));
      if (!entryName) {
        return new Error(`Plugin manifest ${manifestPath} has no JS entrypoint or process command.`);
      }
      const entryPath = resolve(dirPath, entryName);
      if (!existsSync(entryPath)) {
        return new Error(`Plugin entrypoint not found: ${entryPath}`);
      }
      return {
        inferredName,
        scope,
        runtime: "js",
        path: entryPath,
        dir: dirPath,
        isPackageDir: true,
        manifest,
      };
    }

    const indexFile = JS_ENTRY_NAMES.find((file) => existsSync(join(dirPath, file)));
    if (!indexFile) return undefined;
    return {
      inferredName: basename(dirPath),
      scope,
      runtime: "js",
      path: resolve(dirPath, indexFile),
      dir: dirPath,
      isPackageDir: true,
    };
  }

  private async readManifest(path: string): Promise<PluginManifest> {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<PluginManifest>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${path}`);
    }
    return {
      name: typeof parsed.name === "string" ? parsed.name : basename(resolve(path, "..")),
      version: typeof parsed.version === "string" ? parsed.version : undefined,
      description: typeof parsed.description === "string" ? parsed.description : undefined,
      runtime: parsed.runtime === "process" || parsed.runtime === "js" ? parsed.runtime : undefined,
      entry: typeof parsed.entry === "string" ? parsed.entry : undefined,
      command: typeof parsed.command === "string" ? parsed.command : undefined,
      args: Array.isArray(parsed.args)
        ? parsed.args.filter((item): item is string => typeof item === "string")
        : undefined,
      env:
        parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)
          ? Object.fromEntries(
              Object.entries(parsed.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined,
      timeout_ms:
        typeof parsed.timeout_ms === "number" && Number.isFinite(parsed.timeout_ms)
          ? parsed.timeout_ms
          : undefined,
    };
  }

  private upsertRecord(next: PluginStatusRecord): void {
    this.records = this.records.filter((existing) => {
      if (next.status === "deferred_untrusted") {
        return !(existing.name === next.name && existing.scope === next.scope);
      }
      if (existing.name !== next.name) return true;
      if (existing.status === "deferred_untrusted" && next.status === "active") return false;
      return existing.status === "failed" && existing.path !== next.path;
    });
    this.records.push(next);
  }

  private async processCandidate(candidate: DiscoveredCandidate): Promise<void> {
    if (!this.config.enabled) {
      this.upsertRecord({
        name: candidate.inferredName,
        version: candidate.manifest?.version,
        description: candidate.manifest?.description,
        scope: candidate.scope,
        runtime: candidate.runtime,
        path: candidate.path,
        status: "disabled",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        logs: [],
      });
      return;
    }

    if (candidate.scope === "project" && !this.projectTrusted) {
      this.deferredCandidates.push(candidate);
      this.upsertRecord({
        name: candidate.inferredName,
        version: candidate.manifest?.version,
        description: candidate.manifest?.description,
        scope: candidate.scope,
        runtime: candidate.runtime,
        path: candidate.path,
        status: "deferred_untrusted",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        logs: [],
      });
      return;
    }

    if (this.disabledNames.has(candidate.inferredName)) {
      this.upsertRecord({
        name: candidate.inferredName,
        version: candidate.manifest?.version,
        description: candidate.manifest?.description,
        scope: candidate.scope,
        runtime: candidate.runtime,
        path: candidate.path,
        status: "disabled",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        logs: [],
      });
      return;
    }

    if (candidate.runtime === "process") {
      await this.loadProcessPlugin(candidate);
    } else {
      await this.loadJsPlugin(candidate);
    }
  }

  private async loadJsPlugin(candidate: DiscoveredCandidate): Promise<void> {
    const logs: string[] = [];
    const appendLog = (level: "info" | "warn" | "error", message: string) => {
      logs.push(`[${level}] ${message}`);
      if (logs.length > MAX_PLUGIN_LOGS) logs.shift();
    };

    try {
      if (this.reloadCounter > 0) {
        invalidateModuleCache(candidate.path, candidate.isPackageDir ? candidate.dir : undefined);
      }
      const loaded = (await import(pathToFileURL(candidate.path).href)) as Record<string, unknown>;
      const exported = loaded.plugin ?? loaded.default;
      const definition = (
        typeof exported === "function" ? await (exported as () => unknown)() : exported
      ) as PluginDefinition | undefined;

      if (!definition || typeof definition.name !== "string" || definition.name.trim().length === 0) {
        throw new Error(
          "Plugin must export `plugin` or `default` as a PluginDefinition with a non-empty `name`.",
        );
      }

      const name = definition.name.trim();
      if (this.disabledNames.has(name)) {
        this.upsertRecord({
          name,
          version: definition.version ?? candidate.manifest?.version,
          description: definition.description ?? candidate.manifest?.description,
          scope: candidate.scope,
          runtime: "js",
          path: candidate.path,
          status: "disabled",
          tools: [],
          commands: [],
          agents: [],
          hooks: [],
          instructionsCount: 0,
          logs,
        });
        return;
      }

      // Override prior plugin of same name (e.g., project plugin overrides global)
      await this.unloadPlugin(name);

      const owner = `plugin:${name}`;
      const dataDir = join(this.dataDirRoot, sanitizeDirSegment(name));
      await mkdir(dataDir, { recursive: true });
      const pluginConfig = this.config.config[name] ?? {};

      const collectedTools: AgentTool[] = [];
      const collectedCommands: PluginCommandDefinition[] = [];
      const collectedAgents: PluginAgentDefinition[] = [];
      const collectedHooks: Array<{ phase: HookPhase; handler: HookHandler }> = [];
      const collectedInstructions: string[] = [];
      const disposers: PluginDisposer[] = [];

      if (definition.dispose) disposers.push(definition.dispose);

      for (const tool of definition.tools ?? []) {
        collectedTools.push(adaptPluginTool(tool));
      }
      for (const command of definition.commands ?? []) {
        collectedCommands.push(command);
      }
      for (const agent of definition.agents ?? []) {
        collectedAgents.push(agent);
      }
      if (definition.hooks) {
        for (const [phase, handlers] of Object.entries(definition.hooks) as Array<
          [HookPhase, HookHandler[] | undefined]
        >) {
          for (const handler of handlers ?? []) {
            collectedHooks.push({ phase, handler });
          }
        }
      }
      if (typeof definition.instructions === "string") {
        if (definition.instructions.trim()) collectedInstructions.push(definition.instructions);
      } else if (Array.isArray(definition.instructions)) {
        for (const item of definition.instructions) {
          if (typeof item === "string" && item.trim()) collectedInstructions.push(item);
        }
      }

      const ctx: PluginContext = {
        pluginName: name,
        scope: candidate.scope,
        workspaceRoot: this.workspaceRoot,
        dataDir,
        config: pluginConfig,
        registerTool: (tool) => {
          collectedTools.push(adaptPluginTool(tool));
        },
        registerCommand: (command) => {
          collectedCommands.push(command);
        },
        registerAgent: (agent) => {
          collectedAgents.push(agent);
        },
        on: (phase, handler) => {
          collectedHooks.push({ phase, handler });
        },
        addInstructions: (text) => {
          if (text.trim()) collectedInstructions.push(text.trim());
        },
        callTool: (toolName, args, opts) => this.invokeTool(toolName, args, opts),
        notify: (message) => {
          appendLog("info", message);
          this.onNotify?.(message);
        },
        log: appendLog,
      };

      try {
        const setupDisposer = await definition.setup?.(ctx);
        if (typeof setupDisposer === "function") disposers.push(setupDisposer);
      } catch (error) {
        for (const disposer of disposers.reverse()) {
          await Promise.resolve(disposer()).catch(() => undefined);
        }
        throw error;
      }

      await this.commitRegistrations({
        name,
        owner,
        version: definition.version ?? candidate.manifest?.version,
        description: definition.description ?? candidate.manifest?.description,
        scope: candidate.scope,
        runtime: "js",
        path: candidate.path,
        tools: collectedTools,
        commands: collectedCommands,
        agents: collectedAgents,
        hooks: collectedHooks,
        instructions: collectedInstructions,
        disposers,
        logs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.records.push({
        name: candidate.inferredName,
        version: candidate.manifest?.version,
        description: candidate.manifest?.description,
        scope: candidate.scope,
        runtime: "js",
        path: candidate.path,
        status: "failed",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        error: message,
        logs,
      });
    }
  }

  private async loadProcessPlugin(candidate: DiscoveredCandidate): Promise<void> {
    const manifest = candidate.manifest!;
    const logs: string[] = [];
    const appendLog = (level: "info" | "warn" | "error", message: string) => {
      logs.push(`[${level}] ${message}`);
      if (logs.length > MAX_PLUGIN_LOGS) logs.shift();
    };

    const dataDir = join(this.dataDirRoot, sanitizeDirSegment(candidate.inferredName));
    await mkdir(dataDir, { recursive: true });
    const pluginConfig = this.config.config[candidate.inferredName] ?? {};

    const client = new ProcessPluginClient({
      pluginName: candidate.inferredName,
      pluginDir: candidate.dir,
      manifest,
      workspaceRoot: this.workspaceRoot,
      dataDir,
      config: pluginConfig,
      defaultTimeoutMs: this.config.process_timeout_ms,
      host: {
        callTool: (toolName, args, opts) => this.invokeTool(toolName, args, opts),
        notify: (message) => {
          appendLog("info", message);
          this.onNotify?.(message);
        },
        log: appendLog,
      },
    });

    try {
      const initResult = await client.initialize();
      const name = initResult.name?.trim() || candidate.inferredName;
      if (this.disabledNames.has(name)) {
        await client.dispose();
        this.upsertRecord({
          name,
          version: initResult.version ?? manifest.version,
          description: initResult.description ?? manifest.description,
          scope: candidate.scope,
          runtime: "process",
          path: candidate.path,
          status: "disabled",
          tools: [],
          commands: [],
          agents: [],
          hooks: [],
          instructionsCount: 0,
          logs,
        });
        return;
      }

      await this.unloadPlugin(name);
      const owner = `plugin:${name}`;

      const tools: AgentTool[] = (initResult.tools ?? []).map((spec) =>
        adaptPluginTool({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
          readOnly: spec.readOnly,
          allowInPlan: spec.allowInPlan,
          concurrency: spec.concurrency,
          execute: (args: Record<string, unknown>, execCtx?: ToolExecutionContext) =>
            client.executeTool(spec.name, args, execCtx?.signal),
        }),
      );

      const commands: PluginCommandDefinition[] = (initResult.commands ?? []).map((spec) => ({
        name: spec.name,
        description: spec.description,
        requiresArgs: spec.requiresArgs,
        execute: (args, ctx) => client.executeCommand(spec.name, args, ctx),
      }));

      const agents = client.toAgentProfiles(initResult.agents);
      const hooks: Array<{ phase: HookPhase; handler: HookHandler }> = (initResult.hooks ?? []).map(
        (phase) => ({
          phase,
          handler: (hookContext) => client.invokeHook(phase, hookContext),
        }),
      );
      const instructions = (initResult.instructions ?? []).filter(
        (line): line is string => typeof line === "string" && line.trim().length > 0,
      );

      await this.commitRegistrations({
        name,
        owner,
        version: initResult.version ?? manifest.version,
        description: initResult.description ?? manifest.description,
        scope: candidate.scope,
        runtime: "process",
        path: candidate.path,
        tools,
        commands,
        agents,
        hooks,
        instructions,
        disposers: [() => client.dispose()],
        logs,
      });
    } catch (error) {
      await client.dispose().catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      this.records.push({
        name: candidate.inferredName,
        version: manifest.version,
        description: manifest.description,
        scope: candidate.scope,
        runtime: "process",
        path: candidate.path,
        status: "failed",
        tools: [],
        commands: [],
        agents: [],
        hooks: [],
        instructionsCount: 0,
        error: message,
        logs,
      });
    }
  }

  private async commitRegistrations(input: {
    name: string;
    owner: string;
    version?: string;
    description?: string;
    scope: PluginScope;
    runtime: PluginRuntimeKind;
    path: string;
    tools: AgentTool[];
    commands: PluginCommandDefinition[];
    agents: PluginAgentDefinition[];
    hooks: Array<{ phase: HookPhase; handler: HookHandler }>;
    instructions: string[];
    disposers: PluginDisposer[];
    logs: string[];
  }): Promise<void> {
    try {
      if (input.tools.length > 0) {
        this.registry.replaceGroup(input.owner, input.tools);
      }
      for (const { phase, handler } of input.hooks) {
        this.hooks.registerHandler(phase, handler, input.owner);
      }
      for (const agent of input.agents) {
        this.specialistAgents.registerPluginAgent(input.owner, agent);
      }
      for (const command of input.commands) {
        const key = command.name.startsWith("/") ? command.name.slice(1) : command.name;
        this.commands.set(key, {
          owner: input.owner,
          pluginName: input.name,
          definition: command,
        });
      }
      input.instructions.forEach((text, index) => {
        this.instructions.push({
          owner: input.owner,
          key: `${sanitizeDirSegment(input.name)}-${index}`,
          text: text.trim(),
        });
      });

      this.loadedPlugins.set(input.name, {
        name: input.name,
        owner: input.owner,
        scope: input.scope,
        runtime: input.runtime,
        path: input.path,
        disposers: input.disposers,
      });

      const hookPhases = [...new Set(input.hooks.map((h) => h.phase))];
      this.upsertRecord({
        name: input.name,
        version: input.version,
        description: input.description,
        scope: input.scope,
        runtime: input.runtime,
        path: input.path,
        status: "active",
        tools: input.tools.map((t) => t.name),
        commands: input.commands.map((c) => c.name),
        agents: input.agents.map((a) => a.name),
        hooks: hookPhases,
        instructionsCount: input.instructions.length,
        logs: input.logs,
      });
    } catch (error) {
      for (const disposer of input.disposers.reverse()) {
        await Promise.resolve(disposer()).catch(() => undefined);
      }
      this.registry.unregisterGroup(input.owner);
      this.hooks.unregisterOwner(input.owner);
      this.specialistAgents.unregisterPluginAgents(input.owner);
      for (const [cmdName, cmd] of this.commands) {
        if (cmd.owner === input.owner) this.commands.delete(cmdName);
      }
      for (let index = this.instructions.length - 1; index >= 0; index -= 1) {
        if (this.instructions[index].owner === input.owner) {
          this.instructions.splice(index, 1);
        }
      }
      throw error;
    }
  }
}
