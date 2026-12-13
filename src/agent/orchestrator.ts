import { resultBlock, toolContentText, toolEventStatus, toolResultText, ToolResultError } from "../tools/result";
import type {
  AgentProfile,
  AgentRunRequest,
  AgentRunResult,
  AgentSkillCard,
  AgentTask,
  AgentTaskEvent,
  AgentTaskMessage,
  AgentTaskRequest,
  IAgentRunner,
} from "../api/server";
import { DEFAULT_WORKER_STEPS, type AppConfig, type CompactionConfig, type WebFetchConfig, type WebSearchConfig } from "../config/loader";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProjectState } from "../runtime-paths";
import { structuredPatch } from "diff";
import { registerAstTools } from "../ide/ast-compress";
import { registerCodeIntelTools } from "../ide/code-intel";
import type { LSPClient } from "../ide/lsp-client";
import { HindsightMemory, estimateMessageTokens } from "../memory/hindsight";
import { AgentMessageBus, type AgentBusMessage } from "./agent-bus";
import { RemoteAgentClient } from "./remote-agents";
import { BtwService, type BtwInput, type BtwTurn } from "./btw";
import type { MemoryDatabase } from "../memory/sqlite";
import type { RulesLoader } from "../memory/rules-loader";
import type { ProviderRouter } from "../provider/router";
import {
  createDiffViewTool,
  createGlobFilesTool,
  createGrepSearchTool,
  createJsonQueryTool,
} from "../tools/builtins";
import {
  createApplyUnifiedPatchTool,
  createCreateFileTool,
  createDeleteFileTool,
  createHashEditTool,
  createMoveFileTool,
  createReadFileTool,
  createReplaceTextTool,
  type HashlineLifecycle,
} from "../tools/hashline-edit";
import {
  buildSelfHealingPrompt,
  createDiagnosticsCheckTool,
  runTscDiagnostics,
  type LSPDiagnostic,
} from "../ide/lsp-fixer";
import { createSandboxScriptTool } from "../tools/sandbox-bridge";
import { ToolRegistry, type AgentTool, type ToolConcurrency, type ToolResourceAccess } from "../tools/registry";
import { PersistentShellTool } from "../tools/shell";
import { detectShell, type ShellAdapter } from "../tools/shell-adapter";
import { BackgroundProcessManager } from "../tools/bg-process";
import { createInspectImageTool } from "../tools/vision";
import { createReadDocumentTool } from "../tools/read-document";
import { createReadDatabaseTool } from "../tools/read-database";
import { createAstEditTool, createAstSearchTool } from "../ide/structural-search";
import { createCodeFindTool } from "../ide/code-find";
import { registerGithubTools } from "../tools/github";
import { createGitInspectTool } from "../tools/git-inspect";
import { createLocalHttpProbeTool } from "../tools/local-http";
import { BrowserTools } from "../tools/browser";
import { DebugTools } from "../tools/debugger";
import { RemoteTools } from "../tools/remote";
import { DesktopTools } from "../tools/desktop";
import { toolArgumentRecoveryMessage, workerStepBudgetNotice } from "./prompt";
import { createReadArchiveTool } from "../tools/read-archive";
import { registerNotebookTools } from "../tools/notebook";
import { applyContextRewinds, ContextCheckpoint, registerContextTools } from "./context-checkpoint";
import { EvalKernels } from "../tools/eval";
import { createWritePlanTool } from "../tools/plan-file";
import { registerWebTools, type WebSearchSession } from "../tools/web-reader";
import {
  ChatRequestSchema,
  type AgentMode,
  type ErrorEvent,
  type FinishReason,
  type Message,
  type StreamEvent,
  type ToolCall,
  type ToolCallDeltaEvent,
  type ToolCallReadyEvent,
  type ToolUseBlock,
  type TurnMetrics,
  type Usage,
  type UsageEvent,
} from "../types/schema";
import type { SnapshotManager } from "../vcs/snapshot";
import type { WorktreeManager } from "../vcs/worktree";
import { AdvisorReviewer } from "./advisor";
import { SideTurnRunner } from "./side-turn";
import type { ChatRequest } from "../types/schema";
import type { LLMProvider } from "../provider/router";
import {
  Coordinator,
  createCoordinateTool,
} from "./coordinator";
import {
  compactMessages,
  computeInputBudget,
  estimateTextTokens,
  estimateToolsTokens,
  estimateRequestBytes,
  extractSummary,
  isSyntheticMessage,
  precomputeCompaction,
  pruneToolOutput,
  reduceTranscriptForOverflow,
  resolveCompactionBuffer,
  OVERFLOW_SHRINK_STEPS,
  type PrecomputedCompaction,
} from "./compaction";
import { appendUsageLog, usageLogEnabled } from "./usage-log";
import { TurnMetricsTracker, timeBudgetReached, turnBudgetWarning } from "./turn-metrics";
import { ReadFileCache, ToolCallTracker, toolCallSignature } from "./tool-call-tracker";
import { TurnProgress } from "./turn-progress";
import { abortableStream } from "../provider/abortable-stream";
import { filterToolsForMode } from "./tool-set";
import { CustomCommandEngine } from "./custom-commands";
import { HookRunner, type PluginLoadReport } from "./hooks";
import { PluginManager } from "../plugins/manager";
import {
  GranularPermissionEngine,
  permissionRulesFromConfig,
  resolvePermissionRules,
} from "./permissions";
import { SpecialistAgentRegistry, type SpecialistAgentProfile } from "./specialist-agents";
import {
  loadProjectContext,
  type ProjectContext,
} from "./project-context";
import { createQuestionTool, type QuestionHandler } from "../tools/question";
import { parseTextToolCall } from "./text-tool-call";
import {
  looksLikeInternalDump,
  sanitizeAssistantText,
} from "./output-sanitizer";
import { toolDisplay } from "./tool-display";
import {
  buildSkillHint,
  formatSkillReload,
  normalizeSkillName,
  parseSkillMentions,
  skillId,
  SkillRegistry,
  type SkillDocument,
} from "./skills";
import { skillEnabled } from "./skill-metadata";
import { skillAvailabilityHint, SKILL_OUTPUT_CORRECTION } from "./prompt";
import { completeSkillOutput, recordSkillEvidence, skillSourceKey, visibleSkillLoads, type SkillLoad } from "./skill-state";
import {
  formatSubagentResult,
  sanitizeResumedHistory,
  SubagentManager,
  SubagentTokenBudgetError,
  SubagentTurnLimitError,
  type SubagentRouteInfo,
  type SubagentTaskInput,
  type SubagentTaskResult,
  type SubagentWorkerState,
} from "./subagent";
import { prepareSubagentRoute } from "./subagent-routing";
import { appendErrorLog } from "./error-log";
import { redactSecrets } from "../security/secrets";
import { buildWorkflowReminder, closingReminder } from "./prompt/base";
import { instructionBlocks } from "./prompt/instructions";
import { planEnterReminder, planLeaveReminder } from "./prompt/plan-mode";
import {
  instructionMessage,
  mergeInstructionMessages,
  planInstructionUpdates,
  type InstructionState,
} from "./prompt/instruction-state";
import { backgroundRequest, btwRequest, buildSystemParts, progressCheckpointMessage } from "./prompt";
import { TaskBoard, type TaskSpawnInput, type TaskWorkerOutcome } from "./task-board";
import { currentTurnContext, runWithTurnContext } from "./turn-context";
import type { ReplyChanges } from "../vcs/reply-changes";
import { sleepAbortable } from "../provider/retry";
import {
  classifyProviderFailure,
  isContextOverflowError,
  isOutputBudgetError,
  isUnsupportedParamsError,
} from "../provider/errors";
import { modeContract, modeStepLimit, modeTransitionReminder } from "./modes";
import { resolveSubagentSkillAccess } from "./skill-access";
import { SKILL_ALWAYS_ALLOWED_TOOLS, SkillToolPolicy } from "./skill-policy";
import { TodoEngine } from "./todo";
import { runGit } from "../vcs/git";

export interface ReloadReport {
  skills: number;
  commands: number;
  agents: number;
  /** Whether project rules (AGENTS.md) were found. */
  rules: boolean;
  /** Whether the project summary could be rebuilt. */
  projectContext: boolean;
}

export interface AgentOrchestratorOptions {
  workerErrorLogPath?: string;
  /** Directory for full worker output artifacts. Defaults to the project state dir. */
  workerOutputDir?: string;
  router: ProviderRouter;
  worktrees: WorktreeManager;
  snapshots: SnapshotManager;
  rules: RulesLoader;
  database: MemoryDatabase;
  config?: AppConfig;
  lsp?: LSPClient;
  hashEditLifecycle?: HashlineLifecycle;
  repoRoot?: string;
  globalPluginsDir?: string;
  /** Main-agent step cap. Omitted or 0 means run until the model stops. */
  maxTurns?: number;
  contextTokenBudget?: number;
  permissions?: GranularPermissionEngine;
  onQuestion?: QuestionHandler;
}

export interface PromptSnapshot {
  system: string;
  style: "full" | "compact";
  toolCount: number;
  availableSkills: number;
  activeSkills: string[];
  skillMentions: string[];
  capturedAt: number;
}

const MAX_OUTPUT_LIMIT_CONTINUES = 2;
class TurnTimeLimitError extends Error {}
/** Background summary starts when the prompt reaches this share of the budget. */
const PRECOMPUTE_SHARE = 0.85;
/** Small sessions compact quickly enough without a background summary. */
const PRECOMPUTE_MIN_TOKENS = 64_000;
const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces and continue.";
const FINAL_STEP_REMINDER = [
  "This is the final step of this turn because a turn budget is exhausted.",
  "Do not call tools.",
  "Summarize what changed, what remains, and the next action.",
  "State that the turn budget for this turn is exhausted.",
  "Do not ask to continue automatically.",
].join(" ");
const FINAL_STEP_FALLBACK =
  "The turn budget is exhausted, so I stopped before running another tool. The work above is what completed in this turn. Send another message to continue.";
const BUDGET_WARNING =
  "You are near the turn budget. Finish the current check, then summarize what changed and what remains. Do not start new work.";

/** Longest reasoning block that may stand in for a missing answer. */
const MAX_REASONING_ANSWER_CHARS = 4000;
const REASONING_ONLY_MESSAGE =
  "The model produced only internal reasoning and no answer. Retry, or lower the thinking effort for this model.";

const PROFILE_MODES: Record<AgentProfile, AgentMode> = {
  "orchivox-main": "build",
  "orchivox-plan": "plan",
  "orchivox-ultrawork": "ultrawork",
};

