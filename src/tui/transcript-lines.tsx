import { toolOutputWithReferences } from "../tools/result";
import React from "react";
import { Text } from "ink";

import { toolDisplay } from "../agent/tool-display";
import { DEFAULT_UI_LAYOUT, type UiLayout } from "../types/ui-layout";
import {
  aggregateGroupMetrics,
  aggregateGroupStatus,
  groupConsecutiveToolCalls,
  subagentWaitGroups,
  type ToolCallGroup,
} from "./tool-groups";
import type { ChatEntryView, ChatToolCallView } from "./app";
import { diffPreviewRows, diffRows, formatThinkingDuration } from "./diff-view";
import { formatBytes, formatTokenCount, formatReplyDate } from "./format";
import { hashlinePanelParts, parseHashlineOutput } from "./hashline-format";
import { LAYOUT_PRESETS, type DiffStyle, type ToolTranscriptStyle, type TranscriptStyle } from "./layout";
import { markdownRows } from "./markdown";
import { fitPanelParts, type PanelPart } from "./panel";
import type { RenderRow } from "./rows";
import { PulsingDot, Spinner } from "./spinner";
import { ActivityText } from "./motion";
import { type Theme } from "./theme";
import {
  displayWidth,
  expandTabs,
  fitDisplayText,
  singleLine,
  wrapPreservingWhitespace,
  wrapText,
} from "./text-wrap";

export interface TranscriptRow extends RenderRow {
  entryId?: string;
  clickable?: "activity";
}

export interface BuildTranscriptOptions {
  width: number;
  theme: Theme;
  layout?: UiLayout;
  collapsed: boolean;
  expandedGroups: ReadonlySet<string>;
  thinkingExpanded: boolean;
  /** Show full edit/create diffs instead of the compact preview. */
  diffExpanded?: boolean;
  hideRunningTools?: boolean;
  now?: number;
}

/** Keep auto-scroll live rendering bounded; scrolling up freezes the full entry. */
export const LIVE_TEXT_LIMIT = 12_000;
export const LIVE_TEXT_TAIL_LINES = 180;
export const LIVE_TOOL_LIMIT = 6;

export interface LiveDisplayText {
  text: string;
  truncated: boolean;
}

export function liveDisplayText(text: string): LiveDisplayText {
  const lines = text.split("\n");
  if (text.length <= LIVE_TEXT_LIMIT && lines.length <= LIVE_TEXT_TAIL_LINES) {
    return { text, truncated: false };
  }
  const tail = lines.slice(-LIVE_TEXT_TAIL_LINES).join("\n");
  if (tail.length <= LIVE_TEXT_LIMIT) {
    return { text: tail, truncated: true };
  }
  const cut = tail.slice(-LIVE_TEXT_LIMIT);
  const newline = cut.indexOf("\n");
  return {
    text: newline === -1 ? cut : cut.slice(newline + 1),
    truncated: true,
  };
}

export function visibleLiveToolCalls(entry: ChatEntryView): {
  calls: ChatToolCallView[];
  hidden: number;
} {
  const calls = entry.toolCalls ?? [];
  const liveView = entry.live && !entry.frozenLive;
  if (!liveView || calls.length <= LIVE_TOOL_LIMIT) {
    return { calls, hidden: 0 };
  }
  return {
    calls: calls.slice(-LIVE_TOOL_LIMIT),
    hidden: calls.length - LIVE_TOOL_LIMIT,
  };
}

export function toolOutputLines<T>(
  lines: T[],
  status: ChatToolCallView["status"],
  expanded: boolean,
): T[] {
  if (expanded) return lines;
  if (status === "error") {
    return lines.length <= 6 ? lines : [...lines.slice(0, 3), ...lines.slice(-3)];
  }
  return status === "running" ? lines.slice(-3) : lines.slice(0, 3);
}

function blankRow(key: string): TranscriptRow {
  return { key, node: <Text> </Text> };
}

function plainTextRows(
  text: string,
  width: number,
  theme: Theme,
  keyPrefix: string,
): TranscriptRow[] {
  const safeWidth = Math.max(1, width);
  return text.split("\n").flatMap((line, lineIndex) =>
    wrapPreservingWhitespace(line, safeWidth).map((chunk, chunkIndex) => ({
      key: `${keyPrefix}-${lineIndex}-${chunkIndex}`,
      node: (
        <Text wrap="truncate" color={theme.text}>
          {chunk.length > 0 ? chunk : " "}
        </Text>
      ),
    })),
  );
}

function dividerLine(label: string, width: number): string {
  const safeWidth = Math.max(1, width);
  const center = fitDisplayText(` ${label} `, safeWidth);
  const remaining = Math.max(0, safeWidth - displayWidth(center));
  const left = Math.floor(remaining / 2);
  return `${"─".repeat(left)}${center}${"─".repeat(remaining - left)}`;
}

function statusColor(status: ChatToolCallView["status"], theme: Theme): string {
  if (status === "running") return theme.badge.running;
  if (status === "error" || status === "unavailable") return theme.status.error;
  if (status === "partial") return theme.status.warning;
  return status === "ok" ? theme.status.success : theme.muted;
}

