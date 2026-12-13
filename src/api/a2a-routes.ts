import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import packageJson from "../../package.json";
import type { SubagentState } from "../types/schema";
import {
  AgentProfileSchema,
  type AgentProfile,
  type AgentSkillCard,
  type AgentTask,
  type AgentTaskEvent,
  type IAgentRunner,
} from "./server";

export interface A2ARoutesOptions {
  runner: IAgentRunner;
  agentName?: string;
  agentDescription?: string;
  publicUrl?: string;
}

type A2ATaskState = "submitted" | "working" | "completed" | "canceled" | "failed";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const DEFAULT_A2A_BLOCKING_TIMEOUT_MS = 60_000;
const MAX_A2A_BLOCKING_TIMEOUT_MS = 120_000;

const BUILTIN_AGENT_SKILLS: AgentSkillCard[] = [
  {
    id: "orchivox-main",
    name: "Build & Engineering",
    description: "Implement changes, inspect files, run checks, and coordinate subagents in build mode.",
    tags: ["coding", "orchestration", "tools"],
  },
  {
    id: "orchivox-plan",
    name: "Architecture & Investigation",
    description: "Read-only repository exploration, debugging analysis, and architectural planning.",
    tags: ["planning", "read-only"],
  },
  {
    id: "orchivox-ultrawork",
    name: "Autonomous Multi-Agent Execution",
    description: "Sustained autonomous execution across planning, parallel subagent delegation, and verification.",
    tags: ["autonomous", "multi-agent"],
  },
];

const A2APartSchema = z
  .object({
    type: z.string().optional(),
    kind: z.string().optional(),
    text: z.string().optional(),
  })
  .passthrough();

const A2ASendParamsSchema = z
  .object({
    id: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    contextId: z.string().min(1).optional(),
    text: z.string().optional(),
    message: z
      .object({
        role: z.string().optional(),
        taskId: z.string().min(1).optional(),
        parts: z.array(A2APartSchema).optional(),
      })
      .passthrough()
      .optional(),
    configuration: z
      .object({
        blocking: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
      })
      .passthrough()
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

function mapToA2AState(status: SubagentState): A2ATaskState {
  switch (status) {
    case "queued":
      return "submitted";
    case "preparing":
    case "running":
    case "finalizing":
      return "working";
    case "completed":
      return "completed";
    case "aborted":
      return "canceled";
    case "failed":
    case "timed_out":
      return "failed";
  }
}

function isTerminalStatus(status: SubagentState): boolean {
  return status === "completed" || status === "failed" || status === "aborted" || status === "timed_out";
}

function extractAgentResponseText(task: AgentTask): string | undefined {
  if (task.result?.output && task.result.output.trim().length > 0) {
    return task.result.output;
  }
  const messages = task.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (entry && entry.role === "agent" && entry.text.trim().length > 0) {
      return entry.text;
    }
  }
  if (task.result?.error?.message) return task.result.error.message;
  return undefined;
}

function toA2AMessage(id: string, role: "user" | "agent", text: string) {
  return {
    role,
    messageId: id,
    parts: [{ kind: "text", type: "text", text }],
  };
}

function toA2ATask(task: AgentTask) {
  const agentText = extractAgentResponseText(task);
  const history = (task.messages ?? []).map((entry) => toA2AMessage(entry.id, entry.role, entry.text));
  const artifacts =
    task.result?.output !== undefined && isTerminalStatus(task.status)
      ? [
          {
            artifactId: `${task.id}-output`,
            name: "result",
            parts: [{ kind: "text", type: "text", text: task.result.output }],
          },
        ]
      : [];

  return {
    id: task.id,
    contextId: task.id,
    kind: "task",
    status: {
      state: mapToA2AState(task.status),
      timestamp: new Date(task.updated_at).toISOString(),
      ...(agentText ? { message: toA2AMessage(`${task.id}-status`, "agent", agentText) } : {}),
    },
    history,
    artifacts,
  };
}

function resolvePublicA2AUrl(publicUrl: string | undefined, requestUrl: string, headers: Headers): string {
  if (publicUrl) {
    const trimmed = publicUrl.replace(/\/+$/, "");
    return trimmed.endsWith("/a2a") ? trimmed : `${trimmed}/a2a`;
  }
  const parsed = new URL(requestUrl);
  const proto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || parsed.protocol.replace(/:$/, "");
  const host = headers.get("x-forwarded-host")?.split(",")[0]?.trim() || parsed.host;
  return `${proto}://${host}/a2a`;
}

function extractMessageText(params: z.infer<typeof A2ASendParamsSchema>): string | undefined {
  if (params.message?.parts && params.message.parts.length > 0) {
    const texts = params.message.parts
      .filter((part) => (part.kind === "text" || part.type === "text" || (!part.kind && !part.type)) && typeof part.text === "string")
      .map((part) => part.text!.trim())
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof params.text === "string" && params.text.trim().length > 0) {
    return params.text.trim();
  }
  return undefined;
}

function resolveProfile(metadata?: Record<string, unknown>): AgentProfile {
  const parsed = AgentProfileSchema.safeParse(metadata?.profile);
  return parsed.success ? parsed.data : "orchivox-main";
}

function resolveOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function jsonRpcSuccess(id: string | number | null | undefined, result: unknown) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  };
}

