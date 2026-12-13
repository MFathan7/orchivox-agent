import { parse as parseYaml } from "yaml";
import { z } from "zod";

import type { CatalogModel } from "../provider/model-catalog";
import { TokenPricingSchema } from "../types/schema";
import { AUTO_THEME } from "../types/theme";
import { DEFAULT_UI_LAYOUT, UI_LAYOUTS } from "../types/ui-layout";

export const CONFIG_PATH = ".agent/config.yaml";

export type EnvMap = Record<string, string | undefined>;

export class ConfigError extends Error {
  readonly source: string;
  readonly issues: readonly string[];

  constructor(message: string, source: string, issues: readonly string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.source = source;
    this.issues = issues;
  }
}

export const ProviderKindSchema = z.enum(["openai", "anthropic", "openclaude", "ollama", "openrouter"]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_MAX_OUTPUT = 32_000;
/** Hard ceiling for a catalog output limit unless the profile overrides it. */
export const MAX_OUTPUT_CEILING = 64_000;

export const ModelCapabilitiesSchema = z.object({
  tool_calling: z.boolean().default(true),
  reasoning: z.boolean().default(false),
  vision: z.boolean().default(false),
  context_window: z.number().int().positive().optional(),
  max_input: z.number().int().positive().optional(),
  max_output: z.number().int().positive().optional(),
  structured_output: z.boolean().default(false),
  temperature: z.boolean().default(true),
  pdf: z.boolean().default(false),
  parallel_tool_calls: z.boolean().default(true),
  edit_mode: z.enum(["hashline", "exact"]).default("hashline"),
  patch: z.boolean().default(true),
  reasoning_efforts: z.array(z.string().min(1)).optional(),
  reasoning_budget_min: z.number().int().positive().optional(),
  reasoning_budget_max: z.number().int().positive().optional(),
});
export type CapabilitySource = "default" | "catalog" | "runtime" | "learned" | "override";
export interface LimitSources {
  context?: CapabilitySource;
  input?: CapabilitySource;
  output?: CapabilitySource;
}
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema> & {
  source?: CapabilitySource;
  limit_sources?: LimitSources;
};

/** Metadata reported by a provider runtime such as Ollama, vLLM, LM Studio, or LiteLLM. */
export interface RuntimeModelMetadata {
  contextWindow?: number;
  maxInput?: number;
  maxOutput?: number;
  toolCalling?: boolean;
  reasoning?: boolean;
  vision?: boolean;
  family?: string;
}

export const ModelCapabilitiesPatchSchema = z.object({
  tool_calling: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  vision: z.boolean().optional(),
  context_window: z.number().int().positive().optional(),
  max_input: z.number().int().positive().optional(),
  max_output: z.number().int().positive().optional(),
  structured_output: z.boolean().optional(),
  temperature: z.boolean().optional(),
  pdf: z.boolean().optional(),
  parallel_tool_calls: z.boolean().optional(),
  edit_mode: z.enum(["hashline", "exact"]).optional(),
  patch: z.boolean().optional(),
  reasoning_efforts: z.array(z.string().min(1)).optional(),
  reasoning_budget_min: z.number().int().positive().optional(),
  reasoning_budget_max: z.number().int().positive().optional(),
});
export type ModelCapabilitiesPatch = z.infer<typeof ModelCapabilitiesPatchSchema>;

export const ProviderProfileSchema = z.object({
  kind: ProviderKindSchema,
  base_url: z.url(),
  api_key: z.string().min(1).optional(),
  models: z.array(z.string().min(1)).default([]),
  model_capabilities: z.record(z.string(), ModelCapabilitiesPatchSchema).default({}),
  catalog_provider: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  timeout_ms: z.number().int().positive().default(60_000),
  pricing: TokenPricingSchema.optional(),
  enabled: z.boolean().default(true),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export function inferModelCapabilities(_kind: ProviderKind, model: string): ModelCapabilities {
  const lower = model.toLowerCase();
  // Generic capability tokens only - no specific model or provider brand names:
  const reasoning = /(^|[^a-z0-9])(reasoning|thinking|thought|reason)([^a-z0-9]|$)|-r\d+\b/i.test(lower);
  const vision = /(^|[^a-z0-9])(vision|visual|multimodal)([^a-z0-9]|$)|-vl\b/i.test(lower);
  return {
    tool_calling: true,
    reasoning,
    vision,
    structured_output: false,
    temperature: true,
    pdf: false,
    parallel_tool_calls: true,
    edit_mode: "hashline",
    patch: true,
  };
}

export interface LearnedModelLimits {
  contextWindow?: number;
  maxInput?: number;
  maxOutput?: number;
}

export interface CapabilityResolutionContext {
  catalogModel?: CatalogModel;
  runtime?: RuntimeModelMetadata;
  learned?: LearnedModelLimits;
}

function positiveLimit(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

export function resolveModelCapabilities(
  profile: ProviderProfile,
  model?: string,
  context: CapabilityResolutionContext = {},
): ModelCapabilities {
  const key = model ?? profile.models[0] ?? "";
  const inferred = inferModelCapabilities(profile.kind, key);
  const explicit = key ? profile.model_capabilities[key] : undefined;

  const capabilities: ModelCapabilities = {
    ...inferred,
    context_window: DEFAULT_CONTEXT_WINDOW,
    max_output: DEFAULT_MAX_OUTPUT,
    source: "default",
    limit_sources: { context: "default", output: "default" },
  };

  const applyLimits = (
    limits: LearnedModelLimits,
    source: CapabilitySource,
  ): void => {
    const contextWindow = positiveLimit(limits.contextWindow);
    const maxInput = positiveLimit(limits.maxInput);
    const maxOutput = positiveLimit(limits.maxOutput);
    if (contextWindow !== undefined) {
      capabilities.context_window = contextWindow;
      capabilities.limit_sources = { ...capabilities.limit_sources, context: source };
    }
    if (maxInput !== undefined) {
      capabilities.max_input = maxInput;
      capabilities.limit_sources = { ...capabilities.limit_sources, input: source };
    }
    if (maxOutput !== undefined) {
      capabilities.max_output = maxOutput;
      capabilities.limit_sources = { ...capabilities.limit_sources, output: source };
    }
  };

  if (context.catalogModel) {
    const catalog = context.catalogModel;
    const effort = catalog.reasoningOptions.find((option) => option.type === "effort");
    const budget = catalog.reasoningOptions.find(
      (option) => option.type === "budget_tokens" || option.type === "budget",
    );
    capabilities.tool_calling = catalog.toolCall;
    capabilities.reasoning = catalog.reasoning;
    capabilities.vision = catalog.attachment && catalog.modalities.input.includes("image");
    capabilities.structured_output = catalog.structuredOutput;
    capabilities.temperature = catalog.temperature;
    capabilities.pdf = catalog.modalities.input.includes("pdf");
    capabilities.parallel_tool_calls = inferred.parallel_tool_calls;
    capabilities.reasoning_efforts = effort?.values;
    capabilities.reasoning_budget_min = budget?.min;
    capabilities.reasoning_budget_max = budget?.max;
    applyLimits(
      {
        contextWindow: catalog.limit.context,
        maxInput: catalog.limit.input,
        maxOutput: catalog.limit.output,
      },
      "catalog",
    );
  }

  if (context.learned) applyLimits(context.learned, "learned");

  if (context.runtime) {
    const runtime = context.runtime;
    if (runtime.toolCalling !== undefined) capabilities.tool_calling = runtime.toolCalling;
    if (runtime.reasoning !== undefined) capabilities.reasoning = runtime.reasoning;
    if (runtime.vision !== undefined) capabilities.vision = runtime.vision;
    applyLimits(
      {
        contextWindow: runtime.contextWindow,
        maxInput: runtime.maxInput,
        maxOutput: runtime.maxOutput,
      },
      "runtime",
    );
  }

  if (explicit) {
    capabilities.tool_calling = explicit.tool_calling ?? capabilities.tool_calling;
    capabilities.reasoning = explicit.reasoning ?? capabilities.reasoning;
    capabilities.vision = explicit.vision ?? capabilities.vision;
    capabilities.structured_output = explicit.structured_output ?? capabilities.structured_output;
    capabilities.temperature = explicit.temperature ?? capabilities.temperature;
    capabilities.pdf = explicit.pdf ?? capabilities.pdf;
    capabilities.parallel_tool_calls = explicit.parallel_tool_calls ?? capabilities.parallel_tool_calls;
    capabilities.edit_mode = explicit.edit_mode ?? capabilities.edit_mode;
    capabilities.patch = explicit.patch ?? capabilities.patch;
    capabilities.reasoning_efforts = explicit.reasoning_efforts ?? capabilities.reasoning_efforts;
    capabilities.reasoning_budget_min = explicit.reasoning_budget_min ?? capabilities.reasoning_budget_min;
    capabilities.reasoning_budget_max = explicit.reasoning_budget_max ?? capabilities.reasoning_budget_max;
    applyLimits(
      {
        contextWindow: explicit.context_window,
        maxInput: explicit.max_input,
        maxOutput: explicit.max_output,
      },
      "override",
    );
  }

  // A catalog entry can report an output limit larger than the proxy in front of
  // the model really allows. Keep long answers possible but bounded unless the
  // profile overrides the value explicitly.
  if (
    explicit?.max_output === undefined &&
    capabilities.max_output !== undefined &&
    capabilities.max_output > MAX_OUTPUT_CEILING
  ) {
    capabilities.max_output = MAX_OUTPUT_CEILING;
  }

  capabilities.source = capabilities.limit_sources?.context ?? "default";
  return capabilities;
}

export const ModelRefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const RolesConfigSchema = z.object({
  main_model: ModelRefSchema.optional(),
  fast_model: ModelRefSchema.optional(),
  advisor_model: ModelRefSchema.optional(),
});
export type RolesConfig = z.infer<typeof RolesConfigSchema>;

export const InboundServerConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(8787),
  hostname: z.string().min(1).default("127.0.0.1"),
  api_key: z.string().min(1).optional(),
  enable_openapi: z.boolean().default(true),
  enable_openclaude: z.boolean().default(false),
  enable_a2a: z.boolean().default(true),
  agent_name: z.string().min(1).optional(),
  agent_description: z.string().min(1).optional(),
  public_url: z.url().optional(),
});
export type InboundServerConfig = z.infer<typeof InboundServerConfigSchema>;

export const RemoteAgentConfigSchema = z.object({
  url: z.url(),
  protocol: z.enum(["a2a", "orchivox", "openai"]).default("a2a"),
  description: z.string().optional(),
  api_key: z.string().min(1).optional(),
  api_key_env: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  timeout_ms: z.number().int().min(1000).max(600_000).default(120_000),
  enabled: z.boolean().default(true),
});
export type RemoteAgentConfig = z.infer<typeof RemoteAgentConfigSchema>;

export const LspServerConfigSchema = z.object({
  command: z.string().min(1),
  request_timeout_ms: z.number().int().min(100).max(120_000).default(30_000),
  args: z.array(z.string()).default([]),
  root_markers: z.array(z.string().min(1)).default([]),
  env: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
});
export type LspServerConfig = z.infer<typeof LspServerConfigSchema>;

const MCP_TYPE_ALIASES: Record<string, "stdio" | "http" | "sse"> = {
  stdio: "stdio",
  local: "stdio",
  http: "http",
  remote: "http",
  "streamable-http": "http",
  streamable_http: "http",
  streamablehttp: "http",
  sse: "sse",
};

/** Normalizes ecosystem MCP server entries (Claude, OpenCode, OMP, Pi, Cursor, VS Code) to Orchivox schema fields. */
export function normalizeRawMcpServer(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...input };

  if (out.url === undefined) {
    const aliasUrl = input.serverUrl ?? input.httpUrl;
    if (aliasUrl !== undefined) out.url = aliasUrl;
  }
  if (Array.isArray(input.command)) {
    const parts = input.command.filter((entry): entry is string => typeof entry === "string");
    if (parts.length > 0) {
      out.command = parts[0];
      const tail = parts.slice(1);
      const existingArgs = Array.isArray(input.args)
        ? input.args.filter((entry): entry is string => typeof entry === "string")
        : [];
      out.args = [...tail, ...existingArgs];
    }
  }
  if (out.env === undefined && input.environment !== undefined) {
    out.env = input.environment;
  }
  if (out.enabled === undefined && typeof input.disabled === "boolean") {
    out.enabled = !input.disabled;
  }
  if (out.request_timeout_ms === undefined && typeof input.timeout === "number") {
    out.request_timeout_ms = input.timeout;
  }
  if (out.include_tools === undefined && input.includeTools !== undefined) {
    out.include_tools = input.includeTools;
  }
  if (out.exclude_tools === undefined) {
    const excluded = input.excludeTools ?? input.disabledTools;
    if (excluded !== undefined) out.exclude_tools = excluded;
  }
  if (out.allow_in_plan === undefined && typeof input.allowInPlan === "boolean") {
    out.allow_in_plan = input.allowInPlan;
  }
  if (out.read_only_tools === undefined && input.readOnlyTools !== undefined) {
    out.read_only_tools = input.readOnlyTools;
  }

  if (out.transport === undefined) {
    const rawType = typeof input.type === "string" ? input.type.trim().toLowerCase() : undefined;
    if (rawType && MCP_TYPE_ALIASES[rawType]) {
      out.transport = MCP_TYPE_ALIASES[rawType];
    } else if (typeof out.url === "string" && out.command === undefined) {
      out.transport = "http";
    } else if (typeof out.command === "string") {
      out.transport = "stdio";
    }
  }
  return out;
}

const RawMcpServerSchema = z
  .object({
    transport: z.enum(["stdio", "http", "sse"]).default("stdio"),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).optional(),
    url: z.url().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    env: z.record(z.string(), z.string()).default({}),
    connect_timeout_ms: z.number().int().min(1).max(2_147_483_647).optional(),
    request_timeout_ms: z.number().int().min(1).max(2_147_483_647).optional(),
    enabled: z.boolean().default(true),
    include_tools: z.array(z.string().min(1)).optional(),
    exclude_tools: z.array(z.string().min(1)).optional(),
    allow_in_plan: z.boolean().optional(),
    read_only_tools: z.array(z.string().min(1)).optional(),
    oauth: z.object({
      client_id: z.string().min(1).max(2048).optional(),
      issuer: z.url().optional(),
      scope: z.string().max(4096).regex(/^[\x20-\x7e]*$/).optional(),
      redirect_port: z.number().int().min(1).max(65535).optional(),
    }).strict().refine((value) => !value.client_id || !!value.issuer, "A pre-registered OAuth client requires its issuer URL.").optional(),
  })
  .refine((value) => (value.transport === "stdio" ? value.command !== undefined : value.url !== undefined), {
    message: "stdio transport requires command, http and sse transports require url",
  });

