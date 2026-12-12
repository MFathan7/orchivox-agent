import { z } from "zod";
import { ToolOutcomeSchema, ToolHostMetadataSchema, ToolProgressSchema } from "./tool-output";
export * from "./tool-output";

export const RoleSchema = z.enum(["system", "user", "assistant", "tool"]);
export type Role = z.infer<typeof RoleSchema>;

export const ModelRoleSchema = z.enum(["main_model", "fast_model", "advisor_model"]);
export type ModelRole = z.infer<typeof ModelRoleSchema>;

export const TextBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});
export type TextBlock = z.infer<typeof TextBlockSchema>;

export const ImageBlockSchema = z.object({
  type: z.literal("image"),
  source: z.object({
    type: z.literal("base64"),
    media_type: z.string().min(1),
    data: z.string().min(1),
  }),
  path: z.string().min(1).optional(),
  detail: z.enum(["auto", "low", "high"]).optional(),
});
export type ImageBlock = z.infer<typeof ImageBlockSchema>;

export const ToolUseBlockSchema = z.object({
  type: z.literal("tool_use"),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
});
export type ToolUseBlock = z.infer<typeof ToolUseBlockSchema>;

export const ToolResultBlockSchema = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string().min(1),
  content: z.union([z.string(), z.array(z.union([TextBlockSchema, ImageBlockSchema]))]),
  is_error: z.boolean().default(false),
  outcome: ToolOutcomeSchema.optional(),
  metadata: ToolHostMetadataSchema.optional(),
});
export type ToolResultBlock = z.infer<typeof ToolResultBlockSchema>;

export const ThinkingBlockSchema = z.object({
  type: z.literal("thinking"),
  thinking: z.string(),
  signature: z.string().optional(),
});
export type ThinkingBlock = z.infer<typeof ThinkingBlockSchema>;

export const ContentBlockSchema = z.discriminatedUnion("type", [
  TextBlockSchema,
  ImageBlockSchema,
  ToolUseBlockSchema,
  ToolResultBlockSchema,
  ThinkingBlockSchema,
]);
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  role: RoleSchema,
  content: z.array(ContentBlockSchema),
  model: z.string().min(1).optional(),
  created_at: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Message = z.infer<typeof MessageSchema>;

export const JsonSchemaObjectSchema = z.record(z.string(), z.unknown());
export type JsonSchemaObject = z.infer<typeof JsonSchemaObjectSchema>;

const isZodSchema = (value: unknown): value is z.ZodType =>
  value instanceof z.ZodType ||
  (typeof value === "object" &&
    value !== null &&
    typeof (value as { parse?: unknown }).parse === "function" &&
    typeof (value as { safeParse?: unknown }).safeParse === "function");

export const ZodSchemaLikeSchema = z.custom<z.ZodType>(isZodSchema, {
  message: "expected a Zod schema",
});

export const ToolParametersSchema = z.union([ZodSchemaLikeSchema, JsonSchemaObjectSchema]);
export type ToolParameters = z.infer<typeof ToolParametersSchema>;

export const ToolDefinitionSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, "must be alphanumeric with dashes or underscores"),
  description: z.string().min(1),
  parameters: ToolParametersSchema,
  strict: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export function toolParametersToJsonSchema(parameters: ToolParameters): JsonSchemaObject {
  if (!isZodSchema(parameters)) return parameters;
  return z.toJSONSchema(parameters, { target: "draft-7", io: "input" }) as JsonSchemaObject;
}

export const SystemPartSchema = z.object({
  text: z.string().min(1),
  /** Ask the provider to cache this part when it supports cache breakpoints. */
  cache: z.boolean().optional(),
});
export type SystemPart = z.infer<typeof SystemPartSchema>;

