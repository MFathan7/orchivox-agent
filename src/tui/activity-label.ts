export interface ActivityLabelInput {
  answering: boolean;
  thinkingText?: string;
  lastToolName?: string;
  lastToolTarget?: string;
  completedTools: number;
}

const READ_SEARCH_TOOLS = new Set([
  "read_file",
  "read_skeleton",
  "read_document",
  "read_notebook",
  "read_archive",
  "read_database",
  "inspect_image",
  "glob_files",
  "grep_search",
  "code_find",
  "ast_search",
  "git_inspect",
  "lsp_definition",
  "lsp_references",
  "lsp_hover_type",
  "lsp_workspace_symbols",
  "lsp_code_actions",
  "lsp_preview_file_rename",
  "json_query",
  "repo_map",
  "repo_architecture_map",
]);

const EDIT_WRITE_TOOLS = new Set([
  "hash_edit",
  "replace_text",
  "create_file",
  "delete_file",
  "move_file",
  "apply_unified_patch",
  "edit_notebook_cell",
  "ast_edit",
  "lsp_apply_action",
  "write_plan",
]);

const CHECK_SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "execute",
  "diagnostics_check",
  "eval",
  "bg_start",
  "bg_logs",
  "bg_list",
  "bg_stop",
  "probe_local_http",
]);

const SUBAGENT_TOOLS = new Set([
  "spawn_subagents",
  "coordinate",
  "task_create",
  "task_wait",
  "task_list",
  "task_dispatch",
  "task_cancel",
  "task_merge",
  "agent_send_message",
  "agent_read_messages",
  "agent_ask_parent",
]);

function truncateCleanly(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  const budget = maxChars - 3;
  const sliced = clean.slice(0, budget + 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(budget * 0.5) ? clean.slice(0, lastSpace) : clean.slice(0, budget);
  return `${cut.replace(/[,:;.-]+$/, "").trimEnd()}...`;
}

function cleanHeadlineText(raw: string): string {
  return raw
    .replace(/^>\s*/, "")
    .replace(/^(?:[-*+]|\d+\.)\s+/, "")
    .replace(/[*_`#]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/[:;,]+$/, "")
    .trim();
}

function isSkippableThinkingLine(line: string): boolean {
  if (!line || line.length < 6) return true;
  if (/^[-=*`~_|]{3,}$/.test(line)) return true;
  if (/^(?:\{|\[|\}|\]|<\/?[a-zA-Z]|import\s|export\s|const\s|let\s|function\s|return\s|https?:\/\/|\/\/)/.test(line)) {
    return true;
  }
  return false;
}

/**
 * Extracts a concise summary of what the model is currently thinking about from
 * streaming reasoning text across any reasoning-capable model.
 */
export function extractThinkingHeadline(thinkingText: string, maxChars = 48): string | undefined {
  if (!thinkingText || !thinkingText.trim()) return undefined;
  const withoutBlocks = thinkingText
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/```[\s\S]*$/g, "\n");

  const headingMatches: Array<{ index: number; text: string }> = [];
  for (const match of withoutBlocks.matchAll(/^#{1,4}\s+([^\r\n]+)$/gm)) {
    const cleaned = cleanHeadlineText(match[1] ?? "");
    if (cleaned.length >= 4 && cleaned.length <= 80 && !isSkippableThinkingLine(cleaned)) {
      headingMatches.push({ index: match.index ?? 0, text: cleaned });
    }
  }
  for (const match of withoutBlocks.matchAll(/\*\*([^*\r\n]+?)\*\*/g)) {
    const cleaned = cleanHeadlineText(match[1] ?? "");
    if (cleaned.length >= 4 && cleaned.length <= 80 && !isSkippableThinkingLine(cleaned)) {
      headingMatches.push({ index: match.index ?? 0, text: cleaned });
    }
  }
  if (headingMatches.length > 0) {
    headingMatches.sort((a, b) => a.index - b.index);
    return truncateCleanly(headingMatches.at(-1)!.text, maxChars);
  }

  const lines = withoutBlocks.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const rawLine = lines[index]?.trim() ?? "";
    const cleaned = cleanHeadlineText(rawLine);
    if (isSkippableThinkingLine(cleaned)) continue;
    const clauses = cleaned.length > maxChars
      ? cleaned.split(/(?<=[.!?])\s+/).map((part) => part.trim()).filter((part) => part.length >= 6)
      : [cleaned];
    const latest = clauses.at(-1) ?? cleaned;
    return truncateCleanly(latest, maxChars);
  }

  return undefined;
}

function shortTargetName(rawTarget: string | undefined): string | undefined {
  if (!rawTarget) return undefined;
  const trimmed = rawTarget.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? trimmed;
  if (!name) return undefined;
  return name.length > 24 ? `${name.slice(0, 21)}...` : name;
}

/**
 * Returns grounded activity labels for both reasoning and non-reasoning models.
 * Index 0 always starts with `"Answering"` or `"Thinking"` for steady initial frames.
 */
export function buildActivityPhrases(input: ActivityLabelInput): readonly string[] {
  if (input.answering) {
    return input.completedTools > 0
      ? ["Answering", "Drafting summary", "Writing response"]
      : ["Answering", "Writing response"];
  }

  if (input.thinkingText) {
    const headline = extractThinkingHeadline(input.thinkingText);
    if (headline) {
      return [`Thinking · ${headline}`];
    }
  }

  const tool = (input.lastToolName ?? "").trim().toLowerCase();
  const target = shortTargetName(input.lastToolTarget);
  if (tool) {
    if (READ_SEARCH_TOOLS.has(tool)) {
      return target
        ? ["Thinking", `Reviewing ${target}`, "Analyzing findings", "Connecting context"]
        : ["Thinking", "Analyzing findings", "Connecting context"];
    }
    if (EDIT_WRITE_TOOLS.has(tool)) {
      return ["Thinking", "Reviewing changes", "Checking impact", "Planning next step"];
    }
    if (CHECK_SHELL_TOOLS.has(tool)) {
      return ["Thinking", "Inspecting output", "Evaluating results", "Planning next step"];
    }
    if (SUBAGENT_TOOLS.has(tool)) {
      return ["Thinking", "Coordinating workers", "Integrating results", "Planning next step"];
    }
    if (tool.startsWith("web_") || tool.startsWith("mcp__") || tool.startsWith("remote_")) {
      return ["Thinking", "Reviewing sources", "Synthesizing findings", "Planning next step"];
    }
  }

  return ["Thinking", "Analyzing request", "Mapping approach", "Working through details"];
}