export const McpServerConfigSchema = z.preprocess(
  (raw) => normalizeRawMcpServer(raw) ?? raw,
  RawMcpServerSchema,
);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpLifecycleConfigSchema = z.object({
  connect_concurrency: z.number().int().min(1).max(32).default(4),
  connect_timeout_ms: z.number().int().min(1).default(30000),
  request_timeout_ms: z.number().int().min(1).default(60000),
  reconnect_attempts: z.number().int().min(0).max(10).default(2),
  reconnect_delay_ms: z.number().int().min(1).default(500),
  cache_ttl_ms: z.number().int().min(0).default(300000),
  max_catalog_pages: z.number().int().min(1).max(1000).default(100),
});
export type McpLifecycleConfig = z.infer<typeof McpLifecycleConfigSchema>;

export const McpConfigSchema = z.object({
  servers: z.record(z.string().min(1), McpServerConfigSchema).default({}),
  lifecycle: McpLifecycleConfigSchema.prefault({}),
  auto_discover: z.boolean().default(true),
});

export const FilesystemPermissionsSchema = z.object({
  read: z.array(z.string().min(1)).default(["**/*"]),
  write: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([".git/**", ".env", ".env.*"]),
});
export type FilesystemPermissions = z.infer<typeof FilesystemPermissionsSchema>;

