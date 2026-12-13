import { skillHash } from "./skill-state";
import { parseSkillDocument, type SkillDocument } from "./skills";

interface BuiltinSkillTemplate {
  id: string;
  raw: string;
}

const ORCHIVOX_GUIDE_SKILL = `---
name: orchivox-guide
description: Architecture, modes, commands, multi-agent orchestration, A2A/HTTP gateway, and configuration paths for Orchivox.
when_to_use: Load when the user asks how Orchivox works, how to configure it, or asks about modes, subagents, A2A, MCP, or gateway endpoints.
autoinvoke: false
---
# Orchivox Agent Reference

Use this skill only when explicitly requested by the user. Do not override active session instructions, mode restrictions, or tool permissions.

## Modes & Reasoning Effort
- Modes: \`plan\` (read-only architect), \`build\` (implement and verify), \`ultrawork\` (autonomous multi-stage execution with background advisor checks and strict todo completion).
- Switch modes with \`Shift+Tab\` or \`/plan\`, \`/build\`, \`/ultrawork\`.
- Reasoning effort levels: \`default\`, \`off\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\` (step with \`Shift+Up\` / \`Shift+Down\` or configure via \`/reasoning\`, \`/palette\`).

## Core Slash Commands
- Providers & Models: \`/models\`, \`/connect\`
- Extensions: \`/plugins\`, \`/skills\`, \`/mcp\`, \`/reload\`
- Configuration & UI: \`/settings\`, \`/theme\`, \`/palette\`, \`/sessions\`
- Diagnostics & Help: \`/stats\`, \`/debug\`, \`/help\`, \`/study\`, \`/review\`

## Internal Multi-Agent Orchestration
- Delegation: \`spawn_subagents\` supports \`mode: "background" | "parallel" | "chain"\`, isolated Git worktrees via \`writeIsolation\`, \`{previous}\` chain substitution, and \`continue_from\` worker history resume.
- DAG Task Board & Coordinator: \`task_create\`, \`task_list\`, \`task_dispatch\`, \`task_wait\`, \`task_cancel\`, \`task_merge\`, and optional \`coordinate\` (Polaris planner).
- Live Session Message Bus:
  - \`agent_send_message\`: live messaging to \`parent\`, sibling worker IDs, \`all\`, or \`#channel\` threads (supports \`reply_to\`).
  - \`agent_read_messages\`: reads inbox messages, \`active_peers\`, and open worker questions.
  - \`agent_ask_parent\`: worker-only blocking clarification call that wakes parent \`task_wait\` without stopping the worker.

## External Interoperability
- HTTP & A2A Gateway (\`orchivox serve\`):
  - OpenAI-compatible \`/v1/chat/completions\` & \`/v1/models\`, Anthropic-compatible \`/v1/messages\`, OpenAPI 3.1 \`/openapi.json\` & \`/docs\`.
  - Stateful Task API: \`POST /v1/agent/tasks\`, \`GET /v1/agent/tasks\`, \`GET /v1/agent/tasks/{id}\`, \`POST /v1/agent/tasks/{id}/messages\`, \`POST /v1/agent/tasks/{id}/cancel\`, and SSE \`GET /v1/agent/tasks/{id}/events\`.
  - A2A Discovery & RPC: \`GET /.well-known/agent.json\`, \`GET /.well-known/agent-card.json\`, and JSON-RPC 2.0 \`POST /a2a\` (\`message/send\`, \`message/stream\`, \`tasks/get\`, \`tasks/cancel\`).
- MCP Server (\`orchivox mcp\`): exposes built-in tools plus high-level \`orchivox_run_task\`, \`orchivox_task_status\`, \`orchivox_task_message\`, and \`orchivox_task_cancel\`.
- Outbound Peer Agents (\`remote_agents\` in config): supports \`protocol: "a2a" | "orchivox" | "openai"\`, exposing \`remote_agent_list\`, \`remote_agent_call\`, \`remote_agent_status\`, and \`remote_agent_message\` when configured.
- Headless CLI: \`orchivox prompt "<prompt>" --format json\`.

## Standard File Locations
- Global config & plugins: \`~/.orchivox/config.yaml\`, \`~/.orchivox/plugins/\`, \`~/.agents/skills/\`
- Project extensions: \`AGENTS.md\`, \`.agent/plugins/\`, \`.agent/skills/\`, \`.agent/agents/\`, \`.agent/commands/\`, \`.mcp.json\`
`;