const COMMAND_TOOL_NAMES = new Set(["shell", "bash", "run_sandbox_script", "execute", "bg_start", "bg_logs"]);
const HASHLINE_TOOL_NAMES = new Set(["read_file", "grep_search"]);
const PATH_ONLY_TOOLS = new Set(["read_file", "inspect_image"]);
const displayableDiff = (oldText: string, newText: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(oldText + newText);
const EDIT_TOOL_NAMES = new Set([
  "hash_edit",
  "write_file",
  "create_file",
  "delete_file",
  "move_file",
  "apply_unified_patch",
]);

function editAction(call: ChatToolCallView): "edit" | "create" | "delete" | "move" {
  if (call.diff?.action) return call.diff.action;
  if (call.name === "create_file") return "create";
  if (call.name === "delete_file") return "delete";
  if (call.name === "move_file") return "move";
  return "edit";
}

function editActionLabel(action: "edit" | "create" | "delete" | "move"): string {
  if (action === "create") return "Create";
  if (action === "delete") return "Delete";
  if (action === "move") return "Move";
  return "Edit";
}

function transcriptDiff(
  diff: NonNullable<ChatEntryView["diff"]>,
  width: number,
  theme: Theme,
  style: DiffStyle,
  expanded: boolean,
  showFileHeader = true,
): RenderRow[] {
  return expanded
    ? diffRows(diff.oldText, diff.newText, diff.oldLabel ?? "old", diff.newLabel ?? "new",
      width, theme, diff.unified, undefined, { showFileHeader, style })
    : diffPreviewRows(diff.oldText, diff.newText, width, theme, undefined, undefined, style);
}

function statusBadgeText(
  status: ChatToolCallView["status"],
  toolStyle: ToolTranscriptStyle,
): string | undefined {
  const lower = toolStyle === "pi";
  if (status === "running") return lower ? "running" : "Running";
  if (status === "error") return lower ? "error" : "Error";
  if (status === "cancelled") return lower ? "cancelled" : "Cancelled";
  if (status === "unavailable") return lower ? "unavailable" : "Unavailable";
  if (status === "partial") return lower ? "partial" : "Partial";
  return undefined;
}

function claudeToolName(call: ChatToolCallView, action: "edit" | "create" | "delete" | "move", isCommand: boolean, isEdit: boolean): string {
  if (isCommand) return "Bash";
  if (call.name === "read_file") return "Read";
  if (call.name === "grep_search") return "Grep";
  if (call.name === "glob_files") return "Glob";
  if (call.name === "web_search") return "WebSearch";
  if (call.name === "web_fetch") return "WebFetch";
  if (call.name === "spawn_subagents") return "Agent";
  if (call.name === "task_wait") return "Wait";
  if (isEdit) {
    if (action === "create") return "Write";
    if (action === "delete") return "Delete";
    if (action === "move") return "Move";
    return "Edit";
  }
  return call.label ?? toolDisplay(call.name).label;
}

function toolMetadata(call: ChatToolCallView): {
  isCommand: boolean;
  isEdit: boolean;
  action: "edit" | "create" | "delete" | "move";
  command: string;
  target: string;
  diff?: ChatToolCallView["diff"];
  output?: string;
  failed: boolean;
} {
  const failed = call.status === "error" || call.status === "unavailable" || call.status === "cancelled";
  const output = PATH_ONLY_TOOLS.has(call.name) && !failed
    ? undefined
    : toolOutputWithReferences(call.output, call.outcome);
  const isCommand = COMMAND_TOOL_NAMES.has(call.name) || Boolean(call.command);
  const isEdit = EDIT_TOOL_NAMES.has(call.name) || Boolean(call.diff);
  const action = editAction(call);
  const diff = call.diff && action !== "move" && displayableDiff(call.diff.oldText, call.diff.newText)
    ? call.diff
    : undefined;
  const command = isCommand ? (call.command ?? call.detail ?? "") : "";
  const rawTarget = call.filePath
    ?? call.detail
    ?? (call.name === "task_wait" ? call.workerIds?.join(", ") : undefined)
    ?? (call.argumentsSummary ? call.argumentsSummary : undefined)
    ?? "";
  const target = isCommand ? "" : singleLine(rawTarget);
  return { isCommand, isEdit, action, command, target, diff, output, failed };
}

function formatSingleToolTitle(
  call: ChatToolCallView,
  toolStyle: ToolTranscriptStyle,
  status: ChatToolCallView["status"],
): { title: string; inlineCommand: boolean } {
  const { isCommand, isEdit, action, command, target } = toolMetadata(call);
  const running = status === "running";
  const singleCmd = command && !/[\r\n]/.test(command) ? expandTabs(command) : "";

  if (toolStyle === "claude") {
    const name = claudeToolName(call, action, isCommand, isEdit);
    const arg = isCommand ? singleCmd : target;
    return { title: arg ? `${name}(${arg})` : name, inlineCommand: Boolean(singleCmd) };
  }

  if (toolStyle === "pi") {
    if (isCommand) {
      return {
        title: singleCmd ? `$ ${singleCmd}` : "$ command",
        inlineCommand: Boolean(singleCmd),
      };
    }
    if (call.name === "read_file") return { title: `read${target ? ` ${target}` : " file"}`, inlineCommand: false };
    if (call.name === "grep_search") return { title: `grep${target ? ` ${target}` : " code"}`, inlineCommand: false };
    if (call.name === "glob_files") return { title: `find${target ? ` ${target}` : " files"}`, inlineCommand: false };
    if (isEdit) return { title: `${action}${target ? ` ${target}` : " file"}`, inlineCommand: false };
    const base = (call.label ?? toolDisplay(call.name).label).toLowerCase();
    return { title: target ? `${base} ${target}` : base, inlineCommand: false };
  }

  if (toolStyle === "codex") {
    if (isCommand) {
      return {
        title: `${running ? "Running" : "Ran"}${singleCmd ? ` ${singleCmd}` : " command"}`,
        inlineCommand: Boolean(singleCmd),
      };
    }
    if (call.name === "read_file") return { title: `${running ? "Reading" : "Read"}${target ? ` ${target}` : " file"}`, inlineCommand: false };
    if (call.name === "grep_search") return { title: `${running ? "Searching" : "Searched"}${target ? ` ${target}` : " code"}`, inlineCommand: false };
    if (call.name === "glob_files") return { title: `${running ? "Listing" : "Listed"}${target ? ` ${target}` : " files"}`, inlineCommand: false };
    if (isEdit) {
      const verb = action === "create"
        ? (running ? "Creating" : "Created")
        : action === "delete"
          ? (running ? "Deleting" : "Deleted")
          : action === "move"
            ? (running ? "Moving" : "Moved")
            : (running ? "Editing" : "Edited");
      return { title: `${verb}${target ? ` ${target}` : " file"}`, inlineCommand: false };
    }
    const base = call.label ?? toolDisplay(call.name).label;
    return { title: target ? `${base} ${target}` : base, inlineCommand: false };
  }

  // "tree" (Orchivox default)
  if (isCommand) {
    return {
      title: singleCmd ? `${running ? "Running" : "Run"} $ ${singleCmd}` : `${running ? "Running" : "Run"} command`,
      inlineCommand: Boolean(singleCmd),
    };
  }
  if (call.name === "read_file") return { title: `${running ? "Reading" : "Read"}${target ? ` ${target}` : " file"}`, inlineCommand: false };
  if (call.name === "grep_search") return { title: `${running ? "Searching" : "Search"}${target ? ` ${target}` : " code"}`, inlineCommand: false };
  if (call.name === "glob_files") return { title: `${running ? "Finding" : "Find"}${target ? ` ${target}` : " files"}`, inlineCommand: false };
  if (isEdit) {
    const verb = editActionLabel(action);
    return { title: `${verb}${target ? ` ${target}` : " file"}`, inlineCommand: false };
  }
  const base = call.label ?? toolDisplay(call.name).label;
  return { title: target ? `${base} ${target}` : base, inlineCommand: false };
}

function formatGroupHeader(
  group: ToolCallGroup,
  status: ChatToolCallView["status"],
  toolStyle: ToolTranscriptStyle,
): string {
  const n = group.calls.length;
  const running = status === "running";
  if (group.kind === "exploration") {
    return running ? "Exploring" : "Explored";
  }

  const key = group.key;
  if (toolStyle === "claude") {
    if (key === "read_file") return `Read(${n} files)`;
    if (key === "grep_search") return `Grep(${n} queries)`;
    if (key === "glob_files") return `Glob(${n} patterns)`;
    if (key === "edit_file") return `Edit(${n} files)`;
    if (key === "create_file") return `Write(${n} files)`;
    if (key === "delete_file") return `Delete(${n} files)`;
    if (key === "move_file") return `Move(${n} files)`;
    if (key === "command") return `Bash(${n} commands)`;
    const label = group.calls[0]?.label ?? toolDisplay(group.calls[0]?.name ?? key).label;
    return `${label}(${n})`;
  }

  if (toolStyle === "pi") {
    if (key === "read_file") return `read ${n} files`;
    if (key === "grep_search") return `grep ${n} queries`;
    if (key === "glob_files") return `find ${n} patterns`;
    if (key === "edit_file") return `edit ${n} files`;
    if (key === "create_file") return `create ${n} files`;
    if (key === "delete_file") return `delete ${n} files`;
    if (key === "move_file") return `move ${n} files`;
    if (key === "command") return `$ ${n} commands`;
    const label = (group.calls[0]?.label ?? toolDisplay(group.calls[0]?.name ?? key).label).toLowerCase();
    return `${label} (${n})`;
  }

  if (toolStyle === "codex") {
    if (key === "read_file") return `${running ? "Reading" : "Read"} ${n} files`;
    if (key === "grep_search") return `${running ? "Searching" : "Searched"} ${n} queries`;
    if (key === "glob_files") return `${running ? "Listing" : "Listed"} ${n} patterns`;
    if (key === "edit_file") return `${running ? "Editing" : "Edited"} ${n} files`;
    if (key === "create_file") return `${running ? "Creating" : "Created"} ${n} files`;
    if (key === "delete_file") return `${running ? "Deleting" : "Deleted"} ${n} files`;
    if (key === "move_file") return `${running ? "Moving" : "Moved"} ${n} files`;
    if (key === "command") return `${running ? "Running" : "Ran"} ${n} commands`;
    const label = group.calls[0]?.label ?? toolDisplay(group.calls[0]?.name ?? key).label;
    return `${label} (${n})`;
  }

  // "tree" (Orchivox)
  if (key === "read_file") return `${running ? "Reading" : "Read"} ${n} files`;
  if (key === "grep_search") return `${running ? "Searching" : "Search"} ${n} queries`;
  if (key === "glob_files") return `Find files (${n})`;
  if (key === "edit_file") return `${running ? "Editing" : "Edit"} ${n} files`;
  if (key === "create_file") return `${running ? "Creating" : "Create"} ${n} files`;
  if (key === "delete_file") return `${running ? "Deleting" : "Delete"} ${n} files`;
  if (key === "move_file") return `${running ? "Moving" : "Move"} ${n} files`;
  if (key === "command") return `${running ? "Running" : "Run"} ${n} commands`;
  const label = group.calls[0]?.label ?? toolDisplay(group.calls[0]?.name ?? key).label;
  return `${label} (${n})`;
}

function explorationShortVerb(call: ChatToolCallView): string {
  if (call.name === "read_file") return "Read";
  if (call.name === "grep_search") return "Search";
  if (call.name === "glob_files") return "Find";
  return call.label ?? toolDisplay(call.name).label;
}

function formatChildLabel(call: ChatToolCallView, kind: ToolCallGroup["kind"]): string {
  const { isCommand, command, target } = toolMetadata(call);
  if (kind === "exploration") {
    const verb = explorationShortVerb(call);
    return target ? `${verb} ${target}` : verb;
  }
  if (isCommand) {
    return command ? `$ ${singleLine(expandTabs(command))}` : "$ command";
  }
  return target || call.label || toolDisplay(call.name).label;
}

function toolIconParts(
  toolStyle: ToolTranscriptStyle,
  status: ChatToolCallView["status"],
  statusTint: string,
  theme: Theme,
  pulse: boolean,
  animateTools: boolean | undefined,
): PanelPart[] {
  if (toolStyle === "pi") return [];
  const glyph = toolStyle === "codex" ? "• " : "● ";
  if (pulse) {
    return [{
      text: glyph,
      node: <PulsingDot text={glyph} color={statusTint} bold />,
      color: statusTint,
    }];
  }
  if (status === "running" && animateTools !== false && toolStyle === "tree") {
    return [{
      text: glyph,
      node: <Spinner active color={statusTint} />,
      color: statusTint,
    }];
  }
  const color = status === "running" || status === "error" || status === "unavailable" || status === "ok" || status === "partial"
    ? statusTint
    : theme.muted;
  return [{
    text: glyph,
    node: <Text color={color} bold>{glyph}</Text>,
    color,
  }];
}

function buildSuffixParts(
  theme: Theme,
  options: {
    additions?: number;
    deletions?: number;
    durationMs?: number;
    lspStatus?: string;
  },
): PanelPart[] {
  const parts: PanelPart[] = [];
  if (options.additions !== undefined || options.deletions !== undefined) {
    parts.push({
      text: ` +${options.additions ?? 0}`,
      node: <Text color={theme.diff.added}> +{options.additions ?? 0}</Text>,
      color: theme.diff.added,
    });
    parts.push({
      text: ` -${options.deletions ?? 0}`,
      node: <Text color={theme.diff.removed}> -{options.deletions ?? 0}</Text>,
      color: theme.diff.removed,
    });
  }
  if (options.durationMs !== undefined) {
    const formatted = formatThinkingDuration(options.durationMs);
    parts.push({
      text: ` · ${formatted}`,
      node: <Text color={theme.muted}> · {formatted}</Text>,
      color: theme.muted,
    });
  }
  if (options.lspStatus) {
    parts.push({
      text: ` · lsp:${options.lspStatus}`,
      node: <Text color={theme.muted}> · lsp:{options.lspStatus}</Text>,
      color: theme.muted,
    });
  }
  return parts;
}

function renderInlineRow(key: string, parts: PanelPart[], rowWidth: number, theme: Theme): TranscriptRow {
  return {
    key,
    node: (
      <Text wrap="truncate" color={theme.text}>
        {fitPanelParts(parts, Math.max(1, rowWidth)).parts.map((part, index) => (
          <React.Fragment key={index}>
            {part.node ?? <Text color={part.color}>{part.text}</Text>}
          </React.Fragment>
        ))}
      </Text>
    ),
  };
}

function prefixedSubRows(
  subRows: TranscriptRow[],
  firstPrefix: string,
  restPrefix: string,
  theme: Theme,
  keyPrefix: string,
): TranscriptRow[] {
  return subRows.map((row, index) => {
    const prefix = index === 0 ? firstPrefix : restPrefix;
    return {
      ...row,
      key: `${keyPrefix}-${index}`,
      node: (
        <Text wrap="truncate">
          <Text color={theme.muted}>{prefix}</Text>
          {row.node}
        </Text>
      ),
    };
  });
}

function appendToolDetails(
  call: ChatToolCallView,
  bodyWidth: number,
  collapsed: boolean,
  theme: Theme,
  keyPrefix: string,
  diffExpanded: boolean,
  style: TranscriptStyle,
  firstPrefix: string,
  restPrefix: string,
): TranscriptRow[] {
  const meta = toolMetadata(call);
  const compact = style.tools === "pi" || style.dense === true;
  const isClaude = style.tools === "claude";
  const detailRows: TranscriptRow[] = [];
  const status = call.status;
  const wrapWidth = Math.max(1, bodyWidth);

  const pushLines = (lines: TranscriptRow[]) => {
    for (const line of lines) detailRows.push(line);
  };

  if (meta.command && /[\r\n]/.test(meta.command)) {
    const cmdRows: TranscriptRow[] = [];
    wrapPreservingWhitespace(meta.command, Math.max(1, wrapWidth - 2)).forEach((chunk, index) => {
      const prompt = index === 0 ? "$ " : "  ";
      cmdRows.push({
        key: `${keyPrefix}-cmd-${index}`,
        node: (
          <Text wrap="truncate">
            <Text color={theme.accent} bold>{prompt}</Text>
            <Text color={theme.text}>{chunk}</Text>
          </Text>
        ),
      });
    });
    pushLines(cmdRows);
  }

  if (meta.output) {
    const compactPreview = compact && !diffExpanded && !collapsed && (status === "running" || status === "ok");
    const outputTint = status === "error" ? theme.status.error : theme.muted;
    if (collapsed && !meta.failed) {
      pushLines([{
        key: `${keyPrefix}-output-hidden`,
        node: <Text color={theme.muted} wrap="truncate">output hidden (Ctrl+O to expand)</Text>,
      }]);
    } else {
      const anchored = HASHLINE_TOOL_NAMES.has(call.name)
        ? parseHashlineOutput(meta.output)
        : undefined;
      const rawOutputRows: Array<{ key: string; parts: PanelPart[] }> = [];
      if (anchored) {
        hashlinePanelParts(anchored.lines, { panelWidth: wrapWidth, innerPad: 0, theme }).forEach(
          (parts, index) => {
            rawOutputRows.push({ key: `${keyPrefix}-output-anchored-${index}`, parts });
          },
        );
        if (anchored.notice) {
          wrapPreservingWhitespace(anchored.notice, wrapWidth).forEach((line, index) => {
            rawOutputRows.push({
              key: `${keyPrefix}-output-notice-${index}`,
              parts: [{ text: line, color: theme.muted }],
            });
          });
        }
      } else {
        wrapPreservingWhitespace(meta.output, wrapWidth).forEach((chunk, rowIndex) => {
          rawOutputRows.push({
            key: `${keyPrefix}-output-${rowIndex}`,
            parts: [{ text: chunk || " ", color: outputTint }],
          });
        });
      }
      const visible = compactPreview
        ? status === "running" ? rawOutputRows.slice(-1) : rawOutputRows.slice(0, 1)
        : isClaude && !diffExpanded && status === "ok"
          ? rawOutputRows.slice(0, 2)
          : toolOutputLines(rawOutputRows, status, diffExpanded);
      const renderedRows = visible.map((row) => renderInlineRow(row.key, row.parts, wrapWidth, theme));
      const hidden = rawOutputRows.length - visible.length;
      if (hidden > 0) {
        const moreText = `… ${hidden} more row${hidden === 1 ? "" : "s"} · Ctrl+O to expand`;
        const hint = renderInlineRow(`${keyPrefix}-output-more`, [{ text: moreText, color: theme.muted }], wrapWidth, theme);
        if (status === "running") renderedRows.unshift(hint);
        else if (status === "error") renderedRows.splice(3, 0, hint);
        else renderedRows.push(hint);
      }
      pushLines(renderedRows);
    }
  }

  if (meta.diff) {
    if (collapsed) {
      pushLines([{
        key: `${keyPrefix}-diff-hidden`,
        node: <Text color={theme.muted} wrap="truncate">diff hidden (Ctrl+O to expand)</Text>,
      }]);
    } else {
      const renderedDiff = transcriptDiff({
        ...meta.diff,
        oldLabel: meta.diff.oldLabel ?? `a/${meta.target || "file"}`,
        newLabel: meta.diff.newLabel ?? `b/${meta.target || "file"}`,
        unified: true,
      }, wrapWidth, theme, style.diff, diffExpanded, false);
      pushLines(renderedDiff.map((row, index) => ({ ...row, key: `${keyPrefix}-diff-${index}` })));
    }
  }

  if (detailRows.length === 0) return [];
  return prefixedSubRows(detailRows, firstPrefix, restPrefix, theme, keyPrefix);
}

function toolCallRows(
  call: ChatToolCallView,
  width: number,
  collapsed: boolean,
  theme: Theme,
  keyPrefix: string,
  diffExpanded: boolean,
  presentation: { style: TranscriptStyle; live: boolean; nested?: boolean; waits?: ChatToolCallView[] },
): TranscriptRow[] {
  const { style } = presentation;
  const toolStyle = style.tools;
  const safeWidth = Math.max(1, width);
  const rows: TranscriptRow[] = [];
  const meta = toolMetadata(call);
  const status = call.status === "error" || presentation.waits?.some((wait) => wait.status === "error") ? "error"
    : call.status === "running" || presentation.waits?.some((wait) => wait.status === "running") ? "running" : call.status;
  const statusTint = statusColor(status, theme);
  const pulse = style.pulseMarkers === true && presentation.live && status === "running";
  const { title } = formatSingleToolTitle(call, toolStyle, status);

  const badge = statusBadgeText(status, toolStyle);
  const compact = toolStyle === "pi" || style.dense === true;
  const progress = compact && status !== "running" ? undefined : call.progress;
  const counter = progress ? `${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}` : "";
  const note = compact ? singleLine(progress?.message ?? "") : singleLine(progress?.message ?? "");

  const suffixParts = buildSuffixParts(theme, {
    additions: meta.diff?.additions,
    deletions: meta.diff?.deletions,
    durationMs: call.durationMs,
    lspStatus: call.lspStatus,
  });

  const iconParts = toolIconParts(toolStyle, status, statusTint, theme, pulse, style.animateTools);
  const titleColor = toolStyle === "pi"
    ? (status === "running" || status === "error" || status === "unavailable" || status === "partial" ? statusTint : theme.accent)
    : theme.text;
  const headerParts: PanelPart[] = [
    ...iconParts,
    { text: title, node: <Text bold color={titleColor}>{title}</Text>, color: titleColor },
  ];

  if (badge) {
    const badgeColor = status === "running" ? theme.muted : statusTint;
    headerParts.push({
      text: ` · ${badge}`,
      node: <Text color={badgeColor}> · {badge}</Text>,
      color: badgeColor,
    });
  }
  if (counter) {
    headerParts.push({ text: ` · ${counter}`, color: theme.muted });
  }
  if (note) {
    headerParts.push({ text: ` · ${note}`, color: theme.muted });
  }

  const baseHeaderWidth = headerParts.reduce((sum, part) => sum + displayWidth(part.text), 0);
  const suffixWidth = suffixParts.reduce((sum, part) => sum + displayWidth(part.text), 0);
  const inlineSuffix = suffixParts.length > 0 && baseHeaderWidth + suffixWidth <= safeWidth;
  if (inlineSuffix) headerParts.push(...suffixParts);

  rows.push(renderInlineRow(keyPrefix, headerParts, safeWidth, theme));

  const firstConnector = toolStyle === "claude" ? "  ⎿  " : toolStyle === "pi" ? "  " : "  └ ";
  const restConnector = toolStyle === "claude" ? "     " : toolStyle === "pi" ? "  " : "    ";
  const bodyWidth = Math.max(1, safeWidth - displayWidth(firstConnector));

  if (!inlineSuffix && suffixParts.length > 0) {
    const leadingText = firstConnector;
    const parts: PanelPart[] = [{ text: leadingText, color: theme.muted }, ...suffixParts.map((part, index) => {
      if (index === 0 && part.text.startsWith(" ")) {
        const trimmed = part.text.trimStart();
        return trimmed.startsWith("· ")
          ? { text: trimmed.slice(2), node: <Text color={part.color}>{trimmed.slice(2)}</Text>, color: part.color }
          : { text: trimmed, node: <Text color={part.color}>{trimmed}</Text>, color: part.color };
      }
      return part;
    })];
    rows.push(renderInlineRow(`${keyPrefix}-meta`, parts, safeWidth, theme));
  }

  const detailFirst = rows.length === 1 ? firstConnector : restConnector;
  rows.push(
    ...appendToolDetails(call, bodyWidth, collapsed, theme, keyPrefix, diffExpanded, style, detailFirst, restConnector),
  );

  for (const [index, child] of (presentation.waits ?? []).entries()) {
    const childKey = `${keyPrefix}-wait-${child.id ?? index}`;
    const childRows = toolCallRows(child, Math.max(1, safeWidth - 2), collapsed, theme, childKey, diffExpanded, {
      style, live: presentation.live, nested: true,
    });
    rows.push(...prefixedSubRows(childRows, "  ", "  ", theme, childKey));
  }

  return rows;
}

function toolGroupRows(
  group: ToolCallGroup,
  width: number,
  collapsed: boolean,
  theme: Theme,
  keyPrefix: string,
  diffExpanded: boolean,
  presentation: { style: TranscriptStyle; live: boolean },
): TranscriptRow[] {
  const { style } = presentation;
  const toolStyle = style.tools;
  const safeWidth = Math.max(1, width);
  const status = aggregateGroupStatus(group.calls);
  const metrics = aggregateGroupMetrics(group.calls);
  const statusTint = statusColor(status, theme);
  const pulse = style.pulseMarkers === true && presentation.live && status === "running";
  const headerText = formatGroupHeader(group, status, toolStyle);

  const iconParts = toolIconParts(toolStyle, status, statusTint, theme, pulse, style.animateTools);
  const titleColor = toolStyle === "pi"
    ? (status === "running" || status === "error" || status === "unavailable" || status === "partial" ? statusTint : theme.accent)
    : theme.text;
  const headerParts: PanelPart[] = [
    ...iconParts,
    { text: headerText, node: <Text bold color={titleColor}>{headerText}</Text>, color: titleColor },
  ];

  if (status === "running") {
    if (metrics.doneCount > 0 || metrics.errorCount > 0) {
      const bits: string[] = [];
      if (metrics.runningCount > 0) bits.push(`${metrics.runningCount} running`);
      if (metrics.doneCount > 0) bits.push(`${metrics.doneCount} done`);
      if (metrics.errorCount > 0) bits.push(`${metrics.errorCount} error`);
      const text = ` · ${bits.join(" · ")}`;
      headerParts.push({ text, color: theme.muted });
    } else {
      const badge = statusBadgeText("running", toolStyle);
      headerParts.push({ text: ` · ${badge}`, color: theme.muted });
    }
  } else if (status === "error" || status === "unavailable") {
    const errText = metrics.errorCount > 0
      ? ` · ${metrics.errorCount} error`
      : ` · ${statusBadgeText(status, toolStyle)}`;
    headerParts.push({
      text: errText,
      node: <Text color={theme.status.error}>{errText}</Text>,
      color: theme.status.error,
    });
  } else if (status === "cancelled" || status === "partial") {
    const badge = statusBadgeText(status, toolStyle);
    if (badge) {
      headerParts.push({
        text: ` · ${badge}`,
        node: <Text color={statusTint}> · {badge}</Text>,
        color: statusTint,
      });
    }
  }

  const suffixParts = buildSuffixParts(theme, {
    additions: metrics.hasDiffStats ? metrics.additions : undefined,
    deletions: metrics.hasDiffStats ? metrics.deletions : undefined,
    durationMs: metrics.durationMs,
  });

  const rows: TranscriptRow[] = [
    renderInlineRow(keyPrefix, [...headerParts, ...suffixParts], safeWidth, theme),
  ];

  const branchIndent = 5; // "  ├─ " / "  └─ "
  const childBodyWidth = Math.max(1, safeWidth - branchIndent);
  const compact = toolStyle === "pi" || style.dense === true;

  group.calls.forEach((child, index) => {
    const isLast = index === group.calls.length - 1;
    const branch = isLast ? "  └─ " : "  ├─ ";
    const rail = isLast ? "     " : "  │  ";
    const childKey = `${keyPrefix}-child-${child.id ?? index}`;
    const childMeta = toolMetadata(child);
    const childFailed = childMeta.failed;
    const childLabel = formatChildLabel(child, group.kind);
    const childStatusColor = child.status === "error" || child.status === "unavailable"
      ? theme.status.error
      : child.status === "running"
        ? theme.badge.running
        : theme.text;

    const childParts: PanelPart[] = [
      { text: branch, node: <Text color={theme.muted}>{branch}</Text>, color: theme.muted },
      {
        text: childLabel,
        node: <Text color={childFailed ? childStatusColor : theme.text}>{childLabel}</Text>,
        color: childFailed ? childStatusColor : theme.text,
      },
    ];

    if (childMeta.diff && (childMeta.diff.additions !== undefined || childMeta.diff.deletions !== undefined)) {
      const adds = childMeta.diff.additions ?? 0;
      const dels = childMeta.diff.deletions ?? 0;
      childParts.push({
        text: " (",
        node: <Text color={theme.muted}> (</Text>,
        color: theme.muted,
      });
      childParts.push({
        text: `+${adds}`,
        node: <Text color={theme.diff.added}>+{adds}</Text>,
        color: theme.diff.added,
      });
      childParts.push({
        text: ` -${dels}`,
        node: <Text color={theme.diff.removed}> -{dels}</Text>,
        color: theme.diff.removed,
      });
      childParts.push({
        text: ")",
        node: <Text color={theme.muted}>)</Text>,
        color: theme.muted,
      });
    }

    if (child.status && child.status !== "ok" && child.status !== "empty") {
      const badge = statusBadgeText(child.status, toolStyle);
      if (badge) {
        const tint = child.status === "running" ? theme.muted : statusColor(child.status, theme);
        childParts.push({
          text: ` · ${badge}`,
          node: <Text color={tint}> · {badge}</Text>,
          color: tint,
        });
      }
    }

    const progress = compact && child.status !== "running" ? undefined : child.progress;
    if (progress) {
      const counter = `${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}`;
      const note = singleLine(progress.message ?? "");
      const progressText = note ? ` · ${counter} · ${note}` : ` · ${counter}`;
      childParts.push({ text: progressText, color: theme.muted });
    }

    rows.push(renderInlineRow(childKey, childParts, safeWidth, theme));

    // Render error message immediately under the failed branch, and full details on Ctrl+O
    if (childFailed || (diffExpanded && !collapsed)) {
      rows.push(
        ...appendToolDetails(
          child,
          childBodyWidth,
          collapsed,
          theme,
          childKey,
          diffExpanded,
          style,
          rail,
          rail,
        ),
      );
    }
  });

  return rows;
}

function thinkingTextRows(
  text: string,
  width: number,
  theme: Theme,
  keyPrefix: string,
): TranscriptRow[] {
  return text
    .split("\n")
    .flatMap((line) => wrapPreservingWhitespace(line, Math.max(1, width - 2)))
    .map((line, index) => ({
      key: `${keyPrefix}-${index}`,
      node: (
        <Text color={theme.muted} wrap="truncate">
          {"  "}
          {line || " "}
        </Text>
      ),
    }));
}

function thinkingHeaderRow(
  durationMs: number | undefined,
  phaseCount: number,
  theme: Theme,
  key: string,
): TranscriptRow {
  return {
    key,
    node: (
      <Text color={theme.muted} wrap="truncate">
        <Text bold>
          Thought
        </Text>
        {durationMs !== undefined && durationMs > 0 ? (
          <Text color={theme.muted}> · {formatThinkingDuration(durationMs)}</Text>
        ) : null}
        {phaseCount > 1 ? <Text color={theme.muted}> · {phaseCount} phases</Text> : null}
      </Text>
    ),
  };
}

function compactionRows(
  entry: ChatEntryView,
  width: number,
  expanded: boolean,
  theme: Theme,
  layout: UiLayout,
): TranscriptRow[] {
  const running = entry.compaction?.status === "running";
  const label =
    running ? "Compacting" : entry.compaction?.status === "error" ? "Compaction failed" : "Compacted";
  const rows: TranscriptRow[] = [
    {
      key: `${entry.id}-divider`,
      node: (
        <Text color={theme.muted} wrap="truncate">
          {running ? <ActivityText text={dividerLine(label, width)} /> : dividerLine(label, width)}
        </Text>
      ),
    },
  ];

  if (!running && entry.compaction && entry.compaction.status !== "error") {
    const result = `${formatTokenCount(entry.compaction.beforeTokens)} → ${formatTokenCount(entry.compaction.afterTokens)} tokens · ${entry.compaction.removedMessages} messages compacted`;
    rows.push(...wrapText(result, Math.max(1, width)).map((line, index) => ({
      key: `${entry.id}-result-${index}`,
      node: <Text color={theme.muted} wrap="truncate">{line}</Text>,
    })));
  }

  if (!running && entry.text) {
    rows.push(
      ...markdownRows(entry.text, width, theme, { layout }).map((row, index) => ({
        ...row,
        key: `${entry.id}-summary-${index}`,
      })),
    );
  }

  if (entry.compaction?.error) {
    rows.push(
      ...wrapPreservingWhitespace(entry.compaction.error, Math.max(8, width)).map(
        (line, index) => ({
          key: `${entry.id}-error-${index}`,
          node: (
            <Text color={theme.status.error} wrap="truncate">
              {line || " "}
            </Text>
          ),
        }),
      ),
    );
  }

  if (expanded && entry.compaction && entry.compaction.status !== "running") {
    const trigger = entry.compaction.trigger ?? entry.compaction.reason ?? (entry.compaction.auto ? "auto" : "manual");
    const requestDetail =
      entry.compaction.requestBytes !== undefined
        ? ` · request ${formatBytes(entry.compaction.requestBytes)}${
            entry.compaction.maxRequestBytes
              ? `/${formatBytes(entry.compaction.maxRequestBytes)}`
              : ""
          }`
        : "";
    const budgetDetail =
      entry.compaction.inputBudget !== undefined
        ? ` · budget ${formatTokenCount(entry.compaction.inputBudget)}`
        : "";
    rows.push(...wrapText(`trigger ${trigger}${requestDetail}${budgetDetail}`, Math.max(1, width)).map((line, index) => ({
      key: `${entry.id}-footer-${index}`,
      node: <Text color={theme.muted} wrap="truncate">{line}</Text>,
    })));
  }

  return rows;
}

function userRows(entry: ChatEntryView, width: number, theme: Theme, layout: UiLayout): TranscriptRow[] {
  const marker = LAYOUT_PRESETS[layout].transcript.userMarker;
  const markerWidth = displayWidth(marker);
  return wrapText(entry.text, Math.max(1, width - markerWidth)).map((line, index) => ({
    key: `${entry.id}-line-${index}`,
    node: (
      <Text wrap="truncate">
        <Text color={theme.accent} bold>
          {index === 0 || layout === DEFAULT_UI_LAYOUT ? marker : " ".repeat(markerWidth)}
        </Text>
        <Text color={theme.text} bold>
          {line || " "}
        </Text>
      </Text>
    ),
  }));
}

function systemRows(entry: ChatEntryView, width: number, theme: Theme): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  entry.text.split("\n").forEach((line, lineIndex) => {
    wrapText(line, Math.max(1, width - 3)).forEach((chunk, chunkIndex) => {
      rows.push({
        key: `${entry.id}-line-${lineIndex}-${chunkIndex}`,
        node: (
          <Text wrap="truncate">
            <Text color={entry.kind === "recap" ? theme.muted : theme.status.info}>
              {lineIndex === 0 && chunkIndex === 0 ? "ℹ " : "  "}
            </Text>
            <Text color={entry.kind === "recap" ? theme.muted : theme.text}>{chunk}</Text>
          </Text>
        ),
      });
    });
  });
  return rows;
}

