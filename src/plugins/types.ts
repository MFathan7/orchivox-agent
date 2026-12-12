import type { z } from "zod";

import type { SpecialistAgentProfile } from "../agent/specialist-agents";
import type {
  AgentTool,
  ToolConcurrency,
  ToolExecutionContext,
} from "../tools/registry";
import type { AgentMode, JsonSchemaObject } from "../types/schema";
import type { ToolExecutionOutput } from "../types/tool-output";

export type HookPhase =
  | "PreToolUse"
  | "PostToolUse"
  | "BeforeTurn"
  | "AfterTurn"
  | "BeforeModelCall"
  | "AfterModelCall"
  | "OnStop"
  | "OnError"
  | "SessionStart"
  | "SessionEnd"
  | "OnCompaction";

export interface HookContext {
  phase: HookPhase;
  sessionId?: string;
  mode?: AgentMode;
  model?: string;
  turn?: number;
  toolName?: string;
  args?: Record<string, unknown>;
  filePath?: string;
  resultContent?: string;
  isError?: boolean;
  userText?: string;
  assistantText?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface HookOutcome {
  allowed?: boolean;
  reason?: string;
  notes?: string[];
  args?: Record<string, unknown>;
  resultContent?: string;
}

export type HookHandler = (
  context: HookContext,
) => HookOutcome | void | Promise<HookOutcome | void>;

export type PluginScope = "global" | "project" | "configured";
export type PluginRuntimeKind = "js" | "process";
export type PluginStatusKind = "active" | "disabled" | "failed" | "deferred_untrusted";

export interface PluginToolInput {
  readonly name: string;
  readonly description: string;
  readonly parameters?: z.ZodTypeAny | JsonSchemaObject;
  readonly readOnly?: boolean;
  readonly allowInPlan?: boolean;
  readonly resolveWorkspaceArgs?: boolean;
  readonly concurrency?:
    | ToolConcurrency
    | ((args: Record<string, unknown>) => ToolConcurrency);
  execute(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<ToolExecutionOutput | string> | ToolExecutionOutput | string;
}

export interface PluginCommandContext {
  workspaceRoot: string;
  mode: AgentMode;
  sessionId?: string;
  signal?: AbortSignal;
  callTool: PluginContext["callTool"];
  notify: (message: string) => void;
}

export type PluginCommandResult =
  | { kind: "message"; text: string }
  | { kind: "prompt"; prompt: string; agent?: string }
  | { kind: "error"; text: string };

export interface PluginCommandDefinition {
  name: string;
  description: string;
  requiresArgs?: boolean;
  execute: (
    args: string,
    ctx: PluginCommandContext,
  ) =>
    | Promise<PluginCommandResult | string | void>
    | PluginCommandResult
    | string
    | void;
}

export type PluginAgentDefinition = Omit<SpecialistAgentProfile, "source">;

export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  runtime?: PluginRuntimeKind;
  entry?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeout_ms?: number;
}

export type PluginDisposer = () => void | Promise<void>;

export interface PluginContext {
  pluginName: string;
  scope: PluginScope;
  workspaceRoot: string;
  dataDir: string;
  config: Record<string, unknown>;
  registerTool(tool: PluginToolInput): void;
  registerCommand(command: PluginCommandDefinition): void;
  registerAgent(agent: PluginAgentDefinition): void;
  on(phase: HookPhase, handler: HookHandler): void;
  addInstructions(text: string): void;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { mode?: AgentMode; signal?: AbortSignal },
  ): Promise<{ content: string; isError: boolean }>;
  notify(message: string): void;
  log(level: "info" | "warn" | "error", message: string): void;
}

export interface PluginDefinition {
  name: string;
  version?: string;
  description?: string;
  tools?: Array<AgentTool | PluginToolInput>;
  hooks?: Partial<Record<HookPhase, HookHandler[]>>;
  commands?: PluginCommandDefinition[];
  agents?: PluginAgentDefinition[];
  instructions?: string | string[];
  setup?: (
    ctx: PluginContext,
  ) => Promise<void | PluginDisposer> | void | PluginDisposer;
  dispose?: PluginDisposer;
}

export interface PluginStatusRecord {
  name: string;
  version?: string;
  description?: string;
  scope: PluginScope;
  runtime: PluginRuntimeKind;
  path: string;
  status: PluginStatusKind;
  tools: string[];
  commands: string[];
  agents: string[];
  hooks: HookPhase[];
  instructionsCount: number;
  error?: string;
  logs: string[];
}

export interface PluginLoadReport {
  loaded: string[];
  failed: Array<{ file: string; error: string }>;
  deferred: string[];
  disabled: string[];
  records: PluginStatusRecord[];
}