export const ChatRequestSchema = z.object({
  model: z.string().min(1).optional(),
  target_path: z.string().min(1).optional(),
  system: z.string().optional(),
  /** Ordered system blocks. When present, adapters prefer these over `system`. */
  system_parts: z.array(SystemPartSchema).optional(),
  messages: z.array(MessageSchema).min(1),
  tools: z.array(ToolDefinitionSchema).default([]),
  tool_choice: z.enum(["auto", "none", "required"]).default("auto"),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive(),
  stop_sequences: z.array(z.string().min(1)).default([]),
  reasoning_effort: z.string().min(1).optional(),
  response_format: z.record(z.string(), z.unknown()).optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const ToolResultSchema = z.object({
  tool_call_id: z.string().min(1),
  content: z.union([z.string(), z.array(ContentBlockSchema)]),
  is_error: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
  outcome: ToolOutcomeSchema.optional(),
});
export type ToolResult = z.infer<typeof ToolResultSchema>;

export const TokenPricingSchema = z.object({
  input_usd_per_million_tokens: z.number().nonnegative(),
  output_usd_per_million_tokens: z.number().nonnegative(),
  cache_read_usd_per_million_tokens: z.number().nonnegative().optional(),
  cache_creation_usd_per_million_tokens: z.number().nonnegative().optional(),
});
export type TokenPricing = z.infer<typeof TokenPricingSchema>;

export const UsageSchema = z.object({
  /** Total input tokens, including any cache read and cache creation tokens. */
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative().optional(),
  cost_usd: z.number().nonnegative().optional(),
  cost_incomplete: z.boolean().optional(),
  /** Input tokens served from cache. Included in `prompt_tokens`. */
  cache_read_input_tokens: z.number().int().nonnegative().default(0),
  /** Input tokens written to cache. Included in `prompt_tokens`. */
  cache_creation_input_tokens: z.number().int().nonnegative().default(0),
});
export type Usage = z.infer<typeof UsageSchema>;

export interface CostTokens {
  /** Total input tokens, including cache read and cache creation tokens. */
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export function computeCostUsd(tokens: CostTokens, pricing: TokenPricing | undefined): number | undefined {
  if (!pricing) return undefined;
  const cacheReadTokens = tokens.cacheReadTokens ?? 0;
  const cacheCreationTokens = tokens.cacheCreationTokens ?? 0;
  if (cacheReadTokens + cacheCreationTokens > tokens.promptTokens) return undefined;
  if (cacheReadTokens > 0 && pricing.cache_read_usd_per_million_tokens === undefined) return undefined;
  if (cacheCreationTokens > 0 && pricing.cache_creation_usd_per_million_tokens === undefined) return undefined;
  const uncachedPromptTokens = Math.max(0, tokens.promptTokens - cacheReadTokens - cacheCreationTokens);
  const cacheReadPrice =
    pricing.cache_read_usd_per_million_tokens ?? pricing.input_usd_per_million_tokens;
  const cacheCreationPrice =
    pricing.cache_creation_usd_per_million_tokens ?? pricing.input_usd_per_million_tokens;
  const cost =
    (uncachedPromptTokens / 1_000_000) * pricing.input_usd_per_million_tokens +
    (tokens.completionTokens / 1_000_000) * pricing.output_usd_per_million_tokens +
    (cacheReadTokens / 1_000_000) * cacheReadPrice +
    (cacheCreationTokens / 1_000_000) * cacheCreationPrice;
  return Math.round(cost * 10_000_000) / 10_000_000;
}

export const TokenEventSchema = z.object({
  type: z.literal("token"),
  text: z.string(),
  message_index: z.number().int().nonnegative().optional(),
});
export type TokenEvent = z.infer<typeof TokenEventSchema>;

export const ThinkingTokenEventSchema = z.object({
  type: z.literal("thinking_token"),
  text: z.string(),
  signature: z.string().optional(),
});
export type ThinkingTokenEvent = z.infer<typeof ThinkingTokenEventSchema>;

export const FinalTextEventSchema = z.object({
  type: z.literal("final_text"),
  text: z.string(),
});
export type FinalTextEvent = z.infer<typeof FinalTextEventSchema>;

export const ToolCallDeltaEventSchema = z.object({
  type: z.literal("tool_call_delta"),
  id: z.string().min(1),
  index: z.number().int().nonnegative(),
  name_delta: z.string().default(""),
  arguments_delta: z.string().default(""),
});
export type ToolCallDeltaEvent = z.infer<typeof ToolCallDeltaEventSchema>;

export const ToolCallReadyEventSchema = z.object({
  type: z.literal("tool_call_ready"),
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
export type ToolCallReadyEvent = z.infer<typeof ToolCallReadyEventSchema>;

export const UsageEventSchema = UsageSchema.extend({
  type: z.literal("usage"),
  /** Present and true on the final event of a turn, which aggregates every request. */
  turn_total: z.boolean().optional(),
});
export type UsageEvent = z.infer<typeof UsageEventSchema>;

export const StepStartedEventSchema = z.object({
  type: z.literal("step_started"),
  step: z.number().int().positive(),
  /** Present when this turn has a step budget. */
  step_limit: z.number().int().positive().optional(),
  /** Tool calls completed before this step. */
  tool_calls: z.number().int().nonnegative().optional(),
  /** Present when this turn has a tool budget. */
  tool_limit: z.number().int().nonnegative().optional(),
  elapsed_ms: z.number().int().nonnegative().optional(),
  /** Present when this turn has a wall clock budget. */
  time_limit_ms: z.number().int().positive().optional(),
});
export type StepStartedEvent = z.infer<typeof StepStartedEventSchema>;

export const TurnBudgetWarningEventSchema = z.object({
  type: z.literal("turn_budget_warning"),
  reason: z.enum(["step", "tool", "time"]),
  used: z.number().nonnegative(),
  limit: z.number().positive(),
});
export type TurnBudgetWarningEvent = z.infer<typeof TurnBudgetWarningEventSchema>;

export const ProgressCheckpointEventSchema = z.object({
  type: z.literal("progress_checkpoint"),
  tool_calls: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  elapsed_ms: z.number().int().nonnegative(),
  interval: z.number().int().positive(),
  activity: z.object({
    tool_counts: z.record(z.string(), z.number().int().nonnegative()),
    read_paths: z.array(z.object({ path: z.string(), calls: z.number().int().positive() })),
    file_changes: z.number().int().nonnegative(),
    error_results: z.number().int().nonnegative(),
    repeated_results: z.number().int().nonnegative(),
  }).optional(),
});
export type ProgressCheckpointEvent = z.infer<typeof ProgressCheckpointEventSchema>;

export const ContextEstimateEventSchema = z.object({
  type: z.literal("context_estimate"),
  tokens: z.number().int().nonnegative(),
  request_bytes: z.number().int().nonnegative(),
  input_budget: z.number().int().nonnegative(),
  context_window: z.number().int().positive(),
  max_request_bytes: z.number().int().nonnegative(),
  buffer_tokens: z.number().int().nonnegative(),
});
export type ContextEstimateEvent = z.infer<typeof ContextEstimateEventSchema>;

export const TurnCompactionSchema = z.object({
  trigger: z.enum(["tokens", "request_size", "overflow", "output_limit", "manual"]),
  before_tokens: z.number().int().nonnegative(),
  after_tokens: z.number().int().nonnegative(),
  request_bytes: z.number().int().nonnegative().optional(),
  max_request_bytes: z.number().int().nonnegative().optional(),
  input_budget: z.number().int().nonnegative().optional(),
  buffer_tokens: z.number().int().nonnegative().optional(),
});
export type TurnCompaction = z.infer<typeof TurnCompactionSchema>;

export const ProviderTimingSchema = z.object({
  provider: z.string().optional(), model: z.string().optional(),
  reasoning_effort: z.string().optional(),
  started_ms: z.number().nonnegative(), duration_ms: z.number().nonnegative(),
  first_event_ms: z.number().nonnegative().optional(), first_text_ms: z.number().nonnegative().optional(),
  retries: z.number().int().nonnegative(), retry_delay_ms: z.number().nonnegative(),
  prompt_tokens: z.number().int().nonnegative(), cache_read_tokens: z.number().int().nonnegative(),
});
export type ProviderTiming = z.infer<typeof ProviderTimingSchema>;

export const TurnMetricsSchema = z.object({
  steps: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  tool_counts: z.record(z.string(), z.number().int().nonnegative()),
  repeated_calls: z.number().int().nonnegative(),
  progress_checkpoints: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative(),
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  compactions: z.number().int().nonnegative(),
  last_compaction: TurnCompactionSchema.optional(),
  prunes: z.number().int().nonnegative(),
  step_limit: z.number().int().positive().optional(),
  tool_limit: z.number().int().positive().optional(),
  time_limit_ms: z.number().int().positive().optional(),
  finish_reason: z.string().optional(),
  first_response_ms: z.number().nonnegative().optional(),
  first_text_ms: z.number().nonnegative().optional(),
  provider_timings: z.array(ProviderTimingSchema).optional(),
  tool_duration_ms: z.number().nonnegative().optional(),
  worker_wait_ms: z.number().nonnegative().optional(),
  worker_tools_available: z.boolean().optional(),
  coordinator_available: z.boolean().optional(),
  workers: z.array(z.object({
    id: z.string(), state: z.string(), queue_ms: z.number().nonnegative(), duration_ms: z.number().nonnegative(),
  })).optional(),
});
export type TurnMetrics = z.infer<typeof TurnMetricsSchema>;

export const RuleViolationEventSchema = z.object({
  type: z.literal("rule_violation"),
  rule: z.string().min(1),
  message: z.string().min(1),
  severity: z.enum(["warning", "error", "block"]),
  span: z
    .object({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    })
    .optional(),
  replacement: z.string().optional(),
});
export type RuleViolationEvent = z.infer<typeof RuleViolationEventSchema>;

export const RetryScheduledEventSchema = z.object({
  type: z.literal("retry_scheduled"),
  /** 1-based retry number. */
  attempt: z.number().int().positive(),
  max_attempts: z.number().int().positive(),
  delay_ms: z.number().int().nonnegative(),
  reason: z.string().default(""),
});
export type RetryScheduledEvent = z.infer<typeof RetryScheduledEventSchema>;

export const ModeChangedEventSchema = z.object({
  type: z.literal("mode_changed"),
  from: z.enum(["plan", "build", "ultrawork"]),
  to: z.enum(["plan", "build", "ultrawork"]),
});
export type ModeChangedEvent = z.infer<typeof ModeChangedEventSchema>;

export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  code: z.string().min(1),
  message: z.string().min(1),
  recoverable: z.boolean().default(false),
  tool_call_id: z.string().min(1).optional(),
  tool_name: z.string().min(1).optional(),
});
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

export const DoneEventSchema = z.object({
  type: z.literal("done"),
  finish_reason: z.enum(["stop", "length", "turn_limit", "tool_calls", "content_filter", "refusal", "aborted", "error"]),
  usage: UsageSchema.optional(),
  metrics: TurnMetricsSchema.optional(),
});
export type DoneEvent = z.infer<typeof DoneEventSchema>;
export type FinishReason = DoneEvent["finish_reason"];

export const ReasoningEffortSchema = z.enum(["default", "off", "none", "low", "medium", "high", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const ApprovalChoiceSchema = z.enum([
  "approve_once",
  "approve_session",
  "deny",
  "deny_with_feedback",
]);
export type ApprovalChoice = z.infer<typeof ApprovalChoiceSchema>;

export const DiffPreviewDetailsSchema = z.object({
  filePath: z.string().min(1),
  oldText: z.string(),
  newText: z.string(),
  oldLabel: z.string().optional(),
  newLabel: z.string().optional(),
});
export type DiffPreviewDetails = z.infer<typeof DiffPreviewDetailsSchema>;

export const ShellRiskDetailsSchema = z.object({
  command: z.string(),
  cwd: z.string(),
  riskLevel: z.enum(["low", "medium", "high", "critical"]),
  warning: z.string().optional(),
  shellLabel: z.string().optional(),
});
export type ShellRiskDetails = z.infer<typeof ShellRiskDetailsSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  mode: z.enum(["plan", "build", "ultrawork"]),
  readOnly: z.boolean(),
  workerId: z.string().min(1).optional(),
  filePath: z.string().optional(),
  diffPreview: DiffPreviewDetailsSchema.optional(),
  shellDetails: ShellRiskDetailsSchema.optional(),
  reason: z.string().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalDecisionSchema = z.object({
  approved: z.boolean(),
  choice: ApprovalChoiceSchema,
  feedback: z.string().optional(),
  reason: z.string().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const EditHunkSchema = z.object({
  startAnchor: z.string().min(1),
  endAnchor: z.string().min(1),
  newContent: z.string(),
});
export type EditHunk = z.infer<typeof EditHunkSchema>;

export const MultiHunkEditSchema = z.object({
  filePath: z.string().min(1),
  edits: z.array(EditHunkSchema).optional(),
  startAnchor: z.string().optional(),
  endAnchor: z.string().optional(),
  newContent: z.string().optional(),
});
export type MultiHunkEdit = z.infer<typeof MultiHunkEditSchema>;

export const SpecialistAgentProfileSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  systemPrompt: z.string().min(1),
  modelRole: ModelRoleSchema.default("main_model"),
  thinkingBudget: z.number().int().nonnegative().default(0),
  allowedTools: z.array(z.string().min(1)).optional(),
  readOnlyOnly: z.boolean().default(false),
  color: z.string().optional(),
});
export type SpecialistAgentProfile = z.infer<typeof SpecialistAgentProfileSchema>;

export const CustomCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  template: z.string(),
  sourceFile: z.string().optional(),
  argumentCount: z.number().int().nonnegative().default(0),
});
export type CustomCommand = z.infer<typeof CustomCommandSchema>;

export const ApprovalRequiredEventSchema = z.object({
  type: z.literal("approval_required"),
  request: ApprovalRequestSchema,
});
export type ApprovalRequiredEvent = z.infer<typeof ApprovalRequiredEventSchema>;

export const AdvisorNoteEventSchema = z.object({
  type: z.literal("advisor_note"),
  note: z.string(),
  severity: z.enum(["info", "warning", "critical"]).default("info"),
});
export type AdvisorNoteEvent = z.infer<typeof AdvisorNoteEventSchema>;

export const BgProcessUpdateEventSchema = z.object({
  type: z.literal("bg_process_update"),
  processId: z.string().min(1),
  status: z.enum(["running", "ready", "stopped", "failed"]),
  listeningUrls: z.array(z.string()).default([]),
  recentLogLine: z.string().optional(),
});
export type BgProcessUpdateEvent = z.infer<typeof BgProcessUpdateEventSchema>;

export const ToolStartEventSchema = z.object({
  type: z.literal("tool_start"),
  id: z.string().min(1),
  name: z.string().min(1),
  label: z.string().optional(),
  detail: z.string().optional(),
  command: z.string().optional(),
  arguments_summary: z.string().default(""),
  worker_ids: z.array(z.string()).optional(),
  file_path: z.string().optional(),
});
export type ToolStartEvent = z.infer<typeof ToolStartEventSchema>;

export const ToolProgressEventSchema = z.object({ type: z.literal("tool_progress"), id: z.string().min(1), name: z.string().min(1), progress: ToolProgressSchema });
export type ToolProgressEvent = z.infer<typeof ToolProgressEventSchema>;

export const ToolEndEventSchema = z.object({
  type: z.literal("tool_end"),
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(["ok", "error", "empty", "cancelled", "unavailable", "partial"]),
  duration_ms: z.number().nonnegative().default(0),
  file_path: z.string().optional(),
  output: z.string().optional(),
  worker_ids: z.array(z.string()).optional(),
  outcome: ToolOutcomeSchema.optional(),
  metadata: ToolHostMetadataSchema.optional(),
});
export type ToolEndEvent = z.infer<typeof ToolEndEventSchema>;

export const FileChangeEventSchema = z.object({
  type: z.literal("file_change"),
  path: z.string().min(1),
  old_text: z.string(),
  new_text: z.string(),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  tool_call_id: z.string().optional(),
});
export type FileChangeEvent = z.infer<typeof FileChangeEventSchema>;

export const SkillActivatedEventSchema = z.object({
  type: z.literal("skill_activated"),
  name: z.string().min(1),
  allowed_tools: z.array(z.string()).default([]),
  trigger: z.enum(["tool", "mention", "auto"]).optional(),
});
export type SkillActivatedEvent = z.infer<typeof SkillActivatedEventSchema>;

export const PromptPreflightEventSchema = z.object({
  type: z.literal("prompt_preflight"),
  style: z.enum(["full", "compact"]),
  system_chars: z.number().int().nonnegative(),
  tool_count: z.number().int().nonnegative(),
  available_skills: z.number().int().nonnegative(),
  active_skills: z.array(z.string()).default([]),
  skill_mentions: z.array(z.string()).default([]),
});
export type PromptPreflightEvent = z.infer<typeof PromptPreflightEventSchema>;

export const CompactionReasonSchema = z.enum([
  "auto",
  "manual",
  "retry",
  "output_limit",
  "request_size",
]);
export type CompactionReason = z.infer<typeof CompactionReasonSchema>;

export const CompactionStartEventSchema = z.object({
  type: z.literal("compaction_start"),
  reason: CompactionReasonSchema,
  attempt: z.number().int().positive().optional(),
  max_attempts: z.number().int().positive().optional(),
});
export type CompactionStartEvent = z.infer<typeof CompactionStartEventSchema>;

export const ContextPrunedEventSchema = z.object({
  type: z.literal("context_pruned"),
  tokens: z.number().int().nonnegative(),
  results: z.number().int().nonnegative(),
  message_ids: z.array(z.string()).default([]),
});
export type ContextPrunedEvent = z.infer<typeof ContextPrunedEventSchema>;

export const CompactionEventSchema = z.object({
  type: z.literal("compaction"),
  reason: CompactionReasonSchema,
  trigger: z.enum(["tokens", "request_size", "overflow", "output_limit", "manual"]).optional(),
  before_tokens: z.number().int().nonnegative(),
  after_tokens: z.number().int().nonnegative(),
  summary_tokens: z.number().int().nonnegative().default(0),
  summary: z.string().optional(),
  removed_messages: z.number().int().nonnegative().default(0),
  tail_start_message_id: z.string().optional(),
  request_bytes: z.number().int().nonnegative().optional(),
  max_request_bytes: z.number().int().nonnegative().optional(),
  input_budget: z.number().int().nonnegative().optional(),
  buffer_tokens: z.number().int().nonnegative().optional(),
  attempt: z.number().int().positive().optional(),
  max_attempts: z.number().int().positive().optional(),
  status: z.enum(["done", "error"]).optional(),
  error: z.string().optional(),
});
export type CompactionEvent = z.infer<typeof CompactionEventSchema>;

export const StreamEventSchema = z.discriminatedUnion("type", [
  TokenEventSchema,
  ThinkingTokenEventSchema,
  FinalTextEventSchema,
  ToolCallDeltaEventSchema,
  ToolCallReadyEventSchema,
  UsageEventSchema,
  StepStartedEventSchema,
  TurnBudgetWarningEventSchema,
  ProgressCheckpointEventSchema,
  ContextEstimateEventSchema,
  RuleViolationEventSchema,
  RetryScheduledEventSchema,
  ModeChangedEventSchema,
  ErrorEventSchema,
  DoneEventSchema,
  ApprovalRequiredEventSchema,
  AdvisorNoteEventSchema,
  BgProcessUpdateEventSchema,
  ToolStartEventSchema,
  ToolProgressEventSchema,
  ToolEndEventSchema,
  FileChangeEventSchema,
  SkillActivatedEventSchema,
  PromptPreflightEventSchema,
  CompactionStartEventSchema,
  ContextPrunedEventSchema,
  CompactionEventSchema,
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;

export const AgentModeSchema = z.enum(["plan", "build", "ultrawork"]);
export type AgentMode = z.infer<typeof AgentModeSchema>;

export const WorktreeIsolationSchema = z.object({
  enabled: z.boolean().default(true),
  base_ref: z.string().min(1).default("HEAD"),
  branch_prefix: z.string().min(1).default("orchivox/subagent"),
  keep_on_failure: z.boolean().default(false),
});
export type WorktreeIsolation = z.infer<typeof WorktreeIsolationSchema>;

export const SubagentSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  task: z.string().min(1),
  mode: AgentModeSchema.default("build"),
  model_role: ModelRoleSchema.default("main_model"),
  tools: z.array(z.string().min(1)).default([]),
  worktree: WorktreeIsolationSchema.prefault({}),
  max_turns: z.number().int().positive().default(24),
  timeout_ms: z.number().int().positive().default(600_000),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type SubagentSpec = z.infer<typeof SubagentSpecSchema>;

export const SubagentStateSchema = z.enum([
  "queued",
  "preparing",
  "running",
  "finalizing",
  "completed",
  "failed",
  "aborted",
  "timed_out",
]);
export type SubagentState = z.infer<typeof SubagentStateSchema>;

export const SubagentStatusSchema = z.object({
  id: z.string().min(1),
  state: SubagentStateSchema,
  turns_used: z.number().int().nonnegative().default(0),
  worktree_path: z.string().optional(),
  branch: z.string().optional(),
  started_at: z.number().int().nonnegative().optional(),
  updated_at: z.number().int().nonnegative().optional(),
  detail: z.string().optional(),
});
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

export const SubagentResultSchema = z.object({
  id: z.string().min(1),
  state: z.enum(["completed", "failed", "aborted", "timed_out"]),
  output: z.string(),
  output_path: z.string().optional(),
  diff: z.string().optional(),
  files_changed: z.array(z.string()).default([]),
  commits: z.array(z.string()).default([]),
  branch: z.string().optional(),
  worktree_path: z.string().optional(),
  error: z
    .object({
      code: z.string().min(1),
      message: z.string(),
    })
    .optional(),
  usage: UsageSchema.optional(),
  started_at: z.number().int().nonnegative().optional(),
  finished_at: z.number().int().nonnegative().optional(),
});
export type SubagentResult = z.infer<typeof SubagentResultSchema>;

export const TodoStatusSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;

export const TodoPrioritySchema = z.enum(["low", "medium", "high", "critical"]);
export type TodoPriority = z.infer<typeof TodoPrioritySchema>;

export const TodoItemSchema = z.object({
  id: z.string().min(1),
  task: z.string().min(1),
  status: TodoStatusSchema.default("pending"),
  priority: TodoPrioritySchema.default("medium"),
});
export type TodoItem = z.infer<typeof TodoItemSchema>;