function jsonRpcError(id: string | number | null | undefined, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

async function waitForTaskCompletion(
  runner: IAgentRunner,
  taskId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AgentTask | undefined> {
  const current = await runner.getTask(taskId);
  if (!current || isTerminalStatus(current.status)) return current;
  if (signal?.aborted) return current;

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

async function startOrContinueA2ATask(
  runner: IAgentRunner,
  params: z.infer<typeof A2ASendParamsSchema>,
  text: string,
): Promise<AgentTask> {
  const requestedTaskId = params.taskId ?? params.id ?? params.message?.taskId;
  if (requestedTaskId) {
    const existing = await runner.getTask(requestedTaskId);
    if (existing) {
      if (!runner.sendTaskMessage) {
        throw new Error("runner does not support continuing existing tasks");
      }
      const updated = await runner.sendTaskMessage(requestedTaskId, text);
      if (updated) return updated;
    }
  }
  const writeIsolation =
    typeof params.metadata?.write_isolation === "boolean" ? params.metadata.write_isolation : undefined;
  return await runner.startTask({
    task: text,
    profile: resolveProfile(params.metadata),
    agent: resolveOptionalString(params.metadata?.agent),
    write_isolation: writeIsolation,
    metadata: params.metadata,
  });
}

function buildAgentCardResponse(options: A2ARoutesOptions) {
  return async (c: { req: { url: string; raw: { headers: Headers } }; json: (body: unknown, status?: 200) => Response }) => {
    const customSkills = (await options.runner.listAgentSkills?.()) ?? [];
    const skillMap = new Map<string, AgentSkillCard>();
    for (const skill of BUILTIN_AGENT_SKILLS) skillMap.set(skill.id, skill);
    for (const skill of customSkills) skillMap.set(skill.id, skill);

    const card = {
      name: options.agentName ?? "Orchivox Agent",
      description:
        options.agentDescription ??
        "Personal AI coding agent runtime with subagent orchestration, isolated git worktrees, and MCP support.",
      url: resolvePublicA2AUrl(options.publicUrl, c.req.url, c.req.raw.headers),
      version: packageJson.version,
      capabilities: {
        streaming: true,
        pushNotifications: true,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text"],
      defaultOutputModes: ["text"],
      skills: [...skillMap.values()],
    };
    return c.json(card, 200);
  };
}

export function registerA2ARoutes(app: OpenAPIHono, options: A2ARoutesOptions): void {
  const agentCardHandler = buildAgentCardResponse(options);
  app.get("/.well-known/agent.json", agentCardHandler);
  app.get("/.well-known/agent-card.json", agentCardHandler);

  app.post("/a2a", async (c) => {
    let payload: JsonRpcRequest;
    try {
      payload = (await c.req.json()) as JsonRpcRequest;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    if (!payload || typeof payload !== "object" || payload.jsonrpc !== "2.0" || typeof payload.method !== "string") {
      return c.json(jsonRpcError(payload?.id, -32600, "Invalid Request"), 400);
    }

    const { id, method, params } = payload;

    if (method === "tasks/get") {
      const taskId = resolveOptionalString(params?.id) ?? resolveOptionalString(params?.taskId);
      if (!taskId) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: task id is required"), 400);
      }
      const task = await options.runner.getTask(taskId);
      if (!task) {
        return c.json(jsonRpcError(id, -32001, `Task not found: ${taskId}`), 404);
      }
      return c.json(jsonRpcSuccess(id, toA2ATask(task)), 200);
    }

    if (method === "tasks/cancel") {
      const taskId = resolveOptionalString(params?.id) ?? resolveOptionalString(params?.taskId);
      if (!taskId) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: task id is required"), 400);
      }
      if (!options.runner.cancelTask) {
        return c.json(jsonRpcError(id, -32601, "Task cancellation is not supported"), 501);
      }
      const cancelled = await options.runner.cancelTask(taskId);
      if (!cancelled) {
        return c.json(jsonRpcError(id, -32001, `Task not found: ${taskId}`), 404);
      }
      return c.json(jsonRpcSuccess(id, toA2ATask(cancelled)), 200);
    }

    if (method === "message/send" || method === "tasks/send") {
      const parsedParams = A2ASendParamsSchema.safeParse(params ?? {});
      if (!parsedParams.success) {
        return c.json(jsonRpcError(id, -32602, "Invalid params", parsedParams.error.issues), 400);
      }
      const text = extractMessageText(parsedParams.data);
      if (!text) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: message text part is required"), 400);
      }

      const initialTask = await startOrContinueA2ATask(options.runner, parsedParams.data, text);
      const blocking = parsedParams.data.configuration?.blocking !== false;
      const requestedTimeout = parsedParams.data.configuration?.timeoutMs ?? DEFAULT_A2A_BLOCKING_TIMEOUT_MS;
      const timeoutMs = Math.min(Math.max(100, requestedTimeout), MAX_A2A_BLOCKING_TIMEOUT_MS);
      const latestTask = blocking
        ? (await waitForTaskCompletion(options.runner, initialTask.id, timeoutMs, c.req.raw.signal)) ?? initialTask
        : initialTask;
      return c.json(jsonRpcSuccess(id, toA2ATask(latestTask)), 200);
    }

    if (method === "message/stream" || method === "tasks/sendSubscribe") {
      const parsedParams = A2ASendParamsSchema.safeParse(params ?? {});
      if (!parsedParams.success) {
        return c.json(jsonRpcError(id, -32602, "Invalid params", parsedParams.error.issues), 400);
      }
      const text = extractMessageText(parsedParams.data);
      if (!text) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: message text part is required"), 400);
      }

      const startedTask = await startOrContinueA2ATask(options.runner, parsedParams.data, text);
      const encoder = new TextEncoder();
      const signal = c.req.raw.signal;
      let unsubscribe: (() => void) | undefined;
      let closed = false;

      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const closeStream = () => {
            if (closed) return;
            closed = true;
            unsubscribe?.();
            unsubscribe = undefined;
            try {
              controller.close();
            } catch {
              // Ignore closed stream errors.
            }
          };

          const writeFrame = (result: unknown) => {
            if (closed) return;
            const payloadText = `data: ${JSON.stringify(jsonRpcSuccess(id, result))}\n\n`;
            try {
              controller.enqueue(encoder.encode(payloadText));
            } catch {
              closeStream();
            }
          };

          const emitTerminalIfReady = (task: AgentTask) => {
            if (task.result?.output !== undefined) {
              writeFrame({
                kind: "artifact-update",
                taskId: task.id,
                contextId: task.id,
                artifact: {
                  artifactId: `${task.id}-output`,
                  name: "result",
                  parts: [{ kind: "text", type: "text", text: task.result.output }],
                },
                lastChunk: true,
              });
            }
            const responseText = extractAgentResponseText(task);
            writeFrame({
              kind: "status-update",
              taskId: task.id,
              contextId: task.id,
              status: {
                state: mapToA2AState(task.status),
                timestamp: new Date(task.updated_at).toISOString(),
                ...(responseText ? { message: toA2AMessage(`${task.id}-status`, "agent", responseText) } : {}),
              },
              final: true,
            });
          };

          const onAbort = () => closeStream();
          if (signal.aborted) {
            closeStream();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });

          const handleTaskEvent = (event: AgentTaskEvent) => {
            if (closed) return;
            if (event.type === "completed" || event.type === "failed" || event.type === "aborted") {
              if (event.task) {
                emitTerminalIfReady(event.task);
              } else {
                writeFrame({
                  kind: "status-update",
                  taskId: startedTask.id,
                  contextId: startedTask.id,
                  status: {
                    state: mapToA2AState(event.status),
                    timestamp: new Date(event.timestamp).toISOString(),
                  },
                  final: true,
                });
              }
              signal.removeEventListener("abort", onAbort);
              closeStream();
              return;
            }
            writeFrame({
              kind: "status-update",
              taskId: startedTask.id,
              contextId: startedTask.id,
              status: {
                state: mapToA2AState(event.status),
                timestamp: new Date(event.timestamp).toISOString(),
                ...(event.phase
                  ? { message: toA2AMessage(`${startedTask.id}-phase`, "agent", event.phase) }
                  : {}),
              },
              final: false,
            });
          };

          unsubscribe = options.runner.subscribeTaskEvents?.(startedTask.id, handleTaskEvent);

          const current = (await options.runner.getTask(startedTask.id)) ?? startedTask;
          if (isTerminalStatus(current.status)) {
            emitTerminalIfReady(current);
            signal.removeEventListener("abort", onAbort);
            closeStream();
            return;
          }

          writeFrame({
            kind: "status-update",
            taskId: current.id,
            contextId: current.id,
            status: {
              state: mapToA2AState(current.status),
              timestamp: new Date(current.updated_at).toISOString(),
            },
            final: false,
          });

          if (!options.runner.subscribeTaskEvents) {
            signal.removeEventListener("abort", onAbort);
            closeStream();
          }
        },
        cancel: () => {
          closed = true;
          unsubscribe?.();
          unsubscribe = undefined;
        },
      });

      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${method}`), 404);
  });
}
