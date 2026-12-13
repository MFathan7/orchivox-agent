import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import packageJson from "../../package.json";
import { AgentProfileSchema, type AgentTask, type IAgentRunner } from "../api/server";
import { MAX_TOOL_IMAGES, MAX_TOOL_IMAGE_BYTES, imageMediaType, readBoundedArtifact } from "../tools/artifacts";
import { toolParametersToJsonSchema, type AgentMode, type JsonSchemaObject, type ToolResult } from "../types/schema";
import type { ToolRegistry } from "../tools/registry";

export interface McpToolServerOptions {
  registry: ToolRegistry;
  runner?: IAgentRunner;
  mode?: AgentMode;
  serverName?: string;
  version?: string;
}

type OutboundContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function isExternalMcpBridgeTool(name: string): boolean {
  return name.startsWith("mcp__") || name === "mcp_resources" || name === "mcp_prompts";
}

function isTerminalStatus(status: AgentTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "aborted" || status === "timed_out";
}

async function waitForMcpTask(
  runner: IAgentRunner,
  taskId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AgentTask | undefined> {
  const current = await runner.getTask(taskId);
  if (!current || isTerminalStatus(current.status) || signal?.aborted) return current;

  if (!runner.subscribeTaskEvents) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const polled = await runner.getTask(taskId);
      if (!polled || isTerminalStatus(polled.status)) return polled;
    }
    return await runner.getTask(taskId);
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let onAbort: (() => void) | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      resolve();
    };

    unsubscribe = runner.subscribeTaskEvents!(taskId, (event) => {
      if (event.type === "completed" || event.type === "failed" || event.type === "aborted") {
        finish();
      }
    });

    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    if (signal) {
      onAbort = () => finish();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    void runner.getTask(taskId).then((latest) => {
      if (!latest || isTerminalStatus(latest.status)) finish();
    });
  });

  return await runner.getTask(taskId);
}