export const NetworkPermissionsSchema = z.object({
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
});
export type NetworkPermissions = z.infer<typeof NetworkPermissionsSchema>;

export const CommandPermissionsSchema = z.object({
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
  escalate: z.enum(["allow", "ask", "deny"]).default("ask"),
});
export type CommandPermissions = z.infer<typeof CommandPermissionsSchema>;

export const HookCommandSchema = z.object({
  match: z.string().min(1).default("*"),
  command: z.string().min(1),
  timeout_ms: z.number().int().positive().default(30_000),
});
export type HookCommand = z.infer<typeof HookCommandSchema>;

export const HooksConfigSchema = z.object({
  pre_tool_use: z.array(HookCommandSchema).default([]),
  post_tool_use: z.array(HookCommandSchema).default([]),
  before_turn: z.array(HookCommandSchema).default([]),
  after_turn: z.array(HookCommandSchema).default([]),
  before_model_call: z.array(HookCommandSchema).default([]),
  after_model_call: z.array(HookCommandSchema).default([]),
  on_stop: z.array(HookCommandSchema).default([]),
  on_error: z.array(HookCommandSchema).default([]),
  session_start: z.array(HookCommandSchema).default([]),
  session_end: z.array(HookCommandSchema).default([]),
  on_compaction: z.array(HookCommandSchema).default([]),
});
export type HooksConfig = z.infer<typeof HooksConfigSchema>;