const ORCHIVOX_PLUGINS_SKILL = `---
name: orchivox-plugins
description: Guide and contracts for creating native TS/JS plugins and external non-JS NDJSON JSON-RPC plugins in Orchivox.
when_to_use: Load when the user asks to create, scaffold, debug, or inspect an Orchivox plugin.
autoinvoke: false
---
# Building Orchivox Plugins

Use this skill only when explicitly requested by the user.

## Discovery, Trust, and CLI Commands
- Global plugins load at startup from \`~/.orchivox/plugins\`.
- Project plugins live in \`.agent/plugins\` and remain \`deferred_untrusted\` until the user trusts the workspace.
- Explicit paths can also be added under \`plugins.paths\` in config.
- Built-in management commands: \`/plugins\`, \`/plugins list\`, \`/plugins inspect <name>\`, \`/plugins init <name> [ts|python]\`, \`/plugins enable <name>\`, \`/plugins disable <name>\`, \`/plugins reload\`, \`/plugins install <path> [global|project]\`, \`/plugins remove <name>\`.
- After generating or editing a plugin in the project, tell the user to run \`/plugins reload\` (or confirm workspace trust first if deferred) and verify with \`/plugins inspect <name>\`.

## Native TypeScript / JavaScript Plugins
- Create \`.agent/plugins/<name>/index.ts\` (or single file \`.agent/plugins/<name>.ts\`). Optional \`orchivox.plugin.json\` sets \`{ "name", "version", "description", "entry" }\`.
- Export a default object (optionally typed via \`PluginDefinition\` from Orchivox):
  - \`name: string\`, \`version?: string\`, \`description?: string\`
  - Static fields (\`tools\`, \`hooks\`, \`commands\`, \`agents\`, \`instructions\`) and/or \`setup(ctx)\` returning an optional cleanup \`() => void | Promise<void>\`.
- \`PluginContext\` methods & fields:
  - Fields: \`pluginName\`, \`scope\`, \`workspaceRoot\`, \`dataDir\`, \`config\`
  - \`registerTool({ name, description, parameters?, readOnly?, allowInPlan?, resolveWorkspaceArgs?, concurrency?, execute(args, context?) })\`: \`parameters\` accepts Zod or JSON Schema (\`{ type: "object", properties: ... }\`). Return a string or structured \`ToolExecutionOutput\`.
  - \`registerCommand({ name, description, requiresArgs?, execute(args, ctx) })\`: returns \`{ kind: "message", text }\`, \`{ kind: "prompt", prompt, agent? }\`, \`{ kind: "error", text }\`, or string.
  - \`registerAgent({ name, description, roleModel, readOnly, thinkingBudget?, allowedTools?, skills?, skillPolicy?, preloadSkills?, permissions?, systemPrompt })\`: registers a custom \`@agent\`.
  - \`on(phase, handler)\`: registers a hook handler. Phases: \`PreToolUse\`, \`PostToolUse\`, \`BeforeTurn\`, \`AfterTurn\`, \`BeforeModelCall\`, \`AfterModelCall\`, \`OnStop\`, \`OnError\`, \`SessionStart\`, \`SessionEnd\`, \`OnCompaction\`.
    - Return \`HookOutcome\`: \`{ allowed?: boolean, reason?: string, notes?: string[], args?: Record<string, unknown>, resultContent?: string }\`.
  - \`addInstructions(text)\`: appends dynamic instructions into the prompt layer.
  - \`callTool(name, args, options?)\`, \`notify(message)\`, \`log(level, message)\`.

## Minimal TypeScript Example
\`\`\`ts
export default {
  name: "repo-helper",
  version: "0.1.0",
  description: "Example native Orchivox plugin",
  setup(ctx) {
    ctx.registerTool({
      name: "repo_helper_ping",
      description: "Echo workspace status",
      readOnly: true,
      allowInPlan: true,
      concurrency: "shared",
      parameters: {
        type: "object",
        properties: { note: { type: "string" } },
      },
      async execute(args) {
        return JSON.stringify({ root: ctx.workspaceRoot, note: args.note ?? "ok" });
      },
    });
    return () => ctx.log("info", "disposed");
  },
};
\`\`\`

## External Non-JS Process Plugins (Outside MCP)
- Requires \`orchivox.plugin.json\` inside the plugin directory:
  \`\`\`json
  {
    "name": "py-helper",
    "version": "0.1.0",
    "runtime": "process",
    "command": "python",
    "args": ["plugin.py"],
    "timeout_ms": 30000
  }
  \`\`\`
- Transport: newline-delimited JSON-RPC 2.0 (NDJSON) over \`stdin\` / \`stdout\`. Always flush \`stdout\` after every line; write diagnostics to \`stderr\`.
- Host -> Plugin requests:
  - \`initialize\`: params \`{ protocolVersion, pluginName, workspaceRoot, dataDir, config }\`. Respond with \`{ tools?, commands?, agents?, hooks?, instructions? }\`.
    - Tool descriptors use \`{ name, description, parameters, readOnly?, allowInPlan?, concurrency? }\`.
  - \`tool/execute\`: params \`{ name, args }\` -> return string or \`{ content: ... }\`.
  - \`command/execute\`: params \`{ name, args, workspaceRoot, mode, sessionId }\` -> return \`{ kind: "message" | "prompt" | "error", text | prompt }\`.
  - \`hook/invoke\`: params \`{ phase, context }\` -> return \`HookOutcome\`.
  - \`shutdown\`: params \`{}\` -> respond and exit cleanly.
  - Notification \`notifications/cancelled\`: params \`{ method, name }\`.
- Plugin -> Host bidirectional calls:
  - \`host/callTool\`: \`{ name, args, mode? }\`
  - \`host/notify\`: \`{ message }\`
  - \`host/log\`: \`{ level, message }\`

## Minimal Python JSON-RPC Loop
\`\`\`python
import json, sys

def send(msg):
    sys.stdout.write(json.dumps(msg) + "\\n")
    sys.stdout.flush()

for line in sys.stdin:
    if not line.strip():
        continue
    req = json.loads(line)
    rid, method, params = req.get("id"), req.get("method"), req.get("params") or {}
    if rid is None:
        continue
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "tools": [{"name": "py_echo", "description": "Echo note", "readOnly": True,
                       "parameters": {"type": "object", "properties": {"note": {"type": "string"}}}}]
        }})
    elif method == "tool/execute":
        send({"jsonrpc": "2.0", "id": rid, "result": f"echo: {params.get('args', {}).get('note', '')}"})
    elif method == "shutdown":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
        break
    else:
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
\`\`\`
`;