const ORCHESTRATOR_MCP_TOOLS = [
  {
    name: "orchivox_run_task",
    description: "Run an autonomous Orchivox agent task (optionally waiting for completion).",
    inputSchema: {
      type: "object" as const,
      properties: {
        task: { type: "string", description: "Task prompt for Orchivox to execute." },
        profile: {
          type: "string",
          enum: ["orchivox-main", "orchivox-plan", "orchivox-ultrawork"],
          description: "Agent profile controlling mode and delegation behavior.",
        },
        wait: { type: "boolean", description: "Whether to wait until completion before returning." },
        timeout_seconds: { type: "number", description: "Maximum wait time in seconds when wait=true (default 60)." },
        write_isolation: { type: "boolean", description: "Run inside an isolated Git worktree when available." },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "orchivox_task_status",
    description: "Inspect status, messages, and output of an Orchivox agent task.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "Task id returned by orchivox_run_task." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "orchivox_task_message",
    description: "Send a live steering or follow-up message to an existing Orchivox agent task.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "Target task id." },
        message: { type: "string", description: "Steering or follow-up instruction." },
      },
      required: ["id", "message"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "orchivox_task_cancel",
    description: "Cancel a running Orchivox agent task.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "Target task id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

async function toOutboundContent(result: ToolResult): Promise<OutboundContentBlock[]> {
  const blocks: OutboundContentBlock[] = [];
  if (typeof result.content === "string") {
    if (result.content.length > 0) blocks.push({ type: "text", text: result.content });
  } else {
    for (const block of result.content) {
      if (block.type === "text") {
        blocks.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        blocks.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
      } else {
        blocks.push({ type: "text", text: JSON.stringify(block) });
      }
    }
  }

  for (const artifact of (result.outcome?.images ?? []).slice(0, MAX_TOOL_IMAGES)) {
    try {
      if (!artifact.sha256 || !/^[a-f0-9]{64}$/.test(artifact.sha256)) continue;
      const bytes = await readBoundedArtifact(artifact.path, MAX_TOOL_IMAGE_BYTES, artifact.sha256);
      const detected = imageMediaType(bytes);
      if (!detected || (artifact.media_type && detected !== artifact.media_type)) continue;
      const mimeType: string = artifact.media_type ?? detected;
      blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType });
    } catch {
      // Skip unreadable image artifacts rather than failing the whole tool result.
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

export class McpToolServer {
  private readonly server: Server;
  private readonly registry: ToolRegistry;
  private readonly runner?: IAgentRunner;
  private readonly mode: AgentMode;
  private callCounter = 0;

  constructor(options: McpToolServerOptions) {
    this.registry = options.registry;
    this.runner = options.runner;
    this.mode = options.mode ?? "build";
    this.server = new Server(
      { name: options.serverName ?? "orchivox-agent", version: options.version ?? packageJson.version },
      { capabilities: { tools: {} } },
    );

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const registryTools = this.registry
        .list()
        .filter((tool) => !isExternalMcpBridgeTool(tool.name))
        .map((tool) => {
          const schema = (tool.parametersJsonSchema ?? toolParametersToJsonSchema(tool.parameters)) as JsonSchemaObject;
          return {
            name: tool.name,
            description: tool.description,
            inputSchema: { ...schema, type: "object" } as { type: "object" } & Record<string, unknown>,
            annotations: { readOnlyHint: tool.readOnly },
          };
        });
      return {
        tools: this.runner ? [...registryTools, ...ORCHESTRATOR_MCP_TOOLS] : registryTools,
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (this.runner && request.params.name.startsWith("orchivox_")) {
        return await this.handleRunnerTool(request.params.name, args, extra?.signal);
      }
      if (isExternalMcpBridgeTool(request.params.name)) {
        return {
          content: [{ type: "text" as const, text: `Tool "${request.params.name}" is an external MCP bridge tool and is not re-exported.` }],
          isError: true,
        };
      }
      this.callCounter += 1;
      const result = await this.registry.run(
        {
          id: `mcp-${this.callCounter}`,
          name: request.params.name,
          arguments: args,
        },
        this.mode,
        extra?.signal,
      );
      return {
        content: await toOutboundContent(result),
        isError: result.is_error,
      };
    });
  }

  private async handleRunnerTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ content: OutboundContentBlock[]; isError?: boolean }> {
    const runner = this.runner;
    if (!runner) {
      return { content: [{ type: "text", text: "Orchestrator runner is unavailable." }], isError: true };
    }

    if (name === "orchivox_run_task") {
      const taskText = typeof args.task === "string" ? args.task.trim() : "";
      if (!taskText) {
        return { content: [{ type: "text", text: "task must be a non-empty string." }], isError: true };
      }
      const parsedProfile = AgentProfileSchema.safeParse(args.profile);
      const profile = parsedProfile.success ? parsedProfile.data : "orchivox-main";
      const writeIsolation = typeof args.write_isolation === "boolean" ? args.write_isolation : undefined;
      const wait = args.wait === true;
      const timeoutSeconds =
        typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds) && args.timeout_seconds > 0
          ? Math.min(args.timeout_seconds, 120)
          : 60;

      const created = await runner.startTask({ task: taskText, profile, write_isolation: writeIsolation });
      const finalTask = wait
        ? (await waitForMcpTask(runner, created.id, timeoutSeconds * 1000, signal)) ?? created
        : created;
      return {
        content: [{ type: "text", text: JSON.stringify(finalTask, null, 2) }],
      };
    }

    if (name === "orchivox_task_status") {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) return { content: [{ type: "text", text: "id is required." }], isError: true };
      const task = await runner.getTask(id);
      if (!task) return { content: [{ type: "text", text: `Task "${id}" not found.` }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify(task, null, 2) }] };
    }

    if (name === "orchivox_task_message") {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!id || !message) {
        return { content: [{ type: "text", text: "id and message are required." }], isError: true };
      }
      if (!runner.sendTaskMessage) {
        return { content: [{ type: "text", text: "Task messaging is not supported by runner." }], isError: true };
      }
      const updated = await runner.sendTaskMessage(id, message);
      if (!updated) return { content: [{ type: "text", text: `Task "${id}" not found.` }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
    }

    if (name === "orchivox_task_cancel") {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) return { content: [{ type: "text", text: "id is required." }], isError: true };
      if (!runner.cancelTask) {
        return { content: [{ type: "text", text: "Task cancellation is not supported by runner." }], isError: true };
      }
      const cancelled = await runner.cancelTask(id);
      if (!cancelled) return { content: [{ type: "text", text: `Task "${id}" not found.` }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify(cancelled, null, 2) }] };
    }

    return { content: [{ type: "text", text: `Unknown orchestration tool "${name}".` }], isError: true };
  }

  async startStdio(): Promise<void> {
    await this.server.connect(new StdioServerTransport());
  }

  async connect(transport: Parameters<Server["connect"]>[0]): Promise<void> {
    await this.server.connect(transport);
  }

  async close(): Promise<void> {
    await this.server.close();
  }
}