export const PluginsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  paths: z.array(z.string().min(1)).default([]),
  disabled: z.array(z.string().min(1)).default([]),
  config: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  process_timeout_ms: z.number().int().positive().default(30_000),
});
export type PluginsConfig = z.infer<typeof PluginsConfigSchema>;

export const SandboxPermissionsSchema = z.object({
  filesystem: FilesystemPermissionsSchema.prefault({}),
  network: NetworkPermissionsSchema.prefault({}),
  commands: CommandPermissionsSchema.prefault({}),
});
export type SandboxPermissions = z.infer<typeof SandboxPermissionsSchema>;

export const SandboxConfigSchema = z.object({
  permissions: SandboxPermissionsSchema.prefault({}),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const PermissionRuleSchema = z.object({
  action: z.string().min(1),
  resource: z.string().min(1),
  effect: z.enum(["allow", "deny", "ask"]),
});
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

export const CompactionBufferSchema = z
  .union([
    z.number().int().nonnegative(),
    z.string().regex(/^\d+(?:\.\d+)?%$/, "buffer must be a token count or a percentage like 15%"),
  ])
  .default("15%");

export const CompactionConfigSchema = z.object({
  auto: z.boolean().default(true),
  keep_tokens: z.number().int().positive().default(15_000),
  // Room kept free for the reply. A percentage or a token count.
  buffer: CompactionBufferSchema,
  // Write a summary in the background near the threshold.
  precompute: z.boolean().default(false),
  reserve_tokens: z.number().int().positive().optional(),
  // Output reserve used to compute the prompt budget. Wins over reserve_tokens.
  reserved: z.number().int().positive().optional(),
  // Drop old tool output before compaction. Off by default: the summary keeps
  // the conversation intact, while prune removes detail without a summary.
  prune: z.boolean().default(false),
  prune_protect_tokens: z.number().int().positive().default(40_000),
  prune_min_tokens: z.number().int().positive().default(20_000),
  buffer_ratio: z.number().min(0).max(0.9).optional(),
  buffer_tokens: z.number().int().positive().optional(),
});
export type CompactionConfig = z.infer<typeof CompactionConfigSchema>;

export const WebSearchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.enum(["tavily", "brave", "exa", "firecrawl", "duckduckgo", "random"]).default("random"),
  max_results: z.number().int().positive().default(8),
});
export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>;