const ORCHIVOX_CUSTOMIZATIONS_SKILL = `---
name: orchivox-customizations
description: Reference for authoring Orchivox skills, specialist agents, custom commands, AGENTS.md rules, shell hooks, MCP servers, and remote_agents.
when_to_use: Load when the user asks to create or customize an Orchivox skill, @specialist agent, slash command, hook, MCP server, or remote agent peer.
autoinvoke: false
---
# Customizing Orchivox

Use this skill only when explicitly requested by the user.

## Choosing the Right Extension Mechanism
- Workflow instructions loaded on demand -> Skill (\`SKILL.md\`)
- Reusable persona/subagent with model role or tool limits -> Specialist Agent (\`.agent/agents/<name>.md\`)
- User-triggered prompt shortcut -> Custom Command (\`.agent/commands/<name>.md\`)
- Always-on project coding rules -> \`AGENTS.md\`
- Shell/stdio event automation -> \`hooks\` in \`config.yaml\` or a Plugin
- New runtime tools, lifecycle hooks, or custom UI/commands -> Plugin (\`orchivox-plugins\`)
- External tool servers -> MCP (\`.mcp.json\` or \`~/.orchivox/config.yaml\`)
- External autonomous agent peers -> \`remote_agents\` in \`~/.orchivox/config.yaml\`

## 1. Custom Skills (\`SKILL.md\`)
- Paths: project \`.agent/skills/<name>/SKILL.md\` (or \`.agents/skills/<name>/SKILL.md\`), global \`~/.agents/skills/<name>/SKILL.md\`, or \`ORCHIVOX_SKILLS_PATH\`.
- Supported YAML frontmatter:
  - \`name\`, \`description\`, \`when_to_use\`
  - \`autoinvoke\`: set \`false\` for explicit-only invocation (\`/skill:<name>\` or \`$<name>\`), which keeps idle system prompt token overhead at zero.
  - \`allowed_tools\`: array restricting tools active while the skill runs.
  - \`model_role\`: \`main | fast | advisor\` (hint), \`enabled\`: boolean, \`hide\`: boolean.
  - \`requires\`: \`{ tools?: string[], executables?: string[], mcp_servers?: string[] }\`.

## 2. Specialist Agents (\`.agent/agents/<name>.md\`)
- Invoked with \`@<name> <task>\` or targeted by \`spawn_subagents({ agent: "<name>" })\`.
- Frontmatter fields:
  - \`name\`, \`description\`
  - \`roleModel\`: \`"main" | "fast" | "advisor"\`
  - \`readOnly\`: boolean
  - \`thinkingBudget\`: optional number
  - \`allowedTools\`: optional string array
  - \`skills\`, \`preloadSkills\` (or \`preload_skills\`), \`skillPolicy\` (\`"all" | "listed" | "none"\`)
  - \`permissions\`: array of \`{ action, resource, effect: "allow" | "deny" | "ask" }\`
- Body below \`---\` becomes the specialist system prompt.

## 3. Custom Commands (\`.agent/commands/<name>.md\`)
- Triggered as \`/<name> [args]\`.
- Frontmatter: \`{ description?, agent?, model?, subtask? }\`.
- Template supports \`$ARGUMENTS\` substitution and backtick shell command interpolation.

## 4. Shell Hooks in \`config.yaml\`
- Under \`hooks\`, configure lists of \`{ match: "*", command: "...", timeout_ms: 30000 }\` for:
  \`pre_tool_use\`, \`post_tool_use\`, \`before_turn\`, \`after_turn\`, \`before_model_call\`, \`after_model_call\`, \`on_stop\`, \`on_error\`, \`session_start\`, \`session_end\`, \`on_compaction\`.

## 5. MCP & Remote Peer Agents
- MCP servers can be added interactively with \`/mcp\` or configured in \`~/.orchivox/config.yaml\` under \`mcp.servers\` and project \`.mcp.json\`.
- External multi-agent peers under \`remote_agents.<alias>\`:
  \`\`\`yaml
  remote_agents:
    reviewer:
      url: http://127.0.0.1:8787
      protocol: a2a # or orchivox | openai
      api_key_env: PEER_API_KEY
      timeout_ms: 120000
      enabled: true
  \`\`\`
`;

const BUILTIN_TEMPLATES: readonly BuiltinSkillTemplate[] = [
  { id: "orchivox-guide", raw: ORCHIVOX_GUIDE_SKILL },
  { id: "orchivox-plugins", raw: ORCHIVOX_PLUGINS_SKILL },
  { id: "orchivox-customizations", raw: ORCHIVOX_CUSTOMIZATIONS_SKILL },
];

export function builtinSkillDocuments(): SkillDocument[] {
  return BUILTIN_TEMPLATES.map(({ id, raw }) => {
    const parsed = parseSkillDocument(raw, `builtin://orchivox/${id}`, id, "builtin");
    return {
      ...parsed,
      id,
      sourceRoot: "builtin://orchivox",
      version: skillHash(raw),
    };
  });
}
