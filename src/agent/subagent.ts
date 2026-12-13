import { z } from "zod";

import type { AgentTool, ToolRegistry } from "../tools/registry";
import type { JsonSchemaObject, Message, SubagentResult, SubagentState, Usage } from "../types/schema";
import { SubagentResultSchema } from "../types/schema";
import type { AgentMode } from "../types/schema";
import type { WorktreeManager } from "../vcs/worktree";
import { parseStructuredJson } from "./json-output";
import { currentTurnContext, runWithTurnContext } from "./turn-context";

export interface SubagentTaskInput {
  workerId: string;
  agent?: string;
  task: string;
  mode?: AgentMode;
  roleModel?: "main" | "fast" | "advisor";
  provider?: string;
  model?: string;
  routeFallbackReason?: string;
  initialMessages?: Message[];
  onMessagesSnapshot?: (messages: Message[]) => void;
  outputJsonSchema?: JsonSchemaObject;
  writeIsolation: boolean;
  worktreePath?: string;
  /** Skills assigned to this worker. The specialist profile can narrow them. */
  skills?: string[];
  signal: AbortSignal;
  onTranscript: (line: string) => void;
  onUsage: (usage: Usage) => void;
  drainSteerings: () => string[];
  onProgress?: (phase: string) => void;
}

export interface SubagentRouteInfo {
  provider: string;
  model: string;
  /** True when the worker retried on the session's main model. */
  fallback: boolean;
}

export interface SubagentTaskResult {
  output: string;
  usage?: Usage;
  /** Unified diff produced inside the worker's worktree, when isolated. */
  diff?: string;
  filesChanged?: string[];
  branch?: string;
  route?: SubagentRouteInfo;
  messages?: Message[];
}

export type SubagentExecutor = (input: SubagentTaskInput) => Promise<SubagentTaskResult>;

export class SubagentTurnLimitError extends Error {
  constructor(limit: number) {
    super(`worker reached the limits.worker_steps budget of ${limit} model steps; the task is not complete`);
    this.name = "SubagentTurnLimitError";
  }
}

export class SubagentTokenBudgetError extends Error {
  constructor(limit: number) {
    super(`worker reached the limits.worker_tokens budget of ${limit} tokens; the task is not complete`);
    this.name = "SubagentTokenBudgetError";
  }
}

export class SubagentReadinessError extends Error {
  constructor(readonly code: string, message: string, readonly route?: Partial<SubagentSpawnTask>) {
    super(message);
    this.name = "SubagentReadinessError";
  }
}

class WorkerDeadlineError extends Error {
  constructor() { super("Worker total-time limit reached."); }
}

export interface SubagentWorkerState {
  id: string;
  agent?: string;
  description?: string;
  task: string;
  /** True when the worker was started in background mode and delivers a result. */
  background?: boolean;
  roleModel?: "main" | "fast" | "advisor";
  provider?: string;
  model?: string;
  /** Route that actually ran, including a fallback after a provider failure. */
  route?: SubagentRouteInfo;
  status: SubagentState;
  detail?: string;
  transcript: string[];
  usage?: Usage;
  /** Session that spawned this worker, used for session cost accounting. */
  parentSessionId?: string;
  parentRunId?: string;
  parentToolCallId?: string;
  executionStartedAt?: number;
  worktreePath?: string;
  outputJsonSchema?: JsonSchemaObject;
  structuredOutput?: unknown;
  error?: { code: string; message: string };
  result?: SubagentResult;
  createdAt: number;
  updatedAt: number;
  mode?: AgentMode;
  phase?: string;
  lastProgressAt?: number;
  timeoutSeconds?: number;
  history?: Message[];
}

export type SubagentBatchMode = "parallel" | "chain";

export interface SubagentSpawnTask {
  id?: string;
  agent?: string;
  description?: string;
  task: string;
  mode?: AgentMode;
  roleModel?: "main" | "fast" | "advisor";
  provider?: string;
  model?: string;
  routeFallbackReason?: string;
  initialMessages?: Message[];
  outputJsonSchema?: JsonSchemaObject;
  writeIsolation?: boolean;
  /** Skill allowlist for this task, narrowed by the specialist profile. */
  skills?: string[];
  continueFrom?: string;
}

export interface SubagentMergeReport {
  workerId: string;
  merged: boolean;
  summary: string;
}

const WORKER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Upper bound for one parallel batch, so a single call cannot flood the machine. */
const MAX_PARALLEL_SUBAGENTS = 8;

/** How long a worker gets to unwind after an abort before it is marked stopped. */
const STOP_TIMEOUT_MS = 5_000;

/** How long stopping waits for worktree cleanup before releasing the worker. */
const CLEANUP_TIMEOUT_MS = 3_000;

/** How much of the previous worker output a chain step receives. */
const PREVIOUS_RESULT_LIMIT = 12_000;

function interpolatePrevious(task: string, previous: string): string {
  if (!task.includes("{previous}")) return task;
  const value =
    previous.length > PREVIOUS_RESULT_LIMIT
      ? `${previous.slice(0, PREVIOUS_RESULT_LIMIT)}\n\n[... previous result truncated to fit the chain step]`
      : previous;
  return task.split("{previous}").join(value.length > 0 ? value : "(no previous result)");
}
const TRANSCRIPT_LIMIT = 500;