export const WebFetchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  // Cap the converted text, not the raw bytes, so Arabic and CJK payloads do not
  // fill the context with a single fetch.
  max_chars: z.number().int().positive().default(24_000),
});
export type WebFetchConfig = z.infer<typeof WebFetchConfigSchema>;

export const PromptConfigSchema = z.object({
  // "auto" always uses the full prompt, so every provider gets the same
  // instructions. "compact" is an explicit opt-in for very small models.
  style: z.enum(["auto", "full", "compact"]).default("auto"),
});
export type PromptConfig = z.infer<typeof PromptConfigSchema>;

export const DEFAULT_WORKER_STEPS = 40;

export const LimitsConfigSchema = z.object({
  // Warn once when a session passes this many tokens. It never blocks work.
  session_tokens: z.number().int().positive().optional(),
  // Stop a turn after this many tokens across its internal steps.
  turn_tokens: z.number().int().positive().optional(),
  // Stop a turn after this many tool calls. 0 disables the check.
  max_tool_calls: z.number().int().nonnegative().default(100),
  tool_argument_retries: z.number().int().min(0).max(2).default(1),
  // Suppress an identical tool call after this many in one turn. 0 disables it.
  max_repeated_calls: z.number().int().nonnegative().default(0),
  // Stop a turn after this many seconds. 0 disables the check.
  max_wall_seconds: z.number().int().nonnegative().default(1200),
  // Review remaining work every N tool calls, without a separate model request.
  checkpoint_interval: z.number().int().nonnegative().default(25),
  // Stop new web searches after this many per turn. 0 disables the check.
  max_web_searches: z.number().int().nonnegative().default(0),
  // Maximum number of task-board workers held at once.
  max_workers_per_turn: z.number().int().positive().default(10),
  // Stop one worker after this many tokens. 0 disables the per-worker budget.
  worker_tokens: z.number().int().nonnegative().default(0),
  worker_steps: z.number().int().nonnegative().default(DEFAULT_WORKER_STEPS),
  // Explicit request-body cap. 0 disables the preflight byte guard.
  max_request_bytes: z.number().int().nonnegative().default(0),
  // Warn when resuming a session above either size. 0 disables the check.
  session_warn_tokens: z.number().int().nonnegative().default(20_000_000),
  session_warn_bytes: z.number().int().nonnegative().default(800_000),
});
export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;

export const ToolsConfigSchema = z.object({
  max_concurrent: z.number().int().min(1).max(16).default(8),
  eval_max_kernels: z.number().int().min(1).max(32).default(8),
  eval_idle_seconds: z.number().int().min(60).max(3600).default(600),
  // Off by default. read-only batches read tools; full adds file edits.
  code_mode: z.enum(["off", "read-only", "full"]).default("off"),
  // Maximum files returned by glob_files.
  glob_limit: z.number().int().positive().default(100),
  // Maximum matches returned by grep_search.
  grep_limit: z.number().int().positive().default(100),
  // Timeout for glob_files and grep_search.
  search_timeout_seconds: z.number().int().positive().default(30),
});
export type ToolsConfig = z.infer<typeof ToolsConfigSchema>;

export const SkillsConfigSchema = z.object({
  // 0 means no cap. The model context window is the only limit.
  max_body_chars: z.number().int().nonnegative().default(0),
});
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

export const DocumentsImageConfigSchema = z.object({
  auto_resize: z.boolean().default(true),
  max_width: z.number().int().positive().default(2_000),
  max_height: z.number().int().positive().default(2_000),
  max_base64_bytes: z.number().int().positive().default(5_242_880),
});
export type DocumentsImageConfig = z.infer<typeof DocumentsImageConfigSchema>;

