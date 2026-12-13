import { z } from "zod";

import type { AgentMode } from "../types/schema";
import type { AgentTool, ToolRegistry } from "../tools/registry";
import { currentTurnContext } from "./turn-context";
import type { AgentMessageBus } from "./agent-bus";
import { formatSubagentResult, type SubagentManager } from "./subagent";

export const TaskStateSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "blocked",
  "cancelled",
]);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TaskRoleSchema = z.enum(["main", "fast", "advisor"]);
export type TaskRole = z.infer<typeof TaskRoleSchema>;

export interface TaskItem {
  id: string;
  title: string;
  task: string;
  agent?: string;
  mode?: AgentMode;
  roleModel?: TaskRole;
  provider?: string;
  model?: string;
  dependsOn: string[];
  writeIsolation: boolean;
  /** Skill allowlist for this task, narrowed by the specialist profile. */
  skills?: string[];
  /** Session that created the task, used for worker cost accounting. */
  parentSessionId?: string;
  state: TaskState;
  workerId?: string;
  result?: string;
  error?: string;
  diff?: string;
  filesChanged: string[];
  merged?: boolean;
  requiresMerge?: boolean;
  mergeSummary?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskCreateInput {
  id?: string;
  title: string;
  task: string;
  agent?: string;
  mode?: AgentMode;
  roleModel?: TaskRole;
  provider?: string;
  model?: string;
  dependsOn?: string[];
  writeIsolation?: boolean;
  skills?: string[];
  parentSessionId?: string;
}

export interface TaskSpawnInput {
  signal?: AbortSignal;
  id: string;
  task: string;
  agent?: string;
  mode?: AgentMode;
  roleModel?: TaskRole;
  provider?: string;
  model?: string;
  writeIsolation: boolean;
  skills?: string[];
  parentSessionId?: string;
}

export interface TaskWorkerOutcome {
  requiresMerge?: boolean;
  output?: string;
  error?: string;
  diff?: string;
  filesChanged?: string[];
}

export interface TaskSpawnHandle {
  workerId: string;
  done: Promise<TaskWorkerOutcome>;
}

export type TaskSpawner = (input: TaskSpawnInput) => TaskSpawnHandle;
export type TaskCanceller = (workerId: string) => boolean;
export type TaskMerger = (workerId: string) => Promise<{
  success: boolean;
  diffSummary: string;
  conflicts: string[];
}>;

export interface TaskStore {
  loadTasks(): TaskItem[];
  saveTask(task: TaskItem): void;
  deleteTask(id: string): void;
}

export interface TaskBoardOptions {
  spawner: TaskSpawner;
  canceller?: TaskCanceller;
  merger?: TaskMerger;
  maxConcurrent?: number;
  /** Upper bound for tasks held by the board at once. */
  maxTasks?: number;
  /** Wait for background subagents that are not board tasks. */
  waitForSubagents?: (signal?: AbortSignal) => Promise<void>;
  subagents?: SubagentManager;
  agentBus?: AgentMessageBus;
  onUpdate?: (task: TaskItem) => void;
  store?: TaskStore;
}

const RESULT_EXCERPT = 400;
const CHAIN_RESULT_LIMIT = 12_000;

interface TaskCancellationGroup {
  signal: AbortSignal;
  ids: Set<string>;
  abort: () => void;
}

export class TaskBoard {
  private readonly tasks = new Map<string, TaskItem>();
  private readonly spawner: TaskSpawner;
  private readonly canceller: TaskCanceller | undefined;
  private readonly merger: TaskMerger | undefined;
  private readonly maxConcurrent: number;
  private readonly maxTasks: number;
  private readonly waitForSubagents: ((signal?: AbortSignal) => Promise<void>) | undefined;
  private readonly subagents?: SubagentManager;
  private readonly agentBus?: AgentMessageBus;
  private readonly onUpdate: ((task: TaskItem) => void) | undefined;
  private readonly store: TaskStore | undefined;
  private active = 0;
  private counter = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly cancellationGroups = new Map<string, TaskCancellationGroup>();