export class SubagentManager {
  private readonly executor: SubagentExecutor;
  private readonly worktrees: WorktreeManager;
  private readonly onUsage?: (worker: SubagentWorkerState, usage: Usage) => void;
  private readonly stopTimeoutMs: number;
  private readonly cleanupTimeoutMs: number;
  private readonly workers = new Map<string, SubagentWorkerState>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly steerings = new Map<string, string[]>();
  private readonly completions = new Map<string, Promise<void>>();
  private readonly completionResolvers = new Map<string, () => void>();
  private readonly completionCallbacks = new Map<string, (worker: SubagentWorkerState) => void>();
  private readonly stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly parentAbortCleanup = new Map<string, () => void>();
  private readonly cleanupPromises = new Map<string, Promise<void>>();
  private readonly settledListeners = new Set<(worker: SubagentWorkerState) => void>();
  private readonly activityListeners = new Set<(worker: SubagentWorkerState) => void>();
  private readonly finished = new Set<string>();
  private counter = 0;
  private readonly prepare?: (task: SubagentSpawnTask) => Promise<SubagentSpawnTask>;
  private readonly onFinished?: (worker: SubagentWorkerState) => void;
  private readonly timeoutSeconds: () => number;
  private readonly routingGuidance?: () => string;
  private readonly deadlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queuedStarts = new Map<string, () => void>();
  private readonly running = new Set<string>();
  private readonly maxConcurrent: () => number;

  constructor(options: {
    executor: SubagentExecutor;
    worktrees: WorktreeManager;
    onUsage?: (worker: SubagentWorkerState, usage: Usage) => void;
    stopTimeoutMs?: number;
    cleanupTimeoutMs?: number;
    prepare?: (task: SubagentSpawnTask) => Promise<SubagentSpawnTask>;
    onFinished?: (worker: SubagentWorkerState) => void;
    timeoutSeconds?: () => number;
    routingGuidance?: () => string;
    maxConcurrent?: () => number;
  }) {
    this.executor = options.executor;
    this.worktrees = options.worktrees;
    this.onUsage = options.onUsage;
    this.stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
    this.prepare = options.prepare;
    this.onFinished = options.onFinished;
    this.timeoutSeconds = options.timeoutSeconds ?? (() => 0);
    this.routingGuidance = options.routingGuidance;
    this.maxConcurrent = options.maxConcurrent ?? (() => 4);
  }

  registerTools(registry: ToolRegistry): void {
    registry.register(this.spawnTool());
  }

  listWorkers(): SubagentWorkerState[] {
    return [...this.workers.values()];
  }

  getWorker(workerId: string): SubagentWorkerState | undefined {
    return this.workers.get(workerId);
  }