export const DocumentsConfigSchema = z.object({
  max_chars: z.number().int().positive().default(24_000),
  max_pages: z.number().int().positive().default(20),
  max_sheet_rows: z.number().int().positive().default(200),
  max_sheet_columns: z.number().int().positive().default(50),
  max_file_mb: z.number().positive().default(40),
  max_uncompressed_mb: z.number().positive().default(100),
  preview_chars: z.number().int().positive().default(4_000),
  spill_threshold_chars: z.number().int().positive().default(24_000),
  image: DocumentsImageConfigSchema.prefault({}),
});
export type DocumentsConfig = z.infer<typeof DocumentsConfigSchema>;

export const ReasoningConfigSchema = z.object({
  // 0 disables the runaway reasoning limit. A provider max output is the real
  // boundary; the user can stop a turn with Esc.
  max_silent_chars: z.number().int().nonnegative().default(0),
  // Stop a turn when the provider sends no event at all for this many seconds.
  // Streaming reasoning tokens count as progress and keep resetting this timer.
  max_silent_seconds: z.number().int().positive().default(180),
});
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>;

export const ModeModelSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type ModeModel = z.infer<typeof ModeModelSchema>;

export const ModeSettingsSchema = z.object({
  model: ModeModelSchema.optional(),
  reasoning: z.string().min(1).optional(),
  /** Provider steps for one turn. 0 means unlimited. */
  steps: z.number().int().nonnegative().optional(),
});
export type ModeSettings = z.infer<typeof ModeSettingsSchema>;

export const ModesConfigSchema = z.object({
  plan: ModeSettingsSchema.prefault({}),
  build: ModeSettingsSchema.prefault({}),
  ultrawork: ModeSettingsSchema.prefault({}),
});
export type ModesConfig = z.infer<typeof ModesConfigSchema>;

export const AutoDelegateModeSchema = z.enum(["off", "ultrawork", "always"]);
export type AutoDelegateMode = z.infer<typeof AutoDelegateModeSchema>;

export const DelegationPolicySchema = z.enum(["requested", "balanced", "eager"]);
export type DelegationPolicy = z.infer<typeof DelegationPolicySchema>;

export const WorkerFallbackModeSchema = z.enum(["off", "main"]);
export type WorkerFallbackMode = z.infer<typeof WorkerFallbackModeSchema>;

export const OrchestrationConfigSchema = z.object({
  max_concurrent_workers: z.number().int().min(1).max(8).default(4),
  worker_timeout_seconds: z.number().int().nonnegative().default(0),
  /** off: no fallback. main: retry a retryable worker provider failure on the session mode model. */
  worker_fallback: WorkerFallbackModeSchema.default("main"),
  /** Coordinator availability; every policy leaves the delegation decision to the main agent. */
  auto_delegate: AutoDelegateModeSchema.default("always"),
  delegation: DelegationPolicySchema.default("balanced"),
  coordinator_agent: z.string().min(1).default("polaris"),
});
export type OrchestrationConfig = z.infer<typeof OrchestrationConfigSchema>;

export const BackgroundConfigSchema = z.object({
  titles: z.boolean().default(true),
  recap: z.boolean().default(true),
  recap_idle_seconds: z.number().int().min(1).max(3600).default(240),
  timeout_seconds: z.number().int().min(1).max(120).default(30),
});
export type BackgroundConfig = z.infer<typeof BackgroundConfigSchema>;

export const MemoryConfigSchema = z.object({
  enabled: z.boolean().default(false),
});
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export const ApprovalPresetSchema = z.enum([
  "safer",
  "env-only",
  "permissive",
  "custom",
]);
export type ApprovalPreset = z.infer<typeof ApprovalPresetSchema>;

export const ApprovalsConfigSchema = z.object({
  /**
   * safer: credential reads and dangerous shell/database actions ask.
   * env-only: only .env reads ask.
   * permissive: no default approval rules.
   * custom: use only the explicit permissions list.
   */
  preset: ApprovalPresetSchema.default("safer"),
});
export type ApprovalsConfig = z.infer<typeof ApprovalsConfigSchema>;