  constructor(options: TaskBoardOptions) {
    this.spawner = options.spawner;
    this.canceller = options.canceller;
    this.merger = options.merger;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 3);
    this.maxTasks = Math.max(1, options.maxTasks ?? 10);
    this.waitForSubagents = options.waitForSubagents;
    this.subagents = options.subagents;
    this.agentBus = options.agentBus;
    this.onUpdate = options.onUpdate;
    this.store = options.store;
    if (this.store) this.hydrate(this.store.loadTasks());
  }

  private hydrate(tasks: TaskItem[]): void {
    for (const task of tasks) {
      const restored: TaskItem = {
        ...task,
        dependsOn: [...task.dependsOn],
        filesChanged: [...task.filesChanged],
      };
      if (restored.state === "running") {
        restored.state = "pending";
        restored.workerId = undefined;
        restored.error = "worker was interrupted by a restart; queued for dispatch";
        restored.updatedAt = Date.now();
        this.store?.saveTask(restored);
      }
      this.tasks.set(restored.id, restored);
    }
    this.counter = Math.max(this.counter, this.tasks.size);
    this.refreshBlocked();
  }

  private persist(task: TaskItem): void {
    if (!this.tasks.has(task.id)) return;
    this.store?.saveTask(task);
  }

  remove(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.state === "running" && task.workerId) this.canceller?.(task.workerId);
    this.tasks.delete(id);
    this.releaseCancellation(id);
    this.store?.deleteTask(id);
    this.refreshBlocked();
    return true;
  }

  add(input: TaskCreateInput | TaskCreateInput[], signal?: AbortSignal): TaskItem[] {
    signal?.throwIfAborted();
    const requests = Array.isArray(input) ? input : [input];
    const held = [...this.tasks.values()].filter(
      (task) => task.state !== "completed" && task.state !== "cancelled",
    ).length;
    if (held + requests.length > this.maxTasks) {
      throw new Error(
        `too many tasks (${held + requests.length}). The limit is ${this.maxTasks}; complete or cancel existing tasks first.`,
      );
    }
    const created: TaskItem[] = [];

    for (const request of requests) {
      const id = request.id ?? `task-${Date.now().toString(36)}-${++this.counter}`;
      if (!/^[A-Za-z0-9._-]+$/.test(id)) {
        throw new Error(`invalid task id "${id}": use letters, digits, dots, underscores, or dashes`);
      }
      if (this.tasks.has(id)) throw new Error(`task "${id}" already exists`);

      const now = Date.now();
      const item: TaskItem = {
        id,
        title: request.title,
        task: request.task,
        agent: request.agent,
        mode: request.mode ?? currentTurnContext()?.mode ?? "build",
        roleModel: request.roleModel,
        provider: request.provider,
        model: request.model,
        dependsOn: request.dependsOn ?? [],
        writeIsolation: request.writeIsolation ?? true,
        skills: request.skills ?? [],
        parentSessionId: request.parentSessionId ?? currentTurnContext()?.sessionId,
        state: "pending",
        filesChanged: [],
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(id, item);
      created.push(item);
    }

    for (const item of created) {
      for (const dependency of item.dependsOn) {
        if (dependency === item.id) {
          item.state = "blocked";
          item.error = "a task cannot depend on itself";
        } else if (!this.tasks.has(dependency)) {
          item.state = "blocked";
          item.error = `unknown dependency "${dependency}"`;
        }
      }
    }

    this.blockCycles(created);

    for (const item of created) this.persist(item);
    if (signal) this.bindCancellation(created, signal);
    return created;
  }

  private bindCancellation(tasks: TaskItem[], signal: AbortSignal): void {
    const group: TaskCancellationGroup = {
      signal,
      ids: new Set(tasks.filter((task) => task.state === "pending").map((task) => task.id)),
      abort: () => {
        // One turn can create several groups; cancel them before dispatching again.
        const ownedIds = [...this.cancellationGroups]
          .filter(([, owner]) => owner.signal === signal)
          .map(([id]) => id);
        for (const id of ownedIds) {
          const task = this.tasks.get(id);
          if (task && task.state !== "completed" && task.state !== "cancelled") {
            this.markCancelled(task);
          }
        }
        this.refreshBlocked();
        this.dispatch();
      },
    };
    for (const id of group.ids) this.cancellationGroups.set(id, group);
    if (group.ids.size === 0) return;
    signal.addEventListener("abort", group.abort, { once: true });
    if (signal.aborted) group.abort();
  }

  private releaseCancellation(id: string): void {
    const group = this.cancellationGroups.get(id);
    if (!group) return;
    this.cancellationGroups.delete(id);
    group.ids.delete(id);
    if (group.ids.size === 0) group.signal.removeEventListener("abort", group.abort);
  }

  /** Blocks tasks that depend on each other in a loop, which would never start. */
  private blockCycles(created: TaskItem[]): void {
    const visit = (
      id: string,
      path: string[],
      done: Set<string>,
      stack: Set<string>,
    ): string[] | undefined => {
      if (stack.has(id)) {
        const start = path.indexOf(id);
        return [...path.slice(start), id];
      }
      if (done.has(id)) return undefined;
      const task = this.tasks.get(id);
      if (!task) return undefined;
      done.add(id);
      stack.add(id);
      path.push(id);
      for (const dependency of task.dependsOn) {
        const cycle = visit(dependency, path, done, stack);
        if (cycle) return cycle;
      }
      path.pop();
      stack.delete(id);
      return undefined;
    };

    for (const item of created) {
      const cycle = visit(item.id, [], new Set(), new Set());
      if (!cycle) continue;
      for (const id of cycle) {
        const task = this.tasks.get(id);
        if (!task || task.state !== "pending") continue;
        task.state = "blocked";
        task.error = `dependency cycle: ${cycle.join(" -> ")}`;
        task.updatedAt = Date.now();
      }
    }
  }

  list(): TaskItem[] {
    return [...this.tasks.values()].sort((left, right) => left.createdAt - right.createdAt);
  }

  get(id: string): TaskItem | undefined {
    return this.tasks.get(id);
  }

  summary(): { total: number; completed: number; running: number; blocked: number; failed: number } {
    const items = this.list();
    return {
      total: items.length,
      completed: items.filter((item) => item.state === "completed").length,
      running: items.filter((item) => item.state === "running").length,
      blocked: items.filter((item) => item.state === "blocked").length,
      failed: items.filter((item) => item.state === "failed").length,
    };
  }

  dispatch(): number {
    this.refreshBlocked();
    let started = 0;

    while (this.active < this.maxConcurrent) {
      const next = this.list().find((task) => task.state === "pending" && this.dependenciesComplete(task));
      if (!next) break;
      this.startTask(next);
      started += 1;
    }

    this.refreshBlocked();
    return started;
  }

  cancel(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.state === "completed" || task.state === "cancelled") return false;

    this.markCancelled(task);
    this.refreshBlocked();
    this.dispatch();
    return true;
  }

  cancelByWorker(workerId: string): number {
    const tasks = this.list().filter(
      (task) =>
        task.workerId === workerId &&
        task.state !== "completed" &&
        task.state !== "cancelled",
    );
    for (const task of tasks) this.markCancelled(task);
    if (tasks.length > 0) {
      this.refreshBlocked();
      this.dispatch();
    }
    return tasks.length;
  }

  cancelAll(): number {
    const tasks = this.list().filter(
      (task) => task.state !== "completed" && task.state !== "cancelled",
    );
    for (const task of tasks) this.markCancelled(task);
    if (tasks.length > 0) {
      this.refreshBlocked();
      this.dispatch();
    }
    return tasks.length;
  }

  private markCancelled(task: TaskItem): void {
    if (task.state === "running" && task.workerId) {
      this.canceller?.(task.workerId);
    }
    task.state = "cancelled";
    this.releaseCancellation(task.id);
    task.error = task.error ?? "cancelled by user";
    task.updatedAt = Date.now();
    this.onUpdate?.(task);
    this.persist(task);
  }

  registerTools(registry: ToolRegistry): void {
    registry.register(this.createTool());
    registry.register(this.listTool());
    registry.register(this.dispatchTool());
    registry.register(this.cancelTool());
    registry.register(this.mergeTool());
    registry.register(this.waitTool());
  }

  async waitForIdle(signal?: AbortSignal): Promise<void> {
    this.dispatch();
    if (this.active === 0 || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", finish);
        const index = this.idleWaiters.indexOf(finish);
        if (index >= 0) this.idleWaiters.splice(index, 1);
        resolve();
      };
      this.idleWaiters.push(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  async merge(id: string): Promise<string> {
    const task = this.tasks.get(id);
    if (!task) return this.subagents ? this.subagents.mergeWorker(id) : `unknown task "${id}"`;
    if (!this.ownsTask(task)) return `unknown task "${id}" in this session`;
    if (!task.workerId) return `task "${id}" has no worker to merge`;
    if (task.state !== "completed") return `task "${id}" is ${task.state}; only completed tasks can be merged`;
    if (!this.merger) return "merging is not configured";

    try {
      const result = await this.merger(task.workerId);
      task.merged = result.success;
      task.mergeSummary = result.success ? result.diffSummary : `conflicts: ${result.conflicts.join(", ")}`;
      task.updatedAt = Date.now();
      this.onUpdate?.(task);
      this.persist(task);
      if (result.success) this.dispatch();
      return result.success
        ? `merged ${id}: ${result.diffSummary.length > 0 ? result.diffSummary : "no changes"}`
        : `merge failed for ${id}: ${result.conflicts.length > 0 ? result.conflicts.join(", ") : "unknown conflict"}`;
    } catch (error) {
      return `merge failed for ${id}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private dependenciesComplete(task: TaskItem): boolean {
    return task.dependsOn.every((id) => {
      const dependency = this.tasks.get(id);
      return dependency?.state === "completed" &&
        (!this.requiresMerge(dependency) || dependency.merged === true);
    });
  }

  private requiresMerge(task: TaskItem): boolean {
    return task.requiresMerge ?? (task.writeIsolation && task.mode !== "plan");
  }

  private refreshBlocked(): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const task of this.tasks.values()) {
        if (task.state !== "pending") continue;
        const broken = task.dependsOn.find((dependency) => {
          const dependencyTask = this.tasks.get(dependency);
          if (!dependencyTask) return true;
          return (
            dependencyTask.state === "failed" ||
            dependencyTask.state === "blocked" ||
            dependencyTask.state === "cancelled"
          );
        });
        if (broken) {
          task.state = "blocked";
          this.releaseCancellation(task.id);
          task.error = `dependency "${broken}" did not complete`;
          task.updatedAt = Date.now();
          this.onUpdate?.(task);
          this.persist(task);
          changed = true;
        }
      }
    }
  }

  /**
   * Replaces {previous} with the last dependency result and {result:<id>} with a
   * named dependency result, so a chain of tasks can pass work forward.
   */
  private renderTaskText(task: TaskItem): string {
    let text = task.task;
    const previousId = task.dependsOn[task.dependsOn.length - 1];
    if (previousId && text.includes("{previous}")) {
      text = text.split("{previous}").join(this.dependencyResult(previousId));
    }
    for (const dependencyId of task.dependsOn) {
      const token = `{result:${dependencyId}}`;
      if (text.includes(token)) {
        text = text.split(token).join(this.dependencyResult(dependencyId));
      }
    }
    return text;
  }

  private dependencyResult(taskId: string): string {
    const dependency = this.tasks.get(taskId);
    const value = dependency?.result ?? "";
    if (value.length === 0) return "(no result from " + taskId + ")";
    return value.length > CHAIN_RESULT_LIMIT
      ? `${value.slice(0, CHAIN_RESULT_LIMIT)}\n\n[... result truncated to fit the next task]`
      : value;
  }

  private startTask(task: TaskItem): void {
    task.state = "running";
    task.updatedAt = Date.now();
    this.active += 1;
    this.persist(task);

    let handle: TaskSpawnHandle;
    try {
      handle = this.spawner({
        id: task.id,
        task: this.renderTaskText(task),
        agent: task.agent,
        mode: task.mode,
        roleModel: task.roleModel,
        provider: task.provider,
        model: task.model,
        writeIsolation: task.writeIsolation,
        skills: task.skills,
        parentSessionId: task.parentSessionId,
        signal: this.cancellationGroups.get(task.id)?.signal,
      });
    } catch (error) {
      this.active = Math.max(0, this.active - 1);
      task.state = "failed";
      this.releaseCancellation(task.id);
      task.error = error instanceof Error ? error.message : String(error);
      task.updatedAt = Date.now();
      this.onUpdate?.(task);
      this.persist(task);
      return;
    }

    task.workerId = handle.workerId;
    this.onUpdate?.(task);
    this.persist(task);

    void handle.done
      .then((outcome) => {
        if (task.state !== "cancelled") {
          task.state = outcome.error ? "failed" : "completed";
          task.result = outcome.output;
          task.error = outcome.error;
          task.diff = outcome.diff;
          task.filesChanged = outcome.filesChanged ?? [];
          task.requiresMerge = outcome.requiresMerge;
        }
        task.updatedAt = Date.now();
        this.onUpdate?.(task);
        this.persist(task);
      })
      .catch((error: unknown) => {
        if (task.state !== "cancelled") {
          task.state = "failed";
          task.error = error instanceof Error ? error.message : String(error);
        }
        task.updatedAt = Date.now();
        this.onUpdate?.(task);
        this.persist(task);
      })
      .finally(() => {
        this.releaseCancellation(task.id);
        this.active = Math.max(0, this.active - 1);
        this.dispatch();
        if (this.active === 0) {
          for (const resolve of this.idleWaiters.splice(0)) resolve();
        }
      });
  }

  private createTool(): AgentTool {
    return {
      name: "task_create",
      description:
        [
          "Create tasks on the multi-agent board. Each task becomes a subagent worker with its own context, optionally isolated in a git worktree and routed to a model role or provider/model.",
          "Use depends_on to build a DAG, and write {previous} or {result:<task-id>} inside a task to hand a dependency result to it, which turns a chain of tasks into a pipeline.",
          "Dependents of isolated workers wait for you to review and task_merge their dependencies. Shared-workspace tasks see earlier writes directly.",
          "Include every file path and decision the worker needs. Tasks start automatically unless auto_start is false.",
        ].join(" "),
      parameters: z.object({
        tasks: z
          .array(
            z.object({
              id: z.string().min(1).optional(),
              title: z.string().min(1),
              task: z.string().min(1),
              agent: z.string().min(1).optional(),
              depends_on: z.array(z.string().min(1)).default([]),
              role_model: TaskRoleSchema.optional(),
              provider: z.string().min(1).optional(),
              model: z.string().min(1).optional(),
              write_isolation: z.boolean().default(true),
              skills: z.array(z.string().min(1)).optional(),
            }),
          )
          .min(1),
        auto_start: z.boolean().default(true),
      }),
      readOnly: false,
      execute: (args, context) => {
        const request = args as {
          tasks: Array<{
            id?: string;
            title: string;
            task: string;
            agent?: string;
            depends_on: string[];
            role_model?: TaskRole;
            provider?: string;
            model?: string;
            write_isolation: boolean;
            skills?: string[];
          }>;
          auto_start: boolean;
        };

        const created = this.add(
          request.tasks.map((entry) => ({
            id: entry.id,
            title: entry.title,
            task: entry.task,
            agent: entry.agent,
            roleModel: entry.role_model,
            provider: entry.provider,
            model: entry.model,
            dependsOn: entry.depends_on,
            writeIsolation: entry.write_isolation,
            skills: entry.skills,
          })),
          context?.signal,
        );

        const started = request.auto_start ? this.dispatch() : 0;
        const lines = created.map(
          (task) => `- ${task.id} [${task.state}] ${task.title}${task.dependsOn.length > 0 ? ` after ${task.dependsOn.join(", ")}` : ""}`,
        );
        return [`created ${created.length} task(s), started ${started}`, ...lines].join("\n");
      },
    };
  }

  private listTool(): AgentTool {
    return {
      name: "task_list",
      description: "List this session's tasks and background workers, including state, dependencies, worker ids, worktrees, and output artifacts.",
      parameters: z.object({}),
      readOnly: true,
      concurrency: "shared",
      execute: () => this.formatActivity(),
    };
  }

  private formatList(): string {
    const items = this.list().filter((task) => this.ownsTask(task));
    if (items.length === 0) return "task board is empty";
    return items
      .map((task) => {
        const deps = task.dependsOn.length > 0 ? ` after ${task.dependsOn.join(", ")}` : "";
        const mode = task.mode ? ` mode=${task.mode}` : "";
        const skills = task.skills && task.skills.length > 0 ? ` skills=${task.skills.join(",")}` : "";
        const worker = task.workerId ? ` worker=${task.workerId}` : "";
        const files = task.filesChanged.length > 0 ? ` files=${task.filesChanged.join(",")}` : "";
        const result = task.result
          ? `\n  result: ${task.result.slice(0, RESULT_EXCERPT).replace(/\n/g, " ")}`
          : task.error
            ? `\n  error: ${task.error}`
            : "";
        const merged = task.merged === undefined ? "" : task.merged ? " merged" : " merge-failed";
        const waiting = task.state === "pending" ? task.dependsOn.filter((id) => {
          const dependency = this.tasks.get(id);
          return dependency?.state === "completed" && this.requiresMerge(dependency) && dependency.merged !== true;
        }) : [];
        const mergeWait = waiting.length > 0
          ? `\n  waiting for review and task_merge: ${waiting.join(", ")}`
          : "";
        return `- ${task.id} [${task.state}] ${task.title}${deps}${mode}${skills}${worker}${files}${merged}${result}${mergeWait}`;
      })
      .join("\n");
  }

  private formatActivity(): string {
    const boardWorkers = new Set(this.list().map((task) => task.workerId));
    const workers = this.subagents?.listOwnedWorkers().filter((worker) => !boardWorkers.has(worker.id)) ?? [];
    return [this.formatList(), ...workers.map((worker) =>
      `- ${worker.id} [${worker.status}] ${worker.description ?? worker.agent ?? "worker"}${worker.phase ? ` (${worker.phase})` : ""}${worker.worktreePath ? ` worktree=${worker.worktreePath}` : ""}${worker.result?.output_path ? ` output=${worker.result.output_path}` : ""}${worker.error ? ` error=${worker.error.message}` : ""}`,
    )].join("\n");
  }

  private ownsTask(task: TaskItem): boolean {
    const context = currentTurnContext();
    return !context || task.parentSessionId === context.sessionId;
  }

  private formatWaitResults(workers: ReturnType<SubagentManager["listWorkers"]>): string {
    const runId = currentTurnContext()?.runId;
    return workers.map((worker) => worker.background && runId && worker.parentRunId === runId
      ? `${worker.id} [${worker.status}]: result delivered to this turn.`
      : formatSubagentResult(worker)).join("\n\n");
  }

  private waitTool(): AgentTool {
    return {
      name: "task_wait",
      description:
        "Wait only when blocked. ids selects worker or task ids in this session. wait_for=any (default) returns the first result; all waits for every selected result. Returns after timeout_seconds (default 30, max 60) without stopping workers. Pending isolated dependencies require review and task_merge before they can run.",
      parameters: z.object({
        ids: z.array(z.string().min(1)).min(1).optional(),
        wait_for: z.enum(["any", "all"]).default("any"),
        timeout_seconds: z.number().positive().max(60).default(30),
      }),
      readOnly: true,
      concurrency: "shared",
      execute: async (args, context) => {
        const request = args as { ids?: string[]; wait_for: "any" | "all"; timeout_seconds: number };
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), request.timeout_seconds * 1000);
        const signal = context?.signal
          ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal;
        const waitController = new AbortController();
        const questionController = new AbortController();
        const waitSignal = AbortSignal.any([signal, waitController.signal]);
        const questionSignal = AbortSignal.any([signal, questionController.signal]);
        try {
          let output = "";
          const ids = request.ids?.flatMap((id) => {
            const task = this.tasks.get(id);
            if (task && !this.ownsTask(task)) throw new Error(`unknown task "${id}" in this session`);
            return task ? (task.workerId ? [task.workerId] : []) : [id];
          });
          const sessionId = currentTurnContext()?.sessionId ?? "default";

          const runWait = async () => {
            if (this.subagents) {
              if (request.wait_for === "all" && !ids && currentTurnContext()?.mode !== "plan") {
                await Promise.all([
                  this.waitForIdle(waitSignal),
                  this.subagents.waitForWorkers({ waitFor: "all", signal: waitSignal }).then((workers) => {
                    output = this.formatWaitResults(workers);
                  }),
                ]);
              } else {
                const workers = await this.subagents.waitForWorkers({ ids, waitFor: request.wait_for, signal: waitSignal });
                output = this.formatWaitResults(workers);
              }
            } else {
              await Promise.all([
                this.waitForIdle(waitSignal),
                this.waitForSubagents?.(waitSignal) ?? Promise.resolve(),
              ]);
            }
            return { kind: "done" as const };
          };

          const waitPromise = runWait();
          waitPromise.catch(() => {});

          if (this.agentBus) {
            const questionPromise = this.agentBus
              .waitForQuestion(sessionId, ids, questionSignal)
              .then((question) => (question ? { kind: "question" as const, question } : undefined));
            const winner = await Promise.race([
              waitPromise,
              questionPromise.then((result) => result ?? new Promise<never>(() => {})),
            ]);
            if (winner.kind === "question") {
              waitController.abort();
              const q = winner.question;
              return [
                `Worker ${q.from} asked a question (question_id=${q.id}):`,
                q.body,
                `Reply with agent_send_message(to="${q.from}", reply_to="${q.id}", message="...") and call task_wait again if needed.`,
                this.formatActivity(),
              ]
                .filter(Boolean)
                .join("\n\n");
            }
          } else {
            await waitPromise;
          }

          return [deadline.signal.aborted ? "Wait timed out; workers keep running." : "", output, this.formatActivity()]
            .filter(Boolean).join("\n\n");
        } finally {
          questionController.abort();
          waitController.abort();
          clearTimeout(timer);
        }
      },
    };
  }

  private dispatchTool(): AgentTool {
    return {
      name: "task_dispatch",
      description:
        "Start pending tasks whose dependencies are complete and, for isolated work, merged after review, up to the concurrency limit.",
      parameters: z.object({}),
      readOnly: false,
      execute: () => {
        const started = this.dispatch();
        const summary = this.summary();
        return `started ${started} task(s). ${summary.running} running, ${summary.completed}/${summary.total} completed, ${summary.blocked} blocked.`;
      },
    };
  }

  private cancelTool(): AgentTool {
    return {
      name: "task_cancel",
      description: "Cancel a pending or running task. Dependents become blocked.",
      parameters: z.object({
        id: z.string().min(1),
      }),
      readOnly: false,
      execute: (args) => {
        const { id } = args as { id: string };
        const worker = this.subagents?.listOwnedWorkers().find((entry) => entry.id === id);
        const task = this.tasks.get(id);
        const cancelled = task ? this.ownsTask(task) && this.cancel(id)
          : worker ? this.canceller?.(id) ?? this.subagents!.stop(id) : false;
        return cancelled ? `cancelled task ${id}` : `task ${id} was not running or does not exist`;
      },
    };
  }

  private mergeTool(): AgentTool {
    return {
      name: "task_merge",
      description:
        "After reviewing a completed task or background worker, merge its branch and remove its worktree. id accepts a task id or worker id. A successful task merge starts ready dependents. Returns the diff summary or conflicting files.",
      parameters: z.object({
        id: z.string().min(1),
      }),
      readOnly: false,
      execute: (args) => this.merge((args as { id: string }).id),
    };
  }
}
