import type { ChatToolCallView } from "./app";

const READ_TOOLS = new Set([
  "read_file",
  "read_document",
  "read_database",
  "read_skeleton",
  "diff_view",
  "json_query",
  "inspect_image",
  "read_archive",
  "read_notebook",
]);

const SEARCH_TOOLS = new Set([
  "grep_search",
  "glob_files",
  "lsp_workspace_symbols",
  "symbol_impact_analysis",
  "repo_map",
  "repo_architecture_map",
  "code_find",
  "ast_search",
  "lsp_definition",
  "lsp_references",
  "lsp_hover_type",
]);

const COMMAND_TOOLS = new Set(["shell", "bash", "run_sandbox_script", "execute"]);
const EDIT_GROUP_TOOLS = new Set(["hash_edit", "replace_text", "write_file", "apply_unified_patch"]);

export interface ToolCallGroup {
  key: string;
  kind: "same_tool" | "exploration";
  calls: ChatToolCallView[];
}

export interface ToolGroupMetrics {
  durationMs?: number;
  additions: number;
  deletions: number;
  hasDiffStats: boolean;
  doneCount: number;
  runningCount: number;
  errorCount: number;
}

function isObservationCall(call: ChatToolCallView): boolean {
  return (READ_TOOLS.has(call.name) || SEARCH_TOOLS.has(call.name)) && !call.command && !call.diff;
}

/** Stable grouping key for consecutive same-kind tool calls in transcript TreeViews. */
export function toolGroupKey(call: ChatToolCallView): string | undefined {
  if (call.name === "spawn_subagents" || call.name === "task_wait") return undefined;
  if (call.name === "read_file" || call.name === "grep_search" || call.name === "glob_files") {
    return call.name;
  }
  if (EDIT_GROUP_TOOLS.has(call.name)) return "edit_file";
  if (call.name === "create_file" || call.name === "delete_file" || call.name === "move_file") {
    return call.name;
  }
  if (COMMAND_TOOLS.has(call.name)) return "command";
  return call.name;
}

/**
 * Groups consecutive same-type tool calls into expandable TreeView groups.
 * When `combineExploration` is true, mixed read/search runs merge into a single `exploration` group.
 */
export function groupConsecutiveToolCalls(
  calls: ChatToolCallView[],
  options: { combineExploration?: boolean } = {},
): ToolCallGroup[] {
  const groups: ToolCallGroup[] = [];
  const combineExploration = options.combineExploration === true;
  let index = 0;

  while (index < calls.length) {
    if (combineExploration && isObservationCall(calls[index])) {
      const obsCalls: ChatToolCallView[] = [];
      while (index < calls.length && isObservationCall(calls[index])) {
        obsCalls.push(calls[index]);
        index += 1;
      }
      const firstKey = toolGroupKey(obsCalls[0]);
      const allSameKey =
        firstKey !== undefined && obsCalls.every((item) => toolGroupKey(item) === firstKey);
      groups.push(
        allSameKey
          ? { key: firstKey, kind: "same_tool", calls: obsCalls }
          : { key: "exploration", kind: "exploration", calls: obsCalls },
      );
      continue;
    }

    const call = calls[index];
    const key = toolGroupKey(call);
    if (key === undefined) {
      groups.push({ key: call.name, kind: "same_tool", calls: [call] });
      index += 1;
      continue;
    }

    const batch: ChatToolCallView[] = [call];
    index += 1;
    while (
      index < calls.length &&
      !(combineExploration && isObservationCall(calls[index])) &&
      toolGroupKey(calls[index]) === key
    ) {
      batch.push(calls[index]);
      index += 1;
    }
    groups.push({ key, kind: "same_tool", calls: batch });
  }

  return groups;
}

export function aggregateGroupStatus(calls: ChatToolCallView[]): ChatToolCallView["status"] {
  if (calls.some((call) => call.status === "running")) return "running";
  if (calls.some((call) => call.status === "error")) return "error";
  if (calls.some((call) => call.status === "unavailable")) return "unavailable";
  if (calls.some((call) => call.status === "cancelled")) return "cancelled";
  if (calls.some((call) => call.status === "partial")) return "partial";
  if (calls.length > 0 && calls.every((call) => call.status === "empty")) return "empty";
  if (calls.length > 0 && calls.every((call) => call.status === "ok" || call.status === "empty")) return "ok";
  return undefined;
}