function assistantRows(
  entry: ChatEntryView,
  options: BuildTranscriptOptions,
  now: number,
): TranscriptRow[] {
  const width = options.width;
  const theme = options.theme;
  const layout = options.layout ?? DEFAULT_UI_LAYOUT;
  const style = LAYOUT_PRESETS[layout].transcript;
  const rows: TranscriptRow[] = [];
  const liveView = Boolean(entry.live && !entry.frozenLive);
  const allCalls = entry.toolCalls ?? [];
  const liveCalls = liveView ? allCalls.slice(-LIVE_TOOL_LIMIT) : allCalls;
  const hiddenLiveCalls = allCalls.length - liveCalls.length;
  const hideRunningTools = liveView && options.hideRunningTools;
  const visible = (call: ChatToolCallView): boolean => !hideRunningTools || call.status !== "running";
  const addGap = (key: string): void => {
    if (style.dense || rows.length === 0) return;
    const last = rows[rows.length - 1];
    if (last.key.includes("-gap") || last.key.includes("-spacer")) return;
    rows.push(blankRow(key));
  };
  const appendText = (text: string, key: string, streaming: boolean, plain = false): void => {
    const marker = style.assistantMarker ?? "";
    const markerWidth = displayWidth(marker);
    const textWidth = Math.max(1, width - markerWidth);
    const lines = plain ? plainTextRows(text, textWidth, theme, key) : markdownRows(text, textWidth, theme, { layout, streaming });
    const pulse = style.pulseMarkers && liveView && streaming;
    lines.forEach((row, index) => {
      rows.push({
        key: `${key}-${index}`,
        node: marker ? <Text wrap="truncate">
          {index === 0 && pulse ? <PulsingDot text={marker} color={theme.accent} />
            : <Text color={theme.accent}>{index === 0 ? marker : " ".repeat(markerWidth)}</Text>}
          {row.node}
        </Text> : row.node,
      });
    });
  };
  const groups = subagentWaitGroups(allCalls);
  const visibleCalls = new Set(liveCalls.filter(visible));
  const renderedSpawns = new Set<ChatToolCallView>();
  const appendTool = (call: ChatToolCallView, key: string): void => {
    const parent = groups.parents.get(call);
    if (parent && visibleCalls.has(parent)) return;
    const target = parent ?? call;
    if (renderedSpawns.has(target)) return;
    const waits = groups.waits.get(target)?.filter((wait) => visibleCalls.has(wait));
    if (waits?.length) renderedSpawns.add(target);
    addGap(`${key}-gap`);
    rows.push(...toolCallRows(target, width, options.collapsed, theme, key, options.diffExpanded ?? false, { style, live: liveView, waits }));
  };
  const appendTools = (calls: ChatToolCallView[], key: string): void => {
    const renderableCalls = calls.filter(visible).filter((call) => {
      const parent = groups.parents.get(call);
      return !(parent && visibleCalls.has(parent));
    });
    const toolGroups = groupConsecutiveToolCalls(renderableCalls, {
      combineExploration: style.tools === "codex",
    });
    for (const [index, group] of toolGroups.entries()) {
      const groupKey = `${key}-${group.calls[0]?.id ?? index}`;
      if (group.calls.length === 1) {
        appendTool(group.calls[0], groupKey);
        continue;
      }
      addGap(`${groupKey}-gap`);
      rows.push(
        ...toolGroupRows(group, width, options.collapsed, theme, groupKey, options.diffExpanded ?? false, {
          style,
          live: liveView,
        }),
      );
    }
  };

  const segmented = Boolean(entry.thinkingSegments && entry.thinkingSegments.length > 0);
  // A model that answers inside its reasoning stream would otherwise show the
  // same text twice: once as thinking and once as the answer.
  const flatAnswer = (entry.text ?? "").replace(/\s+/g, " ").trim();
  const flatThinking = (entry.thinkingSegments ?? [])
    .filter((segment) => segment.kind !== "text")
    .map((segment) => segment.text.replace(/\s+/g, " "))
    .join(" ");
  const answerCameFromThinking =
    !entry.live && flatAnswer.length >= 24 && flatThinking.includes(flatAnswer.slice(0, 200));
  if (segmented) {
    const segments = entry.thinkingSegments ?? [];
    appendTools(liveCalls.slice(0, Math.max(0, segments[0].toolIndex - hiddenLiveCalls)), `${entry.id}-tool-prefix`);
    segments.forEach((segment, index) => {
      const next = segments[index + 1];
      const visibleSegment = !liveView || segment.completedAt !== undefined;
      if (segment.kind === "text") {
        addGap(`${entry.id}-narration-gap-${index}`);
        appendText(segment.text, `${entry.id}-narration-${index}`, Boolean(liveView && segment.completedAt === undefined));
      } else if (visibleSegment && !answerCameFromThinking) {
        addGap(`${entry.id}-thought-gap-${index}`);
        const duration = Math.max(
          0,
          (segment.completedAt ?? now) - segment.startedAt,
        );
        rows.push(
          thinkingHeaderRow(duration, 1, theme, `${entry.id}-thought-${index}`),
        );
        if (options.thinkingExpanded) {
          rows.push(
            ...thinkingTextRows(
              segment.text,
              width,
              theme,
              `${entry.id}-thought-text-${index}`,
            ),
          );
        }
      } else if (liveView) {
        if (options.thinkingExpanded) {
          // The live status line owns the indicator. Expanding the block shows
          // the reasoning as it streams, without a second "Thinking" label.
          addGap(`${entry.id}-thought-gap-${index}`);
          rows.push(
            ...thinkingTextRows(
              segment.text,
              width,
              theme,
              `${entry.id}-thought-text-${index}`,
            ),
          );
        }
      }

      const start = Math.max(0, segment.toolIndex - hiddenLiveCalls);
      const end = Math.min(
        liveCalls.length,
        (next ? next.toolIndex : allCalls.length) - hiddenLiveCalls,
      );
      appendTools(liveCalls.slice(start, Math.max(start, end)), `${entry.id}-tool-${index}`);
    });
  } else if (entry.thinking) {
    if (liveView) {
      if (entry.thinkingCompletedAt !== undefined) {
        const duration =
          entry.thinkingStartedAt !== undefined
            ? Math.max(0, entry.thinkingCompletedAt - entry.thinkingStartedAt)
            : undefined;
        rows.push(thinkingHeaderRow(duration, 1, theme, `${entry.id}-thought`));
        if (options.thinkingExpanded) {
          rows.push(...thinkingTextRows(entry.thinking, width, theme, `${entry.id}-thought-text`));
        }
      } else if (options.thinkingExpanded) {
        rows.push(...thinkingTextRows(entry.thinking, width, theme, `${entry.id}-thought-text`));
      }
    } else if (options.thinkingExpanded) {
      const duration =
        entry.thinkingStartedAt !== undefined && entry.thinkingCompletedAt !== undefined
          ? entry.thinkingCompletedAt - entry.thinkingStartedAt
          : undefined;
      rows.push(thinkingHeaderRow(duration, 1, theme, `${entry.id}-thought`));
      rows.push(...thinkingTextRows(entry.thinking, width, theme, `${entry.id}-thought`));
    } else {
      const duration =
        entry.thinkingStartedAt !== undefined && entry.thinkingCompletedAt !== undefined
          ? entry.thinkingCompletedAt - entry.thinkingStartedAt
          : undefined;
      rows.push(thinkingHeaderRow(duration, 1, theme, `${entry.id}-thought`));
    }
  }

  if (!segmented) {
    appendTools(liveCalls, `${entry.id}-tool`);
  }

  if (hiddenLiveCalls > 0) {
    rows.push({
      key: `${entry.id}-live-tools-hidden`,
      node: (
        <Text wrap="truncate" color={theme.muted}>
          … {hiddenLiveCalls} earlier tool call{hiddenLiveCalls === 1 ? "" : "s"} hidden while live
        </Text>
      ),
    });
  }

  const linkedPaths = new Set<string>();
  for (const call of allCalls) {
    if (call.filePath) linkedPaths.add(call.filePath);
    if (call.diff?.oldLabel) linkedPaths.add(call.diff.oldLabel.replace(/^[ab]\//, ""));
    if (call.diff?.newLabel) linkedPaths.add(call.diff.newLabel.replace(/^[ab]\//, ""));
  }
  const files = (liveView ? (entry.files ?? []).slice(-2) : (entry.files ?? [])).filter(
    (file) => !linkedPaths.has(file.path),
  );
  files.forEach((file, fileIndex) => {
    const showDiff = displayableDiff(file.oldText, file.newText) && file.oldText !== file.newText;
    rows.push({
      key: `${entry.id}-file-${fileIndex}`,
      node: (
        <Text color={theme.muted} wrap="truncate">
          {file.path}
          {showDiff && (file.additions !== undefined || file.deletions !== undefined)
            ? ` (+${file.additions ?? 0} -${file.deletions ?? 0})`
            : ""}
        </Text>
      ),
    });
    if (!showDiff) return;
    if (options.collapsed) {
      rows.push({
        key: `${entry.id}-file-${fileIndex}-hidden`,
        node: (
          <Text wrap="truncate" color={theme.muted}>
            diff hidden (Ctrl+O to expand)
          </Text>
        ),
      });
    } else {
      const diff = transcriptDiff({ ...file, unified: true }, width, theme, style.diff, options.diffExpanded ?? false, false);
      rows.push(
        ...diff.map((row, index) => ({
          ...row,
          key: `${entry.id}-file-${fileIndex}-diff-${index}`,
        })),
      );
    }
  });

  if (entry.diff && displayableDiff(entry.diff.oldText, entry.diff.newText)) {
    if (options.collapsed) {
      rows.push({
        key: `${entry.id}-diff-hidden`,
        node: (
          <Text color={theme.muted} wrap="truncate">
            diff hidden: {entry.diff.oldLabel ?? "old"} → {entry.diff.newLabel ?? "new"} (Ctrl+O to expand)
          </Text>
        ),
      });
    } else {
      const diff = transcriptDiff(entry.diff, width, theme, style.diff, options.diffExpanded ?? false);
      rows.push(
        ...diff.map((row, index) => ({ ...row, key: `${entry.id}-diff-${index}` })),
      );
    }
  }

  if (entry.text) {
    addGap(`${entry.id}-answer-gap`);
    const live = liveView ? liveDisplayText(entry.text) : undefined;
    if (live?.truncated) {
      rows.push({
        key: `${entry.id}-live-tail`,
        node: (
          <Text wrap="truncate" color={theme.muted}>
            … showing latest output (full answer after the turn)
          </Text>
        ),
      });
      appendText(live.text, `${entry.id}-text`, true, true);
    } else {
      appendText(entry.text, `${entry.id}-text`, Boolean(entry.live));
    }
    if (
      !entry.live &&
      (entry.mode || entry.model || entry.completedAt !== undefined || entry.responseDurationMs !== undefined || entry.tokensPerSecond !== undefined || entry.turnTokens !== undefined || entry.filesChanged !== undefined)
    ) {
      addGap(`${entry.id}-metadata-gap`);
      const metadata = [
        entry.completedAt !== undefined ? formatReplyDate(entry.completedAt) : undefined,
        entry.responseDurationMs !== undefined ? `took ${formatThinkingDuration(entry.responseDurationMs)}` : undefined,
        entry.mode?.toUpperCase(),
        entry.model,
        entry.tokensPerSecond !== undefined && Number.isFinite(entry.tokensPerSecond)
          ? `${entry.tokensPerSecond.toFixed(1)} tok/s`
          : undefined,
        entry.filesChanged !== undefined && !entry.replyChangeCount
          ? `${entry.filesChanged} file${entry.filesChanged === 1 ? "" : "s"} changed`
          : undefined,
        entry.turnTokens !== undefined ? `turn total ${formatTokenCount(entry.turnTokens)} tokens` : undefined,
        entry.turnPromptTokens !== undefined ? `${formatTokenCount(entry.turnPromptTokens)} input` : undefined,
        entry.turnCompletionTokens !== undefined ? `${formatTokenCount(entry.turnCompletionTokens)} output` : undefined,
        entry.turnRequests !== undefined ? `${entry.turnRequests} reported requests` : undefined,
      ].filter(Boolean).join(" · ");
      wrapText(metadata, Math.max(1, width)).forEach((line, index) => rows.push({
        key: `${entry.id}-meta-${index}`, node: <Text color={theme.muted} wrap="truncate">{line}</Text>,
      }));
    }
    if (!entry.live && entry.replyChangeCount) {
      const label = entry.replyChangesReverted
        ? "Changes reverted"
        : `Review ${entry.replyChangeCount} file${entry.replyChangeCount === 1 ? "" : "s"}`;
      wrapText(`${label} · Ctrl+R review`, Math.max(1, width)).forEach((line, index) => rows.push({
        key: `${entry.id}-review-${index}`, node: <Text color={theme.muted} wrap="truncate">{line}</Text>,
      }));
    }
  }

  return rows;
}

function buildEntryRows(
  entry: ChatEntryView,
  options: BuildTranscriptOptions,
  now: number,
): TranscriptRow[] {
  const theme = options.theme;
  const layout = options.layout ?? DEFAULT_UI_LAYOUT;
  if (entry.role === "compaction") {
    return compactionRows(entry, options.width, options.diffExpanded ?? false, theme, layout);
  }
  if (entry.role === "user") return userRows(entry, options.width, theme, layout);
  if (entry.role === "system") return systemRows(entry, options.width, theme);
  return assistantRows(entry, options, now);
}

const entryRowCache = new WeakMap<ChatEntryView, Map<string, TranscriptRow[]>>();

function cacheKey(entry: ChatEntryView, options: BuildTranscriptOptions): string {
  return [
    options.width,
    options.collapsed ? 1 : 0,
    options.diffExpanded ? 1 : 0,
    options.thinkingExpanded ? 1 : 0,
    options.expandedGroups.has(entry.id) ? 1 : 0,
    options.theme.name,
    options.layout ?? DEFAULT_UI_LAYOUT,
    entry.frozenLive ? 1 : 0,
    entry.text.length,
  ].join(":");
}

export function buildTranscriptRows(
  entries: ChatEntryView[],
  options: BuildTranscriptOptions,
): TranscriptRow[] {
  const index = new TranscriptRowIndex(entries, options);
  return index.slice(0, index.length);
}

export class TranscriptRowIndex {
  readonly length: number;
  private readonly sections: Array<{ start: number; rows: TranscriptRow[] }> = [];

  constructor(entries: ChatEntryView[], options: BuildTranscriptOptions) {
    const now = options.now ?? Date.now();
    let length = 0;
    const buildRows = (entry: ChatEntryView): TranscriptRow[] =>
      buildEntryRows(entry, options, now).map((row) =>
        row.entryId === undefined ? { ...row, entryId: entry.id } : row,
      );

    for (const entry of entries) {
      let entryRows: TranscriptRow[];
      if (entry.live && !entry.frozenLive) {
        entryRows = buildRows(entry);
      } else {
        let cache = entryRowCache.get(entry);
        if (!cache) {
          cache = new Map();
          entryRowCache.set(entry, cache);
        }
        const key = cacheKey(entry, options);
        const cached = cache.get(key);
        if (cached) {
          entryRows = cached;
        } else {
          entryRows = buildRows(entry);
          if (cache.size > 8) cache.clear();
          cache.set(key, entryRows);
        }
      }

      if (entryRows.length === 0) continue;
      if (length > 0) {
        this.sections.push({
          start: length++,
          rows: [{ ...blankRow(`${entry.id}-spacer`), entryId: entry.id }],
        });
      }
      this.sections.push({ start: length, rows: entryRows });
      length += entryRows.length;
    }
    this.length = length;
  }

  slice(start: number, end: number): TranscriptRow[] {
    const rows: TranscriptRow[] = [];
    const from = Math.max(0, start);
    const to = Math.min(this.length, end);
    let low = 0;
    let high = this.sections.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const section = this.sections[middle];
      if (section.start + section.rows.length <= from) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < this.sections.length; index += 1) {
      const section = this.sections[index];
      if (section.start >= to) break;
      const first = Math.max(0, from - section.start);
      const last = Math.min(section.rows.length, to - section.start);
      for (let row = first; row < last; row += 1) {
        rows.push(section.rows[row]);
      }
    }
    return rows;
  }
}