export const BrowserConfigSchema = z.object({
  executable: z.string().min(1).optional(),
  args: z.array(z.string()).max(32).default([]).refine((args) => args.every((arg) => !["--user-data-dir", "--remote-debugging-port", "--remote-debugging-address", "--remote-debugging-pipe"].some((reserved) => arg === reserved || arg.startsWith(`${reserved}=`))), "Browser profile and debugging flags are managed by Orchivox."),
  headless: z.boolean().default(true),
  max_tabs: z.number().int().min(1).max(100).default(20),
  attach_url: z.url().refine((url) => ["http:", "https:", "ws:", "wss:"].includes(new URL(url).protocol), "Use an HTTP or WebSocket CDP endpoint.").optional(),
  timeout_ms: z.number().int().min(100).max(120000).default(30000),
  max_sessions: z.number().int().min(1).max(16).default(4),
  idle_seconds: z.number().int().min(1).max(86400).default(600),
});
export type BrowserConfig = z.infer<typeof BrowserConfigSchema>;
export const DebugAdapterConfigSchema = z.object({
  command: z.string().min(1).optional(), args: z.array(z.string()).max(64).default([]), env: z.record(z.string(), z.string()).default({}),
  host: z.string().min(1).optional(), port: z.number().int().min(1).max(65535).optional(),
  launch_type: z.string().optional(), launch: z.record(z.string(), z.json()).default({}), attach: z.record(z.string(), z.json()).optional(),
}).refine((adapter) => !!adapter.command !== !!(adapter.host && adapter.port) && (!adapter.command || !adapter.host && !adapter.port), "Choose one adapter command or a host and port.");
export const DebugConfigSchema = z.object({
  adapters: z.record(z.string().min(1), DebugAdapterConfigSchema).default({}),
  timeout_ms: z.number().int().min(100).max(120000).default(30000),
  max_sessions: z.number().int().min(1).max(16).default(4),
  idle_seconds: z.number().int().min(1).max(86400).default(600),
});
export type DebugConfig = z.infer<typeof DebugConfigSchema>;

export const RemoteConfigSchema = z.object({
  ssh: z.string().optional(),
  hosts: z.record(z.string().regex(/^[a-z0-9_-]+$/), z.object({
    destination: z.string().min(1).max(500).refine((value) => !value.startsWith("-") && !value.includes("\0") && !/\s/.test(value), "Use one SSH destination, not command options."),
    root: z.string().min(1).max(4096).refine((value) => value.startsWith("/") && !value.includes("\0"), "Use an absolute SFTP root."),
    port: z.number().int().min(1).max(65535).optional(), ssh_config: z.string().optional(),
    allow_write: z.boolean().default(false),
  })).default({}),
  timeout_ms: z.number().int().min(100).max(120000).default(30000),
  reconnect_attempts: z.number().int().min(0).max(2).default(1),
  max_sessions: z.number().int().min(1).max(16).default(4), idle_seconds: z.number().int().min(1).max(86400).default(600),
  max_file_bytes: z.number().int().min(1024).max(5 * 1024 * 1024).default(1024 * 1024),
  max_search_files: z.number().int().min(1).max(500).default(100),
  max_scan_entries: z.number().int().min(10).max(10000).default(2000),
});
export type RemoteConfig = z.infer<typeof RemoteConfigSchema>;
export const DesktopConfigSchema = z.object({
  capture_timeout_ms: z.number().int().min(1000).max(120000).default(60000),
  enabled: z.boolean().default(false), backend: z.literal("linux-atspi").default("linux-atspi"), python: z.string().optional(),
  timeout_ms: z.number().int().min(100).max(120000).default(15000),
  max_windows: z.number().int().min(1).max(100).default(30), max_nodes: z.number().int().min(1).max(2000).default(300),
  max_depth: z.number().int().min(1).max(20).default(8), max_sessions: z.number().int().min(1).max(16).default(4),
  idle_seconds: z.number().int().min(1).max(86400).default(600),
});
export type DesktopConfig = z.infer<typeof DesktopConfigSchema>;