  /** Notifies a listener once when a worker reaches a terminal state. */
  onSettled(listener: (worker: SubagentWorkerState) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  onActivity(listener: (worker: SubagentWorkerState) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  private notifyActivity(worker: SubagentWorkerState): void {
    for (const listener of this.activityListeners) {
      try { listener(worker); } catch { /* Worker execution does not depend on observers. */ }
    }
  }

  private updatePhase(worker: SubagentWorkerState, phase: string): void {
    const changed = phase !== worker.phase;
    worker.phase = phase;
    worker.updatedAt = worker.lastProgressAt = Date.now();
    if (changed) this.notifyActivity(worker);
  }

  spawnOne(input: {
    id?: string;
    agent?: string;
    description?: string;
    task: string;
    /** Start the worker without waiting for it and deliver its result later. */
    background?: boolean;
    mode?: AgentMode;
    roleModel?: "main" | "fast" | "advisor";
    provider?: string;
    model?: string;
    outputJsonSchema?: JsonSchemaObject;
    writeIsolation?: boolean;
    /** Skill allowlist for this worker, narrowed by the specialist profile. */
    skills?: string[];
    /** Session to bill for this worker. Defaults to the active turn session. */
    parentSessionId?: string;
    /** Optional history seeded when continuing a previous worker turn. */
    initialMessages?: Message[];
    /** Parent turn signal; aborting it stops this worker too. */
    signal?: AbortSignal;
    onComplete?: (worker: SubagentWorkerState) => void;
  }): SubagentWorkerState {
    this.counter += 1;
    const id = input.id ?? `worker-${Date.now().toString(36)}-${this.counter}`;
    if (!WORKER_ID_PATTERN.test(id)) {
      throw new Error(`invalid worker id "${id}": use letters, digits, dots, underscores, or dashes`);
    }
    if (this.workers.has(id)) throw new Error(`worker "${id}" already exists`);

    let resolvedAgent = input.agent;
    if (!resolvedAgent) {
      const match = /^@([a-zA-Z0-9_-]+)\s+([\s\S]*)$/.exec(input.task.trim());
      if (match) {
        resolvedAgent = match[1];
      }
    }

    const controller = new AbortController();
    const worker: SubagentWorkerState = {
      id,
      agent: resolvedAgent,
      description: input.description,
      task: input.task,
      background: input.background === true,
      roleModel: input.roleModel,
      provider: input.provider,
      model: input.model,
      status: "queued",
      transcript: [],
      parentSessionId: input.parentSessionId ?? currentTurnContext()?.sessionId,
      parentRunId: currentTurnContext()?.runId,
      parentToolCallId: currentTurnContext()?.toolCallId,
      outputJsonSchema: input.outputJsonSchema,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mode: input.mode ?? currentTurnContext()?.mode ?? "build",
      phase: "Checking model route",
      lastProgressAt: Date.now(),
      timeoutSeconds: this.timeoutSeconds(),
    };
    this.workers.set(id, worker);
    this.controllers.set(id, controller);
    this.steerings.set(id, []);
    this.completionCallbacks.set(id, input.onComplete ?? (() => undefined));

    const completion = new Promise<void>((resolve) => {
      this.completionResolvers.set(id, resolve);
    });
    this.completions.set(id, completion);

    if (input.signal) {
      const parentSignal = input.signal;
      const abortFromParent = (): void => {
        controller.abort(parentSignal.reason);
        this.stop(worker.id);
      };
      if (parentSignal.aborted) abortFromParent();
      else parentSignal.addEventListener("abort", abortFromParent, { once: true });
      this.parentAbortCleanup.set(id, () =>
        parentSignal.removeEventListener("abort", abortFromParent),
      );
    }

    if (worker.timeoutSeconds && !controller.signal.aborted) {
      this.deadlineTimers.set(id, setTimeout(() => {
        controller.abort(new WorkerDeadlineError());
        void this.forceStop(worker);
      }, worker.timeoutSeconds * 1000));
    }

    if (this.finished.has(id)) return worker;
    this.updatePhase(worker, "Waiting for worker slot");
    const turnContext = currentTurnContext();
    this.queuedStarts.set(id, () => {
      this.updatePhase(worker, "Checking model route");
      const run = () => this.runWorker(worker, { ...input, mode: worker.mode }, controller);
      const pending = turnContext ? runWithTurnContext(turnContext, run) : run();
      void pending.catch(() => {
        // runWorker records failures on the worker state.
      }).finally(() => this.finishCompletion(worker));
    });
    this.drainQueue();

    return worker;
  }

  private drainQueue(): void {
    const limit = Math.max(1, Math.min(8, this.maxConcurrent()));
    while (this.running.size < limit && this.queuedStarts.size > 0) {
      const [id, start] = this.queuedStarts.entries().next().value!;
      this.queuedStarts.delete(id);
      if (this.finished.has(id)) continue;
      if (this.controllers.get(id)?.signal.aborted) {
        void this.forceStop(this.workers.get(id)!);
        continue;
      }
      this.running.add(id);
      this.workers.get(id)!.executionStartedAt = Date.now();
      start();
    }
  }

  listOwnedWorkers(): SubagentWorkerState[] {
    const context = currentTurnContext();
    return this.listWorkers().filter((worker) => !context || (context.sessionId
      ? worker.parentSessionId === context.sessionId
      : worker.parentSessionId === undefined && worker.parentRunId === context.runId));
  }

  async waitForWorkers(options: {
    ids?: string[];
    waitFor?: "any" | "all";
    signal?: AbortSignal;
  } = {}): Promise<SubagentWorkerState[]> {
    const owned = this.listOwnedWorkers();
    const byId = new Map(owned.map((worker) => [worker.id, worker]));
    const selected = options.ids
      ? [...new Set(options.ids)].map((id) => {
          const worker = byId.get(id);
          if (!worker) throw new Error(`unknown worker "${id}" in this session`);
          return worker;
        })
      : owned.filter((worker) => !isTerminalStatus(worker.status));
    const done = selected.filter((worker) => isTerminalStatus(worker.status));
    if (options.waitFor === "any" && done.length > 0) return done;
    const pending = selected.flatMap((worker) => {
      const completion = this.completions.get(worker.id);
      return completion ? [completion] : [];
    });
    if (pending.length > 0 && !options.signal?.aborted) {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([
          options.waitFor === "any" ? Promise.race(pending) : Promise.all(pending),
          aborted,
        ]);
      } finally {
        if (onAbort) options.signal?.removeEventListener("abort", onAbort);
      }
    }
    return selected.filter((worker) => isTerminalStatus(worker.status));
  }

  async mergeWorker(id: string): Promise<string> {
    const worker = this.listOwnedWorkers().find((entry) => entry.id === id);
    if (!worker) return `unknown worker "${id}" in this session`;
    if (worker.status !== "completed") return `worker "${id}" is ${worker.status}; only completed workers can be merged`;
    if (!worker.worktreePath) return `worker "${id}" has no isolated changes to merge`;
    const result = await this.worktrees.mergeAndCleanup(id);
    if (!result.success) return `merge failed for ${id}: ${result.conflicts.join(", ")}`;
    worker.worktreePath = undefined;
    if (worker.result) worker.result.worktree_path = undefined;
    return `merged ${id}: ${result.diffSummary || "no changes"}`;
  }

  /**
   * Stops a worker without waiting for its underlying operation to finish.
   * A timeout marks it stopped even when a provider or tool ignores the abort.
   */
  stop(workerId: string): boolean {
    const worker = this.workers.get(workerId);
    if (!worker) return false;
    if (isTerminalStatus(worker.status) || this.finished.has(workerId)) return false;

    if (this.queuedStarts.has(workerId)) {
      this.controllers.get(workerId)?.abort(new Error("worker stopped by user"));
      void this.forceStop(worker);
      return true;
    }

    const controller = this.controllers.get(workerId);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("worker stopped by user"));
    } else if (!controller) {
      void this.forceStop(worker);
      return true;
    }

