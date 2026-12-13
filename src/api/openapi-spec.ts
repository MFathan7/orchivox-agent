import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { z } from "zod";

import {
  AgentTaskMessageRequestSchema,
  AgentTaskRequestSchema,
  AgentTaskSchema,
  type AgentTaskEvent,
  type IAgentRunner,
} from "./server";

const ErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    code: z.string().optional(),
  }),
});

function isTerminalTaskStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "aborted" || status === "timed_out";
}

function terminalEventType(status: string): AgentTaskEvent["type"] {
  if (status === "completed") return "completed";
  if (status === "aborted") return "aborted";
  return "failed";
}

function isTerminalEventType(type: AgentTaskEvent["type"]): boolean {
  return type === "completed" || type === "failed" || type === "aborted";
}

export function registerSpecAndTaskRoutes(app: OpenAPIHono, runner: IAgentRunner): void {
  const TaskListSchema = z.object({
    tasks: z.array(AgentTaskSchema),
  });

  const createTaskRoute = createRoute({
    method: "post",
    path: "/v1/agent/tasks",
    summary: "Assign an asynchronous agent task",
    description:
      "Queues a background task. When the task finishes the runner posts the final task record to webhook_url, if one was given.",
    tags: ["agent-tasks"],
    request: {
      body: {
        required: true,
        content: { "application/json": { schema: AgentTaskRequestSchema } },
      },
    },
    responses: {
      202: {
        description: "The queued task record",
        content: { "application/json": { schema: AgentTaskSchema } },
      },
      400: { description: "Invalid request", content: { "application/json": { schema: ErrorSchema } } },
      401: { description: "Missing or invalid api key", content: { "application/json": { schema: ErrorSchema } } },
      500: { description: "Runner failure", content: { "application/json": { schema: ErrorSchema } } },
    },
  });

  const getTaskRoute = createRoute({
    method: "get",
    path: "/v1/agent/tasks/{id}",
    summary: "Inspect an asynchronous agent task",
    description: "Returns the current task record, including the result once the task completed.",
    tags: ["agent-tasks"],
    request: {
      params: z.object({ id: z.string().min(1) }),
    },
    responses: {
      200: {
        description: "The task record",
        content: { "application/json": { schema: AgentTaskSchema } },
      },
      401: { description: "Missing or invalid api key", content: { "application/json": { schema: ErrorSchema } } },
      404: { description: "Unknown task id", content: { "application/json": { schema: ErrorSchema } } },
    },
  });

  const listTasksRoute = createRoute({
    method: "get",
    path: "/v1/agent/tasks",
    summary: "List asynchronous agent tasks",
    description: "Returns all tasks currently tracked by the agent runner.",
    tags: ["agent-tasks"],
    responses: {
      200: {
        description: "List of task records",
        content: { "application/json": { schema: TaskListSchema } },
      },
      401: { description: "Missing or invalid api key", content: { "application/json": { schema: ErrorSchema } } },
    },
  });

  const sendTaskMessageRoute = createRoute({
    method: "post",
    path: "/v1/agent/tasks/{id}/messages",
    summary: "Send a follow-up message to an agent task",
    description: "Steers an active task live or continues a finished task under the same task id.",
    tags: ["agent-tasks"],
    request: {
      params: z.object({ id: z.string().min(1) }),
      body: {
        required: true,
        content: { "application/json": { schema: AgentTaskMessageRequestSchema } },
      },
    },
    responses: {
      200: {
        description: "The updated task record",
        content: { "application/json": { schema: AgentTaskSchema } },
      },
      400: { description: "Invalid request", content: { "application/json": { schema: ErrorSchema } } },
      401: { description: "Missing or invalid api key", content: { "application/json": { schema: ErrorSchema } } },
      404: { description: "Unknown task id", content: { "application/json": { schema: ErrorSchema } } },
      501: { description: "Not supported by runner", content: { "application/json": { schema: ErrorSchema } } },
    },
  });

  const cancelTaskRoute = createRoute({
    method: "post",
    path: "/v1/agent/tasks/{id}/cancel",
    summary: "Cancel a running agent task",
    description: "Stops an active background task and returns its updated state.",
    tags: ["agent-tasks"],
    request: {
      params: z.object({ id: z.string().min(1) }),
    },
    responses: {
      200: {
        description: "The updated task record",
        content: { "application/json": { schema: AgentTaskSchema } },
      },
      401: { description: "Missing or invalid api key", content: { "application/json": { schema: ErrorSchema } } },
      404: { description: "Unknown task id", content: { "application/json": { schema: ErrorSchema } } },
      501: { description: "Not supported by runner", content: { "application/json": { schema: ErrorSchema } } },
    },
  });

  app.openapi(listTasksRoute, async (c) => {
    const tasks = await runner.listTasks?.() ?? [];
    return c.json({ tasks }, 200);
  });

  app.openapi(createTaskRoute, async (c) => {
    const body = c.req.valid("json");
    const task = await runner.startTask(body);
    return c.json(task, 202);
  });

  app.openapi(getTaskRoute, async (c) => {
    const task = await runner.getTask(c.req.param("id"));
    if (!task) {
      return c.json({ error: { message: "task not found", type: "invalid_request_error" } }, 404);
    }
    return c.json(task, 200);
  });

  app.openapi(sendTaskMessageRoute, async (c) => {
    if (!runner.sendTaskMessage) {
      return c.json({ error: { message: "task messaging is not supported", type: "server_error" } }, 501);
    }
    const body = c.req.valid("json");
    const task = await runner.sendTaskMessage(c.req.param("id"), body.message);
    if (!task) {
      return c.json({ error: { message: "task not found", type: "invalid_request_error" } }, 404);
    }
    return c.json(task, 200);
  });

  app.openapi(cancelTaskRoute, async (c) => {
    if (!runner.cancelTask) {
      return c.json({ error: { message: "task cancellation is not supported", type: "server_error" } }, 501);
    }
    const task = await runner.cancelTask(c.req.param("id"));
    if (!task) {
      return c.json({ error: { message: "task not found", type: "invalid_request_error" } }, 404);
    }
    return c.json(task, 200);
  });

  app.get("/v1/agent/tasks/:id/events", async (c) => {
    const id = c.req.param("id");
    const initialTask = await runner.getTask(id);
    if (!initialTask) {
      return c.json({ error: { message: "task not found", type: "invalid_request_error" } }, 404);
    }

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
            // Stream may already be closed by consumer.
          }
        };

        const sendEvent = (event: AgentTaskEvent) => {
          if (closed) return;
          const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
          try {
            controller.enqueue(encoder.encode(payload));
          } catch {
            closeStream();
          }
        };

        const onAbort = () => closeStream();
        if (signal.aborted) {
          closeStream();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });

        unsubscribe = runner.subscribeTaskEvents?.(id, (event) => {
          sendEvent(event);
          if (isTerminalEventType(event.type)) {
            signal.removeEventListener("abort", onAbort);
            closeStream();
          }
        });

        const latest = (await runner.getTask(id)) ?? initialTask;
        const initialEvent: AgentTaskEvent = {
          type: isTerminalTaskStatus(latest.status) ? terminalEventType(latest.status) : "status",
          task_id: latest.id,
          status: latest.status,
          task: latest,
          timestamp: Date.now(),
        };
        sendEvent(initialEvent);

        if (isTerminalTaskStatus(latest.status) || !runner.subscribeTaskEvents) {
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
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "Orchivox Agent Gateway", version: "0.2.0" },
  });

  app.get("/docs", Scalar({ url: "/openapi.json", theme: "kepler" }));
}