/** `/skill:<name> [args]` forces a skill, like the portable skill command. */
const SKILL_DIRECTIVE = /^\/skill:([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/;

/** Extra attempts when a provider fails before producing any output. */
const MAX_TURN_RETRIES = 1;

const STUDY_NUDGE = [
  "You have some tool results. If you need more information, call more read, search, or command tools now.",
  "Do not write code or a plan. When you have enough, write the project report.",
  "Start with what the project is. Include main modules, architecture, and how to run and test it.",
  "Do not greet. Do not list every file you read. Do not describe agent instructions, skills, tool policy, or internal gates.",
  "Reply in the user's language.",
].join(" ");

const REVIEW_NUDGE = [
  "Answer the review question now using the tool results.",
  "Start with the answer. Do not rewrite files unless the user asked for a fix.",
].join(" ");

const MIN_STUDY_ANSWER_CHARS = 40;

const SUBAGENT_BLOCKED_TOOLS = new Set([
  "context_checkpoint",
  "context_rewind",
  "spawn_subagents",
  "coordinate",
  "task_create",
  "task_dispatch",
  "task_cancel",
  "task_merge",
  "task_wait",
  "question",
  "write_plan",
]);

interface ToolBatch {
  mode: "parallel" | "sequential";
  calls: ToolUseBlock[];
}

interface InstructionStore {
  getInstructionState?: (sessionId: string) => InstructionState | undefined;
  saveInstructionState?: (sessionId: string, state: InstructionState) => void;
  loadInstructionMessages?: (sessionId: string) => Message[];
}

/**
 * Shared calls run together between exclusive barriers. A lone shared call
 * stays sequential because a batch of one gains nothing.
 */
export function partitionToolBatches(
  toolUses: readonly ToolUseBlock[],
  isShared: (call: ToolUseBlock) => boolean,
): ToolBatch[] {
  const batches: ToolBatch[] = [];
  let pending: ToolUseBlock[] = [];
  const flush = (): void => {
    if (pending.length === 0) return;
    batches.push({ mode: pending.length > 1 ? "parallel" : "sequential", calls: pending });
    pending = [];
  };
  for (const block of toolUses) {
    if (isShared(block)) {
      pending.push(block);
      continue;
    }
    flush();
    batches.push({ mode: "sequential", calls: [block] });
  }
  flush();
  return batches;
}

export interface ScheduledToolDescriptor {
  concurrency: ToolConcurrency;
  access?: ToolResourceAccess;
}

/**
 * Packs compatible calls into parallel waves without reordering dependencies.
 * Disjoint-path edits can run together, while overlapping reads/writes,
 * broad-workspace reads vs writes, and exclusive barriers stay serialized.
 */
export function scheduleToolBatches(
  toolUses: readonly ToolUseBlock[],
  describe: (call: ToolUseBlock) => ScheduledToolDescriptor,
): ToolBatch[] {
  const batches: ToolBatch[] = [];
  let pending: ToolUseBlock[] = [];
  let waveReads = new Set<string>();
  let waveWrites = new Set<string>();
  let waveHasBroadRead = false;

  const flush = (): void => {
    if (pending.length === 0) return;
    batches.push({ mode: pending.length > 1 ? "parallel" : "sequential", calls: pending });
    pending = [];
    waveReads = new Set();
    waveWrites = new Set();
    waveHasBroadRead = false;
  };

  for (const block of toolUses) {
    const { concurrency, access } = describe(block);
    const reads = access?.reads ?? [];
    const writes = access?.writes ?? [];
    const broadRead = access?.broadRead === true;
    const isBarrier = concurrency === "exclusive" && writes.length === 0;

    if (isBarrier) {
      flush();
      batches.push({ mode: "sequential", calls: [block] });
      continue;
    }

    const conflictsWrite =
      writes.some((path) => waveReads.has(path) || waveWrites.has(path)) ||
      (writes.length > 0 && waveHasBroadRead);
    const conflictsRead = reads.some((path) => waveWrites.has(path));
    const conflictsBroad = broadRead && waveWrites.size > 0;

    if (conflictsWrite || conflictsRead || conflictsBroad) {
      flush();
    }

    pending.push(block);
    for (const path of reads) waveReads.add(path);
    for (const path of writes) waveWrites.add(path);
    if (broadRead) waveHasBroadRead = true;
  }

  flush();
  return batches;
}

/** Runs tasks up to the limit, then rethrows the first failure. */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const failures: unknown[] = [];
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (failures.length === 0) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        try {
          await run(items[index], index);
        } catch (error) {
          failures.push(error);
          return;
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
}

export class AgentOrchestrator implements IAgentRunner {
  private readonly evalKernels: EvalKernels;
  private readonly browsers: BrowserTools;
  private readonly debugger: DebugTools;
  private readonly remote: RemoteTools;
  private readonly desktop: DesktopTools;
  readonly todos = new TodoEngine();
  readonly hooks: HookRunner;
  readonly pluginManager: PluginManager;
  readonly advisor: AdvisorReviewer;
  readonly subagents: SubagentManager;
  readonly permissions: GranularPermissionEngine;
  readonly registry: ToolRegistry;
  readonly customCommands: CustomCommandEngine;
  readonly specialistAgents: SpecialistAgentRegistry;
  readonly bgProcesses: BackgroundProcessManager;
  readonly skills: SkillRegistry;
  readonly tasks: TaskBoard;
  readonly agentBus: AgentMessageBus;
  readonly remoteAgents: RemoteAgentClient;
  readonly coordinator: Coordinator;

  private readonly router: ProviderRouter;
  private readonly snapshots: SnapshotManager;
  private readonly rules: RulesLoader;
  private readonly database: MemoryDatabase;
  private readonly ephemeralSkillLoads = new Map<string, SkillLoad[]>();
  private readonly lastPrompts = new Map<string, PromptSnapshot>();
  private readonly lastTurnMetrics = new Map<string, TurnMetrics>();
  private readonly webSearchSessions = new Map<string, WebSearchSession>();
  private readonly precomputedCompactions = new Map<string, PrecomputedCompaction>();
  private readonly precomputeInFlight = new Map<string, Promise<void>>();
  private readonly hindsight: HindsightMemory;
  private readonly lsp: LSPClient | undefined;
  private readonly hashEditLifecycle: HashlineLifecycle | undefined;
  private readonly root: string;
  private readonly workerOutputDir: string;
  private readonly maxTurns: number;
  private readonly contextTokenBudget: number;
  private readonly compactionConfig: CompactionConfig;
  private readonly webSearchConfig: WebSearchConfig;
  private readonly webFetchConfig: WebFetchConfig;
  private readonly promptStyle: "auto" | "full" | "compact";
  private readonly config: AppConfig | undefined;
  private readonly maxSilentReasoningChars: number;
  private readonly maxSilentReasoningSeconds: number;
  private readonly maxTurnTokens: number | undefined;
  private readonly maxRequestBytes: number;
  private readonly skillMaxBodyChars: number;
  private readonly shellAdapter: ShellAdapter | undefined;
  private readonly shellLabel: string;
  private branch: string | undefined;
  private globalRules = "";
  private projectContext: ProjectContext | undefined;
  private readonly taskRequests = new Map<string, AgentTaskRequest>();
  private readonly taskMessages = new Map<string, AgentTaskMessage[]>();
  private readonly taskActiveWorker = new Map<string, string>();
  private readonly workerToLogicalTask = new Map<string, string>();
  private readonly taskEventListeners = new Map<string, Set<(event: AgentTaskEvent) => void>>();
  private taskMessageCounter = 0;
  private readonly pendingDiagnostics = new Map<string, string>();
  private readonly pendingSubagentResults = new Map<string, Message[]>();
  private readonly activeRuns = new Set<string>();
  private readonly activeSessionRuns = new Map<string, Set<string>>();
  private readonly deliveredSubagentResults = new Set<string>();
  private readonly subagentResultListeners = new Set<
    (worker: SubagentWorkerState, text: string, message?: Message) => void
  >();
  private questionHandler: QuestionHandler | undefined;
  private pluginNotifyListener: ((message: string) => void) | undefined;
  private requestedModeSwitch: AgentMode | undefined;
  private readonly sideTurns = new SideTurnRunner();
  readonly btw: BtwService;
  private readonly sideSnapshots = new Map<string, {
    request: ChatRequest; provider: LLMProvider; mode: AgentMode;
    providerId?: string; model?: string; messages: () => Message[];
    currentRoute: () => { provider: string; model: string } | undefined;
    reasoning: boolean; reasoningEfforts?: string[];
  }>();

  constructor(options: AgentOrchestratorOptions) {
    this.router = options.router;
    this.snapshots = options.snapshots;
    this.rules = options.rules;
    this.database = options.database;
    this.btw = new BtwService({ store: this.database, prepare: (input, history) => this.prepareBtw(input, history) });
    this.lsp = options.lsp;
    this.hashEditLifecycle = options.hashEditLifecycle;
    this.root = options.repoRoot ?? globalThis.process.cwd();
    this.workerOutputDir =
      options.workerOutputDir ?? join(resolveProjectState(this.root).dataDir, "worker-outputs");
    this.shellAdapter = resolveShellAdapter();
    this.shellLabel = this.shellAdapter?.label ?? globalThis.process.env.SHELL ?? "unknown";
    this.maxTurns = options.maxTurns ?? 0;
    this.contextTokenBudget = options.contextTokenBudget ?? 200_000;
    this.compactionConfig =
      options.config?.compaction ?? {
        auto: true,
        keep_tokens: 15_000,
        buffer: "15%",
        precompute: false,
        prune: false,
        prune_protect_tokens: 40_000,
        prune_min_tokens: 20_000,
      };
    this.webSearchConfig = options.config?.websearch ?? {
      enabled: true,
      provider: "random",
      max_results: 8,
    };
    this.webFetchConfig = options.config?.webfetch ?? { enabled: true, max_chars: 24_000 };
    this.promptStyle = options.config?.prompt?.style ?? "auto";
    this.config = options.config;
    this.maxSilentReasoningChars = options.config?.reasoning?.max_silent_chars ?? 0;
    this.maxSilentReasoningSeconds = options.config?.reasoning?.max_silent_seconds ?? 180;
    this.maxTurnTokens = options.config?.limits?.turn_tokens;
    this.maxRequestBytes = options.config?.limits?.max_request_bytes ?? 0;
    this.skillMaxBodyChars = options.config?.skills?.max_body_chars ?? 0;
    this.permissions =
      options.permissions ??
      new GranularPermissionEngine({
        repoRoot: this.root,
        shellAdapter: this.shellAdapter,
        rules: resolvePermissionRules(this.config ?? {}),
      });
    this.questionHandler = options.onQuestion;
    this.registry = new ToolRegistry({ permissions: this.permissions });
    this.hindsight = new HindsightMemory(options.database, () => this.config?.memory?.enabled === true);
    this.hooks = new HookRunner({
      hooks: options.config?.hooks,
      cwd: this.root,
      adapter: this.shellAdapter,
    });
    this.advisor = new AdvisorReviewer({ router: options.router, repoRoot: this.root });
    this.customCommands = new CustomCommandEngine({
      repoRoot: this.root,
      adapter: this.shellAdapter,
    });
    this.specialistAgents = new SpecialistAgentRegistry({ repoRoot: this.root });
    this.pluginManager = new PluginManager({
      registry: this.registry,
      hooks: this.hooks,
      specialistAgents: this.specialistAgents,
      config: options.config?.plugins,
      workspaceRoot: this.root,
      globalPluginsDir: options.globalPluginsDir,
      projectPluginsDir: join(this.root, ".agent", "plugins"),
      dataDirRoot: join(resolveProjectState(this.root).dataDir, "plugin-data"),
      onNotify: (message) => this.pluginNotifyListener?.(message),
    });
    this.skills = new SkillRegistry({ repoRoot: this.root, maxBodyChars: this.skillMaxBodyChars });
    this.bgProcesses = new BackgroundProcessManager({
      defaultCwd: this.root,
      adapter: this.shellAdapter,
    });
    this.subagents = new SubagentManager({
      worktrees: options.worktrees,
      executor: (input) => this.executeSubagent(input),
      prepare: (task) => prepareSubagentRoute(task, this.specialistAgents, this.router),
      routingGuidance: () => `Specialist model roles: ${this.specialistAgents.listLoadedAgents().map((agent) => {
        const role = agent.roleModel;
        if (role !== "main" && role !== "fast" && role !== "advisor") return `@${agent.name}: invalid role`;
        const direct = this.router.getRole(role);
        if (direct) return `@${agent.name}: ${role} (configured)`;
        return this.router.getRole("main")
          ? `@${agent.name}: ${role} (fallback to active/main model)`
          : `@${agent.name}: ${role} (not configured)`;
      }).join("; ")}.`,
      timeoutSeconds: () => this.config?.orchestration?.worker_timeout_seconds ?? 0,
      maxConcurrent: () => this.config?.orchestration?.max_concurrent_workers ?? 4,
      onFinished: (worker) => {
        this.evalKernels.stopForWorker(worker.id);
        void this.browsers.stopForWorker(worker.id).catch(() => {});
        void this.debugger.stopForWorker(worker.id).catch(() => {});
        void this.remote.stopForWorker(worker.id).catch(() => {});
        void this.desktop.stopForWorker(worker.id).catch(() => {});
        this.persistWorkerOutput(worker);
        this.deliverSubagentResult(worker);
        if (worker.status !== "failed" && worker.status !== "timed_out") return;
        void this.bgProcesses.stopForWorker(worker.id, true).catch(() => {});
        void appendErrorLog({ at: Date.now(), session_id: worker.parentSessionId,
          worker_id: worker.id, agent: worker.agent,
          provider: worker.route?.provider ?? worker.provider,
          model: worker.route?.model ?? worker.model,
          role: worker.roleModel, mode: worker.mode, phase: worker.phase,
          fallback: worker.route?.fallback,
          last_progress_at: worker.lastProgressAt,
          error_code: worker.error?.code, finish_reason: `worker_${worker.status}`,
          duration_ms: (worker.result?.finished_at ?? worker.updatedAt) - worker.createdAt,
          timeout_seconds: worker.timeoutSeconds,
          message: redactSecrets(worker.error?.message ?? "Worker failed").slice(0, 2000),
        }, options.workerErrorLogPath);
      },
      onUsage: (worker, usage) => {
        const sessionId = worker.parentSessionId;
        if (!sessionId) return;
        try {
          this.database.addSessionUsage(
            sessionId,
            usage.prompt_tokens + usage.completion_tokens,
            usage.cost_usd,
            usage.cost_incomplete,
          );
        } catch {
          // Usage accounting is best effort and must not break a worker.
        }
      },
    });
    this.agentBus = new AgentMessageBus({
      listSessionWorkers: (sessionId) =>
        this.subagents
          .listWorkers()
          .filter((worker) => (worker.parentSessionId ?? "default") === sessionId)
          .map((worker) => ({
            id: worker.id,
            status: worker.status,
            agent: worker.agent,
            description: worker.description,
          })),
      steerWorker: (workerId, instruction) => {
        const worker = this.subagents.getWorker(workerId);
        if (
          !worker ||
          (worker.status !== "running" && worker.status !== "queued" && worker.status !== "preparing")
        ) {
          return false;
        }
        this.subagents.steer(workerId, instruction);
        return true;
      },
      onParentMessage: (busMsg) => this.handleParentBusMessage(busMsg),
    });
    this.tasks = new TaskBoard({
      spawner: (input) => this.spawnTaskWorker(input),
      canceller: (workerId) => {
        const stopped = this.subagents.stop(workerId);
        void this.bgProcesses.stopForWorker(workerId, true);
        return stopped;
      },
      merger: (workerId) => options.worktrees.mergeAndCleanup(workerId),
      maxConcurrent: options.config?.orchestration?.max_concurrent_workers ?? 4,
      maxTasks: options.config?.limits?.max_workers_per_turn ?? 10,
      subagents: this.subagents,
      agentBus: this.agentBus,
      store: options.database,
    });
    this.coordinator = new Coordinator({
      subagents: this.subagents,
      tasks: this.tasks,
      agents: this.specialistAgents,
      skills: this.skills,
      coordinatorAgent: options.config?.orchestration?.coordinator_agent ?? "polaris",
      maxTasks: options.config?.limits?.max_workers_per_turn ?? 10,
      checkTask: async (task) => { await prepareSubagentRoute(task, this.specialistAgents, this.router); },
    });
    this.evalKernels = new EvalKernels(this.registry, {
      maxKernels: this.config?.tools?.eval_max_kernels,
      idleMs: (this.config?.tools?.eval_idle_seconds ?? 600) * 1000,
    });
    this.browsers = new BrowserTools(this.config?.browser);
    this.debugger = new DebugTools(this.config?.debug);
    this.remote = new RemoteTools(this.config?.remote);
    this.desktop = new DesktopTools(this.config?.desktop);
    this.remoteAgents = new RemoteAgentClient(this.config?.remote_agents ?? {});
    this.subagents.onActivity((worker) => this.handleTaskWorkerActivity(worker));
    this.subagents.onSettled((worker) => this.handleTaskWorkerSettled(worker));
    this.registerDefaultTools();
  }

  /**
   * Asks the running turn to continue in another mode, for example after the
   * user picks build in a plan-to-build handoff question. The turn switches at
   * the next tool boundary so the tool gate, not just the next turn, unlocks.
   */
  requestModeSwitch(mode: AgentMode): void {
    this.requestedModeSwitch = mode;
  }

  private consumeModeSwitch(): AgentMode | undefined {
    const next = this.requestedModeSwitch;
    this.requestedModeSwitch = undefined;
    return next;
  }

  /**
   * Ollama local runtimes stay sequential unless the profile opts in with
   * parallel_tool_calls, because small local models emit tool calls one at a
   * time and interleave their results poorly.
   */
  private prefersSequentialTools(provider: string | undefined, model: string | undefined): boolean {
    if (!provider) return false;
    const explicit = model
      ? this.config?.providers[provider]?.model_capabilities?.[model]?.parallel_tool_calls
      : undefined;
    if (explicit !== undefined) return !explicit;
    return this.router.providerKind(provider) === "ollama";
  }

  private toolBatches(
    calls: ToolUseBlock[],
    capabilities: { tool_calling: boolean; parallel_tool_calls: boolean },
    provider?: string,
    model?: string,
    parseErrorIds?: ReadonlySet<string>,
    workspaceRoot = this.root,
  ): ToolBatch[] {
    const enabled = calls.length > 1 && capabilities.tool_calling && capabilities.parallel_tool_calls && !this.prefersSequentialTools(provider, model);
    return enabled
      ? scheduleToolBatches(calls, (block) => {
          if (parseErrorIds?.has(block.id)) return { concurrency: "shared" };
          const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
          return {
            concurrency: this.registry.concurrencyFor(call),
            access: this.registry.resourceAccessFor(call, workspaceRoot),
          };
        })
      : calls.map((block) => ({ mode: "sequential", calls: [block] }));
  }

  setQuestionHandler(handler: QuestionHandler | undefined): void {
    this.questionHandler = handler;
  }

  /** Subscribes to background worker results delivered to this session. */
  onSubagentResult(
    listener: (worker: SubagentWorkerState, text: string, message?: Message) => void,
  ): () => void {
    this.subagentResultListeners.add(listener);
    return () => this.subagentResultListeners.delete(listener);
  }

  /**
   * Persists one background result and queues it for the active turn. A worker
   * that settles after the turn is stored in the session, so the next turn or a
   * resume sees it. Blocking workers already return their output through the
   * tool result and are never delivered twice.
   */
  /** Writes the full worker output so the capped result always has a source. */
  private persistWorkerOutput(worker: SubagentWorkerState): void {
    const output = worker.result?.output;
    if (!output) return;
    try {
      mkdirSync(this.workerOutputDir, { recursive: true });
      const path = join(this.workerOutputDir, `${worker.id}.md`);
      writeFileSync(path, output, "utf8");
      if (worker.result) worker.result.output_path = path;
    } catch {
      // The capped delivery still works when the artifact cannot be written.
    }
  }

  private deliverSubagentResult(worker: SubagentWorkerState): void {
    if (worker.background !== true) return;
    if (this.deliveredSubagentResults.has(worker.id)) return;
    this.deliveredSubagentResults.add(worker.id);
    const text = formatSubagentResult(worker);
    let message: Message | undefined;
    const sessionId = worker.parentSessionId;
    if (sessionId) {
      message = {
        id: `subagent-result-${worker.id}`,
        role: "user",
        content: [{ type: "text", text }],
        created_at: Date.now(),
        metadata: {
          synthetic: true,
          subagent_result: worker.id,
          subagent_status: worker.status,
        },
      };
      try {
        this.database.saveMessage(sessionId, message);
      } catch {
        // Delivery is best effort; the worker transcript remains in the hub.
      }
    }
    if (worker.parentRunId && this.activeRuns.has(worker.parentRunId)) {
      message ??= {
        id: `subagent-result-${worker.id}`, role: "user",
        content: [{ type: "text", text }], created_at: Date.now(),
        metadata: { synthetic: true, subagent_result: worker.id, subagent_status: worker.status },
      };
      const pending = this.pendingSubagentResults.get(worker.parentRunId) ?? [];
      pending.push(message);
      this.pendingSubagentResults.set(worker.parentRunId, pending);
    }
    for (const listener of this.subagentResultListeners) {
      try {
        listener(worker, text, message);
      } catch {
        // A listener must not block delivery.
      }
    }
  }

  setPluginNotifyListener(listener: ((message: string) => void) | undefined): void {
    this.pluginNotifyListener = listener;
  }

  async initialize(options: { trustProject?: boolean } = {}): Promise<PluginLoadReport> {
    await this.customCommands.loadCommands({ reset: true });
    await this.specialistAgents.ensureDefaults();
    await this.skills.load(true);
    this.globalRules = await this.rules.getGlobalRules();
    this.projectContext = await loadProjectContext(this.root);
    const branch = await runGit(this.root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
    this.branch = branch.exitCode === 0 ? branch.stdout.trim() || undefined : undefined;
    const report = await this.pluginManager.loadAll({ trustProject: options.trustProject ?? true });
    await this.hooks.runSessionStart({});
    return report;
  }

  async loadProjectPlugins(): Promise<PluginLoadReport> {
    return this.pluginManager.loadProjectPlugins();
  }

  async reloadPlugins(options?: { trustProject?: boolean }): Promise<PluginLoadReport> {
    return this.pluginManager.reload(options);
  }

  async disposePlugins(): Promise<void> {
    await this.pluginManager.dispose();
  }

  /**
   * Re-reads the files that shape a turn: skills, commands, agents, project
   * rules, and the project summary. Plugins are registered at startup and need
   * a restart because their modules are cached and their tools are already
   * registered.
   */
  async reload(): Promise<ReloadReport> {
    const [skills, commands, agents] = await Promise.all([
      this.skills.load(true),
      this.customCommands.loadCommands({ reset: true }),
      this.specialistAgents.loadAgents(),
    ]);
    // The rules loader remembers which files it already injected, so a reload
    // has to forget them before it reads AGENTS.md again.
    this.rules.reset();
    this.globalRules = await this.rules.getGlobalRules();
    this.projectContext = await loadProjectContext(this.root);
    const branch = await runGit(this.root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
    this.branch = branch.exitCode === 0 ? branch.stdout.trim() || undefined : undefined;
    return {
      skills: skills.length,
      commands: commands.size,
      agents: agents.size,
      rules: this.globalRules.trim().length > 0,
      projectContext: this.projectContext !== undefined,
    };
  }

  private instructionStore(): InstructionStore {
    return this.database as unknown as InstructionStore;
  }

  private supportsInstructionState(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const store = this.instructionStore();
    return (
      typeof store.getInstructionState === "function" &&
      typeof store.saveInstructionState === "function" &&
      typeof store.loadInstructionMessages === "function"
    );
  }

  private loadInstructionState(sessionId: string | undefined): InstructionState | undefined {
    if (!sessionId) return undefined;
    const store = this.instructionStore();
    if (typeof store.getInstructionState !== "function") return undefined;
    try {
      return store.getInstructionState(sessionId);
    } catch {
      return undefined;
    }
  }

  private saveInstructionState(sessionId: string | undefined, state: InstructionState): void {
    if (!sessionId) return;
    const store = this.instructionStore();
    if (typeof store.saveInstructionState !== "function") return;
    try {
      store.saveInstructionState(sessionId, state);
    } catch {
      // A read-only or stub database must not break the turn.
    }
  }

  private loadInstructionMessages(sessionId: string | undefined): Message[] {
    if (!sessionId) return [];
    const store = this.instructionStore();
    if (typeof store.loadInstructionMessages !== "function") return [];
    try {
      return store.loadInstructionMessages(sessionId);
    } catch {
      return [];
    }
  }

  estimateContextOverhead(mode: AgentMode): number {
    const compact = this.useCompactPrompt();
    const providerRef = this.router.getModeModel(mode);
    const capabilities = providerRef ? this.router.capabilitiesForMode(mode) : undefined;
    const tools = this.filterToolsForCapabilities(
      filterToolsForMode(this.registry.listDefinitions(), mode).filter((tool) =>
        this.toolVisible(tool.name, mode),
      ),
      capabilities,
    );
    const promptBase = {
      mode,
      providerKind: providerRef?.provider ? this.router.providerKind(providerRef.provider) : undefined,
      model: providerRef?.model,
      modelName: providerRef?.model,
      repoRoot: this.root,
      branch: this.branch,
      shell: this.shellLabel,
      agentInstructions: this.globalRules,
      projectSummary: this.projectContext?.summary,
      skillsIndex: this.skills.buildIndexPrompt({ compact }),
      autoDelegate: this.config?.orchestration?.auto_delegate ?? "off",
      delegation: this.config?.orchestration?.delegation ?? "balanced",
      compact,
      includeInstructions: false,
      includeClosing: false,
      tools: tools.map((tool) => tool.name),
    };
    const system = buildSystemParts(promptBase)
      .map((part) => part.text)
      .join("\n\n");
    const instructionTokens = instructionBlocks(promptBase).reduce(
      (sum, block) => sum + estimateTextTokens(block.text),
      0,
    );
    return estimateTextTokens(system) + estimateToolsTokens(tools) + instructionTokens;
  }

  getLastPromptInfo(sessionId?: string): PromptSnapshot | undefined {
    return sessionId ? this.lastPrompts.get(sessionId) : undefined;
  }

  getLastTurnMetrics(sessionId?: string): TurnMetrics | undefined {
    return sessionId ? this.lastTurnMetrics.get(sessionId) : undefined;
  }

  cancelSideTurns(sessionId: string): void {
    this.sideTurns.cancelSession(sessionId);
  }

  closeSideTurns(): void {
    this.sideTurns.close();
    this.sideSnapshots.clear();
  }

  private prepareBtw(input: BtwInput, history: BtwTurn[]) {
    const session = this.database.getSession(input.sessionId);
    if (!session) throw new Error("The session is no longer available.");
    const mode = this.config?.active_mode ?? session.mode;
    const ref = this.router.getModeModel(mode);
    const provider = this.router.getMode(mode);
    const capabilities = this.router.capabilitiesForMode(mode);
    if (!capabilities.vision && (input.images?.length || history.some((turn) => turn.images?.length))) throw new Error("The active model cannot read images in this side conversation.");
    const snapshot = this.sideSnapshots.get(input.sessionId);
    const sameRoute = snapshot?.mode === mode && snapshot.providerId === ref?.provider && snapshot.model === ref?.model;
    const systemParts = sameRoute && snapshot?.request.system_parts ? snapshot.request.system_parts : buildSystemParts({
      mode, repoRoot: this.root, branch: this.branch, shell: this.shellLabel,
      providerKind: ref ? this.router.providerKind(ref.provider) : undefined, model: ref?.model,
      agentInstructions: this.globalRules, projectSummary: this.projectContext?.summary,
      tools: [], includeClosing: false,
    });
    const messages = snapshot ? snapshot.messages() : this.database.loadMessages(input.sessionId);
    const workers = this.subagents.listWorkers().filter((worker) => worker.parentSessionId === input.sessionId)
      .map((worker) => ({ id: worker.id, task: worker.task, status: worker.status, result: worker.result?.output, error: worker.error }));
    const maxTokens = Math.min(capabilities.max_output ?? 32_000, 256_000);
    const request = btwRequest({ systemParts, messages, question: input.question, images: input.images, includeContextImages: capabilities.vision, history,
      activity: JSON.stringify({ observed: input.activity, workers }), maxTokens });
    const inputBudget = computeInputBudget({ contextWindow: capabilities.context_window ?? this.contextTokenBudget, maxInput: capabilities.max_input, requestedOutput: maxTokens });
    const estimate = request.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) + estimateTextTokens(request.system ?? "");
    if (estimate > inputBudget) throw new Error("The side conversation exceeds the model input budget. Compact the main session or start a shorter side topic.");
    if (this.maxRequestBytes > 0 && estimateRequestBytes(request) > this.maxRequestBytes) throw new Error("The side conversation exceeds the request size limit.");
    return { provider, request, providerId: ref?.provider, model: ref?.model };
  }

  async runSideTurn(input: { sessionId: string; purpose: "title" | "recap"; instruction: string; signal?: AbortSignal; maxTokens?: number }) {
    const snapshot = this.sideSnapshots.get(input.sessionId);
    if (!snapshot) throw new Error("No conversation snapshot is available for this session");
    const current = snapshot.currentRoute();
    if (current?.provider !== snapshot.providerId || current?.model !== snapshot.model) throw new Error("The session model changed");
    const request = backgroundRequest({ ...snapshot.request, messages: snapshot.messages() }, input.instruction, input.maxTokens ?? 256);
    request.reasoning_effort = snapshot.reasoning ? clampReasoningEffort("none", snapshot.reasoningEfforts) : undefined;
    if (this.maxRequestBytes > 0 && estimateRequestBytes(request) > this.maxRequestBytes) throw new Error("Background snapshot exceeds the request size limit");
    const result = await this.sideTurns.run({
      sessionId: input.sessionId, purpose: input.purpose, provider: snapshot.provider,
      request, signal: input.signal, timeoutMs: (this.config?.background?.timeout_seconds ?? 30) * 1000,
      onUsage: (usage) => {
        try { this.database.addSessionUsage(input.sessionId, usage.prompt_tokens + usage.completion_tokens, usage.cost_usd, usage.cost_incomplete); } catch { /* A deleted session cannot block accounting cleanup. */ }
      },
    });
    const latest = snapshot.currentRoute();
    if (latest?.provider !== snapshot.providerId || latest?.model !== snapshot.model) throw new Error("The session model changed during the background request");
    return result;
  }

  async runOnce(request: AgentRunRequest): Promise<AgentRunResult> {
    return this.execute(request, undefined, () => undefined);
  }

  async *runStream(request: AgentRunRequest, signal?: AbortSignal, replyChanges?: ReplyChanges): AsyncGenerator<StreamEvent, void, unknown> {
    const queue: StreamEvent[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    const sink = (event: StreamEvent): void => {
      queue.push(event);
      wake?.();
    };
    const run = this.execute(request, signal, sink, replyChanges)
      .then(() => {
        finished = true;
        wake?.();
      })
      .catch((error: unknown) => {
        sink({
          type: "error",
          code: "orchestrator_failed",
          message: error instanceof Error ? error.message : String(error),
          recoverable: false,
        });
        sink({ type: "done", finish_reason: "error" });
        finished = true;
        wake?.();
      });

    while (!finished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      yield queue.shift() as StreamEvent;
    }
    await run;
  }

  async startTask(request: AgentTaskRequest): Promise<AgentTask> {
    const mode = PROFILE_MODES[request.profile ?? "orchivox-main"];
    const writeIsolation = mode === "plan" ? false : request.write_isolation;
    const worker = this.subagents.spawnOne({
      task: request.task,
      agent: request.agent,
      mode,
      writeIsolation,
    });
    const logicalId = worker.id;
    this.taskRequests.set(logicalId, request);
    this.taskMessages.set(logicalId, [
      {
        id: this.nextTaskMessageId(),
        role: "user",
        text: request.task,
        created_at: worker.createdAt,
      },
    ]);
    this.taskActiveWorker.set(logicalId, worker.id);
    this.workerToLogicalTask.set(worker.id, logicalId);
    return this.toAgentTask(worker, request, logicalId);
  }

  async getTask(id: string): Promise<AgentTask | undefined> {
    const workerId = this.taskActiveWorker.get(id) ?? id;
    const worker = this.subagents.getWorker(workerId);
    if (!worker) return undefined;
    return this.toAgentTask(worker, this.taskRequests.get(id), id);
  }

  async listTasks(): Promise<AgentTask[]> {
    const tasks: AgentTask[] = [];
    for (const [logicalId, request] of this.taskRequests) {
      const workerId = this.taskActiveWorker.get(logicalId) ?? logicalId;
      const worker = this.subagents.getWorker(workerId);
      if (worker) tasks.push(this.toAgentTask(worker, request, logicalId));
    }
    return tasks.sort((left, right) => left.created_at - right.created_at);
  }

  async sendTaskMessage(id: string, message: string): Promise<AgentTask | undefined> {
    const request = this.taskRequests.get(id);
    const workerId = this.taskActiveWorker.get(id) ?? id;
    const worker = this.subagents.getWorker(workerId);
    if (!worker && !request) return undefined;

    const historyList = this.taskMessages.get(id) ?? [];
    const userMsg: AgentTaskMessage = {
      id: this.nextTaskMessageId(),
      role: "user",
      text: message,
      created_at: Date.now(),
    };
    historyList.push(userMsg);
    this.taskMessages.set(id, historyList);

    if (worker && (worker.status === "queued" || worker.status === "preparing" || worker.status === "running")) {
      this.subagents.steer(worker.id, message);
      this.emitTaskEvent(id, {
        type: "message",
        task_id: id,
        status: worker.status,
        message: userMsg,
        timestamp: Date.now(),
      });
      return this.toAgentTask(worker, request, id);
    }

    const mode = worker?.mode ?? (request ? PROFILE_MODES[request.profile ?? "orchivox-main"] : "build");
    const writeIsolation = mode === "plan" ? false : request?.write_isolation;
    const hasHistory = Boolean(worker?.history && worker.history.length > 0);
    const initialMessages = hasHistory ? sanitizeResumedHistory(worker!.history!) : undefined;
    const nextTaskText = hasHistory
      ? message
      : `Previous task output:\n${worker?.result?.output ?? worker?.error?.message ?? "(no output)"}\n\nFollow-up message:\n${message}`;

    const nextWorker = this.subagents.spawnOne({
      agent: request?.agent ?? worker?.agent,
      mode,
      provider: worker?.provider,
      model: worker?.model,
      roleModel: worker?.roleModel,
      writeIsolation,
      initialMessages,
      task: nextTaskText,
    });
    this.taskActiveWorker.set(id, nextWorker.id);
    this.workerToLogicalTask.set(nextWorker.id, id);

    const updated = this.toAgentTask(nextWorker, request, id);
    this.emitTaskEvent(id, {
      type: "message",
      task_id: id,
      status: nextWorker.status,
      message: userMsg,
      task: updated,
      timestamp: Date.now(),
    });
    this.emitTaskEvent(id, {
      type: "status",
      task_id: id,
      status: nextWorker.status,
      task: updated,
      timestamp: Date.now(),
    });
    return updated;
  }

  async cancelTask(id: string): Promise<AgentTask | undefined> {
    const workerId = this.taskActiveWorker.get(id) ?? id;
    const worker = this.subagents.getWorker(workerId);
    if (!worker) return undefined;
    await this.stopWorker(worker.id);
    return this.toAgentTask(worker, this.taskRequests.get(id), id);
  }

  subscribeTaskEvents(id: string, listener: (event: AgentTaskEvent) => void): () => void {
    const listeners = this.taskEventListeners.get(id) ?? new Set<(event: AgentTaskEvent) => void>();
    listeners.add(listener);
    this.taskEventListeners.set(id, listeners);
    return () => {
      const current = this.taskEventListeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.taskEventListeners.delete(id);
    };
  }

  async listAgentSkills(): Promise<AgentSkillCard[]> {
    const specialists = await this.specialistAgents.listAgents();
    return specialists.map((profile) => ({
      id: `agent:${profile.name}`,
      name: `@${profile.name}`,
      description: profile.description,
      tags: [profile.readOnly ? "read-only" : "read-write", profile.source ?? "builtin"],
    }));
  }

  /**
   * Stops one worker and everything attached to it: task board entry, pending
   * approvals are cancelled by the client, and background processes it started.
   */
  async stopWorker(workerId: string): Promise<boolean> {
    const stopped = this.subagents.stop(workerId);
    this.tasks.cancelByWorker(workerId);
    await this.bgProcesses.stopForWorker(workerId, true);
    return stopped;
  }

  /** Stops every worker and cancels the board. Used when the app closes. */
  async stopAllWorkers(): Promise<void> {
    const workerIds = this.subagents
      .listWorkers()
      .filter((worker) => worker.status === "queued" || worker.status === "preparing" || worker.status === "running" || worker.status === "finalizing")
      .map((worker) => worker.id);
    this.tasks.cancelAll();
    await this.subagents.stopAll();
    await Promise.all(workerIds.map((id) => this.bgProcesses.stopForWorker(id, true)));
  }

  async closeToolRuntimes(): Promise<void> { this.evalKernels.dispose(); await Promise.all([this.browsers.dispose(), this.debugger.dispose(), this.remote.dispose(), this.desktop.dispose()]); }

  private registerDefaultTools(): void {
    const lifecycle: HashlineLifecycle = {
      onBeforeModify: async (filePath) => {
        await this.hashEditLifecycle?.onBeforeModify?.(filePath);
        const turn = currentTurnContext();
        if (turn?.mode !== "plan") turn?.replyChanges?.beforeWrite(filePath);
      },
      onAfterModify: async (filePath, newContent) => {
        const turn = currentTurnContext();
        if (turn?.mode !== "plan") turn?.replyChanges?.afterWrite(filePath, newContent);
        let text: string;
        if (newContent instanceof Uint8Array) {
          if (newContent.includes(0)) return;
          try { text = new TextDecoder("utf-8", { fatal: true }).decode(newContent); } catch { return; }
        } else text = newContent ?? "";
        if (this.hashEditLifecycle?.onAfterModify) {
          await this.hashEditLifecycle.onAfterModify(filePath, text);
          return;
        }
        const diagnostics = await this.collectDiagnostics(filePath, text);
        if (diagnostics) this.pendingDiagnostics.set(filePath, diagnostics);
      },
    };

    this.registry.register(createReadFileTool());
    this.registry.register(createReadDocumentTool({ config: this.config?.documents }));
    this.registry.register(createReadDatabaseTool());
    this.registry.register(createReadArchiveTool());
    registerNotebookTools(this.registry, lifecycle);
    registerGithubTools(this.registry);
    registerContextTools(this.registry);
    this.evalKernels.registerTools();
    this.browsers.registerTools(this.registry);
    this.debugger.registerTools(this.registry);
    this.remote.registerTools(this.registry);
    this.desktop.registerTools(this.registry);
    this.registry.register(createWritePlanTool({ repoRoot: this.root }));
    this.registry.register(
      createQuestionTool(async (request) => {
        if (!this.questionHandler) {
          throw new Error("The question tool is unavailable in this client.");
        }
        return this.questionHandler(request);
      }),
    );
    this.registry.register(createHashEditTool(lifecycle));
    this.registry.register(createReplaceTextTool(lifecycle));
    this.registry.register(createCreateFileTool(lifecycle, { repoRoot: this.root }));
    this.registry.register(createDeleteFileTool(lifecycle));
    this.registry.register(createMoveFileTool(lifecycle));
    this.registry.register(createApplyUnifiedPatchTool(lifecycle));
    const searchTimeoutMs = (this.config?.tools?.search_timeout_seconds ?? 30) * 1000;
    this.registry.register(
      createGlobFilesTool({
        maxResults: this.config?.tools?.glob_limit,
        timeoutMs: searchTimeoutMs,
      }),
    );
    this.registry.register(
      createGrepSearchTool({
        maxResults: this.config?.tools?.grep_limit,
        timeoutMs: searchTimeoutMs,
      }),
    );
    const codeMode = this.config?.tools?.code_mode ?? "off";
    if (codeMode !== "off") {
      this.registry.register(
        createSandboxScriptTool(this.registry, {
          root: this.root,
          name: "execute",
          mode: codeMode,
          timeoutMs: 30_000,
        }),
      );
    }
    this.registry.register(createDiffViewTool());
    this.registry.register(createGitInspectTool());
    this.registry.register(createLocalHttpProbeTool());
    this.registry.register(createJsonQueryTool());
    this.registry.register(
      new PersistentShellTool({ cwd: this.root, adapter: this.shellAdapter }),
    );
    this.registry.registerAlias("bash", "shell");
    registerAstTools(this.registry);
    this.registry.register(createAstSearchTool(this.registry));
    this.registry.register(createAstEditTool(lifecycle));
    this.registry.register(createCodeFindTool(this.registry, this.router));
    this.todos.registerTools(this.registry);
    this.subagents.registerTools(this.registry);
    this.skills.registerTools(this.registry);
    this.tasks.registerTools(this.registry);
    this.agentBus.registerTools(this.registry);
    this.remoteAgents.registerTools(this.registry);
    this.registry.register(
      createCoordinateTool({
        coordinator: this.coordinator,
        enabled: () => (this.config?.orchestration?.auto_delegate ?? "off") !== "off",
      }),
    );
    this.hindsight.registerTools(this.registry);
    this.registry.register(createDiagnosticsCheckTool({ lsp: this.lsp, repoRoot: this.root }));
    this.bgProcesses.registerTools(this.registry);
    this.registry.register(
      createInspectImageTool({
        router: this.router,
        repoRoot: this.root,
        config: this.config?.documents?.image,
      }),
    );
    registerWebTools(this.registry, {
      search: this.webSearchConfig,
      fetch: this.webFetchConfig,
      getSession: () => {
        const sessionId = currentTurnContext()?.sessionId;
        if (!sessionId) return undefined;
        let session = this.webSearchSessions.get(sessionId);
        if (!session) {
          session = {};
          this.webSearchSessions.set(sessionId, session);
        }
        return session;
      },
    });
    registerCodeIntelTools(this.registry, { lsp: this.lsp, repoRoot: this.root });
    if (this.lsp) this.lsp.registerTools(this.registry, lifecycle);
  }

  private async execute(
    request: AgentRunRequest,
    signal: AbortSignal | undefined,
    sink: (event: StreamEvent) => void,
    replyChanges?: ReplyChanges,
  ): Promise<AgentRunResult> {
    const mode = PROFILE_MODES[request.profile];
    const sessionId = typeof request.metadata?.session_id === "string" ? request.metadata.session_id : undefined;
    if (sessionId) {
      this.sideTurns.cancelSession(sessionId);
      try { this.database.clearRecap?.(sessionId); } catch { /* A stale recap must not block a foreground request. */ }
    }
    const runId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const seconds = this.config?.limits?.max_wall_seconds ?? 1200;
    const deadline = new AbortController();
    const timer = seconds > 0
      ? setTimeout(() => deadline.abort(new TurnTimeLimitError("Turn time limit reached")), seconds * 1000)
      : undefined;
    const runSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const sessionKey = sessionId ?? "default";
    this.activeRuns.add(runId);
    const sessionRuns = this.activeSessionRuns.get(sessionKey) ?? new Set<string>();
    sessionRuns.add(runId);
    this.activeSessionRuns.set(sessionKey, sessionRuns);
    try {
      return await runWithTurnContext({ mode, sessionId, runId, workspaceRoot: this.root, replyChanges }, () =>
        this.executeInner(request, runSignal, sink, mode),
      );
    } finally {
      if (timer) clearTimeout(timer);
      this.activeRuns.delete(runId);
      const activeSet = this.activeSessionRuns.get(sessionKey);
      if (activeSet) {
        activeSet.delete(runId);
        if (activeSet.size === 0) this.activeSessionRuns.delete(sessionKey);
      }
      this.pendingSubagentResults.delete(runId);
    }
  }

  private async executeInner(
    request: AgentRunRequest,
    signal: AbortSignal | undefined,
    rawSink: (event: StreamEvent) => void,
    mode: AgentMode,
  ): Promise<AgentRunResult> {
    const sessionId = typeof request.metadata?.session_id === "string" ? request.metadata.session_id : undefined;
    // Ids are stored in the session database, so every run needs its own prefix
    // or a second user turn would reuse turn-0 and collide.
    const runId = currentTurnContext()!.runId!;
    const metrics = new TurnMetricsTracker();
    let skillStateDirty = true;
    let skillRegistryRevision = -1;
    let totals: Usage = zeroUsage();
    const contextCheckpoint = new ContextCheckpoint();
    currentTurnContext()!.contextControl = contextCheckpoint;
    currentTurnContext()!.onToolUsage = (event) => { accumulateUsage(totals, event); rawSink(event); };
    currentTurnContext()!.onToolUsageMissing = () => { totals.cost_incomplete = true; };
    currentTurnContext()!.onToolModelRequest = (request) => metrics.recordToolModelRequest(request);
    currentTurnContext()!.onToolProgress = (event) => rawSink({ type: "tool_progress", ...event });
    const configuredSteps = this.config?.modes?.[mode]?.steps;
    const stepLimit = modeStepLimit(mode, configuredSteps, this.maxTurns);
    const toolLimit = this.config?.limits?.max_tool_calls ?? 100;
    currentTurnContext()!.consumeNestedTool = (name) => {
      if (toolLimit > 0 && metrics.toolCallCount >= toolLimit) throw new Error(`Turn tool budget reached (${toolLimit}); nested tool was not run.`);
      metrics.recordTool(name);
    };
    const wallLimitMs = (this.config?.limits?.max_wall_seconds ?? 1200) * 1000;
    const progress = new TurnProgress(this.config?.limits?.checkpoint_interval ?? 25);
    const webSearchLimit = this.config?.limits?.max_web_searches ?? 0;
    const maxRepeatedCalls = this.config?.limits?.max_repeated_calls ?? 0;
    const toolCallTracker = new ToolCallTracker(maxRepeatedCalls);
    const readFileCache = new ReadFileCache();
    let budgetWarned = false;
    let toolBudgetExhausted = false;
    let webSearchCalls = 0;
    const sink = (event: StreamEvent): void => {
      switch (event.type) {
        case "step_started":
          metrics.recordStep();
          break;
        case "tool_start":
          metrics.recordTool(event.name);
          break;
        case "tool_end":
          metrics.recordToolEnd(event.name, event.duration_ms);
          break;
        case "file_change":
          progress.recordFileChange();
          break;
        case "progress_checkpoint":
          metrics.recordCheckpoint();
          break;
        case "compaction":
          skillStateDirty = true;
          contextCheckpoint.invalidate();
          readFileCache.reset();
          metrics.recordCompaction({
            trigger:
              event.trigger ??
              (event.reason === "request_size"
                ? "request_size"
                : event.reason === "retry"
                  ? "overflow"
                  : event.reason === "output_limit"
                    ? "output_limit"
                    : event.reason === "manual"
                      ? "manual"
                      : "tokens"),
            before_tokens: event.before_tokens,
            after_tokens: event.after_tokens,
            request_bytes: event.request_bytes,
            max_request_bytes: event.max_request_bytes,
            input_budget: event.input_budget,
            buffer_tokens: event.buffer_tokens,
          });
          break;
        case "context_pruned":
          skillStateDirty = true;
          readFileCache.reset();
          metrics.recordPrune();
          break;
        case "done": {
          const snapshot = metrics.snapshot({
            usage: totals,
            finishReason: event.finish_reason,
            stepLimit: stepLimit > 0 ? stepLimit : undefined,
            toolLimit: toolLimit > 0 ? toolLimit : undefined,
            timeLimitMs: wallLimitMs > 0 ? wallLimitMs : undefined,
            workers: this.subagents.listWorkers().filter((worker) => worker.parentRunId === runId).map((worker) => ({
              id: worker.id, state: worker.status,
              queue_ms: (worker.executionStartedAt ?? Date.now()) - worker.createdAt,
              duration_ms: (worker.result?.finished_at ?? Date.now()) - worker.createdAt,
            })),
          });
          this.lastTurnMetrics.set(sessionId ?? runId, snapshot);
          rawSink({ ...event, metrics: snapshot });
          return;
        }
        default:
          break;
      }
      rawSink(event);
    };

    const stopForTime = (): AgentRunResult => {
      const notice = `Turn time limit reached (${Math.round(wallLimitMs / 1000)} seconds). Work already completed is retained; remaining work is unverified. Review the changes before continuing. Change limits.max_wall_seconds in Settings to adjust this limit.`;
      sink({ type: "turn_budget_warning", reason: "time", used: metrics.elapsedMs(), limit: wallLimitMs });
      sink({ type: "final_text", text: notice });
      sink(usageEvent(totals, true));
      sink({ type: "done", finish_reason: "turn_limit" });
      return { message: makeMessage(`${runId}-time-budget`, "assistant", notice), usage: totals, finish_reason: "turn_limit" };
    };

    let activeSpecialist: SpecialistAgentProfile | undefined;
    if (typeof request.metadata?.agent === "string") {
      activeSpecialist = await this.specialistAgents.getAgent(request.metadata.agent as string);
    }

    let messages: Message[] = applyContextRewinds(request.messages);
    let contract = modeContract(mode);
    const persistedIds = new Set<string>();
    const useInstructionState = this.supportsInstructionState(sessionId);
    let instructionState: InstructionState | undefined = useInstructionState
      ? this.loadInstructionState(sessionId)
      : undefined;
    if (useInstructionState) {
      messages = mergeInstructionMessages(messages, this.loadInstructionMessages(sessionId));
    }

    let lastUserIdx = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "user" && !isSyntheticMessage(message)) {
        lastUserIdx = index;
        break;
      }
    }
    if (lastUserIdx !== -1) {
      const userMsg = messages[lastUserIdx];
      const textBlock = userMsg.content.find((b) => b.type === "text");
      if (textBlock && textBlock.type === "text") {
        const trimmed = textBlock.text.trim();
        if (trimmed.startsWith("/")) {
          const spaceIdx = trimmed.indexOf(" ");
          const cmdName = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).trim();
          const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
          const pluginCmdResult = await this.pluginManager.executeCommand(cmdName, rawArgs, {
            workspaceRoot: this.root,
            mode,
            sessionId,
            signal,
          });
          if (pluginCmdResult) {
            if (pluginCmdResult.kind === "prompt") {
              textBlock.text = pluginCmdResult.prompt;
              if (pluginCmdResult.agent && !request.metadata?.agent) {
                activeSpecialist = await this.specialistAgents.getAgent(pluginCmdResult.agent);
              }
            } else {
              const msgText = pluginCmdResult.text || `Command /${cmdName} completed.`;
              const reply = makeMessage(`${runId}-plugin-cmd`, "assistant", msgText);
              sink({ type: "final_text", text: msgText });
              sink(usageEvent(totals, true));
              sink({ type: "done", finish_reason: pluginCmdResult.kind === "error" ? "error" : "stop" });
              return {
                message: reply,
                usage: totals,
                finish_reason: pluginCmdResult.kind === "error" ? "error" : "stop",
              };
            }
          } else {
            const expanded = await this.customCommands.executeCommand(cmdName, rawArgs);
            if (expanded) {
              textBlock.text = expanded.prompt;
              if (expanded.agent && !request.metadata?.agent) {
                activeSpecialist = await this.specialistAgents.getAgent(expanded.agent);
              }
            }
          }
        }
      }
    }

    const lastUserMsg = [...messages]
      .reverse()
      .find((message) => message.role === "user" && !isSyntheticMessage(message));
    let lastText =
      lastUserMsg?.content.map((b) => (b.type === "text" ? b.text : "")).join(" ") ?? "";

    await this.skills.refreshSources();

    // `/skill:<name> [args]` forces a skill and turns the rest of the line into
    // the request, so the model follows the skill instead of reading the command.
    let forcedSkill: SkillDocument | undefined;
    const skillDirective = SKILL_DIRECTIVE.exec(lastText.trim());
    if (skillDirective && lastUserMsg) {
      const document = this.skills.get(skillDirective[1]);
      if (document) {
        forcedSkill = document;
        const args = (skillDirective[2] ?? "").trim();
        const replacement =
          args.length > 0 ? args : `Follow the ${document.name} skill for this request.`;
        const content = lastUserMsg.content.map((block) =>
          block.type === "text" ? { ...block, text: replacement } : block,
        );
        messages = messages.map((message) =>
          message.id === lastUserMsg.id ? { ...message, content } : message,
        );
        lastText = replacement;
      }
    }

    const turnContext = currentTurnContext();
    if (turnContext) {
      turnContext.userText = lastText;
      turnContext.forcedSkills = forcedSkill ? [skillId(forcedSkill)] : [];
    }

    if (!activeSpecialist && lastText) {
      const mention = await this.specialistAgents.parseMention(lastText);
      if (mention?.profile) {
        activeSpecialist = mention.profile;
      }
    }

    const skillAccess = resolveSubagentSkillAccess(activeSpecialist, undefined);
    const turnSkillContext = currentTurnContext();
    if (turnSkillContext) {
      turnSkillContext.skillPolicy = skillAccess.policy;
      turnSkillContext.allowedSkills = skillAccess.allowed;
    }

    const autoDelegate = this.config?.orchestration?.auto_delegate ?? "off";

    const requestedRole: "main" | "fast" | "advisor" | undefined =
      activeSpecialist?.roleModel === "advisor" ||
      activeSpecialist?.roleModel === "fast" ||
      activeSpecialist?.roleModel === "main"
        ? activeSpecialist.roleModel
        : undefined;
    const provider = requestedRole ? this.router.get(requestedRole) : this.router.getMode(mode);
    const onCompactionUsage = (usage: Usage): void => {
      if (!sessionId) return;
      this.database.addSessionUsage(sessionId, usage.prompt_tokens + usage.completion_tokens, usage.cost_usd, usage.cost_incomplete);
    };
    const providerRef = requestedRole ? this.router.getRole(requestedRole) : this.router.getModeModel(mode);
    const capabilities = requestedRole
      ? this.router.capabilitiesForRole(requestedRole)
      : this.router.capabilitiesForMode(mode);
    const promptProviderKind = providerRef?.provider
      ? this.router.providerKind(providerRef.provider)
      : undefined;
    if (!capabilities.vision) messages = stripImageBlocks(messages);

    const compact = this.useCompactPrompt();
    const requestedSkillDocs = lastText ? parseSkillMentions(lastText, this.skills) : [];
    if (forcedSkill && !requestedSkillDocs.some((entry) => skillId(entry) === skillId(forcedSkill!))) {
      requestedSkillDocs.unshift(forcedSkill);
    }
    const rememberedLoads = this.rememberedSkillLoads(sessionId);
    const visibleLoads = visibleSkillLoads(messages, this.skills.listDocuments());
    const loadedSkills = visibleLoads.map((load) => load.id);
    if (turnContext) turnContext.invokedSkills = new Set(rememberedLoads.filter((load) => load.invoked).map(skillSourceKey));
    const unavailableSkills = [...new Map([
      ...requestedSkillDocs,
      ...rememberedLoads.map((load) => this.skills.listDocuments().find((doc) => doc.path === load.path)).filter((document): document is SkillDocument => Boolean(document)),
    ].filter((document) => !skillEnabled(document)).map((document) => [skillId(document), document])).values()];
    const skillHint = [
      buildSkillHint({
        forcedSkill: forcedSkill && skillEnabled(forcedSkill) ? skillId(forcedSkill) : undefined,
        mentionedSkills: requestedSkillDocs.filter(skillEnabled).map(skillId), loadedSkills,
      }),
      skillAvailabilityHint(unavailableSkills.map((document) => ({ id: skillId(document), reason: document.enabled === false ? "disabled" : "invalid metadata" }))),
    ].filter(Boolean).join("\n\n");

    const contextWindowBase = effectiveContextWindow(capabilities) ?? this.contextTokenBudget;
    let contextWindow = contextWindowBase;
    const refreshContextWindow = (): number => {
      if (!providerRef?.provider) return contextWindow;
      try {
        const fresh = this.router.capabilitiesFor(providerRef.provider, providerRef.model);
        return effectiveContextWindow(fresh) ?? contextWindow;
      } catch {
        return contextWindow;
      }
    };
    const allowedSkillNames = new Set(skillAccess.allowed.map(normalizeSkillName));
    const activeSkillDocs = visibleLoads.filter((load) => {
      const doc = this.skills.get(load.id);
      return doc && skillEnabled(doc) && (!(doc.autoinvoke === false || doc.hidden) || load.invoked || rememberedLoads.some((previous) => previous.path === load.path && previous.version === load.version && previous.invoked) || requestedSkillDocs.some((entry) => entry.path === doc.path));
    }).map((load) => this.skills.get(load.id)!).filter(
      (document) => skillAccess.policy === "all" ||
        (skillAccess.policy === "listed" && allowedSkillNames.has(normalizeSkillName(skillId(document)))),
    );
    const refreshToolCatalog = () => {
      const snapshot = this.registry.snapshot(); if (turnContext) turnContext.toolCatalog = snapshot;
      let current = this.filterToolsForCapabilities(this.combineTools(request.tools, mode, snapshot.values()), capabilities);
      if (!capabilities.tool_calling) current = [];
      return activeSpecialist ? this.specialistAgents.filterTools(activeSpecialist, current, this.readOnlyToolNames()) : current;
    };
    let tools = refreshToolCatalog();
    const promptBase = {
      mode,
      task: request.task,
      providerKind: promptProviderKind,
      model: providerRef?.model,
      modelName: providerRef?.model,
      repoRoot: this.root,
      branch: this.branch,
      shell: this.shellLabel,
      agentInstructions: this.globalRules,
      specialistPrompt: activeSpecialist?.systemPrompt,
      projectSummary: this.projectContext?.summary,
      skillsIndex: this.skills.buildIndexPrompt({
        compact,
        policy: skillAccess.policy,
        allowed: skillAccess.allowed,
      }),
      pluginInstructions: this.pluginManager.getInstructions(),
      extra: request.system,
      autoDelegate,
      delegation: this.config?.orchestration?.delegation ?? "balanced",
      compact,
      includeInstructions: !useInstructionState,
      includeClosing: false,
      tools: tools.map((tool) => tool.name),
    };
    const systemParts = buildSystemParts(promptBase);
    const system = systemParts.map((part) => part.text).join("\n\n");
    const ensureInstructions = (): void => {
      if (!useInstructionState) return;
      const plan = planInstructionUpdates({
        blocks: instructionBlocks(promptBase),
        messages,
        state: instructionState,
      });
      if (plan.updates.length > 0) {
        const additions = plan.updates.map((update, index) =>
          instructionMessage(`${runId}-instruction-${index}-${update.key}`, update),
        );
        insertBeforeLastUser(messages, additions);
        for (const message of additions) {
          try {
            this.database.saveMessage(sessionId as string, message);
            persistedIds.add(message.id);
          } catch {
            // Instruction persistence is best effort; the next turn re-injects it.
          }
        }
      }
      instructionState = plan.nextState;
      this.saveInstructionState(sessionId, plan.nextState);
    };
    const ensurePlanReminder = (): void => {
      const enter = planEnterReminder();
      const leave = planLeaveReminder();
      const last = lastPlanReminder(messages, enter, leave);
      const text =
        mode === "plan"
          ? last === enter
            ? undefined
            : enter
          : last !== undefined && last !== leave
            ? leave
            : undefined;
      if (!text) return;
      const message = {
        ...makeMessage(`${runId}-plan-${mode}`, "user", text),
        metadata: { synthetic: true, planReminder: true },
      };
      insertBeforeLastUser(messages, [message]);
      if (sessionId) {
        try {
          this.database.saveMessage(sessionId, message);
          persistedIds.add(message.id);
        } catch {
          // Plan reminder persistence is best effort.
        }
      }
    };
    const ensureDynamicMessages = (): void => {
      ensureInstructions();
      ensurePlanReminder();
      if (mode === "build" && !request.task && messages.some((message) => message.role === "user" && !isSyntheticMessage(message))) {
        const text = buildWorkflowReminder();
        if (!messages.some((message) => messageText(message) === text)) {
          // Keep the reminder in the active turn so it cannot become a summary by itself.
          messages.push({
            ...makeMessage(`${runId}-build-workflow`, "user", text),
            metadata: { synthetic: true, buildWorkflow: true },
          });
        }
      }
    };
    ensureDynamicMessages();
    appendSyntheticMessage(messages, `${runId}-context`, request.context);
    appendSyntheticMessage(messages, `${runId}-skill-hint`, skillHint);
    appendSyntheticMessage(
      messages,
      `${runId}-closing`,
      closingReminder({ task: request.task }),
    );
    const overheadTokens = estimateTextTokens(system) + estimateToolsTokens(tools);
    const availableSkillCount = this.skills.listAvailableDocuments().length;
    const mentionedSkillNames = requestedSkillDocs.map(skillId);
    const initialActiveSkillNames = activeSkillDocs.map(skillId);
    const promptStyle = compact ? ("compact" as const) : ("full" as const);
    const capturePrompt = (): void => {
      this.rememberPrompt(sessionId, {
        system,
        style: promptStyle,
        toolCount: tools.length,
        availableSkills: availableSkillCount,
        activeSkills: activeSkillDocs.map(skillId),
        skillMentions: mentionedSkillNames,
        capturedAt: Date.now(),
      });
    };
    capturePrompt();
    sink({
      type: "prompt_preflight",
      style: promptStyle,
      system_chars: system.length,
      tool_count: tools.length,
      available_skills: availableSkillCount,
      active_skills: initialActiveSkillNames,
      skill_mentions: mentionedSkillNames,
    });

    let skillPolicy = new SkillToolPolicy(SKILL_ALWAYS_ALLOWED_TOOLS);
    const activatedSkills = new Set<string>();
    for (const document of activeSkillDocs) {
      activatedSkills.add(skillId(document));
      if (document.allowedTools !== undefined) skillPolicy.activate(document.allowedTools);
    }
    let finishReason: FinishReason = "stop";
    let ultraworkNudges = 0;
    let turnRetries = 0;
    let toolArgumentRetries = 0;
    const maxToolArgumentRetries = this.config?.limits?.tool_argument_retries ?? 1;
    let reasoningRecoveries = 0;
    let forceAction = false;
    let taskNudged = false;
    let studyRetried = false;
    // Measured context is everything the last request used: the prompt it sent
    // plus the completion it produced, reasoning included. The assistant message
    // covered by that completion is the last message before the trailing count.
    let measuredContext: { messageCount: number; usedTokens: number } | undefined;
    const precomputeKey = sessionId ?? runId;
    let precomputeEpoch = 0;

    const specialistBudget = activeSpecialist?.thinkingBudget ?? 0;
    const capabilityBudget = capabilities.reasoning ? (capabilities.reasoning_budget_max ?? 8192) : 0;
    const reasoningBudget = Math.max(specialistBudget, capabilityBudget);
    const outputCap = Math.min(capabilities.max_output ?? 32_000, 256_000);
    const defaultOutput = reasoningBudget > 0 ? Math.max(outputCap, reasoningBudget + 2048) : outputCap;
    const requestedMaxTokens = request.max_tokens ?? defaultOutput;
    const inputBase = Math.min(capabilities.max_input ?? contextWindow, contextWindow);
    const bufferTokens = resolveCompactionBuffer(inputBase, {
      buffer: this.compactionConfig.buffer,
      reserved: this.compactionConfig.reserved,
      reserveTokens: this.compactionConfig.reserve_tokens,
      bufferTokens: this.compactionConfig.buffer_tokens,
      bufferRatio: this.compactionConfig.buffer_ratio,
    });
    const inputBudget = computeInputBudget({
      contextWindow,
      maxInput: capabilities.max_input,
      maxOutput: capabilities.max_output,
      requestedOutput: requestedMaxTokens,
      reserved: bufferTokens,
    });
    const estimatePromptTokens = (): number => {
      const estimated =
        messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) + overheadTokens;
      if (!measuredContext) return estimated;
      if (measuredContext.messageCount > messages.length) {
        // Usage arrived but the reply it covers was never appended, so the
        // context cannot be smaller than what the provider measured. Compacting
        // early is safer than undercounting.
        return Math.max(measuredContext.usedTokens, estimated);
      }
      let trailingTokens = 0;
      for (let index = measuredContext.messageCount; index < messages.length; index += 1) {
        trailingTokens += estimateMessageTokens(messages[index]);
      }
      return measuredContext.usedTokens + trailingTokens;
    };
    const measuredPromptTokens = (): number | undefined =>
      measuredContext ? estimatePromptTokens() : undefined;
    const outputHeadroom = (): number => {
      const reserve = Math.max(2048, Math.floor(contextWindow * 0.02));
      return Math.max(1024, contextWindow - estimatePromptTokens() - reserve);
    };
    let forcedOutputLimit: number | undefined;
    let maxTokens = Math.max(1024, Math.min(requestedMaxTokens, outputCap, outputHeadroom()));
    let overflowAttempts = 0;
    let compactionFailure: string | undefined;
    const keepTokensForAttempt = (): number => {
      if (overflowAttempts <= 0) return this.compactionConfig.keep_tokens;
      const step =
        OVERFLOW_SHRINK_STEPS[
          Math.min(overflowAttempts - 1, OVERFLOW_SHRINK_STEPS.length - 1)
        ];
      return Math.max(1_000, Math.floor(this.compactionConfig.keep_tokens * step));
    };
    let outputLimitContinues = 0;
    let outputLimitCompacted = false;
    let outputBudgetRetried = false;

    // The database keeps every tool call and its result so a resumed session
    // still has the full conversation. The final text answer is stored by the
    // client with its own display metadata, so it is not stored twice here.
    const persistConversationMessage = (message: Message): void => {
      if (!sessionId) return;
      const hasToolUse = message.content.some((block) => block.type === "tool_use");
      if (message.role === "assistant" && !hasToolUse) return;
      if (message.role !== "assistant" && message.role !== "tool") return;
      const content = message.content.filter((block) => block.type !== "thinking");
      try {
        this.database.saveMessage(sessionId, { ...message, content });
        persistedIds.add(message.id);
      } catch {
        // A deleted session must not break the turn.
      }
    };

    const explicitlyInvoked = (document: SkillDocument): boolean =>
      requestedSkillDocs.some((entry) => entry.path === document.path) ||
      rememberedLoads.some((load) => load.path === document.path && load.version === document.version && load.invoked);
    const refreshSkillState = (): void => {
      if (!skillStateDirty && skillRegistryRevision === this.skills.revision) return;
      skillStateDirty = false;
      skillRegistryRevision = this.skills.revision;
      const documents = this.skills.listDocuments();
      const loads = visibleSkillLoads(messages, documents);
      activeSkillDocs.length = 0;
      skillPolicy = new SkillToolPolicy(SKILL_ALWAYS_ALLOWED_TOOLS);
      for (const load of loads) {
        const document = documents.find((entry) => entry.path === load.path)!;
        const record = { ...load, invoked: load.invoked || explicitlyInvoked(document), loadedAt: load.loadedAt || Date.now() };
        const previous = rememberedLoads.findIndex((entry) => entry.path === load.path);
        const changed = previous < 0 || rememberedLoads[previous]?.id !== record.id || JSON.stringify(rememberedLoads[previous]?.messageIds) !== JSON.stringify(record.messageIds) || rememberedLoads[previous]?.version !== record.version || rememberedLoads[previous]?.invoked !== record.invoked;
        if (previous < 0) rememberedLoads.push(record); else rememberedLoads[previous] = record;
        if (changed) {
          if (sessionId) {
            try {
              this.database.saveSessionSkillLoad(sessionId, record);
            } catch { this.ephemeralSkillLoads.set(sessionId, [...rememberedLoads]); }
          }
        }
        if (!skillEnabled(document) || skillAccess.policy === "none" ||
          (skillAccess.policy === "listed" && !allowedSkillNames.has(normalizeSkillName(skillId(document)))) ||
          ((document.autoinvoke === false || document.hidden) && !load.invoked && !explicitlyInvoked(document))) continue;
        if (changed && sessionId) {
          try { this.database.activateSessionSkill(sessionId, record.id); } catch { /* Session persistence is best effort. */ }
        }
        activeSkillDocs.push(document);
        if (document.allowedTools !== undefined) skillPolicy.activate(document.allowedTools);
        if (!activatedSkills.has(skillId(document))) {
          activatedSkills.add(skillId(document));
          sink({ type: "skill_activated", name: skillId(document), allowed_tools: document.allowedTools ?? [], trigger: "tool" });
        }
      }
      if (turnContext) turnContext.invokedSkills = new Set(rememberedLoads.filter((load) => load.invoked).map(skillSourceKey));
      const missing = rememberedLoads.flatMap((load) => {
        const document = documents.find((entry) => entry.path === load.path);
        if (!document || !skillEnabled(document) || activeSkillDocs.includes(document) || skillAccess.policy === "none" ||
          ((document.autoinvoke === false || document.hidden) && !load.invoked && !explicitlyInvoked(document)) ||
          (skillAccess.policy === "listed" && !allowedSkillNames.has(normalizeSkillName(skillId(document))))) return [];
        return [document];
      });
      messages = messages.filter((message) => message.metadata?.skillLifecycle !== true && message.id !== `${runId}-skill-hint`);
      if (missing.length) messages.push({ ...makeMessage(`${runId}-skill-lifecycle`, "user", formatSkillReload(missing)), metadata: { synthetic: true, skillLifecycle: true } });
      const availability = [...new Map([
        ...requestedSkillDocs.map((doc) => documents.find((entry) => entry.path === doc.path)),
        ...rememberedLoads.map((load) => documents.find((entry) => entry.path === load.path)),
      ].filter((doc): doc is SkillDocument => Boolean(doc) && !skillEnabled(doc!)).map((doc) => [doc.path, doc])).values()];
      const hint = [buildSkillHint({
        forcedSkill: forcedSkill && skillEnabled(this.skills.get(skillId(forcedSkill)) ?? forcedSkill) ? skillId(forcedSkill) : undefined,
        mentionedSkills: requestedSkillDocs.filter((doc) => skillEnabled(this.skills.get(skillId(doc)) ?? doc)).map(skillId),
        loadedSkills: activeSkillDocs.map(skillId),
      }), skillAvailabilityHint(availability.map((doc) => ({ id: skillId(doc), reason: doc.enabled === false ? "disabled" : "invalid metadata" })))].filter(Boolean).join("\n\n");
      appendSyntheticMessage(messages, `${runId}-skill-hint`, hint);
      capturePrompt();
    };
    refreshSkillState();

    // A compaction tail may start at an internal notice that was never stored.
    // Point it at the first stored message so resume still keeps the tail.
    const persistableTail = (tailId: string | undefined): string | undefined => {
      if (!tailId) return undefined;
      const index = messages.findIndex((message) => message.id === tailId);
      if (index === -1) return undefined;
      for (let cursor = index; cursor < messages.length; cursor += 1) {
        const candidate = messages[cursor];
        if (candidate && persistedIds.has(candidate.id)) return candidate.id;
      }
      return undefined;
    };

    const applyModeSwitch = (next: AgentMode, turn: number): void => {
      if (next === mode) return;
      const from = mode;
      mode = next;
      contract = modeContract(mode);
      tools = this.filterToolsForCapabilities(this.combineTools(request.tools, mode), capabilities);
      if (!capabilities.tool_calling) tools = [];
      if (activeSpecialist) {
        tools = this.specialistAgents.filterTools(activeSpecialist, tools, this.readOnlyToolNames());
      }
      appendSyntheticMessage(
        messages,
        `turn-${turn}-mode`,
        modeTransitionReminder(from, mode),
      );
      ensureDynamicMessages();
      sink({ type: "mode_changed", from, to: mode });
    };

    const retryWithCorrection = async (
      originalText: string,
      correction: string[],
    ): Promise<string> => {
      const retryCorrection = ["# Correction", ...correction].join("\n\n");
      const retryParts = systemParts;
      const retrySystem = retryParts.map((part) => part.text).join("\n\n");
      const retryRequest = ChatRequestSchema.parse({
        system: retrySystem,
        system_parts: retryParts,
        messages: [...messages.slice(0, -1), { ...makeMessage(`${runId}-output-correction`, "user", retryCorrection), metadata: { synthetic: true } }],
        tools: [],
        tool_choice: "none",
        max_tokens: maxTokens,
        temperature: request.temperature,
        top_p: request.top_p,
        stop_sequences: request.stop_sequences,
        reasoning_effort: capabilities.reasoning
          ? clampReasoningEffort(request.reasoning_effort, capabilities.reasoning_efforts)
          : undefined,
      });
      let text = "";
      let thinking = "";
      metrics.startProvider(providerRef?.provider, providerRef?.model, retryRequest.reasoning_effort);
      try {
        for await (const event of abortableStream(provider.streamChat(retryRequest, signal), signal)) {
          metrics.providerEvent(event);
          if (event.type === "token") text += event.text;
          else if (event.type === "thinking_token") thinking += event.text;
          else if (event.type === "usage") {
            accumulateUsage(totals, event);
            sink({ ...event, turn_total: false });
          }
        }
      } catch {
        return sanitizeAssistantText(originalText);
      } finally {
        metrics.finishProvider();
      }
      const candidate =
        stripThinkTags(text).trim().length > 0
          ? stripThinkTags(text).trim()
          : cleanReasoningAnswer(stripThinkTags(thinking));
      return sanitizeAssistantText(candidate);
    };

    const retryAfterInternalDump = async (originalText: string): Promise<string> =>
      retryWithCorrection(originalText, SKILL_OUTPUT_CORRECTION);

    const beforeTurn = await this.hooks.runBeforeTurn({
      sessionId,
      mode,
      model: providerRef?.model,
      userText: lastText,
    });
    if (beforeTurn.allowed === false) {
      const blockedText = beforeTurn.reason ?? "Blocked by BeforeTurn hook.";
      const reply = makeMessage(`${runId}-before-turn-blocked`, "assistant", blockedText);
      sink({ type: "final_text", text: blockedText });
      sink(usageEvent(totals, true));
      sink({ type: "done", finish_reason: "stop" });
      return { message: reply, usage: totals, finish_reason: "stop" };
    }
    if (beforeTurn.notes?.length) {
      messages.push(makeMessage(`${runId}-before-turn-notes`, "system", beforeTurn.notes.join("\n")));
    }

    for (let turn = 0; stepLimit === 0 || turn < stepLimit || toolBudgetExhausted; turn += 1) {
      // Run ownership also routes results for stateless callers without a session.
      {
        const pending = this.pendingSubagentResults.get(runId);
        if (pending && pending.length > 0) {
          this.pendingSubagentResults.delete(runId);
          const knownIds = new Set(messages.map((message) => message.id));
          messages.push(...pending.filter((message) => !knownIds.has(message.id)));
        }
      }
      refreshSkillState();
      const finalStep = toolBudgetExhausted || (stepLimit > 0 && turn === stepLimit - 1);
      if (signal?.reason instanceof TurnTimeLimitError || timeBudgetReached(metrics.elapsedMs(), wallLimitMs)) return stopForTime();
      const requestedMode = this.consumeModeSwitch();
      if (requestedMode) applyModeSwitch(requestedMode, turn);
      tools = refreshToolCatalog();
      const spentTokens = totals.prompt_tokens + totals.completion_tokens;
      if (turn > 0 && this.maxTurnTokens !== undefined && spentTokens >= this.maxTurnTokens) {
        const notice = `Turn used ${spentTokens} tokens, stopping at the limits.turn_tokens budget of ${this.maxTurnTokens}. Send another message to continue, or raise limits.turn_tokens.`;
        sink({ type: "final_text", text: notice });
        sink(usageEvent(totals, true));
        sink({ type: "done", finish_reason: "turn_limit" });
        return {
          message: makeMessage(`${runId}-turn-${turn}`, "assistant", notice),
          usage: totals,
          finish_reason: "turn_limit",
        };
      }
      let pendingBudgetWarning = false;
      if (!budgetWarned) {
        const warning = turnBudgetWarning({
          steps: turn + 1,
          toolCalls: metrics.toolCallCount,
          elapsedMs: metrics.elapsedMs(),
          limits: { stepLimit, toolLimit, timeLimitMs: wallLimitMs },
        });
        if (warning) {
          budgetWarned = true;
          pendingBudgetWarning = true;
          sink({ type: "turn_budget_warning", ...warning });
        }
      }
      sink({
        type: "step_started",
        step: turn + 1,
        ...(stepLimit > 0 ? { step_limit: stepLimit } : {}),
        tool_calls: metrics.toolCallCount,
        ...(toolLimit > 0 ? { tool_limit: toolLimit } : {}),
        elapsed_ms: metrics.elapsedMs(),
        ...(wallLimitMs > 0 ? { time_limit_ms: wallLimitMs } : {}),
      });
      let compactedThisTurn = false;
      let prunedTokensThisTurn = 0;
      if (this.compactionConfig.prune) {
        const pruned = pruneToolOutput(messages, {
          protectTokens: this.compactionConfig.prune_protect_tokens,
          minTokens: this.compactionConfig.prune_min_tokens,
        });
        if (pruned.prunedResults > 0) {
          messages = pruned.messages;
          ensureDynamicMessages();
          measuredContext = undefined;
          prunedTokensThisTurn = pruned.prunedTokens;
          sink({
            type: "context_pruned",
            tokens: pruned.prunedTokens,
            results: pruned.prunedResults,
            message_ids: pruned.prunedMessageIds,
          });
          if (sessionId) {
            for (const id of pruned.prunedMessageIds) {
              const message = messages.find((entry) => entry.id === id);
              if (!message) continue;
              try {
                this.database.replaceMessageContent(id, message.content);
              } catch {
                // A read-only or stub database must not break the turn.
              }
            }
          }
        }
      }
      refreshSkillState();
      const measuredBeforeCompaction = measuredPromptTokens();
      let turnTools = skillPolicy.filter(tools);
      if (turnContext) turnContext.availableToolNames = new Set(turnTools.map((tool) => tool.name));
      const requestBytes = estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools });
      const requestSizeOverLimit =
        this.maxRequestBytes > 0 && requestBytes > this.maxRequestBytes;
      const precomputeThreshold = Math.max(
        PRECOMPUTE_MIN_TOKENS,
        Math.floor(inputBudget * PRECOMPUTE_SHARE),
      );
      if (
        this.compactionConfig.auto &&
        this.compactionConfig.precompute &&
        measuredBeforeCompaction !== undefined &&
        measuredBeforeCompaction >= precomputeThreshold &&
        measuredBeforeCompaction < inputBudget &&
        !this.precomputedCompactions.has(precomputeKey) &&
        !this.precomputeInFlight.has(precomputeKey)
      ) {
        const capturedMessages = messages;
        const capturedEpoch = precomputeEpoch;
        const precompute = precomputeCompaction(capturedMessages, {
          onUsage: onCompactionUsage,
          provider,
          contextWindow,
          keepTokens: this.compactionConfig.keep_tokens,
          buffer: this.compactionConfig.buffer,
          reserveTokens: this.compactionConfig.reserve_tokens,
          bufferTokens: this.compactionConfig.buffer_tokens,
          bufferRatio: this.compactionConfig.buffer_ratio,
          overheadTokens,
          previousSummary: extractSummary(capturedMessages),
          signal,
        })
          .then((result) => {
            if (!result || capturedEpoch !== precomputeEpoch) return;
            this.precomputedCompactions.set(precomputeKey, result);
            while (this.precomputedCompactions.size > 32) {
              const oldest = this.precomputedCompactions.keys().next().value;
              if (!oldest) break;
              this.precomputedCompactions.delete(oldest);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            this.precomputeInFlight.delete(precomputeKey);
          });
        this.precomputeInFlight.set(precomputeKey, precompute);
      }
      if (this.compactionConfig.auto) {
        const compaction = await compactMessages(messages, {
          onUsage: onCompactionUsage,
          provider,
          signal,
          contextWindow,
          keepTokens: keepTokensForAttempt(),
          buffer: this.compactionConfig.buffer,
          reserveTokens: this.compactionConfig.reserve_tokens,
          bufferTokens: this.compactionConfig.buffer_tokens,
          bufferRatio: this.compactionConfig.buffer_ratio,
          overheadTokens,
          contextTokens: measuredBeforeCompaction,
          inputBudget,
          force: requestSizeOverLimit || undefined,
          previousSummary: extractSummary(messages),
          precomputed: this.precomputedCompactions.get(precomputeKey),
          onStart: () =>
            sink({
              type: "compaction_start",
              reason: requestSizeOverLimit ? "request_size" : "auto",
            }),
        });
        if (compaction.didCompact) {
          this.precomputedCompactions.delete(precomputeKey);
          precomputeEpoch += 1;
          compactedThisTurn = true;
          measuredContext = undefined;
          messages = compaction.messages;
          ensureDynamicMessages();
          maxTokens =
            forcedOutputLimit ??
            Math.max(1024, Math.min(requestedMaxTokens, outputCap, outputHeadroom()));
          sink({
            type: "compaction",
            reason: requestSizeOverLimit ? "request_size" : "auto",
            trigger: requestSizeOverLimit ? "request_size" : "tokens",
            before_tokens: compaction.beforeTokens,
            after_tokens: compaction.afterTokens,
            summary_tokens: compaction.summaryTokens,
            summary: compaction.summary,
            removed_messages: compaction.removedMessages,
            tail_start_message_id: persistableTail(compaction.tailStartMessageId),
            request_bytes: requestBytes,
            max_request_bytes: this.maxRequestBytes,
            input_budget: inputBudget,
            buffer_tokens: bufferTokens,
          });
            if (sessionId) {
            const compactedAt = Date.now();
            try {
              this.database.saveCompaction(sessionId, {
                summary: compaction.summary ?? "",
                tail_start_message_id: persistableTail(compaction.tailStartMessageId),
                before_tokens: compaction.beforeTokens,
                after_tokens: compaction.afterTokens,
                created_at: compactedAt,
                removed_messages: compaction.removedMessages,
                auto: true,
              });
            } catch {
              // A deleted session must not break the turn.
            }
            refreshSkillState();
          }
          await this.hooks.runOnCompaction({
            sessionId,
            mode,
            metadata: {
              trigger: requestSizeOverLimit ? "request_size" : "auto",
              beforeTokens: compaction.beforeTokens,
              afterTokens: compaction.afterTokens,
            },
          });
        }
      }

      const advisorNote = this.advisor.consumeNote();
      if (advisorNote) {
        sink({ type: "advisor_note", note: advisorNote, severity: "info" });
        messages.push(makeMessage(`turn-${turn}-advisor`, "system", advisorNote));
      }

      if (pendingBudgetWarning) {
        appendSyntheticMessage(messages, `turn-${turn}-budget`, BUDGET_WARNING);
      }
      if (finalStep && turn > 0) {
        appendSyntheticMessage(messages, `turn-${turn}-final`, FINAL_STEP_REMINDER);
      }

      refreshSkillState();
      turnTools = skillPolicy.filter(tools);
      if (turnContext) turnContext.availableToolNames = new Set(turnTools.map((tool) => tool.name));
      sink({
        type: "context_estimate",
        tokens: estimatePromptTokens(),
        request_bytes: estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools }),
        input_budget: inputBudget,
        context_window: contextWindow,
        max_request_bytes: this.maxRequestBytes,
        buffer_tokens: bufferTokens,
      });

      const requestMessageCount = messages.length;
      const forceActionRequest = forceAction;
      forceAction = false;
      const chatRequest = ChatRequestSchema.parse({
        system,
        system_parts: systemParts,
        messages,
        tools: turnTools,
        tool_choice: finalStep
          ? "none"
          : turnTools.length > 0
            ? request.tool_choice.mode
            : "none",
        max_tokens: maxTokens,
        temperature: request.temperature,
        top_p: request.top_p,
        stop_sequences: request.stop_sequences,
        reasoning_effort: capabilities.reasoning
          ? clampReasoningEffort(
              forceActionRequest ? "none" : request.reasoning_effort,
              capabilities.reasoning_efforts,
            )
          : undefined,
      });

      const requestEstimate = estimatePromptTokens();
      metrics.toolAvailability(chatRequest.tools.map((tool) => tool.name));
      const accumulator = new TurnAccumulator();
      if (sessionId) {
        this.sideSnapshots.set(sessionId, {
          request: { ...chatRequest, messages: [...chatRequest.messages] }, provider, mode,
          providerId: providerRef?.provider, model: providerRef?.model,
          currentRoute: () => requestedRole ? this.router.getRole(requestedRole) : this.router.getModeModel(mode),
          reasoning: capabilities.reasoning, reasoningEfforts: capabilities.reasoning_efforts,
          messages: () => {
            const live = accumulator.toMessage(`${runId}-turn-${turn}`);
            const content = live.content.filter((block) => block.type === "text");
            return messages.some((message) => message.id === live.id) || content.length === 0
              ? [...messages] : [...messages, { ...live, content }];
          },
        });
        while (this.sideSnapshots.size > 8) this.sideSnapshots.delete(this.sideSnapshots.keys().next().value!);
      }
      let turnError: string | undefined;
      let turnErrorCode: string | undefined;
      let pendingParseErrorEvent: ErrorEvent | undefined;
      let contextOverflow = false;
      let errorSunk = false;
      let silentReasoningChars = 0;
      let reasoningStalled = false;
      let timeStalled = false;
      let lastUsage: UsageEvent | undefined;
      const progressController = new AbortController();
      const providerSignal = signal
        ? AbortSignal.any([signal, progressController.signal])
        : progressController.signal;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      const resetProgress = (): void => {
        if (progressTimer) clearTimeout(progressTimer);
        progressTimer = setTimeout(() => {
          timeStalled = true;
          progressController.abort();
        }, this.maxSilentReasoningSeconds * 1000);
      };
      const beforeModel = await this.hooks.runBeforeModelCall({
        sessionId,
        mode,
        model: providerRef?.model,
        turn,
      });
      if (beforeModel.allowed === false) {
        turnError = beforeModel.reason ?? "Blocked by BeforeModelCall hook.";
        sink({ type: "error", code: "hook_blocked", message: turnError, recoverable: false });
        errorSunk = true;
      } else {
        resetProgress();
        metrics.startProvider(providerRef?.provider, providerRef?.model, chatRequest.reasoning_effort);
        try {
        for await (const event of abortableStream(provider.streamChat(chatRequest, providerSignal), providerSignal)) {
          metrics.providerEvent(event);
          switch (event.type) {
            case "token":
              silentReasoningChars = 0;
              resetProgress();
              accumulator.addText(event.text);
              sink(event);
              break;
            case "thinking_token":
              silentReasoningChars += event.text.length;
              // Reasoning is progress. The time guard only catches a provider
              // that stops sending events entirely.
              resetProgress();
              accumulator.addThinking(event.text, event.signature);
              sink(event);
              if (
                this.maxSilentReasoningChars > 0 &&
                silentReasoningChars > this.maxSilentReasoningChars
              ) {
                reasoningStalled = true;
              }
              break;
            case "tool_call_delta":
              silentReasoningChars = 0;
              resetProgress();
              accumulator.addDelta(event);
              sink(event);
              break;
            case "tool_call_ready":
              silentReasoningChars = 0;
              resetProgress();
              accumulator.finishTool(event);
              sink(event);
              break;
            case "usage":
              lastUsage = event;
              accumulateUsage(totals, event);
              // Forward per-request usage so the status meter reflects the latest
              // request instead of the whole turn.
              sink({ ...event, turn_total: false });
              if (event.prompt_tokens > 0) {
                measuredContext = {
                  // The assistant reply is appended right after this request.
                  messageCount: requestMessageCount + 1,
                  usedTokens: event.prompt_tokens + event.completion_tokens,
                };
              }
              break;
            case "retry_scheduled":
              sink(event);
              break;
            case "error": {
              turnError = event.message;
              turnErrorCode = event.code;
              if (isContextOverflow(event.message, event.code)) contextOverflow = true;
              if (event.code === "tool_arguments_parse_error") {
                accumulator.addToolParseError(event);
                pendingParseErrorEvent = event;
                break;
              }
              // A recovered provider failure restarts the turn only when nothing was
              // streamed yet, so the transcript never contains a half answer.
              const canRetryTurn =
                event.recoverable === true &&
                !accumulator.hasOutput() &&
                !contextOverflow &&
                turnRetries < MAX_TURN_RETRIES;
              if (!isAutoHandledProviderError(event.message) && !canRetryTurn) {
                sink(event);
                errorSunk = true;
              }
              break;
            }
            case "done":
              finishReason = event.finish_reason;
              break;
            case "rule_violation":
              sink(event);
              break;
            default:
              break;
          }
          if (reasoningStalled || timeStalled) break;
        }
        } catch (error) {
          if (!providerSignal.aborted) throw error;
        } finally {
          metrics.finishProvider();
          if (progressTimer) clearTimeout(progressTimer);
        }
        await this.hooks.runAfterModelCall({
          sessionId,
          mode,
          model: providerRef?.model,
          turn,
          assistantText: accumulator.textOutput(),
          error: turnError,
        });
      }
      if (!lastUsage) totals.cost_incomplete = true;

      if (usageLogEnabled()) {
        // Await the tiny append so a headless run does not exit before the line
        // reaches disk. appendUsageLog catches its own errors.
        const metricsSnapshot = metrics.snapshot({
          usage: totals,
          stepLimit: stepLimit > 0 ? stepLimit : undefined,
          toolLimit: toolLimit > 0 ? toolLimit : undefined,
          timeLimitMs: wallLimitMs > 0 ? wallLimitMs : undefined,
        });
        await appendUsageLog({
          at: Date.now(),
          session_id: sessionId,
          mode,
          model: providerRef?.model,
          turn,
          prompt_estimate: requestEstimate,
          prompt_tokens: lastUsage?.prompt_tokens,
          completion_tokens: lastUsage?.completion_tokens,
          total_tokens: lastUsage?.total_tokens,
          context_window: contextWindow,
          input_budget: inputBudget,
          compacted: compactedThisTurn,
          pruned_tokens: prunedTokensThisTurn,
          provider_reported: Boolean(lastUsage),
          steps: metricsSnapshot.steps,
          step_limit: metricsSnapshot.step_limit,
          tool_calls: metricsSnapshot.tool_calls,
          tool_counts: metricsSnapshot.tool_counts,
          repeated_calls: metricsSnapshot.repeated_calls,
          duration_ms: metricsSnapshot.duration_ms,
          finish_reason: finishReason,
        });
      }

      // An interrupted turn stops here. Never promote buffered reasoning into an
      // answer, and never run recovery that would call the provider again.
      if (signal?.aborted) {
        if (signal.reason instanceof TurnTimeLimitError) return stopForTime();
        sink(usageEvent(totals, true));
        sink({ type: "done", finish_reason: "aborted" });
        return {
          message: makeMessage(`${runId}-turn-${turn}`, "assistant", ""),
          usage: totals,
          finish_reason: "aborted",
        };
      }

      if (turnErrorCode === "tool_arguments_parse_error" && !contextOverflow) {
        if (!finalStep && accumulator.canIsolateParseErrors()) {
          // Mixed batch: keep valid tool calls running and fail only malformed IDs per call.
          turnError = undefined;
          turnErrorCode = undefined;
          pendingParseErrorEvent = undefined;
        } else if (!errorSunk && toolArgumentRetries < maxToolArgumentRetries && !finalStep) {
          toolArgumentRetries++;
          const reminder = toolArgumentRecoveryMessage(`${runId}-tool-arguments-${toolArgumentRetries}`);
          messages.push(reminder);
          persistConversationMessage(reminder);
          sink({ type: "retry_scheduled", attempt: toolArgumentRetries, max_attempts: maxToolArgumentRetries, delay_ms: 0, reason: "Invalid tool arguments; requesting valid JSON. No tools from the rejected response were executed." });
          continue;
        } else if (pendingParseErrorEvent && !errorSunk) {
          sink(pendingParseErrorEvent);
          errorSunk = true;
        }
      }

      if (timeStalled || reasoningStalled) {
        const reasonText = timeStalled
          ? `The provider sent no output for ${this.maxSilentReasoningSeconds} seconds.`
          : `The model reasoned for about ${Math.max(1, Math.round(this.maxSilentReasoningChars / 4))} tokens without answering or calling a tool.`;
        // A long reasoning pass usually still knows the next action. Ask for
        // that action once, with thinking turned down, before giving up.
        const canRecover =
          reasoningRecoveries < 1 &&
          !accumulator.hasTextOutput() &&
          !accumulator.hasToolCalls() &&
          !turnError;
        if (canRecover) {
          reasoningRecoveries += 1;
          forceAction = true;
          messages.push(
            makeMessage(
              `${runId}-reason-${turn}-act`,
              "user",
              [
                "You reached the reasoning limit for this step.",
                "Stop reasoning and act now: call the next tool or write the final answer from the results you already have.",
                "Do not restate the plan and do not repeat research.",
              ].join(" "),
            ),
          );
          sink({
            type: "advisor_note",
            note: `${reasonText} Asking the model to act now.`,
            severity: "info",
          });
          finishReason = "stop";
          turnError = undefined;
          turnErrorCode = undefined;
          continue;
        }
        sink({
          type: "error",
          code: "reasoning_stall",
          message: [
            reasonText,
            "Turn stopped. Retry, lower the thinking effort, or raise reasoning.max_silent_chars.",
          ].join(" "),
          recoverable: true,
        });
        sink(usageEvent(totals, true));
        sink({ type: "done", finish_reason: "error" });
        return {
          message: makeMessage(`${runId}-turn-${turn}`, "assistant", ""),
          usage: totals,
          finish_reason: "error",
        };
      }

      if (turnError && !contextOverflow && !errorSunk && turnRetries < MAX_TURN_RETRIES) {
        turnRetries += 1;
        const delayMs = 500 * turnRetries;
        sink({
          type: "retry_scheduled",
          attempt: turnRetries,
          max_attempts: MAX_TURN_RETRIES,
          delay_ms: delayMs,
          reason: turnError.slice(0, 200),
        });
        try {
          await sleepAbortable(delayMs, signal);
        } catch {
          sink({ type: "done", finish_reason: "aborted" });
          return {
            message: makeMessage(`turn-${turn}`, "assistant", ""),
            usage: totals,
            finish_reason: "aborted",
          };
        }
        turnError = undefined;
        turnErrorCode = undefined;
        finishReason = "stop";
        continue;
      }

      if (turnError && isOutputBudgetError(turnError) && !outputBudgetRetried) {
        const next = reduceOutputTokensFromError(
          turnError,
          maxTokens,
          estimatePromptTokens(),
          contextWindow,
        );
        if (next !== undefined) {
          outputBudgetRetried = true;
          forcedOutputLimit = next;
          maxTokens = next;
          turnError = undefined;
          turnErrorCode = undefined;
          contextOverflow = false;
          continue;
        }
      }

      if (contextOverflow && overflowAttempts < OVERFLOW_SHRINK_STEPS.length) {
        overflowAttempts += 1;
        contextWindow = refreshContextWindow();
        const keepTokens = keepTokensForAttempt();
        sink({
          type: "compaction_start",
          reason: "retry",
          attempt: overflowAttempts,
          max_attempts: OVERFLOW_SHRINK_STEPS.length,
        });
        try {
          const forced = await compactMessages(messages, {
            onUsage: onCompactionUsage,
            provider,
            signal,
            contextWindow,
            keepTokens,
            buffer: this.compactionConfig.buffer,
            reserveTokens: this.compactionConfig.reserve_tokens,
            bufferTokens: this.compactionConfig.buffer_tokens,
            bufferRatio: this.compactionConfig.buffer_ratio,
            overheadTokens,
            contextTokens: measuredPromptTokens(),
            previousSummary: extractSummary(messages),
            precomputed: this.precomputedCompactions.get(precomputeKey),
            force: true,
          });
          if (forced.didCompact) {
            this.precomputedCompactions.delete(precomputeKey);
            precomputeEpoch += 1;
            messages = forced.messages;
            skillStateDirty = true;
            refreshSkillState();
            ensureDynamicMessages();
            measuredContext = undefined;
            maxTokens =
              forcedOutputLimit ??
              Math.max(1024, Math.min(requestedMaxTokens, outputCap, outputHeadroom()));
            sink({
              type: "compaction",
              reason: "retry",
              trigger: "overflow",
              before_tokens: forced.beforeTokens,
              after_tokens: forced.afterTokens,
              summary_tokens: forced.summaryTokens,
              summary: forced.summary,
              removed_messages: forced.removedMessages,
              tail_start_message_id: forced.tailStartMessageId,
              request_bytes: estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools }),
              max_request_bytes: this.maxRequestBytes,
              input_budget: inputBudget,
              buffer_tokens: bufferTokens,
              attempt: overflowAttempts,
              max_attempts: OVERFLOW_SHRINK_STEPS.length,
            });
            turnError = undefined;
            turnErrorCode = undefined;
            contextOverflow = false;
            continue;
          }
        } catch (error) {
          compactionFailure = error instanceof Error ? error.message : String(error);
          turnError = `request too large and compaction failed: ${compactionFailure}`;
          turnErrorCode = "compaction_failed";
          const tokens = measuredPromptTokens() ?? estimatePromptTokens();
          sink({
            type: "compaction",
            reason: "retry",
            trigger: "overflow",
            before_tokens: tokens,
            after_tokens: tokens,
            summary_tokens: 0,
            removed_messages: 0,
            request_bytes: estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools }),
            max_request_bytes: this.maxRequestBytes,
            input_budget: inputBudget,
            buffer_tokens: bufferTokens,
            attempt: overflowAttempts,
            max_attempts: OVERFLOW_SHRINK_STEPS.length,
            status: "error",
            error: compactionFailure,
          });
        }

        // If the summary did not remove anything, fall back to a transcript
        // reduction level. Levels 1-2 keep call/result pairing; levels 3-4
        // become text-only so a single oversized turn cannot keep the request
        // above the provider's body limit forever.
        const beforeBytes = estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools });
        const reduced = reduceTranscriptForOverflow(messages, overflowAttempts);
        const afterBytes = estimateRequestBytes({ system, messages: reduced, tools: turnTools });
        if (afterBytes < beforeBytes) {
          const beforeTokens = estimatePromptTokens();
          const removedMessages = messages.length - reduced.length;
          messages = reduced;
          ensureDynamicMessages();
          measuredContext = undefined;
          maxTokens =
            forcedOutputLimit ??
            Math.max(1024, Math.min(requestedMaxTokens, outputCap, outputHeadroom()));
          sink({
            type: "compaction",
            reason: "retry",
            trigger: "overflow",
            before_tokens: beforeTokens,
            after_tokens: estimatePromptTokens(),
            summary_tokens: 0,
            removed_messages: removedMessages,
            request_bytes: afterBytes,
            max_request_bytes: this.maxRequestBytes,
            input_budget: inputBudget,
            buffer_tokens: bufferTokens,
            attempt: overflowAttempts,
            max_attempts: OVERFLOW_SHRINK_STEPS.length,
            status: "done",
          });
          turnError = undefined;
          turnErrorCode = undefined;
          contextOverflow = false;
          continue;
        }
      }

      // A model that prints a tool call as JSON text never reaches the tool
      // channel. Recover it so the work still runs, then drop the JSON text.
      if (!turnError && finishReason === "stop" && accumulator.hasTextOutput()) {
        const recovered = parseTextToolCall(
          accumulator.textOutput(),
          turnTools.map((tool) => tool.name),
        );
        if (recovered) {
          accumulator.discardText();
          accumulator.finishTool({
            type: "tool_call_ready",
            id: recovered.id,
            name: recovered.name,
            arguments: recovered.arguments,
          });
          // The JSON was already streamed; clear it so the client shows the
          // tool rows and the real answer instead of the raw call text.
          sink({ type: "final_text", text: "" });
          finishReason = "tool_calls";
        }
      }

      if (turnError) accumulator.discardToolCalls();
      const assistantMessage = accumulator.toMessage(`${runId}-turn-${turn}`);
      let toolUses = assistantMessage.content.filter((block) => block.type === "tool_use");
      if (finalStep && toolUses.length > 0) {
        // The final step never runs tools. Keep any text the model produced and
        // add a clear fallback when it produced only tool calls.
        assistantMessage.content = assistantMessage.content.filter(
          (block) => block.type !== "tool_use",
        );
        if (
          !assistantMessage.content.some(
            (block) => block.type === "text" && block.text.trim().length > 0,
          )
        ) {
          assistantMessage.content.push({ type: "text", text: FINAL_STEP_FALLBACK });
          sink({ type: "final_text", text: FINAL_STEP_FALLBACK });
        }
        toolUses = [];
        finishReason = "stop";
      }
      messages.push(assistantMessage);
      persistConversationMessage(assistantMessage);

      if (toolUses.length === 0 || turnError) {
        if (!turnError && contract.enforceTodos && !finalStep) {
          const enforcement = this.todos.checkPendingTodos();
          if (enforcement.hasPending) {
            messages.push(makeMessage(`turn-${turn}-todo`, "user", enforcement.continuationPrompt));
            continue;
          }
        }
        if (!turnError && finishReason === "stop" && ultraworkNudges < contract.nudges && !finalStep) {
          ultraworkNudges += 1;
          messages.push(makeMessage(`turn-${turn}-continue`, "user", contract.finalReminder));
          continue;
        }
        if (!turnError && finishReason === "length" && outputLimitContinues < MAX_OUTPUT_LIMIT_CONTINUES && !finalStep) {
          outputLimitContinues += 1;
          if (!outputLimitCompacted) {
            outputLimitCompacted = true;
            const hasPriorTurn =
              messages.filter(
                (message) => message.role === "user" && !isSyntheticMessage(message),
              ).length > 1;
            const compacted = hasPriorTurn
              ? await compactMessages(messages, {
                  onUsage: onCompactionUsage,
                  provider,
                  signal,
                  contextWindow,
                  keepTokens: this.compactionConfig.keep_tokens,
                  buffer: this.compactionConfig.buffer,
                  reserveTokens: this.compactionConfig.reserve_tokens,
                  bufferTokens: this.compactionConfig.buffer_tokens,
                  bufferRatio: this.compactionConfig.buffer_ratio,
                  overheadTokens,
                  contextTokens: measuredPromptTokens(),
                  previousSummary: extractSummary(messages),
                  precomputed: this.precomputedCompactions.get(precomputeKey),
                  force: true,
                  onStart: () => sink({ type: "compaction_start", reason: "output_limit" }),
                })
              : undefined;
            if (compacted?.didCompact) {
              this.precomputedCompactions.delete(precomputeKey);
              precomputeEpoch += 1;
              messages = compacted.messages;
              skillStateDirty = true;
              refreshSkillState();
              ensureDynamicMessages();
              measuredContext = undefined;
              maxTokens =
                forcedOutputLimit ??
                Math.max(1024, Math.min(requestedMaxTokens, outputCap, outputHeadroom()));
              sink({
                type: "compaction",
                reason: "output_limit",
                trigger: "output_limit",
                before_tokens: compacted.beforeTokens,
                after_tokens: compacted.afterTokens,
                summary_tokens: compacted.summaryTokens,
                summary: compacted.summary,
                removed_messages: compacted.removedMessages,
                tail_start_message_id: persistableTail(compacted.tailStartMessageId),
                request_bytes: estimateRequestBytes({ system, messages, vision: capabilities.vision, tools: turnTools }),
                max_request_bytes: this.maxRequestBytes,
                input_budget: inputBudget,
                buffer_tokens: bufferTokens,
              });
              await this.hooks.runOnCompaction({
                sessionId,
                mode,
                metadata: {
                  trigger: "output_limit",
                  beforeTokens: compacted.beforeTokens,
                  afterTokens: compacted.afterTokens,
                },
              });
            }
          }
          messages.push(
            makeMessage(
              `turn-${turn}-output-limit`,
              "user",
              CONTINUE_AFTER_OUTPUT_LIMIT,
            ),
          );
          continue;
        }

        const textOf = (message: Message): string =>
          message.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("\n")
            .trim();
        let finalMessage = assistantMessage;
        if (!turnError) {
          const rawText = textOf(finalMessage);
          const shouldRetryDump = looksLikeInternalDump(rawText);
          const cleaned = shouldRetryDump
            ? await retryAfterInternalDump(rawText)
            : sanitizeAssistantText(rawText);
          // A thinking model sometimes returns the whole answer in its reasoning
          // stream. Accept that only for a short block that reads like an answer.
          const reasoningAnswer = accumulator.reasoningOutput().trim();
          const reasoningIsAnswer =
            cleaned.length === 0 &&
            reasoningAnswer.length > 0 &&
            reasoningAnswer.length <= MAX_REASONING_ANSWER_CHARS &&
            toolUses.length === 0 &&
            finishReason === "stop" &&
            !looksLikeInternalDump(reasoningAnswer);
          let finalText =
            cleaned.length > 0
              ? cleaned
              : reasoningIsAnswer
                ? sanitizeAssistantText(reasoningAnswer)
                : REASONING_ONLY_MESSAGE;
          if (cleaned.length === 0 && !reasoningIsAnswer) finishReason = "error";
          if (
            request.task === "study" &&
            !studyRetried &&
            (cleaned.length === 0 || finalText.trim().length < MIN_STUDY_ANSWER_CHARS)
          ) {
            studyRetried = true;
            const retried = await retryWithCorrection(rawText, [
              "The previous answer was empty or too short.",
              "Write the project report now using the project evidence and tool results already present.",
              "Start with what the project is. Include main modules, architecture, and how to run and test it.",
              "Do not write code or a plan. Reply in the user's language.",
            ]);
            if (retried.trim().length > 0) {
              finalText = retried;
              finishReason = "stop";
            }
          }
          if (finalText !== rawText) {
            finalMessage = makeMessage(assistantMessage.id, "assistant", finalText);
            sink({ type: "final_text", text: finalText });
          }
        }
        if (turnError && !errorSunk) {
          const overflowFailure = contextOverflow && overflowAttempts > 0;
          sink({
            type: "error",
            code: overflowFailure ? "context_overflow" : "provider_adjusted",
            message: overflowFailure
              ? compactionFailure
                ? [
                    `Request too large; compaction failed after ${overflowAttempts} shrink attempt(s): ${compactionFailure}`,
                    "Run /compact to summarize this session, or /new to start fresh.",
                  ].join(" ")
                : [
                    `Provider rejected the request as too large after ${overflowAttempts} shrink attempt(s).`,
                    "Run /compact to summarize this session, or /new to start fresh.",
                  ].join(" ")
              : isAutoHandledProviderError(turnError, turnErrorCode)
                ? "provider request failed after automatic adjustment"
                : turnError,
            recoverable: false,
          });
        }
        if (turnError) {
          await this.hooks.runOnError({
            sessionId,
            mode,
            model: providerRef?.model,
            error: turnError,
          });
        }
        await this.hooks.runAfterTurn({
          sessionId,
          mode,
          model: providerRef?.model,
          assistantText: textOf(finalMessage),
          error: turnError,
        });
        await this.hooks.runOnStop({ sessionId, mode, model: providerRef?.model });
        if (signal?.reason instanceof TurnTimeLimitError) return stopForTime();
        const finalReason: FinishReason = turnError
          ? "error"
          : finalStep && finishReason !== "error"
            ? "turn_limit"
            : finishReason;
        sink(usageEvent(totals, true));
        sink({ type: "done", finish_reason: finalReason });
        return { message: finalMessage, usage: totals, finish_reason: finalReason };
      }

      // Read-only batches announce every start first, so the transcript keeps
      // the order the model asked for even when tools finish out of order.
      const startTool = (block: ToolUseBlock): number => {
        const startedAt = Date.now();
        const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
        const filePath = extractFilePath(call.arguments);
        const display = toolDisplay(call.name, call.arguments);
        sink({
          type: "tool_start",
          id: call.id,
          name: call.name,
          label: display.label,
          detail: display.detail,
          command: typeof call.arguments.command === "string" ? call.arguments.command : undefined,
          arguments_summary: summarizeArguments(call.arguments),
          worker_ids: call.name === "task_wait"
            ? Array.isArray(call.arguments.ids)
              ? call.arguments.ids.filter((id): id is string => typeof id === "string").map((id) => {
                  const task = this.tasks.get(id);
                  return task && task.parentSessionId === sessionId ? task.workerId ?? id : id;
                })
              : this.subagents.listOwnedWorkers().filter((worker) => ["queued", "preparing", "running"].includes(worker.status)).map((worker) => worker.id)
            : undefined,
          file_path: filePath,
        });
        return startedAt;
      };

      let snapshotQueue = Promise.resolve();
      const captureSerializedSnapshot = async (label: string): Promise<void> => {
        const next = snapshotQueue.then(
          () => this.snapshots.captureSnapshot(label),
          () => this.snapshots.captureSnapshot(label),
        );
        snapshotQueue = next.then(() => undefined, () => undefined);
        await next;
      };

      const runTool = async (
        block: ToolUseBlock,
        toolStartedAt: number,
      ): Promise<{ message: Message; extraMessages?: Message[] }> => {
        const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
        const filePath = extractFilePath(call.arguments);
        const parseErr = accumulator.parseErrorFor(block.id);
        if (parseErr) {
          const message = toolResultMessage(
            call,
            `Invalid JSON arguments for tool "${call.name}": ${parseErr.message}. Retry this call with valid JSON.`,
            true,
            runId,
          );
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: parseErr.message,
          });
          return { message };
        }
        const readOffset =
          call.name === "read_file" && typeof call.arguments.offset === "number"
            ? call.arguments.offset
            : 1;
        const readLimit =
          call.name === "read_file" && typeof call.arguments.limit === "number"
            ? call.arguments.limit
            : 2000;
        const readPath =
          call.name === "read_file" && typeof call.arguments.filePath === "string"
            ? call.arguments.filePath
            : undefined;

        const signature = toolCallSignature(call.name, call.arguments, this.root);
        const readUnchanged = readPath
          ? await readFileCache.unchanged(readPath, readOffset, readLimit, this.root)
          : false;
        if (readPath && !readUnchanged) {
          // A changed file makes this a fresh read, not a repeat.
          toolCallTracker.resetSignature(signature);
        }
        const callState = toolCallTracker.record(signature, call.name, call.id);
        if (callState.repeated) {
          metrics.recordRepeatedCall();
          const readOnly = this.registry.get(call.name)?.readOnly === true;
          const message = toolResultMessage(
            call,
            readOnly
              ? `The same ${call.name} call was already made ${callState.count} times in this turn. This call was not run. Use the earlier result${callState.previousCallId ? ` from ${callState.previousCallId}` : ""}, or change the request.`
              : `The same mutating ${call.name} call was already made ${callState.count} times in this turn. This call was not run. Change the approach or ask the user before repeating it.`,
            true,
            runId,
          );
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: readOnly
              ? "repeated read-only call suppressed"
              : "repeated mutating call suppressed",
          });
          return { message };
        }

        if (readUnchanged) {
          const message = toolResultMessage(
            call,
            "File unchanged since the last read in this turn; use the previous content or request a different range.",
            false,
            runId,
          );
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "ok",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: "unchanged since the last read",
          });
          return { message };
        }

        if (call.name === "web_search" && webSearchLimit > 0 && webSearchCalls >= webSearchLimit) {
          const message = toolResultMessage(
            call,
            `Web search budget reached (${webSearchLimit} searches in this turn). This search was not run.`,
            true,
            runId,
          );
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: "web search budget reached",
          });
          return { message };
        }
        if (call.name === "web_search") webSearchCalls += 1;

        if (!skillPolicy.allows(call.name)) {
          const blocked = toolResultMessage(call, `blocked: the active skill does not allow the ${call.name} tool`, true, runId);
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: "blocked: the active skill does not allow this tool",
          });
          return { message: blocked };
        }

        const pre = await this.hooks.runPreToolUse({
          sessionId,
          mode,
          toolName: call.name,
          args: call.arguments,
          filePath,
        });
        if (pre.allowed === false) {
          const blocked = toolResultMessage(call, `blocked: ${pre.reason ?? "pre tool use hook"}`, true, runId);
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: filePath,
            output: `blocked: ${pre.reason ?? "pre tool use hook"}`,
          });
          return { message: blocked };
        }
        const effectiveCall: ToolCall = pre.args ? { ...call, arguments: pre.args } : call;
        const effectiveFilePath = extractFilePath(effectiveCall.arguments) ?? filePath;

        const extraMessages: Message[] = [];
        const mutates = this.registry.get(effectiveCall.name)?.readOnly === false;
        const captureChange = Boolean(effectiveFilePath && mutates && mode !== "plan" && effectiveCall.name !== "move_file");
        const beforeText = captureChange && effectiveFilePath ? (await readTextFile(effectiveFilePath)) ?? "" : undefined;
        const hashEditOwnsSnapshot =
          effectiveCall.name === "hash_edit" && this.hashEditLifecycle?.onBeforeModify !== undefined;
        if (effectiveFilePath && mutates && mode !== "plan" && !hashEditOwnsSnapshot) {
          const rulesText = await this.rules.getRulesForFile(effectiveFilePath);
          if (rulesText) extraMessages.push(makeMessage(`turn-${turn}-rules`, "system", rulesText));
          try {
            await captureSerializedSnapshot(`before ${effectiveCall.name} ${effectiveFilePath}`);
          } catch (error) {
            sink({
              type: "thinking_token",
              text: `[snapshot] failed: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }

        const agentRules = activeSpecialist?.permissions?.length
          ? permissionRulesFromConfig(activeSpecialist.permissions)
          : [];
        const result = await runWithTurnContext(
          { ...currentTurnContext(), mode, toolCallId: effectiveCall.id },
          () => this.registry.run(effectiveCall, mode, signal, agentRules),
        );
        if (effectiveCall.name === "read_file" && readPath && !result.is_error) {
          await readFileCache.remember(readPath, readOffset, readLimit, this.root);
        }
        let content = toolContentText(result.content);


        if (captureChange && effectiveFilePath && beforeText !== undefined && effectiveCall.name !== "move_file") {
          const afterText = (await readTextFile(effectiveFilePath)) ?? "";
          if (afterText !== beforeText) {
            const stats = countLineChanges(beforeText, afterText);
            sink({
              type: "file_change",
              path: effectiveFilePath,
              old_text: beforeText.slice(0, MAX_DIFF_CHARS),
              new_text: afterText.slice(0, MAX_DIFF_CHARS),
              additions: stats.additions,
              deletions: stats.deletions,
              tool_call_id: effectiveCall.id,
            });
          }
        }

        if (effectiveCall.name === "move_file" && !result.is_error && mode !== "plan") {
          for (const path of [effectiveCall.arguments.sourcePath, effectiveCall.arguments.destinationPath]) {
            if (typeof path !== "string") continue;
            sink({
              type: "file_change",
              path,
              old_text: "",
              new_text: "",
              additions: 0,
              deletions: 0,
              tool_call_id: effectiveCall.id,
            });
          }
        }

        const post = await this.hooks.runPostToolUse({
          sessionId,
          mode,
          toolName: effectiveCall.name,
          args: effectiveCall.arguments,
          filePath: effectiveFilePath,
          resultContent: content,
          isError: result.is_error,
        });
        if (typeof post.resultContent === "string") content = post.resultContent;
        const hookNotes = [...(pre.notes ?? []), ...(post.notes ?? [])];
        if (hookNotes.length) content = `${content}\n${hookNotes.join("\n")}`;

        if (effectiveFilePath) {
          const diagnostics = this.pendingDiagnostics.get(effectiveFilePath);
          if (diagnostics) {
            this.pendingDiagnostics.delete(effectiveFilePath);
            content = `${content}\n${diagnostics}`;
          }
        }

        sink({
          type: "tool_end",
          id: effectiveCall.id,
          name: effectiveCall.name,
          status: toolEventStatus(result),
          outcome: result.outcome ? { ...result.outcome, data: undefined } : undefined,
          metadata: result.metadata,
          duration_ms: Date.now() - toolStartedAt,
          file_path: effectiveFilePath,
          output: toolOutputPreview(effectiveCall.name, toolResultText({ ...result, content }), result.is_error, result.outcome),
          worker_ids: effectiveCall.name === "spawn_subagents"
            ? this.subagents.listWorkers().filter((worker) => worker.parentRunId === runId && worker.parentToolCallId === effectiveCall.id).map((worker) => worker.id)
            : undefined,
        });
        const toolResult = toolResultMessage(effectiveCall, { ...result, content }, result.is_error, runId);
        if (effectiveCall.name === "read_file" && typeof effectiveCall.arguments.filePath === "string") {
          await this.skills.refreshPath(effectiveCall.arguments.filePath, this.root);
        }
        if (call.name === "skill" || call.name === "read_file") {
          await recordSkillEvidence(toolResult, call, this.skills.listDocuments(), this.root, explicitlyInvoked);
          if (toolResult.metadata?.skillLoads) skillStateDirty = true;
        }
        contextCheckpoint.decorate(call.id, toolResult);
        if (filePath && mutates && contract.advisor) this.advisor.scheduleReview();
        return extraMessages.length > 0 ? { message: toolResult, extraMessages } : { message: toolResult };
      };

      const runSafeTool = async (
        block: ToolUseBlock,
        toolStartedAt: number,
      ): Promise<{ message: Message; extraMessages?: Message[] }> => {
        try {
          return await runTool(block, toolStartedAt);
        } catch (error) {
          if (signal?.aborted) throw error;
          const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
          const text = error instanceof Error ? error.message : String(error);
          sink({
            type: "tool_end",
            id: call.id,
            name: call.name,
            status: "error",
            duration_ms: Date.now() - toolStartedAt,
            file_path: extractFilePath(call.arguments),
            output: text,
          });
          return { message: toolResultMessage(call, `Tool execution error: ${text}`, true, runId) };
        }
      };

      const recordToolResult = (block: ToolUseBlock, message: Message): void => {
        for (const result of message.content) {
          if (result.type !== "tool_result") continue;
          progress.recordResult({
            name: block.name,
            readOnly: this.registry.get(block.name)?.readOnly === true,
            path: extractFilePath(block.input),
            root: this.root,
          }, result);
        }
      };

      const batches = this.toolBatches(
        toolUses,
        capabilities,
        providerRef?.provider,
        providerRef?.model,
        accumulator.parseErrorIds(),
        this.root,
      );

      for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
        const batch = batches[batchIndex];
        const remaining = toolLimit > 0 ? toolLimit - metrics.toolCallCount : Number.POSITIVE_INFINITY;
        if (remaining <= 0 || (Number.isFinite(remaining) && batch.calls.length > remaining)) {
          toolBudgetExhausted = true;
          sink({
            type: "turn_budget_warning",
            reason: "tool",
            used: metrics.toolCallCount,
            limit: toolLimit,
          });
          for (const block of batches.slice(batchIndex).flatMap((entry) => entry.calls)) {
            const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
            const message = toolResultMessage(
              call,
              `Tool budget reached (${toolLimit} calls in this turn). This tool was not run.`,
              true,
              runId,
            );
            messages.push(message);
            persistConversationMessage(message);
          }
          break;
        }
        if (batch.mode === "parallel") {
          const startedAt = batch.calls.map((block) => startTool(block));
          const outcomes: Array<{ message: Message; extraMessages?: Message[] }> = new Array(
            batch.calls.length,
          );
          await runWithConcurrency(batch.calls, this.config?.tools?.max_concurrent ?? 8, async (block, index) => {
            outcomes[index] = await runSafeTool(block, startedAt[index]!);
          });
          const pendingExtra: Message[] = [];
          for (const [index, outcome] of outcomes.entries()) {
            recordToolResult(batch.calls[index], outcome.message);
            messages.push(outcome.message);
            persistConversationMessage(outcome.message);
            if (outcome.extraMessages?.length) pendingExtra.push(...outcome.extraMessages);
            refreshSkillState();
          }
          for (const extra of pendingExtra) messages.push(extra);
          continue;
        }
        const outcome = await runSafeTool(batch.calls[0], startTool(batch.calls[0]));
        recordToolResult(batch.calls[0], outcome.message);
        messages.push(outcome.message);
        persistConversationMessage(outcome.message);
        if (outcome.extraMessages?.length) messages.push(...outcome.extraMessages);
        refreshSkillState();
      }

      const checkpointMessages = contextCheckpoint.finishTurn(messages);
      if (checkpointMessages !== messages) skillStateDirty = true;
      messages = checkpointMessages;
      refreshSkillState();
      if (signal?.reason instanceof TurnTimeLimitError) return stopForTime();
      if (!toolBudgetExhausted && toolLimit > 0 && metrics.toolCallCount >= toolLimit) {
        toolBudgetExhausted = true;
        sink({ type: "turn_budget_warning", reason: "tool", used: metrics.toolCallCount, limit: toolLimit });
      }
      if (!toolBudgetExhausted && (stepLimit === 0 || turn + 1 < stepLimit - 1)) {
        const checkpoint = progress.checkpoint({ toolCalls: metrics.toolCallCount, step: turn + 1, elapsedMs: metrics.elapsedMs() });
        if (checkpoint) {
          const reminder = progressCheckpointMessage(runId, checkpoint);
          messages.push(reminder);
          persistConversationMessage(reminder);
          sink(checkpoint);
        }
      }

      if (toolBudgetExhausted) {
        if (stepLimit === 0 || turn + 1 < stepLimit) {
          continue;
        }
        const notice = `Tool budget reached (${toolLimit} calls in this turn). Send another message to continue, or raise limits.max_tool_calls.`;
        sink({ type: "final_text", text: notice });
        sink(usageEvent(totals, true));
        sink({ type: "done", finish_reason: "turn_limit" });
        return {
          message: makeMessage(`${runId}-tool-budget`, "assistant", notice),
          usage: totals,
          finish_reason: "turn_limit",
        };
      }

      const switchedMode = this.consumeModeSwitch();
      if (switchedMode) applyModeSwitch(switchedMode, turn);

      if (request.task && toolUses.length > 0 && !taskNudged) {
        taskNudged = true;
        messages.push(
          makeMessage(
            `turn-${turn}-task`,
            "user",
            request.task === "study" ? STUDY_NUDGE : REVIEW_NUDGE,
          ),
        );
      }
    }

    const notice = `Stopped after reaching the ${stepLimit} step limit for ${mode.toUpperCase()} mode with work still in progress. Send another message to continue, or raise modes.${mode}.steps.`;
    sink({ type: "final_text", text: notice });
    sink(usageEvent(totals, true));
    sink({ type: "done", finish_reason: "turn_limit" });
    return {
      message: makeMessage("turn-exhausted", "assistant", notice),
      usage: totals,
      finish_reason: "turn_limit",
    };
  }

  private rememberedSkillLoads(sessionId: string | undefined): SkillLoad[] {
    if (!sessionId) return [];
    try { return this.database.listSessionSkillLoads(sessionId); }
    catch { return [...(this.ephemeralSkillLoads.get(sessionId) ?? [])]; }
  }

  private rememberPrompt(sessionId: string | undefined, snapshot: PromptSnapshot): void {
    if (!sessionId) return;
    this.lastPrompts.set(sessionId, snapshot);
    if (this.lastPrompts.size > 32) {
      const oldest = this.lastPrompts.keys().next().value;
      if (oldest) this.lastPrompts.delete(oldest);
    }
  }

  /**
   * The compact prompt is an explicit opt-in. Provider kind never changes the
   * instructions, so every model gets the same guidance in every mode.
   */
  private useCompactPrompt(): boolean {
    return this.promptStyle === "compact";
  }

  private readOnlyToolNames(): ReadonlySet<string> {
    return new Set(
      this.registry
        .list()
        .filter((tool) => tool.readOnly)
        .map((tool) => tool.name),
    );
  }

  private spawnTaskWorker(input: TaskSpawnInput): { workerId: string; done: Promise<TaskWorkerOutcome> } {
    let resolveDone!: (outcome: TaskWorkerOutcome) => void;
    const done = new Promise<TaskWorkerOutcome>((resolve) => {
      resolveDone = resolve;
    });

    const worker = this.subagents.spawnOne({
      task: input.task,
      agent: input.agent,
      mode: input.mode,
      roleModel: input.roleModel,
      provider: input.provider,
      model: input.model,
      writeIsolation: input.writeIsolation,
      skills: input.skills,
      parentSessionId: input.parentSessionId,
      signal: input.signal,
      onComplete: (finished) => {
        void this.captureWorkerOutcome(finished).then(resolveDone);
      },
    });

    return { workerId: worker.id, done };
  }

  private async captureWorkerOutcome(worker: SubagentWorkerState): Promise<TaskWorkerOutcome> {
    const output = worker.result?.output;
    const error = worker.result?.error?.message ?? worker.error?.message;
    let diff: string | undefined;
    let filesChanged: string[] = [];

    if (worker.worktreePath) {
      try {
        const status = await runGit(worker.worktreePath, ["status", "--porcelain"], { allowFailure: true });
        filesChanged = status.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 3)
          .map((line) => line.slice(3).trim());

        const staged = await runGit(worker.worktreePath, ["diff", "--cached", "--", "."], { allowFailure: true });
        const unstaged = await runGit(worker.worktreePath, ["diff", "--", "."], { allowFailure: true });
        const combined = `${staged.stdout}${unstaged.stdout}`.trim();
        if (combined.length > 0) diff = combined.slice(0, 20_000);
      } catch {
        // Worker diff capture is best effort and never fails the task.
      }
    }

    return { output, error, diff, filesChanged, requiresMerge: Boolean(worker.worktreePath) };
  }

  private async executeSubagent(input: SubagentTaskInput): Promise<SubagentTaskResult> {
    const attemptState = { toolsRan: false };
    try {
      return await this.executeSubagentAttempt(input, false, attemptState);
    } catch (error) {
      if (input.signal.aborted) throw error;
      if ((this.config?.orchestration?.worker_fallback ?? "main") !== "main") throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (classifyProviderFailure(message) !== "retryable") throw error;
      const mode = input.mode ?? "build";
      // A write worker that already ran a tool may have changed the workspace.
      // Restarting it on another model could duplicate those changes.
      if (attemptState.toolsRan && mode !== "plan") throw error;
      const fallback = this.router.getModeModel(mode);
      if (!fallback) throw error;
      if (input.provider && input.model &&
        fallback.provider === input.provider && fallback.model === input.model) {
        throw error;
      }
      const route: SubagentRouteInfo = {
        provider: fallback.provider,
        model: fallback.model,
        fallback: true,
      };
      input.onProgress?.(`Provider retry on ${fallback.provider}/${fallback.model}`);
      input.onTranscript(`[fallback] ${message}`);
      try {
        return await this.executeSubagentAttempt(
          {
            ...input,
            provider: fallback.provider,
            model: fallback.model,
            roleModel: "main",
          },
          true,
        );
      } catch (fallbackError) {
        if (fallbackError && typeof fallbackError === "object") {
          (fallbackError as { route?: SubagentRouteInfo }).route = route;
        }
        throw fallbackError;
      }
    }
  }

  private async executeSubagentAttempt(
    input: SubagentTaskInput,
    fallbackAttempt: boolean,
    attemptState?: { toolsRan: boolean },
  ): Promise<SubagentTaskResult> {
    if (input.signal.aborted) throw new Error("worker aborted");
    let specialist: SpecialistAgentProfile | undefined;
    if (input.agent) {
      specialist = await this.specialistAgents.getAgent(input.agent);
    }
    if (!specialist) {
      const mention = await this.specialistAgents.parseMention(input.task);
      if (mention?.profile) {
        specialist = mention.profile;
      }
    }

    const skillAccess = resolveSubagentSkillAccess(specialist, input.skills);
    const turnContext = currentTurnContext();
    if (turnContext) {
      turnContext.workspaceRoot ??= this.root;
      turnContext.skillPolicy = skillAccess.policy;
      turnContext.allowedSkills = skillAccess.allowed;
      turnContext.userText = input.task;
      turnContext.forcedSkills = [];
      turnContext.invokedSkills = new Set();
    }
    if (skillAccess.dropped.length > 0) {
      input.onTranscript(`[skills] not allowed: ${skillAccess.dropped.join(", ")}`);
    }

    const requestedRole = input.roleModel ?? specialist?.roleModel;
    const role: "main" | "fast" | "advisor" | undefined =
      requestedRole === "advisor" || requestedRole === "fast" || requestedRole === "main"
        ? requestedRole
        : undefined;
    const mode = input.mode ?? "build";
    const directRoleRef = role ? this.router.getRole(role) : undefined;
    const resolvedRef =
      input.provider && input.model
        ? { provider: input.provider, model: input.model }
        : directRoleRef ?? this.router.getModeModel(mode);
    const providerName = resolvedRef?.provider;
    const resolvedModel = resolvedRef?.model;
    const usedFallback =
      fallbackAttempt ||
      Boolean(input.routeFallbackReason) ||
      Boolean(role && !input.provider && !input.model && !directRoleRef && resolvedRef);
    const route: SubagentRouteInfo | undefined =
      providerName && resolvedModel
        ? { provider: providerName, model: resolvedModel, fallback: usedFallback }
        : undefined;
    const fallbackNote =
      input.routeFallbackReason ??
      (role && !input.provider && !input.model && !directRoleRef && resolvedRef
        ? `role "${role}" unconfigured; using active model ${resolvedRef.provider}/${resolvedRef.model}`
        : undefined);
    if (fallbackNote) input.onTranscript(`[route] ${fallbackNote}`);
    const provider =
      providerName && resolvedModel
        ? this.router.provider(providerName, resolvedModel)
        : role
          ? this.router.get(role)
          : this.router.getMode(mode);
    const capabilities =
      providerName && resolvedModel
        ? this.router.capabilitiesFor(providerName, resolvedModel)
        : role
          ? this.router.capabilitiesForRole(role)
          : this.router.capabilitiesForMode(mode);
    const workerRoot = input.worktreePath ?? this.root;
    const scope = input.worktreePath
      ? `Work only inside this directory: ${input.worktreePath}\n\n`
      : "";
    let messages: Message[] = input.initialMessages?.length
      ? [
          ...input.initialMessages,
          makeMessage(`subagent-continue-${Date.now().toString(36)}`, "user", `${scope}${input.task}`),
        ]
      : [makeMessage("subagent-task", "user", `${scope}${input.task}`)];
    const totals = zeroUsage();
    const billWorkerUsage = (usage: Usage): void => {
      accumulateUsage(totals, usage);
      input.onUsage(usage);
    };
    if (turnContext) turnContext.onToolUsage = billWorkerUsage;
    if (turnContext) turnContext.onToolUsageMissing = () => { totals.cost_incomplete = true; };
    const activeTools = new Map<string, string>();
    const reportActiveTools = (detail?: string): void => {
      const current = detail ?? activeTools.values().next().value ?? "Processing tool results";
      input.onProgress?.(activeTools.size > 1 ? `Running ${activeTools.size} tools · ${current}` : current);
    };
    if (turnContext) turnContext.onToolProgress = ({ id, progress }) => {
      const label = activeTools.get(id);
      if (label) reportActiveTools(
        `${label} · ${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}${progress.message ? ` · ${progress.message}` : ""}`,
      );
    };
    const workerTokenLimit = this.config?.limits?.worker_tokens ?? 0;
    const workerStepLimit = this.config?.limits?.worker_steps ?? DEFAULT_WORKER_STEPS;
    const stepWarningAt = Math.floor(workerStepLimit * 0.8);
    let workerBudgetWarned = false;

    const effectiveMode = specialist?.readOnly ? "plan" : input.mode ?? "build";
    const modeReasoning = this.config?.modes?.[effectiveMode]?.reasoning;
    const requestedReasoning =
      effectiveMode === "plan" && role === "fast"
        ? "low"
        : (specialist?.thinkingBudget !== undefined && specialist.thinkingBudget >= 12_000) || role === "advisor"
          ? "high"
          : modeReasoning ?? "medium";
    const reasoningEffort = capabilities.reasoning
      ? clampReasoningEffort(requestedReasoning, capabilities.reasoning_efforts)
      : undefined;
    const refreshWorkerCatalog = () => {
      const snapshot = this.registry.snapshot(); if (turnContext) turnContext.toolCatalog = snapshot;
      let current = this.filterToolsForCapabilities(filterToolsForMode(this.registry.listDefinitions(snapshot.values()), effectiveMode), capabilities).filter((tool) => !SUBAGENT_BLOCKED_TOOLS.has(tool.name));
      if (!capabilities.tool_calling) current = [];
      return specialist ? this.specialistAgents.filterTools(specialist, current, this.readOnlyToolNames()) : current;
    };
    let tools = refreshWorkerCatalog();
    const specialistRules = specialist?.permissions?.length
      ? permissionRulesFromConfig(specialist.permissions)
      : [];
    let workerSkillPolicy = new SkillToolPolicy(SKILL_ALWAYS_ALLOWED_TOOLS);
    const workerPreloads = new Map<string, string>();
    const refreshWorkerTools = () => {
      const available = workerSkillPolicy.filter(tools);
      if (turnContext) {
        turnContext.allowedToolNames = new Set(available.map((tool) => tool.name));
        turnContext.availableToolNames = turnContext.allowedToolNames;
      }
      return available;
    };
    if (turnContext) {
      turnContext.mode = effectiveMode;
      turnContext.toolPermissionRules = specialistRules;
    }
    refreshWorkerTools();
    if (skillAccess.preload.length > 0) {
      const preloaded: Message[] = [];
      for (const name of skillAccess.preload) {
        try {
          const content = await this.skills.loadContent(name, true);
          preloaded.push({ ...makeMessage(`subagent-skill-${normalizeSkillName(name)}`, "user", content), metadata: { synthetic: true } });
          const document = this.skills.get(name);
          if (document && completeSkillOutput(document, content)) {
            workerPreloads.set(document.path, document.version!);
            if (document.allowedTools !== undefined) workerSkillPolicy.activate(document.allowedTools);
            if (turnContext) turnContext.invokedSkills = new Set([...workerPreloads].map(([path, version]) => skillSourceKey({ path, version })));
            refreshWorkerTools();
          }
        } catch (error) {
          input.onTranscript(`[skills] preload failed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (preloaded.length > 0) {
        const existing = new Set(messages.map((message) => message.id));
        const freshPreloads = preloaded.filter((message) => !existing.has(message.id));
        insertBeforeLastUser(messages, freshPreloads);
      }
    }
    input.onMessagesSnapshot?.([...messages]);
    const workerInvoked = (document: SkillDocument): boolean =>
      workerPreloads.get(document.path) === document.version ||
      parseSkillMentions(input.task, this.skills).some((entry) => entry.path === document.path);
    const refreshWorkerSkills = (): void => {
      const documents = this.skills.listDocuments();
      const loads = visibleSkillLoads(messages, documents);
      workerSkillPolicy = new SkillToolPolicy(SKILL_ALWAYS_ALLOWED_TOOLS);
      for (const document of documents) {
        if (!skillEnabled(document) || skillAccess.policy === "none" ||
          (skillAccess.policy === "listed" && !skillAccess.allowed.includes(skillId(document)))) continue;
        if (workerPreloads.get(document.path) !== document.version && !loads.some((load) => load.path === document.path && (!(document.autoinvoke === false || document.hidden) || load.invoked))) continue;
        if (document.allowedTools !== undefined) workerSkillPolicy.activate(document.allowedTools);
      }
      refreshWorkerTools();
    };
    const outputCap = Math.min(capabilities.max_output ?? 32_000, 256_000);
    const requestedMaxTokens = specialist?.thinkingBudget
      ? Math.max(outputCap, specialist.thinkingBudget)
      : outputCap;
    const subagentMaxTokens = Math.max(1024, Math.min(requestedMaxTokens, outputCap));
    const compactPrompt = this.useCompactPrompt();
    const subagentSystemParts = buildSystemParts({
      mode: effectiveMode,
      providerKind: providerName ? this.router.providerKind(providerName) : undefined,
      model: resolvedModel,
      modelName: resolvedModel,
      repoRoot: input.worktreePath ?? this.root,
      branch: this.branch,
      shell: this.shellLabel,
      agentInstructions: this.globalRules,
      specialistPrompt: specialist?.systemPrompt,
      worker: true,
      projectSummary: this.projectContext?.summary,
      skillsIndex: this.skills.buildIndexPrompt({
        compact: compactPrompt,
        policy: skillAccess.policy,
        allowed: skillAccess.allowed,
      }),
      compact: compactPrompt,
      includeClosing: false,
      tools: refreshWorkerTools().map((tool) => tool.name),
    });
    const subagentSystem = subagentSystemParts.map((part) => part.text).join("\n\n");
    const structuredResponseFormat =
      input.outputJsonSchema && capabilities.structured_output
        ? {
            type: "json_schema",
            json_schema: {
              name: "structured_output",
              strict: false,
              schema: input.outputJsonSchema,
            },
          }
        : undefined;
    const readFileCache = new ReadFileCache();
    const toolCallTracker = new ToolCallTracker(this.config?.limits?.max_repeated_calls ?? 0);
    const maxWorkerToolArgRetries = this.config?.limits?.tool_argument_retries ?? 1;
    let stepRetries = 0;
    let stallRetries = 0;
    let overflowRecoveries = 0;
    let toolArgumentRetries = 0;
    let lengthContinuations = 0;
    let workerStepBudgetWarned = false;

    try {
      for (let turn = 0; workerStepLimit === 0 || turn < workerStepLimit; turn += 1) {
        if (input.signal.aborted) throw new Error("worker aborted");
        tools = refreshWorkerCatalog();
        const turnTools = refreshWorkerTools();
        const contextWindow = effectiveContextWindow(capabilities) ?? this.contextTokenBudget;
        const buffer = resolveCompactionBuffer(contextWindow, this.compactionConfig);
        const overheadTokens = estimateTextTokens(subagentSystem) + estimateToolsTokens(turnTools);
        const inputBudget = Math.max(1024, contextWindow - Math.max(subagentMaxTokens, buffer));

        if (messages.length > 2 && this.compactionConfig.prune) {
          const pruned = pruneToolOutput(messages, {
            protectTokens: this.compactionConfig.prune_protect_tokens,
            minTokens: this.compactionConfig.prune_min_tokens,
          });
          if (pruned.prunedResults > 0) {
            messages = pruned.messages;
            readFileCache.reset();
            refreshWorkerSkills();
          }
        }
        if (messages.length > 2 && this.compactionConfig.auto) {
          const compacted = await compactMessages(messages, {
            onUsage: billWorkerUsage,
            provider,
            signal: input.signal,
            contextWindow,
            keepTokens: this.compactionConfig.keep_tokens,
            buffer: this.compactionConfig.buffer,
            reserveTokens: this.compactionConfig.reserve_tokens,
            bufferTokens: this.compactionConfig.buffer_tokens,
            bufferRatio: this.compactionConfig.buffer_ratio,
            overheadTokens,
            inputBudget,
            previousSummary: extractSummary(messages),
          });
          if (compacted.didCompact) {
            messages = compacted.messages;
            readFileCache.reset();
            refreshWorkerSkills();
            input.onTranscript("[context] compacted worker history.");
          }
        }

        if (workerStepLimit > 0 && !workerStepBudgetWarned && turn === stepWarningAt) {
          workerStepBudgetWarned = true;
          const remaining = workerStepLimit - turn;
          appendSyntheticMessage(messages, "subagent-step-budget", workerStepBudgetNotice(remaining));
          input.onTranscript(`[budget] ${remaining} worker model steps remaining.`);
        }
        for (const instruction of input.drainSteerings()) {
          messages.push(makeMessage(`subagent-steer-${turn}`, "user", `Steering instruction: ${instruction}`));
          input.onTranscript(`steering: ${instruction}`);
        }

        const accumulator = new TurnAccumulator();
        const activeTurnTools = refreshWorkerTools();
        const chatRequest = ChatRequestSchema.parse({
          system: subagentSystem,
          system_parts: subagentSystemParts,
          messages,
          tools: activeTurnTools,
          tool_choice: activeTurnTools.length > 0 ? "auto" : "none",
          max_tokens: subagentMaxTokens,
          temperature: structuredResponseFormat ? 0 : undefined,
          response_format: structuredResponseFormat,
          reasoning_effort: reasoningEffort,
        });

        let turnError: string | undefined;
        let turnErrorCode: string | undefined;
        let turnErrorRecoverable = false;
        let contextOverflow = false;
        let finishReason: FinishReason = "stop";
        let timeStalled = false;
        const progressController = new AbortController();
        const workerStreamSignal = AbortSignal.any([input.signal, progressController.signal]);
        let progressTimer: ReturnType<typeof setTimeout> | undefined;
        const resetProgress = (): void => {
          if (progressTimer) clearTimeout(progressTimer);
          progressTimer = setTimeout(() => {
            timeStalled = true;
            progressController.abort();
          }, this.maxSilentReasoningSeconds * 1000);
        };
        resetProgress();
        input.onProgress?.("Waiting for provider");
        try {
          for await (const event of abortableStream(provider.streamChat(chatRequest, workerStreamSignal), workerStreamSignal)) {
            if (event.type === "token") {
              resetProgress();
              input.onProgress?.("Answering");
              accumulator.addText(event.text);
              input.onTranscript(event.text);
            } else if (event.type === "thinking_token") {
              resetProgress();
              input.onProgress?.("Reasoning");
              accumulator.addThinking(event.text, event.signature);
            } else if (event.type === "tool_call_delta") {
              resetProgress();
              input.onProgress?.("Preparing tool call");
              accumulator.addDelta(event);
            } else if (event.type === "tool_call_ready") {
              resetProgress();
              input.onProgress?.("Tool call ready");
              accumulator.finishTool(event);
            } else if (event.type === "usage") {
              resetProgress();
              billWorkerUsage(event);
            } else if (event.type === "error") {
              resetProgress();
              turnError = event.message;
              turnErrorCode = event.code;
              turnErrorRecoverable = event.recoverable === true;
              if (isContextOverflow(event.message, event.code)) contextOverflow = true;
              if (event.code === "tool_arguments_parse_error") {
                accumulator.addToolParseError(event);
              }
            } else if (event.type === "retry_scheduled") {
              resetProgress();
              input.onProgress?.(`Provider retry ${event.attempt}/${event.max_attempts}`);
            } else if (event.type === "done") {
              finishReason = event.finish_reason;
            }
          }
        } catch (error) {
          if (!workerStreamSignal.aborted) throw error;
        } finally {
          if (progressTimer) clearTimeout(progressTimer);
        }

        if (input.signal.aborted) throw new Error("worker aborted");
        const usedTokens = totals.prompt_tokens + totals.completion_tokens;
        if (workerTokenLimit > 0 && usedTokens >= workerTokenLimit) {
          throw new SubagentTokenBudgetError(workerTokenLimit);
        }
        if (
          workerTokenLimit > 0 &&
          !workerBudgetWarned &&
          usedTokens >= Math.floor(workerTokenLimit * 0.8)
        ) {
          workerBudgetWarned = true;
          input.onTranscript(
            `[budget] ${usedTokens}/${workerTokenLimit} tokens used; finish the task soon.`,
          );
          input.onProgress?.(`Token budget ${usedTokens}/${workerTokenLimit}`);
        }

        if (timeStalled) {
          if (stallRetries < 1 && !accumulator.hasOutput()) {
            stallRetries += 1;
            input.onTranscript("[retry] provider stream stalled; retrying step.");
            input.onProgress?.("Retrying stalled step");
            turn -= 1;
            continue;
          }
          throw new Error(`Worker provider stream stalled after ${this.maxSilentReasoningSeconds}s without output.`);
        }

        if (contextOverflow && overflowRecoveries < 2) {
          overflowRecoveries += 1;
          const pruned = pruneToolOutput(messages, {
            protectTokens: Math.min(this.compactionConfig.prune_protect_tokens, 10_000),
            minTokens: 1_000,
          });
          if (pruned.prunedResults > 0) messages = pruned.messages;
          let recovered = false;
          try {
            const share = OVERFLOW_SHRINK_STEPS[Math.min(overflowRecoveries, OVERFLOW_SHRINK_STEPS.length - 1)] ?? 0.5;
            const forced = await compactMessages(messages, {
              onUsage: billWorkerUsage,
              provider,
              signal: input.signal,
              contextWindow,
              keepTokens: Math.max(2_000, Math.floor(this.compactionConfig.keep_tokens * share)),
              buffer: this.compactionConfig.buffer,
              reserveTokens: this.compactionConfig.reserve_tokens,
              bufferTokens: this.compactionConfig.buffer_tokens,
              bufferRatio: this.compactionConfig.buffer_ratio,
              overheadTokens,
              previousSummary: extractSummary(messages),
              force: true,
            });
            if (forced.didCompact) {
              messages = forced.messages;
              recovered = true;
            }
          } catch {
            // Fall back to transcript reduction when summary compaction fails.
          }
          if (!recovered) {
            const reduced = reduceTranscriptForOverflow(messages, overflowRecoveries);
            const beforeBytes = estimateRequestBytes({ system: subagentSystem, messages, tools: activeTurnTools });
            const afterBytes = estimateRequestBytes({ system: subagentSystem, messages: reduced, tools: activeTurnTools });
            if (reduced.length < messages.length || afterBytes < beforeBytes) {
              messages = reduced;
              recovered = true;
            }
          }
          if (recovered) {
            readFileCache.reset();
            refreshWorkerSkills();
            input.onTranscript(`[context] compacted worker history after overflow (attempt ${overflowRecoveries}).`);
            turn -= 1;
            continue;
          }
        }

        if (turnErrorCode === "tool_arguments_parse_error" && !contextOverflow) {
          if (accumulator.canIsolateParseErrors()) {
            turnError = undefined;
            turnErrorCode = undefined;
          } else if (toolArgumentRetries < maxWorkerToolArgRetries) {
            toolArgumentRetries += 1;
            messages.push(toolArgumentRecoveryMessage(`subagent-tool-arguments-${turn}-${toolArgumentRetries}`));
            input.onTranscript("[retry] invalid tool arguments; requesting valid JSON.");
            turn -= 1;
            continue;
          }
        }

        if (turnError && turnErrorRecoverable && !accumulator.hasOutput() && !contextOverflow && stepRetries < 1) {
          stepRetries += 1;
          input.onTranscript(`[retry] ${turnError}`);
          input.onProgress?.("Retrying provider step");
          turn -= 1;
          continue;
        }

        if (turnError) {
          throw new Error(turnError);
        }

        if (finishReason === "stop" && !accumulator.hasToolCalls() && accumulator.hasTextOutput() && activeTurnTools.length > 0) {
          const recovered = parseTextToolCall(
            accumulator.textOutput(),
            activeTurnTools.map((tool) => tool.name),
          );
          if (recovered) {
            accumulator.discardText();
            accumulator.finishTool({
              type: "tool_call_ready",
              id: recovered.id,
              name: recovered.name,
              arguments: recovered.arguments,
            });
            finishReason = "tool_calls";
          }
        }

        const assistantMessage = accumulator.toMessage(`subagent-turn-${turn}`);
        messages.push(assistantMessage);
        const toolUses = assistantMessage.content.filter((block) => block.type === "tool_use");
        if (toolUses.length === 0) {
          if (finishReason === "length" && lengthContinuations < MAX_OUTPUT_LIMIT_CONTINUES) {
            lengthContinuations += 1;
            messages.push({
              ...makeMessage(`subagent-output-limit-${turn}-${lengthContinuations}`, "user", CONTINUE_AFTER_OUTPUT_LIMIT),
              metadata: { synthetic: true },
            });
            continue;
          }
          return this.finishSubagent(input, accumulator.textOutput(), totals, route, messages);
        }

        const runWorkerTool = async (block: ToolUseBlock, label: string): Promise<Message> => {
          if (input.signal.aborted) throw new Error("worker aborted");
          const call: ToolCall = { id: block.id, name: block.name, arguments: block.input };
          const display = toolDisplay(call.name, call.arguments);
          const startedAt = Date.now();
          input.onTranscript(display.detail ? `[tool] ${call.name} ${display.detail}` : `[tool] ${call.name}`);
          try {
            const parseErr = accumulator.parseErrorFor(call.id);
            if (parseErr) {
              input.onTranscript(`[tool] ${call.name} error (${Date.now() - startedAt}ms)`);
              return toolResultMessage(
                call,
                `Invalid JSON arguments for tool "${call.name}": ${parseErr.message}. Retry this call with valid JSON.`,
                true,
              );
            }

            const readPath =
              call.name === "read_file" && typeof call.arguments.filePath === "string"
                ? call.arguments.filePath
                : undefined;
            const readOffset =
              call.name === "read_file" && typeof call.arguments.offset === "number"
                ? call.arguments.offset
                : 1;
            const readLimit =
              call.name === "read_file" && typeof call.arguments.limit === "number"
                ? call.arguments.limit
                : 2000;

            const signature = toolCallSignature(call.name, call.arguments, workerRoot);
            const readUnchanged = readPath
              ? await readFileCache.unchanged(readPath, readOffset, readLimit, workerRoot)
              : false;
            if (readPath && !readUnchanged) {
              toolCallTracker.resetSignature(signature);
            }
            const callState = toolCallTracker.record(signature, call.name, call.id);
            if (callState.repeated) {
              const readOnly = this.registry.get(call.name)?.readOnly === true;
              input.onTranscript(`[tool] ${call.name} error (${Date.now() - startedAt}ms)`);
              return toolResultMessage(
                call,
                readOnly
                  ? `The same ${call.name} call was already made ${callState.count} times in this worker. Use the earlier result${callState.previousCallId ? ` from ${callState.previousCallId}` : ""}, or change the request.`
                  : `The same mutating ${call.name} call was already made ${callState.count} times in this worker. Change the approach before repeating it.`,
                true,
              );
            }
            if (readUnchanged) {
              input.onTranscript(`[tool] ${call.name} ok (${Date.now() - startedAt}ms) (cached)`);
              return toolResultMessage(
                call,
                "File unchanged since the last read in this worker; use the previous content or request a different range.",
                false,
              );
            }

            if (attemptState) attemptState.toolsRan = true;
            const mutates = this.registry.get(call.name)?.readOnly === false;
            const result = await runWithTurnContext(
              { ...currentTurnContext(), mode: effectiveMode, toolCallId: call.id },
              () => this.registry.run(call, effectiveMode, input.signal, specialistRules),
            );
            const durationMs = Date.now() - startedAt;
            input.onTranscript(`[tool] ${call.name} ${result.is_error ? "error" : "ok"} (${durationMs}ms)`);
            const outcome = toolResultMessage(call, result, result.is_error);
            if (readPath && !result.is_error) {
              await readFileCache.remember(readPath, readOffset, readLimit, workerRoot);
              await this.skills.refreshPath(readPath, workerRoot);
            }
            if (mutates) readFileCache.reset();
            await recordSkillEvidence(outcome, call, this.skills.listDocuments(), workerRoot, workerInvoked);
            if (input.signal.aborted) throw new Error("worker aborted");
            return outcome;
          } catch (error) {
            if (input.signal.aborted) throw error;
            const text = error instanceof Error ? error.message : String(error);
            input.onTranscript(`[tool] ${call.name} error (${Date.now() - startedAt}ms): ${text}`);
            return toolResultMessage(call, `Tool execution error: ${text}`, true);
          } finally {
            activeTools.delete(call.id);
            reportActiveTools();
          }
        };

        for (const batch of this.toolBatches(
          toolUses,
          capabilities,
          providerName,
          resolvedModel,
          accumulator.parseErrorIds(),
          workerRoot,
        )) {
          const labels = batch.calls.map((block) => {
            const display = toolDisplay(block.name, block.input);
            const label = display.detail ? `${display.label} · ${display.detail}` : display.label;
            activeTools.set(block.id, label);
            return label;
          });
          reportActiveTools();
          const outcomes: Message[] = new Array(batch.calls.length);
          await runWithConcurrency(
            batch.calls,
            batch.mode === "parallel" ? this.config?.tools?.max_concurrent ?? 8 : 1,
            async (block, index) => {
              outcomes[index] = await runWorkerTool(block, labels[index]!);
            },
          );
          messages.push(...outcomes);
          refreshWorkerSkills();
          input.onMessagesSnapshot?.([...messages]);
        }
      }
      throw new SubagentTurnLimitError(workerStepLimit);
    } finally {
      input.onMessagesSnapshot?.([...messages]);
    }
  }

  /**
   * Adds the worktree diff to a finished subagent so the caller can review or
   * merge it. Without this, isolated work was invisible to the orchestrator.
   */
  private async finishSubagent(
    input: SubagentTaskInput,
    output: string,
    usage: Usage,
    route?: SubagentRouteInfo,
    messages?: Message[],
  ): Promise<SubagentTaskResult> {
    if (!input.worktreePath) return { output, usage, route, messages };
    const branch = await runGit(input.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"], {
      allowFailure: true,
    });
    const status = await runGit(input.worktreePath, ["status", "--porcelain"], {
      allowFailure: true,
    });
    const untracked = await runGit(
      input.worktreePath,
      ["ls-files", "--others", "--exclude-standard"],
      { allowFailure: true },
    );
    const untrackedFiles = untracked.exitCode === 0
      ? untracked.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : [];
    const changedSet = new Set<string>();
    for (const rawLine of status.stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.length <= 3) continue;
      const entry = line.slice(3).trim();
      const arrow = entry.indexOf(" -> ");
      const rel = arrow >= 0 ? entry.slice(arrow + 4).trim() : entry;
      if (rel) changedSet.add(rel);
    }
    for (const rel of untrackedFiles) changedSet.add(rel);
    const filesChanged = [...changedSet];

    const staged = await runGit(input.worktreePath, ["diff", "--cached", "--", "."], {
      allowFailure: true,
    });
    const unstaged = await runGit(input.worktreePath, ["diff", "--", "."], {
      allowFailure: true,
    });
    const diffParts: string[] = [];
    const trackedDiff = `${staged.stdout}${unstaged.stdout}`.trim();
    if (trackedDiff.length > 0) diffParts.push(trackedDiff);

    let totalChars = trackedDiff.length;
    for (const rel of untrackedFiles) {
      if (totalChars >= 20_000) break;
      const patch = await formatNewFilePatch(input.worktreePath, rel);
      if (!patch) continue;
      diffParts.push(patch);
      totalChars += patch.length + 2;
    }

    const diff = diffParts.join("\n\n").trim();
    return {
      output,
      usage,
      route,
      messages,
      filesChanged,
      branch: branch.exitCode === 0 ? branch.stdout.trim() || undefined : undefined,
      diff: diff.length > 0 ? diff.slice(0, 20_000) : undefined,
    };
  }

  private filterToolsForCapabilities<T extends { name: string }>(
    tools: T[],
    capabilities?: { edit_mode?: "hashline" | "exact"; patch?: boolean },
  ): T[] {
    return tools.filter((tool) => {
      if (tool.name === "replace_text") return capabilities?.edit_mode === "exact";
      if (tool.name === "hash_edit") return capabilities?.edit_mode !== "exact";
      if (tool.name === "apply_unified_patch") return capabilities?.patch !== false;
      return true;
    });
  }

  private combineTools(
    requestTools: AgentRunRequest["tools"],
    mode: AgentMode,
    snapshot?: Iterable<AgentTool>,
  ): ReturnType<ToolRegistry["listDefinitions"]> {
    const combined = filterToolsForMode(this.registry.listDefinitions(snapshot), mode);
    for (const tool of requestTools) {
      const existing = combined.findIndex((entry) => entry.name === tool.name);
      if (existing >= 0) combined[existing] = tool;
      else combined.push(tool);
    }
    return combined.filter((tool) => this.toolVisible(tool.name, mode));
  }

  private handleParentBusMessage(busMessage: AgentBusMessage): void {
    const header =
      busMessage.kind === "question"
        ? `# Worker question from ${busMessage.from} (question_id=${busMessage.id})`
        : `# Message from worker ${busMessage.from} (message_id=${busMessage.id}, kind=${busMessage.kind}, to=${busMessage.to})`;
    const footer =
      busMessage.kind === "question"
        ? `Reply with agent_send_message(to="${busMessage.from}", reply_to="${busMessage.id}", message="...")`
        : undefined;
    const text = [header, busMessage.body, footer].filter(Boolean).join("\n");
    const message: Message = {
      id: `agent-bus-${busMessage.id}`,
      role: "user",
      content: [{ type: "text", text }],
      created_at: busMessage.createdAt,
      metadata: {
        synthetic: true,
        agent_bus_message: busMessage.id,
        from: busMessage.from,
        kind: busMessage.kind,
      },
    };
    if (busMessage.sessionId !== "default") {
      try {
        this.database.saveMessage(busMessage.sessionId, message);
      } catch {
        // Best-effort persistence; bus message remains queued for active runs.
      }
    }
    const runs = this.activeSessionRuns.get(busMessage.sessionId);
    if (runs) {
      for (const runId of runs) {
        if (!this.activeRuns.has(runId)) continue;
        const pending = this.pendingSubagentResults.get(runId) ?? [];
        pending.push(message);
        this.pendingSubagentResults.set(runId, pending);
      }
    }
  }

  private toolVisible(name: string, mode: AgentMode): boolean {
    if (name === "agent_ask_parent") return false;
    if (this.registry.get(name)?.enabled?.() === false) return false;
    if (name !== "coordinate") return true;
    const policy = this.config?.orchestration?.auto_delegate ?? "off";
    if (policy === "off" || mode === "plan") return false;
    if (policy === "ultrawork") return mode === "ultrawork";
    return true;
  }

  private async collectDiagnostics(filePath: string, newContent: string): Promise<string | undefined> {
    try {
      const signal = currentTurnContext()?.signal;
      signal?.throwIfAborted();
      let diagnostics: LSPDiagnostic[] = [];
      let checked = false;
      if (this.lsp && this.lsp.isReady()) {
        diagnostics = await this.lsp.notifyFileChanged(filePath, newContent, signal);
        checked = true;
      }
      if (diagnostics.length === 0 && (filePath.endsWith(".ts") || filePath.endsWith(".tsx"))) {
        diagnostics = await runTscDiagnostics(this.root, filePath, signal);
        checked = true;
      }
      if (!checked) return "Diagnostics unavailable: no checker is configured for this file.";
      if (diagnostics.length === 0) return "No diagnostics were reported for this file by the completed check.";
      const selfHealingPrompt = await buildSelfHealingPrompt(filePath, diagnostics, this.root);
      if (selfHealingPrompt) return selfHealingPrompt;
      return [
        `lsp diagnostics (${diagnostics.length}):`,
        ...diagnostics.map((item) => `- ${item.file}:${item.line}:${item.column} ${item.severity}: ${item.message}`),
      ].join("\n");
    } catch (error) {
      if (error instanceof ToolResultError && error.output.status === "partial") {
        const { images: _images, artifacts: _artifacts, usage: _usage, metadata: _metadata, text, ...outcome } = error.output;
        return toolResultText({ content: text ?? "", outcome });
      }
      return `lsp diagnostics unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private nextTaskMessageId(): string {
    this.taskMessageCounter += 1;
    return `tm-${this.taskMessageCounter}-${Date.now().toString(36)}`;
  }

  private isTerminalWorkerStatus(status: SubagentWorkerState["status"]): boolean {
    return status === "completed" || status === "failed" || status === "aborted" || status === "timed_out";
  }

  private emitTaskEvent(taskId: string, event: AgentTaskEvent): void {
    const listeners = this.taskEventListeners.get(taskId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // External stream listeners must not disrupt worker execution.
      }
    }
  }

  private handleTaskWorkerActivity(worker: SubagentWorkerState): void {
    const logicalId = this.workerToLogicalTask.get(worker.id);
    if (!logicalId || this.taskActiveWorker.get(logicalId) !== worker.id) return;
    if (this.isTerminalWorkerStatus(worker.status)) return;
    this.emitTaskEvent(logicalId, {
      type: worker.phase ? "progress" : "status",
      task_id: logicalId,
      status: worker.status,
      ...(worker.phase ? { phase: worker.phase } : {}),
      timestamp: Date.now(),
    });
  }

  private handleTaskWorkerSettled(worker: SubagentWorkerState): void {
    const logicalId = this.workerToLogicalTask.get(worker.id);
    if (!logicalId || this.taskActiveWorker.get(logicalId) !== worker.id) return;
    const request = this.taskRequests.get(logicalId);
    const replyText = worker.result?.output ?? worker.error?.message ?? "";
    let agentMessage: AgentTaskMessage | undefined;
    if (replyText.trim().length > 0) {
      agentMessage = {
        id: this.nextTaskMessageId(),
        role: "agent",
        text: replyText,
        created_at: Date.now(),
      };
      const historyList = this.taskMessages.get(logicalId) ?? [];
      historyList.push(agentMessage);
      this.taskMessages.set(logicalId, historyList);
    }
    const task = this.toAgentTask(worker, request, logicalId);
    if (agentMessage) {
      this.emitTaskEvent(logicalId, {
        type: "message",
        task_id: logicalId,
        status: worker.status,
        message: agentMessage,
        task,
        timestamp: Date.now(),
      });
    }
    const terminalType: AgentTaskEvent["type"] =
      worker.status === "completed" ? "completed" : worker.status === "aborted" ? "aborted" : "failed";
    this.emitTaskEvent(logicalId, {
      type: terminalType,
      task_id: logicalId,
      status: worker.status,
      task,
      ...(agentMessage ? { message: agentMessage } : {}),
      timestamp: Date.now(),
    });
    if (request?.webhook_url) {
      void this.postWebhook(request.webhook_url, task);
    }
  }

  private toAgentTask(
    worker: SubagentWorkerState,
    request?: AgentTaskRequest,
    logicalId = worker.id,
  ): AgentTask {
    const messages = this.taskMessages.get(logicalId);
    return {
      id: logicalId,
      task: request?.task ?? worker.task,
      profile: request?.profile ?? "orchivox-main",
      webhook_url: request?.webhook_url,
      status: worker.status,
      created_at: worker.createdAt,
      updated_at: worker.updatedAt,
      result: worker.result,
      ...(messages ? { messages: messages.map((entry) => ({ ...entry })) } : {}),
    };
  }

  private async postWebhook(url: string, task: AgentTask): Promise<void> {
    try {
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(task),
      });
    } catch {
      // webhook delivery is best effort and never fails the task
    }
  }
}

export function stripThinkTags(text: string): string {
  return text
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/<think(?:ing)?>[\s\S]*$/gi, "")
    .replace(/<\/think(?:ing)?>/gi, "")
    .trim();
}

export function cleanReasoningAnswer(text: string): string {
  return text
    .replace(/\b(?:Let me|I should|I will|I need to)\b[^.!?\n]*[.!?]\s*/gi, "")
    .trim();
}

class TurnAccumulator {
  private text = "";
  private thinking = "";
  private thinkingSignature: string | undefined;
  private readonly drafts = new Map<string, { id: string; name: string; argumentsText: string }>();
  private readonly ready = new Map<string, ToolCallReadyEvent>();
  private readonly parseErrors = new Map<string, { id?: string; name?: string; message: string }>();
  private readonly unlinkedParseErrors: Array<{ name?: string; message: string }> = [];

  addText(text: string): void {
    this.text += text;
  }

  addThinking(text: string, signature?: string): void {
    this.thinking += text;
    if (signature) this.thinkingSignature = signature;
  }

  hasOutput(): boolean {
    return this.text.length > 0 || this.thinking.length > 0 || this.drafts.size > 0;
  }

  addDelta(event: ToolCallDeltaEvent): void {
    const draft = this.drafts.get(event.id) ?? { id: event.id, name: "", argumentsText: "" };
    draft.name += event.name_delta;
    draft.argumentsText += event.arguments_delta;
    this.drafts.set(event.id, draft);
  }

  finishTool(event: ToolCallReadyEvent): void {
    this.ready.set(event.id, event);
    this.drafts.set(event.id, { id: event.id, name: event.name, argumentsText: JSON.stringify(event.arguments) });
  }

  addToolParseError(event: Pick<ErrorEvent, "message" | "tool_call_id" | "tool_name">): void {
    if (event.tool_call_id) {
      this.parseErrors.set(event.tool_call_id, {
        id: event.tool_call_id,
        name: event.tool_name,
        message: event.message,
      });
      if (!this.drafts.has(event.tool_call_id)) {
        this.drafts.set(event.tool_call_id, {
          id: event.tool_call_id,
          name: event.tool_name ?? "unknown_tool",
          argumentsText: "",
        });
      }
      return;
    }
    const candidate = [...this.drafts.values()].find(
      (draft) =>
        !this.ready.has(draft.id) &&
        !this.parseErrors.has(draft.id) &&
        (!event.tool_name || draft.name === event.tool_name),
    );
    if (candidate) {
      this.parseErrors.set(candidate.id, {
        id: candidate.id,
        name: candidate.name || event.tool_name,
        message: event.message,
      });
      return;
    }
    this.unlinkedParseErrors.push({ name: event.tool_name, message: event.message });
  }

  hasReadyToolCalls(): boolean {
    return this.ready.size > 0;
  }

  canIsolateParseErrors(): boolean {
    return this.ready.size > 0 && this.unlinkedParseErrors.length === 0;
  }

  parseErrorFor(id: string): { id?: string; name?: string; message: string } | undefined {
    return this.parseErrors.get(id);
  }

  parseErrorIds(): ReadonlySet<string> {
    return new Set(this.parseErrors.keys());
  }

  textOutput(): string {
    const text = stripThinkTags(this.text);
    if (text.trim().length > 0) return text;
    return cleanReasoningAnswer(stripThinkTags(this.thinking));
  }

  hasTextOutput(): boolean {
    return stripThinkTags(this.text).trim().length > 0;
  }

  hasToolCalls(): boolean {
    return this.drafts.size > 0;
  }

  /** Drops streamed text that turned out to be a tool call in disguise. */
  discardText(): void {
    this.text = "";
  }

  discardToolCalls(): void {
    this.drafts.clear();
    this.ready.clear();
    this.parseErrors.clear();
    this.unlinkedParseErrors.length = 0;
  }

  reasoningOutput(): string {
    return cleanReasoningAnswer(stripThinkTags(this.thinking));
  }

  toMessage(id: string): Message {
    const content: Message["content"] = [];
    const text = stripThinkTags(this.text);
    const reasoning = stripThinkTags(this.thinking);
    if (reasoning.length > 0) {
      content.push({
        type: "thinking",
        thinking: reasoning,
        ...(this.thinkingSignature ? { signature: this.thinkingSignature } : {}),
      });
    }
    if (text.length > 0) {
      content.push({ type: "text", text });
    }
    for (const draft of this.drafts.values()) {
      const ready = this.ready.get(draft.id);
      const parseError = this.parseErrors.get(draft.id);
      const argumentsObject = ready
        ? ready.arguments
        : parseError
          ? {}
          : parseArguments(draft.argumentsText);
      content.push({ type: "tool_use", id: draft.id, name: ready?.name ?? parseError?.name ?? draft.name, input: argumentsObject });
    }
    return makeMessage(id, "assistant", content);
  }
}

function makeMessage(id: string, role: Message["role"], content: Message["content"] | string): Message {
  return {
    id,
    role,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  };
}

function messageText(message: Message): string {
  return message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n")
    .trim();
}

function lastPlanReminder(
  messages: Message[],
  enter: string,
  leave: string,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messageText(messages[index]);
    if (text === enter || text === leave) return text;
    if (messages[index].metadata?.planReminder === true) return text;
  }
  return undefined;
}

function insertBeforeLastUser(messages: Message[], additions: Message[]): void {
  if (additions.length === 0) return;
  let index = messages.length;
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor];
    if (message.role === "user" && !isSyntheticMessage(message)) {
      index = cursor;
      break;
    }
  }
  messages.splice(index, 0, ...additions);
}

function appendSyntheticMessage(messages: Message[], id: string, text: string | undefined): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  if (messages.some((message) => messageText(message) === trimmed)) return false;
  messages.push({ ...makeMessage(id, "user", trimmed), metadata: { synthetic: true } });
  return true;
}

function toolResultMessage(
  call: ToolCall,
  content: string | import("../types/schema").ToolResult,
  isError: boolean,
  runId?: string,
): Message {
  return {
    id: runId ? `${runId}-tool-${call.id}` : `tool-${call.id}`,
    role: "tool",
    content: [typeof content === "string" ? { type: "tool_result", tool_use_id: call.id, content, is_error: isError } : resultBlock(content)],
  };
}

function parseArguments(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // malformed fragments fall back to the raw text so nothing is lost
  }
  return { raw: trimmed };
}

function extractFilePath(args: Record<string, unknown>): string | undefined {
  const candidate = args.filePath ?? args.path ?? args.sourcePath;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

export function stripImageBlocks(messages: Message[]): Message[] {
  if (!messages.some((message) => message.content.some((block) => block.type === "image"))) {
    return messages;
  }
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block) =>
      block.type === "image"
        ? {
            type: "text" as const,
            text: `[image attachment: ${block.path ?? "unknown"}; the active model has no vision support. Use inspect_image with imagePath to analyze it.]`,
          }
        : block,
    ),
  }));
}

const MAX_DIFF_CHARS = 24_000;

async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await Bun.file(path).text();
  } catch {
    return undefined;
  }
}

function countLineChanges(before: string, after: string): { additions: number; deletions: number } {
  const patch = structuredPatch("before", "after", before, after, undefined, undefined, { context: 0 });
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
  }
  return { additions, deletions };
}

const COMMAND_OUTPUT_TOOLS = new Set([
  "shell",
  "bash",
  "run_sandbox_script",
  "execute",
  "bg_start",
  "bg_logs",
]);
const CONTENT_OUTPUT_TOOLS = new Set([
  "inspect_image",
  "read_file",
  "read_skeleton",
  "diff_view",
  "grep_search",
  "glob_files",
  "json_query",
  "lsp_hover_type",
]);

function toolOutputPreview(name: string, content: string, isError: boolean, outcome?: import("../types/schema").ToolOutcome): string | undefined {
  const command = COMMAND_OUTPUT_TOOLS.has(name);
  const contentPreview = CONTENT_OUTPUT_TOOLS.has(name);
  const structured = outcome && (outcome.status !== "success" || outcome.data !== undefined || outcome.images?.length || outcome.artifacts?.length || outcome.sources?.length);
  if (!isError && !command && !contentPreview && !structured) return undefined;
  const text = content.replace(/\r\n/g, "\n").trimEnd();
  if (text.length === 0) return undefined;
  if (name === "inspect_image") return text;
  const lines = text.split("\n");
  const maxLines = command ? 60 : contentPreview ? 16 : 24;
  const maxChars = command ? 6000 : contentPreview ? 2400 : 3000;
  let preview = lines.slice(0, maxLines).join("\n");
  if (preview.length > maxChars) preview = preview.slice(0, maxChars);
  if (lines.length > maxLines || text.length > maxChars) preview += "\n… output truncated";
  return preview;
}

function summarizeArguments(args: Record<string, unknown>): string {
  const text = JSON.stringify(args);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

export function isContextOverflow(message: string, code?: string): boolean {
  return isContextOverflowError(message, code);
}

function isAutoHandledProviderError(message: string, code?: string): boolean {
  return (
    isOutputBudgetError(message) ||
    isUnsupportedParamsError(message) ||
    isContextOverflowError(message, code)
  );
}

function errorNumber(message: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(message);
  if (!match) return undefined;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function reduceOutputTokensFromError(
  message: string,
  current: number,
  promptTokens: number,
  contextWindow: number,
): number | undefined {
  const contextLimit =
    errorNumber(message, /maximum context length is\s+(\d{3,})/i) ?? contextWindow;
  const prompt =
    errorNumber(message, /prompt contains at least\s+(\d{3,})\s+input tokens/i) ?? promptTokens;
  const requested = errorNumber(message, /requested\s+(\d{3,})\s+output tokens/i);
  const reserve = Math.max(2048, Math.floor(contextLimit * 0.02));
  const available = Math.max(1024, contextLimit - prompt - reserve);
  const fallback = requested !== undefined ? Math.floor(requested / 2) : Math.floor(current / 2);
  const next = Math.max(1024, Math.min(current - 1, available, fallback));
  return next < current ? next : undefined;
}

function effectiveContextWindow(capabilities: {
  context_window?: number;
  max_input?: number;
}): number | undefined {
  const window = capabilities.context_window;
  if (window === undefined) return capabilities.max_input;
  if (capabilities.max_input === undefined) return window;
  return Math.min(capabilities.max_input, window);
}

function clampReasoningEffort(
  requested: string | undefined,
  supported: string[] | undefined,
): string | undefined {
  if (!requested) return undefined;
  if (!supported || supported.length === 0) return requested;
  const normalized = new Map(supported.map((value) => [value.toLowerCase(), value]));
  const direct = normalized.get(requested.toLowerCase());
  if (direct) return direct;
  const order = ["low", "medium", "high"];
  const requestedIndex = order.indexOf(requested.toLowerCase());
  if (requestedIndex === -1) return undefined;
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const fallback = normalized.get(order[index]);
    if (fallback) return fallback;
  }
  for (let index = requestedIndex + 1; index < order.length; index += 1) {
    const fallback = normalized.get(order[index]);
    if (fallback) return fallback;
  }
  return undefined;
}

function resolveShellAdapter(): ShellAdapter | undefined {
  try {
    return detectShell({ env: globalThis.process.env });
  } catch {
    return undefined;
  }
}

function zeroUsage(): Usage {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

function accumulateUsage(totals: Usage, usage: Usage): void {
  if (usage.cost_incomplete || usage.cost_usd === undefined) totals.cost_incomplete = true;
  totals.prompt_tokens += usage.prompt_tokens;
  totals.completion_tokens += usage.completion_tokens;
  totals.cache_read_input_tokens += usage.cache_read_input_tokens;
  totals.cache_creation_input_tokens += usage.cache_creation_input_tokens;
  if (usage.cost_usd !== undefined) totals.cost_usd = (totals.cost_usd ?? 0) + usage.cost_usd;
  if (usage.total_tokens !== undefined) {
    totals.total_tokens = (totals.total_tokens ?? 0) + usage.total_tokens;
  }
}

function usageEvent(usage: Usage, turnTotal = false): StreamEvent {
  return { type: "usage", ...usage, ...(turnTotal ? { turn_total: true } : {}) };
}

const MAX_UNTRACKED_PATCH_BYTES = 100_000;

async function formatNewFilePatch(worktreePath: string, relPath: string): Promise<string> {
  try {
    const file = Bun.file(join(worktreePath, relPath));
    if (file.size > MAX_UNTRACKED_PATCH_BYTES) {
      return `diff --git a/${relPath} b/${relPath}\nnew file (${file.size} bytes; diff omitted)`;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nBinary file /dev/null and b/${relPath} differ`;
    }
    const text = new TextDecoder("utf-8").decode(bytes);
    const patch = structuredPatch("/dev/null", `b/${relPath}`, "", text);
    if (patch.hunks.length === 0) {
      return `diff --git a/${relPath} b/${relPath}\nnew empty file`;
    }
    const lines = [
      `diff --git a/${relPath} b/${relPath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${relPath}`,
    ];
    for (const hunk of patch.hunks) {
      lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
      lines.push(...hunk.lines);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}