    worker.detail = "stop requested";
    worker.updatedAt = Date.now();
    this.notifyActivity(worker);
    if (!this.stopTimers.has(workerId)) {
      const timer = setTimeout(() => {
        void this.forceStop(worker);
      }, this.stopTimeoutMs);
      this.stopTimers.set(workerId, timer);
    }
    return true;
  }

  /** Backwards-compatible alias used by the task board and older callers. */
  kill(workerId: string): boolean {
    return this.stop(workerId);
  }

  async stopAll(): Promise<void> {
    const ids = [...this.controllers.keys()];
    for (const controller of this.controllers.values()) controller.abort(new Error("all workers stopped by user"));
    for (const id of ids) this.stop(id);
    await Promise.all(ids.map((id) => this.completions.get(id) ?? Promise.resolve()));
  }

  private async forceStop(worker: SubagentWorkerState): Promise<void> {
    if (this.finished.has(worker.id)) return;
    const timedOut = this.controllers.get(worker.id)?.signal.reason instanceof WorkerDeadlineError;
    worker.status = timedOut ? "timed_out" : "aborted";
    worker.detail = timedOut ? `Total-time limit reached (${worker.timeoutSeconds}s)` : "stopped after timeout";
    worker.error = { code: timedOut ? "worker_timeout" : "aborted", message: timedOut ? worker.detail : "worker stopped by user" };
    if (!worker.result) {
      worker.result = SubagentResultSchema.parse({
        id: worker.id,
        state: worker.status,
        output: worker.transcript.slice(-10).join("\n"),
        error: worker.error,
        usage: worker.usage,
        started_at: worker.createdAt,
        finished_at: Date.now(),
      });
    } else {
      worker.result.state = worker.status;
      worker.result.error = worker.error;
    }

    this.finishCompletion(worker);
    void withTimeout(this.discardFailedWorktree(worker), this.cleanupTimeoutMs).catch(() => {
      worker.detail = "stopped; worktree cleanup failed";
    });
  }

  private finishCompletion(worker: SubagentWorkerState): void {
    if (this.finished.has(worker.id)) return;
    this.finished.add(worker.id);
    this.queuedStarts.delete(worker.id);
    this.running.delete(worker.id);

    const timer = this.stopTimers.get(worker.id);
    if (timer) clearTimeout(timer);
    const deadline = this.deadlineTimers.get(worker.id);
    if (deadline) clearTimeout(deadline);
    this.deadlineTimers.delete(worker.id);
    this.parentAbortCleanup.get(worker.id)?.();

    const callback = this.completionCallbacks.get(worker.id);
    const resolve = this.completionResolvers.get(worker.id);

    this.stopTimers.delete(worker.id);
    this.parentAbortCleanup.delete(worker.id);
    this.completionCallbacks.delete(worker.id);
    this.completionResolvers.delete(worker.id);
    this.completions.delete(worker.id);
    this.controllers.delete(worker.id);
    this.steerings.delete(worker.id);
    worker.updatedAt = Date.now();
    this.notifyActivity(worker);

    try {
      callback?.(worker);
    } catch {
      // A broken completion callback must not keep the worker alive.
    }
    try { this.onFinished?.(worker); } catch { /* Completion must not depend on diagnostics. */ }
    for (const listener of this.settledListeners) {
      try {
        listener(worker);
      } catch {
        // A listener must not block completion or another listener.
      }
    }
    resolve?.();
    this.drainQueue();
  }

  async spawn(tasks: SubagentSpawnTask[]): Promise<SubagentResult[]> {
    const batch = await this.spawnBatch(tasks, { mode: "parallel" });
    return batch.results;
  }

  /**
   * Starts background workers without waiting for them. A settled worker is
   * reported through onSettled/onFinished, not through this return value.
   */
  spawnBackground(
    tasks: SubagentSpawnTask[],
    options: { signal?: AbortSignal } = {},
  ): SubagentWorkerState[] {
    if (tasks.length > MAX_PARALLEL_SUBAGENTS) {
      throw new Error(
        `too many background subagents (${tasks.length}). The limit is ${MAX_PARALLEL_SUBAGENTS}; split the batch.`,
      );
    }
    const resolvedTasks = tasks.map((task) => this.withContinuation(task));
    this.validateBatchIds(resolvedTasks);
    return resolvedTasks.map((task) =>
      this.spawnOne({
        ...task,
        background: true,
        signal: options.signal,
      }),
    );
  }

  /** Waits for background workers that belong to the given session. */
  async waitForBackground(signal?: AbortSignal, sessionId?: string): Promise<void> {
    if (signal?.aborted) return;
    const ids = [...this.workers.values()]
      .filter(
        (worker) =>
          worker.background === true &&
          (sessionId ? worker.parentSessionId === sessionId : worker.parentSessionId === undefined) &&
          !isTerminalStatus(worker.status) &&
          this.completions.has(worker.id),
      )
      .map((worker) => worker.id);
    if (ids.length === 0) return;
    const completions = Promise.all(
      ids.map((id) => this.completions.get(id) ?? Promise.resolve()),
    );
    if (!signal) {
      await completions;
      return;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([completions, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Runs a batch of workers. Parallel starts every worker at once; chain runs
   * them one by one and replaces `{previous}` in later tasks with the previous
   * worker output. Chain steps share the working tree unless a task asks for
   * isolation, because a later step depends on the files the earlier one wrote.
   */
  async spawnBatch(
    tasks: SubagentSpawnTask[],
    options: { mode?: SubagentBatchMode; merge?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ results: SubagentResult[]; merged: SubagentMergeReport[] }> {
    const mode = options.mode ?? "parallel";
    const resolvedTasks = tasks.map((task) => this.withContinuation(task));
    this.validateBatchIds(resolvedTasks);
    const results: SubagentResult[] = [];

    if (mode === "chain") {
      let previous = "";
      for (const [index, task] of resolvedTasks.entries()) {
        const worker = this.spawnOne({
          ...task,
          task: index === 0 ? task.task : interpolatePrevious(task.task, previous),
          writeIsolation: task.writeIsolation ?? false,
          signal: options.signal,
        });
        await (this.completions.get(worker.id) ?? Promise.resolve());
        const result = this.resultOf(worker);
        results.push(result);
        previous = result.output;
        if (result.state !== "completed") break;
      }
    } else {
      if (resolvedTasks.length > MAX_PARALLEL_SUBAGENTS) {
        throw new Error(
          `too many parallel subagents (${resolvedTasks.length}). The limit is ${MAX_PARALLEL_SUBAGENTS}; split the batch or use chain mode.`,
        );
      }
      const workers = resolvedTasks.map((task) =>
        this.spawnOne({ ...task, signal: options.signal }),
      );
      await Promise.all(
        workers.map((worker) => this.completions.get(worker.id) ?? Promise.resolve()),
      );
      results.push(...workers.map((worker) => this.resultOf(worker)));
    }

    const merged: SubagentMergeReport[] = [];
    if (options.merge) {
      for (const result of results) {
        const worker = this.workers.get(result.id);
        if (!worker?.worktreePath || result.state !== "completed") continue;
        try {
          const outcome = await this.worktrees.mergeAndCleanup(worker.id);
          merged.push({
            workerId: worker.id,
            merged: outcome.success,
            summary: outcome.success
              ? outcome.diffSummary
              : `conflicts: ${outcome.conflicts.join(", ")}`,
          });
        } catch (error) {
          merged.push({
            workerId: worker.id,
            merged: false,
            summary: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return { results, merged };
  }

  private validateBatchIds(tasks: SubagentSpawnTask[]): void {
    const seen = new Set<string>();
    for (const task of tasks) {
      if (!task.id) continue;
      if (!WORKER_ID_PATTERN.test(task.id)) throw new Error(`invalid worker id "${task.id}"`);
      if (seen.has(task.id) || this.workers.has(task.id)) throw new Error(`worker "${task.id}" already exists`);
      seen.add(task.id);
    }
  }

  /**
   * Resolves `continueFrom` against a settled worker. Preserves the worker's
   * message history when available (repairing any dangling tool calls), and
   * falls back to the previous output summary otherwise.
   */
  private withContinuation(task: SubagentSpawnTask): SubagentSpawnTask {
    if (!task.continueFrom) return task;
    const previous = this.listOwnedWorkers().find((worker) => worker.id === task.continueFrom);
    if (!previous) throw new Error(`unknown subagent "${task.continueFrom}"`);
    if (!isTerminalStatus(previous.status)) {
      throw new Error(`subagent "${task.continueFrom}" is ${previous.status}, not finished`);
    }
    const base: SubagentSpawnTask = {
      ...task,
      description: task.description ?? previous.description,
      agent: task.agent ?? previous.agent,
      roleModel: task.roleModel ?? previous.roleModel,
      provider: task.provider ?? previous.provider,
      model: task.model ?? previous.model,
      writeIsolation: task.writeIsolation ?? false,
    };
    if (previous.history && previous.history.length > 0) {
      return {
        ...base,
        initialMessages: sanitizeResumedHistory(previous.history),
        task: task.task,
      };
    }
    const output = previous.result?.output ?? previous.transcript.slice(-40).join("\n");
    const trimmed =
      output.length > PREVIOUS_RESULT_LIMIT
        ? `${output.slice(0, PREVIOUS_RESULT_LIMIT)}\n\n[... previous output truncated]`
        : output;
    return {
      ...base,
      task: `Previous subagent ${previous.id} output:\n${trimmed || "(no output)"}\n\nContinue with:\n${task.task}`,
    };
  }

  private resultOf(worker: SubagentWorkerState): SubagentResult {
    if (worker.result) return worker.result;
    return SubagentResultSchema.parse({
      id: worker.id,
      state: worker.status === "aborted" ? "aborted" : "failed",
      output: worker.transcript.slice(-10).join("\n"),
      error: worker.error ?? { code: "no_result", message: "worker finished without a result" },
    });
  }

  steer(workerId: string, instruction: string): void {
    const worker = this.workers.get(workerId);
    if (!worker) throw new Error(`unknown worker "${workerId}"`);
    if (worker.status !== "running" && worker.status !== "queued" && worker.status !== "preparing") {
      throw new Error(`worker "${workerId}" is ${worker.status} and cannot be steered`);
    }
    this.steerings.get(workerId)?.push(instruction);
  }

  private discardFailedWorktree(worker: SubagentWorkerState): Promise<void> {
    if (!worker.worktreePath) return Promise.resolve();
    const existing = this.cleanupPromises.get(worker.id);
    if (existing) return existing;
    const cleanup = (async () => {
      try {
        if (!(await this.worktrees.removeWorktree(worker.id))) return;
        worker.worktreePath = undefined;
        if (worker.result) worker.result.worktree_path = undefined;
      } catch {
        // Keep the path when cleanup fails so the user can inspect it.
      }
    })().finally(() => {
      this.cleanupPromises.delete(worker.id);
    });
    this.cleanupPromises.set(worker.id, cleanup);
    return cleanup;
  }

  private async runWorker(
    worker: SubagentWorkerState,
    input: { task: string; mode?: AgentMode; outputJsonSchema?: JsonSchemaObject; writeIsolation?: boolean; skills?: string[]; routeFallbackReason?: string; initialMessages?: Message[]; onComplete?: (worker: SubagentWorkerState) => void },
    controller: AbortController,
  ): Promise<void> {
    const startedAt = Date.now();

    const finishAborted = async (message = "worker stopped by user"): Promise<void> => {
      worker.status = "aborted";
      worker.error = { code: "aborted", message };
      if (!worker.result) {
        worker.result = SubagentResultSchema.parse({
          id: worker.id,
          state: "aborted",
          output: worker.transcript.slice(-10).join("\n"),
          error: worker.error,
          started_at: startedAt,
          finished_at: Date.now(),
        });
      }
      await this.discardFailedWorktree(worker);
      worker.updatedAt = Date.now();
    };

    if (controller.signal.aborted) {
      if (this.finished.has(worker.id)) return;
      await finishAborted();
      return;
    }

    if (this.prepare) {
      try {
        const prepared = await this.prepare({ ...input, agent: worker.agent, roleModel: worker.roleModel,
          provider: worker.provider, model: worker.model });
        if (controller.signal.aborted) {
          if (!this.finished.has(worker.id)) await finishAborted();
          return;
        }
        input = { ...input, ...prepared };
        Object.assign(worker, { agent: prepared.agent, roleModel: prepared.roleModel,
          provider: prepared.provider, model: prepared.model, mode: prepared.mode });
        if (prepared.routeFallbackReason && prepared.provider && prepared.model) {
          worker.route = { provider: prepared.provider, model: prepared.model, fallback: true };
        }
      } catch (error) {
        if (this.finished.has(worker.id)) return;
        if (controller.signal.aborted) { await finishAborted(); return; }
        if (error instanceof SubagentReadinessError && error.route) {
          const { agent, roleModel, provider, model, mode } = error.route;
          Object.assign(worker, { agent, roleModel, provider, model, mode });
        }
        worker.status = "failed";
        worker.error = { code: error instanceof SubagentReadinessError ? error.code : "model_route_unavailable",
          message: error instanceof Error ? error.message : String(error) };
        worker.result = SubagentResultSchema.parse({ id: worker.id, state: "failed", output: "",
          error: worker.error, started_at: startedAt, finished_at: Date.now() });
        return;
      }
    }
    const planWorker = (input.mode ?? "build") === "plan";
    const explicitIsolation = input.writeIsolation === true;
    let writeIsolation = planWorker ? false : input.writeIsolation ?? true;

    if (
      writeIsolation &&
      !explicitIsolation &&
      typeof this.worktrees.isGitRepository === "function" &&
      !(await this.worktrees.isGitRepository())
    ) {
      writeIsolation = false;
      worker.transcript.push("[workspace] Git worktree unavailable (not a Git repo or no HEAD commit); running in shared workspace.");
      worker.updatedAt = Date.now();
    }

    if (writeIsolation) {
      worker.status = "preparing";
      this.updatePhase(worker, "Preparing worktree");
      try {
        worker.worktreePath = await this.worktrees.createWorktree(worker.id);
      } catch (error) {
        if (this.finished.has(worker.id)) return;
        worker.status = "failed";
        worker.error = { code: "worktree_failed", message: error instanceof Error ? error.message : String(error) };
        worker.result = SubagentResultSchema.parse({
          id: worker.id,
          state: "failed",
          output: "",
          error: worker.error,
          started_at: startedAt,
          finished_at: Date.now(),
        });
        worker.updatedAt = Date.now();
        return;
      }
      if (controller.signal.aborted) {
        if (this.finished.has(worker.id)) { await this.discardFailedWorktree(worker); return; }
        await finishAborted();
        return;
      }
    }

    worker.status = "running";
    this.updatePhase(worker, "Starting worker");
    try {
      // The worker runs inside its own turn context so every tool resolves
      // paths and the shell against the worktree instead of the main checkout.
      const result = await runWithTurnContext(
        {
          mode: input.mode ?? "build",
          sessionId: worker.parentSessionId,
          workerId: worker.id,
          workspaceRoot: worker.worktreePath,
          allowedSkills: input.skills,
        },
        () =>
          this.executor({
            workerId: worker.id,
            agent: worker.agent,
            task: buildTaskText(worker.task, input.outputJsonSchema),
            mode: input.mode,
            roleModel: worker.roleModel,
            provider: worker.provider,
            model: worker.model,
            routeFallbackReason: input.routeFallbackReason,
            initialMessages: input.initialMessages,
            onMessagesSnapshot: (messages) => {
              if (!this.finished.has(worker.id)) worker.history = messages;
            },
            outputJsonSchema: input.outputJsonSchema,
            writeIsolation,
            worktreePath: worker.worktreePath,
            skills: input.skills,
            signal: controller.signal,
            onTranscript: (line) => {
              if (this.finished.has(worker.id) || controller.signal.aborted) return;
              worker.transcript.push(line);
              if (worker.transcript.length > TRANSCRIPT_LIMIT) worker.transcript.shift();
              worker.updatedAt = Date.now();
            },
            onUsage: (usage) => {
              const current = worker.usage ?? {
                prompt_tokens: 0,
                completion_tokens: 0,
                cost_usd: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              };
              worker.usage = {
                prompt_tokens: current.prompt_tokens + usage.prompt_tokens,
                completion_tokens: current.completion_tokens + usage.completion_tokens,
                cost_usd: (current.cost_usd ?? 0) + (usage.cost_usd ?? 0),
                cache_read_input_tokens: current.cache_read_input_tokens + usage.cache_read_input_tokens,
                cache_creation_input_tokens: current.cache_creation_input_tokens + usage.cache_creation_input_tokens,
              };
              this.onUsage?.(worker, usage);
            },
            drainSteerings: () => {
              const queued = this.steerings.get(worker.id) ?? [];
              this.steerings.set(worker.id, []);
              return queued;
            },
            onProgress: (phase) => {
              if (this.finished.has(worker.id) || controller.signal.aborted) return;
              this.updatePhase(worker, phase);
            },
          }),
      );

      if (controller.signal.aborted) {
        throw new Error("worker aborted");
      }

      worker.route = result.route;
      if (result.messages) worker.history = result.messages;
      worker.status = "finalizing";
      if (input.outputJsonSchema) {
        try {
          worker.structuredOutput = parseStructuredJson(result.output);
        } catch (error) {
          worker.status = "failed";
          worker.error = {
            code: "invalid_json_output",
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (controller.signal.aborted) {
        throw new Error("worker aborted");
      }
      if (worker.status === "finalizing") worker.status = "completed";
      worker.result = SubagentResultSchema.parse({
        id: worker.id,
        state: worker.status === "completed" ? "completed" : "failed",
        output: result.output,
        usage: worker.usage ?? result.usage,
        diff: result.diff,
        files_changed: result.filesChanged ?? [],
        branch: result.branch,
        worktree_path: worker.worktreePath,
        error: worker.error,
        started_at: startedAt,
        finished_at: Date.now(),
      });
    } catch (error) {
      if (this.finished.has(worker.id)) return;
      const aborted = controller.signal.aborted || (worker.status as string) === "aborted";
      const route = (error as { route?: SubagentRouteInfo } | undefined)?.route;
      if (route) worker.route = route;
      worker.status = aborted ? "aborted" : "failed";
      worker.error = {
        code: aborted
          ? "aborted"
          : error instanceof SubagentTurnLimitError
            ? "turn_limit_exceeded"
            : error instanceof SubagentTokenBudgetError
              ? "token_budget_exceeded"
              : "executor_failed",
        message: error instanceof Error ? error.message : String(error),
      };
      if (!worker.result) {
        worker.result = SubagentResultSchema.parse({
          id: worker.id,
          state: aborted ? "aborted" : "failed",
          output: worker.transcript.slice(-10).join("\n"),
          error: worker.error,
          usage: worker.usage,
          worktree_path: worker.worktreePath,
          started_at: startedAt,
          finished_at: Date.now(),
        });
      }
    } finally {
      const budgetReached = worker.error?.code === "turn_limit_exceeded" || worker.error?.code === "token_budget_exceeded";
      if ((worker.status === "failed" || worker.status === "aborted") && !budgetReached) {
        await this.discardFailedWorktree(worker);
      }
      if (!this.finished.has(worker.id)) worker.updatedAt = Date.now();
    }
  }

  private spawnTool(): AgentTool {
    const manager = this;
    return {
      name: "spawn_subagents",
      get description() {
        return [
          "Delegate self-contained tasks to separate worker contexts (max 8 per batch).",
          "background (default) returns ids immediately; results arrive at the next model step or persist for the next turn. Excess workers queue at the shared concurrency limit.",
          "parallel waits for the batch; chain runs dependencies in order, substituting {previous} with the prior result.",
          "Use task_list for status, task_wait with ids when blocked, task_cancel to stop, and task_merge with worker id after reviewing isolated changes.",
          "Writes default to isolated worktrees; chain defaults to shared files. Read-only specialists skip worktrees. Background never auto-merges; merge applies only to blocking modes.",
          "Give each task paths, acceptance, and constraints: workers do not see this conversation. continue_from resumes a finished worker's conversation history (completed, failed, timed out, or aborted); merge its isolated files first if needed.",
          manager.routingGuidance?.(),
        ].filter(Boolean).join(" ");
      },
      parameters: z.object({
        tasks: z
          .array(
            z.object({
              id: z.string().min(1).optional(),
              agent: z.string().min(1).optional(),
              description: z.string().min(1).optional(),
              task: z.string().min(1),
              mode: z.enum(["plan", "build", "ultrawork"]).optional(),
              role_model: z.enum(["main", "fast", "advisor"]).optional(),
              provider: z.string().min(1).optional(),
              model: z.string().min(1).optional(),
              outputJsonSchema: z.record(z.string(), z.unknown()).optional(),
              writeIsolation: z.boolean().optional(),
              skills: z.array(z.string().min(1)).optional(),
              continue_from: z.string().min(1).optional(),
            }),
          )
          .min(1),
        mode: z.enum(["parallel", "chain", "background"]).default("background"),
        merge: z.boolean().default(false),
      }),
      readOnly: false,
      execute: async (args, context) => {
        const request = args as {
          tasks: Array<{
            id?: string;
            agent?: string;
            description?: string;
            task: string;
            mode?: AgentMode;
            role_model?: "main" | "fast" | "advisor";
            provider?: string;
            model?: string;
            outputJsonSchema?: JsonSchemaObject;
            writeIsolation?: boolean;
            skills?: string[];
            continue_from?: string;
          }>;
          mode: SubagentBatchMode | "background";
          merge: boolean;
        };
        const tasks = request.tasks.map((entry) => ({
          id: entry.id,
          agent: entry.agent,
          description: entry.description,
          task: entry.task,
          mode: entry.mode,
          roleModel: entry.role_model,
          provider: entry.provider,
          model: entry.model,
          outputJsonSchema: entry.outputJsonSchema,
          writeIsolation: entry.writeIsolation,
          skills: entry.skills,
          continueFrom: entry.continue_from,
        }));
        if (request.mode === "background") {
          if (request.merge) {
            throw new Error(
              "background mode does not merge automatically. Use parallel mode or the task board when the work needs review and task_merge.",
            );
          }
          const workers = this.spawnBackground(tasks, { signal: context?.signal });
          return [
            `started ${workers.length} background worker(s):`,
            ...workers.map(
              (worker) =>
                `- ${worker.id} (${worker.agent ?? "default"}) ${worker.status}${worker.description ? `: ${worker.description}` : ""}`,
            ),
            "Continue independent work. Use task_wait with these ids only when blocked, and review required results before your final answer. Isolated changes require task_merge after review.",
          ].join("\n");
        }
        const batch = await this.spawnBatch(tasks, {
          mode: request.mode,
          merge: request.merge,
          signal: context?.signal,
        });

        const sections = batch.results.map((result) => {
          const worker = this.workers.get(result.id);
          if (worker) return formatSubagentResult(worker);
          const lines = [`# subagent ${result.id} (${result.state})`];
          lines.push(result.error ? `${result.output}\nerror: ${result.error.message}` : result.output);
          return lines.join("\n");
        });
        const mergeReport =
          batch.merged.length > 0
            ? [
                "# merged",
                ...batch.merged.map(
                  (entry) =>
                    `- ${entry.workerId}: ${entry.merged ? "merged" : "not merged"}${
                      entry.summary ? ` (${entry.summary})` : ""
                    }`,
                ),
              ].join("\n")
            : "";
        return [...sections, mergeReport].filter(Boolean).join("\n\n");
      },
    };
  }
}

function buildTaskText(task: string, outputJsonSchema: JsonSchemaObject | undefined): string {
  if (!outputJsonSchema) return task;
  return [
    task,
    "Respond with a single raw JSON value that matches this JSON Schema.",
    "Do not wrap the JSON in Markdown code fences or add prose around it.",
    "Do not use trailing commas. Return one complete JSON object.",
    JSON.stringify(outputJsonSchema),
  ].join("\n\n");
}

/** Longest worker output included in a delivered background result. */
export const BACKGROUND_RESULT_LIMIT = 12_000;

/** Formats a settled worker as a self-contained message for the main agent. */
export function formatSubagentResult(
  worker: SubagentWorkerState,
  limit = BACKGROUND_RESULT_LIMIT,
): string {
  const output = worker.result?.output ?? worker.transcript.slice(-40).join("\n");
  const trimmed =
    output.length > limit
      ? `${output.slice(0, limit)}\n\n[... worker output truncated to ${limit} characters]`
      : output;
  const lines = [
    `# subagent ${worker.id} (${worker.status})${worker.description ? `: ${worker.description}` : ""}`,
  ];
  if (worker.error) lines.push(`error: ${worker.error.message}`);
  const route =
    worker.route ??
    (worker.provider && worker.model
      ? { provider: worker.provider, model: worker.model, fallback: false }
      : undefined);
  if (route) {
    lines.push(
      `model: ${route.provider}/${route.model}${route.fallback ? " (fallback)" : ""}`,
    );
  }
  if (worker.roleModel) lines.push(`role: ${worker.roleModel}`);
  if (worker.mode) lines.push(`mode: ${worker.mode}`);
  if (worker.phase) lines.push(`phase: ${worker.phase}`);
  const durationMs = (worker.result?.finished_at ?? worker.updatedAt) - worker.createdAt;
  if (durationMs > 0) lines.push(`duration: ${(durationMs / 1000).toFixed(1)}s`);
  if (worker.result?.output_path) lines.push(`output: ${worker.result.output_path}`);
  lines.push(trimmed.trim().length > 0 ? trimmed : "(no output)");
  if (worker.result?.files_changed?.length) {
    lines.push(`files: ${worker.result.files_changed.join(", ")}`);
  }
  if (worker.worktreePath) {
    lines.push(
      `worktree: ${worker.worktreePath}${worker.result?.branch ? ` (branch ${worker.result.branch})` : ""}`,
    );
  }
  if (worker.result?.diff) {
    const previewLimit = 4_000;
    const diffText =
      worker.result.diff.length > previewLimit
        ? `${worker.result.diff.slice(0, previewLimit)}\n\n[... diff truncated to ${previewLimit} characters; inspect worktree]`
        : worker.result.diff;
    lines.push(`diff:\n${diffText}`);
  }
  return lines.join("\n");
}

/** A worker with no progress for this long is shown as stalled in the hub. */
export const WORKER_STALL_MS = 60_000;

export function workerIsStalled(
  worker: SubagentWorkerState,
  now = Date.now(),
  thresholdMs = WORKER_STALL_MS,
): boolean {
  if (!["queued", "preparing", "running", "finalizing"].includes(worker.status)) return false;
  return worker.lastProgressAt !== undefined && now - worker.lastProgressAt >= thresholdMs;
}

function isTerminalStatus(status: SubagentState): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "aborted" ||
    status === "timed_out"
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Prepares a worker's conversation history for `continue_from`: bounds total
 * length while retaining the opening prompt/summary and repairs any dangling
 * `tool_use` blocks without matching `tool_result` responses.
 */
export function sanitizeResumedHistory(messages: readonly Message[], maxMessages = 120): Message[] {
  const cloneMessage = (message: Message): Message => ({
    ...message,
    content: message.content.map((block) => ({ ...block })),
    ...(message.metadata ? { metadata: { ...message.metadata } } : {}),
  });

  let selected: Message[];
  if (messages.length <= maxMessages || maxMessages < 2) {
    selected = messages.map(cloneMessage);
  } else {
    const head = cloneMessage(messages[0]!);
    let tail = messages.slice(-(maxMessages - 1)).map(cloneMessage);
    while (tail.length > 0 && tail[0]!.role === "tool") {
      tail = tail.slice(1);
    }
    selected = [head, ...tail];
  }

  const repaired: Message[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    const current = selected[index]!;
    repaired.push(current);
    if (current.role !== "assistant") continue;

    const toolUses = current.content.filter((block) => block.type === "tool_use");
    if (toolUses.length === 0) continue;

    const answeredIds = new Set<string>();
    let cursor = index + 1;
    while (cursor < selected.length && selected[cursor]!.role === "tool") {
      const toolMsg = selected[cursor]!;
      repaired.push(toolMsg);
      for (const block of toolMsg.content) {
        if (block.type === "tool_result") answeredIds.add(block.tool_use_id);
      }
      cursor += 1;
    }

    const missing = toolUses.filter((block) => !answeredIds.has(block.id));
    if (missing.length > 0) {
      repaired.push({
        id: `resumed-missing-tool-${current.id}`,
        role: "tool",
        content: missing.map((block) => ({
          type: "tool_result" as const,
          tool_use_id: block.id,
          content: "Previous worker stopped before this tool completed.",
          is_error: true,
        })),
        metadata: { synthetic: true },
      });
    }
    index = cursor - 1;
  }

  return repaired;
}