export const AppConfigSchema = z.object({
  remote: RemoteConfigSchema.prefault({}),
  desktop: DesktopConfigSchema.prefault({}),
  browser: BrowserConfigSchema.prefault({}),
  debug: DebugConfigSchema.prefault({}),
  updates: z.object({ check: z.boolean().default(true) }).prefault({}),
  ui: z.object({
    animations: z.boolean().default(true),
    layout: z.enum(UI_LAYOUTS).default(DEFAULT_UI_LAYOUT),
  }).prefault({}),
  version: z.number().int().positive().default(1),
  providers: z.record(z.string().min(1), ProviderProfileSchema).default({}),
  roles: RolesConfigSchema.default({}),
  modes: ModesConfigSchema.prefault({}),
  orchestration: OrchestrationConfigSchema.prefault({}),
  active_mode: z.enum(["plan", "build", "ultrawork"]).default("build"),
  theme: z
    .string()
    .min(1)
    .default(AUTO_THEME)
    .transform((value) => value.trim().toLowerCase()),
  inbound_server: InboundServerConfigSchema.prefault({}),
  remote_agents: z.record(z.string().min(1), RemoteAgentConfigSchema).default({}),
  lsp: z
    .object({
      servers: z.record(z.string().min(1), LspServerConfigSchema).default({}),
    })
    .prefault({}),
  mcp: McpConfigSchema.prefault({}),
  hooks: HooksConfigSchema.prefault({}),
  plugins: PluginsConfigSchema.prefault({}),
  approvals: ApprovalsConfigSchema.prefault({}),
  permissions: z.array(PermissionRuleSchema).default([]),
  sandbox: SandboxConfigSchema.prefault({}),
  compaction: CompactionConfigSchema.prefault({}),
  background: BackgroundConfigSchema.prefault({}),
  memory: MemoryConfigSchema.prefault({}),
  websearch: WebSearchConfigSchema.prefault({}),
  webfetch: WebFetchConfigSchema.prefault({}),
  prompt: PromptConfigSchema.prefault({}),
  reasoning: ReasoningConfigSchema.prefault({}),
  limits: LimitsConfigSchema.prefault({}),
  tools: ToolsConfigSchema.prefault({}),
  skills: SkillsConfigSchema.prefault({}),
  documents: DocumentsConfigSchema.prefault({}),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

/**
 * Returns the model when every mode pins the same one. Such a pin is really the
 * session model, so callers can fold it into the main role and let one model
 * choice cover every mode.
 */
export function sharedModeModel(
  config: Pick<AppConfig, "modes">,
): { provider: string; model: string } | undefined {
  const refs = (["plan", "build", "ultrawork"] as const).map((mode) => config.modes[mode]?.model);
  const first = refs[0];
  if (!first) return undefined;
  const shared = refs.every(
    (ref) => ref !== undefined && ref.provider === first.provider && ref.model === first.model,
  );
  return shared ? { provider: first.provider, model: first.model } : undefined;
}

const ProviderSecretSchema = z.object({
  api_key: z.string().min(1).optional(),
});

export const SecretsConfigSchema = z.object({
  providers: z.record(z.string().min(1), ProviderSecretSchema).default({}),
});
export type SecretsConfig = z.infer<typeof SecretsConfigSchema>;

const PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const EXACT_PLACEHOLDER_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export function substituteEnvVars<T>(value: T, env: EnvMap = process.env): T {
  return substituteValue(value, env) as T;
}

function substituteValue(value: unknown, env: EnvMap): unknown {
  if (typeof value === "string") return substituteString(value, env);
  if (Array.isArray(value)) return value.map((item) => substituteValue(item, env) ?? "");
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const substituted = substituteValue(entry, env);
      if (substituted !== undefined) result[key] = substituted;
    }
    return result;
  }
  return value;
}

function substituteString(value: string, env: EnvMap): string | undefined {
  const exact = EXACT_PLACEHOLDER_PATTERN.exec(value);
  if (exact) {
    const resolved = env[exact[1]];
    return resolved ? resolved : undefined;
  }
  return value.replace(PLACEHOLDER_PATTERN, (_match, name: string) => env[name] ?? "");
}

export function parseConfig(raw: unknown, source: string = "<inline>"): AppConfig {
  const candidate = raw === null || raw === undefined ? {} : raw;
  const result = AppConfigSchema.safeParse(candidate);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`,
    );
    throw new ConfigError(`Invalid agent config in ${source}`, source, issues);
  }
  return result.data;
}

export function parseConfigText(text: string, source: string, env: EnvMap = process.env): AppConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Failed to parse YAML in ${source}: ${detail}`, source);
  }
  return parseConfig(substituteEnvVars(raw, env), source);
}

export function defaultConfig(): AppConfig {
  return AppConfigSchema.parse({});
}

export async function loadSecrets(path: string): Promise<SecretsConfig> {
  const file = Bun.file(path);
  if (!(await file.exists())) return SecretsConfigSchema.parse({});
  try {
    const raw: unknown = parseYaml(await file.text());
    const result = SecretsConfigSchema.safeParse(raw ?? {});
    return result.success ? result.data : SecretsConfigSchema.parse({});
  } catch {
    return SecretsConfigSchema.parse({});
  }
}

export async function loadConfig(
  path: string = CONFIG_PATH,
  env: EnvMap = process.env,
  options: { secretsPath?: string; fallbackSecretsPaths?: string[] } = {},
): Promise<AppConfig> {
  const file = Bun.file(path);
  const config = (await file.exists()) ? parseConfigText(await file.text(), path, env) : defaultConfig();
  const secretPaths = [
    ...new Set(
      [options.secretsPath, ...(options.fallbackSecretsPaths ?? [])].filter(
        (secretPath): secretPath is string =>
          typeof secretPath === "string" && secretPath.length > 0,
      ),
    ),
  ];
  for (const secretPath of secretPaths) {
    const secrets = await loadSecrets(secretPath);
    for (const [name, secret] of Object.entries(secrets.providers)) {
      const profile = config.providers[name];
      if (profile && !profile.api_key && secret.api_key) {
        profile.api_key = secret.api_key;
      }
    }
  }
  return config;
}