export function aggregateGroupMetrics(calls: ChatToolCallView[]): ToolGroupMetrics {
  let durationSum = 0;
  let hasDuration = false;
  let additions = 0;
  let deletions = 0;
  let hasDiffStats = false;
  let doneCount = 0;
  let runningCount = 0;
  let errorCount = 0;

  for (const call of calls) {
    if (call.durationMs !== undefined) {
      durationSum += call.durationMs;
      hasDuration = true;
    }
    if (call.diff?.additions !== undefined || call.diff?.deletions !== undefined) {
      additions += call.diff.additions ?? 0;
      deletions += call.diff.deletions ?? 0;
      hasDiffStats = true;
    }
    if (call.status === "ok" || call.status === "empty") doneCount += 1;
    else if (call.status === "running") runningCount += 1;
    else if (call.status === "error" || call.status === "unavailable") errorCount += 1;
  }

  return {
    durationMs: hasDuration ? durationSum : undefined,
    additions,
    deletions,
    hasDiffStats,
    doneCount,
    runningCount,
    errorCount,
  };
}

export function observationRuns(calls: ChatToolCallView[]): ChatToolCallView[][] {
  const runs: ChatToolCallView[][] = [];
  let current: ChatToolCallView[] | undefined;
  for (const call of calls) {
    if ((READ_TOOLS.has(call.name) || SEARCH_TOOLS.has(call.name)) && !call.command && !call.diff) {
      if (!current) { current = []; runs.push(current); }
      current.push(call);
    } else {
      current = undefined;
      runs.push([call]);
    }
  }
  return runs;
}

export interface ToolActivity {
  reads: ChatToolCallView[];
  searches: ChatToolCallView[];
  commands: ChatToolCallView[];
  others: ChatToolCallView[];
  total: number;
}

export function groupToolCalls(calls: ChatToolCallView[] = []): ToolActivity {
  const activity: ToolActivity = {
    reads: [],
    searches: [],
    commands: [],
    others: [],
    total: 0,
  };

  for (const call of calls) {
    if (READ_TOOLS.has(call.name)) {
      activity.reads.push(call);
    } else if (SEARCH_TOOLS.has(call.name)) {
      activity.searches.push(call);
    } else if (COMMAND_TOOLS.has(call.name)) {
      activity.commands.push(call);
    } else {
      activity.others.push(call);
    }
  }

  activity.total = activity.reads.length + activity.searches.length + activity.commands.length;
  return activity;
}

export function activitySummary(activity: ToolActivity): string {
  const parts: string[] = [];
  if (activity.reads.length > 0) {
    parts.push(`${activity.reads.length} read${activity.reads.length === 1 ? "" : "s"}`);
  }
  if (activity.searches.length > 0) {
    parts.push(`${activity.searches.length} search${activity.searches.length === 1 ? "" : "es"}`);
  }
  if (activity.commands.length > 0) {
    parts.push(
      `${activity.commands.length} command${activity.commands.length === 1 ? "" : "s"}`,
    );
  }
  return parts.join(" · ");
}

export function activityCalls(activity: ToolActivity): ChatToolCallView[] {
  return [...activity.reads, ...activity.searches, ...activity.commands];
}

export function subagentWaitGroups(calls: ChatToolCallView[]): {
  parents: Map<ChatToolCallView, ChatToolCallView>;
  waits: Map<ChatToolCallView, ChatToolCallView[]>;
} {
  const owners = new Map<string, ChatToolCallView>();
  const parents = new Map<ChatToolCallView, ChatToolCallView>();
  const waits = new Map<ChatToolCallView, ChatToolCallView[]>();
  for (const call of calls) {
    if (call.name === "spawn_subagents") {
      for (const id of call.workerIds ?? []) owners.set(id, call);
    } else if (call.name === "task_wait" && call.workerIds?.length) {
      const parent = owners.get(call.workerIds[0]);
      if (!parent || !call.workerIds.every((id) => owners.get(id) === parent)) continue;
      parents.set(call, parent);
      const children = waits.get(parent) ?? [];
      children.push(call);
      waits.set(parent, children);
    }
  }
  return { parents, waits };
}
