import { z } from "zod";

import type { RemoteAgentConfig } from "../config/loader";
import type { AgentTool, ToolRegistry } from "../tools/registry";

export interface RemoteAgentCallInput {
  task: string;
  profile?: string;
  agent?: string;
  wait?: boolean;
  writeIsolation?: boolean;
  signal?: AbortSignal;
}

export interface RemoteAgentResult {
  alias: string;
  protocol: RemoteAgentConfig["protocol"];
  taskId?: string;
  status: string;
  output?: string;
  raw: unknown;
}

export interface RemoteAgentDiscovery {
  alias: string;
  protocol: RemoteAgentConfig["protocol"];
  url: string;
  description?: string;
  card?: Record<string, unknown>;
  error?: string;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function hasExistingHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function resolveRemoteHeaders(config: RemoteAgentConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...config.headers,
  };
  const apiKey =
    config.api_key ?? (config.api_key_env ? process.env[config.api_key_env] : undefined);
  if (apiKey && !hasExistingHeader(headers, "authorization") && !hasExistingHeader(headers, "x-api-key")) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function isTerminalState(status: string | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "aborted" ||
    status === "timed_out" ||
    status === "canceled" ||
    status === "rejected"
  );
}

function extractA2APartsText(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return undefined;
  const lines = parts
    .filter((entry): entry is { text?: unknown } => Boolean(entry) && typeof entry === "object")
    .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
    .filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function extractA2AOutput(taskRecord: Record<string, unknown>): string | undefined {
  const artifacts = taskRecord.artifacts;
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    const texts = artifacts
      .filter((artifact): artifact is { parts?: unknown } => Boolean(artifact) && typeof artifact === "object")
      .map((artifact) => extractA2APartsText(artifact.parts))
      .filter((text): text is string => Boolean(text));
    if (texts.length > 0) return texts.join("\n\n");
  }
  const status = taskRecord.status as { message?: { parts?: unknown } } | undefined;
  const statusText = extractA2APartsText(status?.message?.parts);
  if (statusText) return statusText;

  const history = taskRecord.history;
  if (Array.isArray(history)) {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const entry = history[index] as { role?: unknown; parts?: unknown } | undefined;
      if (entry?.role === "agent") {
        const text = extractA2APartsText(entry.parts);
        if (text) return text;
      }
    }
  }
  return undefined;
}

export class RemoteAgentClient {
  private readonly agents = new Map<string, RemoteAgentConfig>();
  private readonly discoveredRpcUrls = new Map<string, string>();
  private rpcCounter = 0;

  constructor(configs: Record<string, RemoteAgentConfig> = {}) {
    for (const [alias, config] of Object.entries(configs)) {
      if (config.enabled !== false) {
        this.agents.set(alias, config);
      }
    }
  }

  hasAgents(): boolean {
    return this.agents.size > 0;
  }

  listAliases(): Array<{ alias: string; protocol: RemoteAgentConfig["protocol"]; url: string; description?: string }> {
    return [...this.agents.entries()].map(([alias, config]) => ({
      alias,
      protocol: config.protocol,
      url: config.url,
      ...(config.description ? { description: config.description } : {}),
    }));
  }

  async discover(alias: string, signal?: AbortSignal): Promise<RemoteAgentDiscovery> {
    const config = this.requireAgent(alias);
    const headers = resolveRemoteHeaders(config);
    delete headers["content-type"];
    const requestSignal = combineSignals(config.timeout_ms, signal);

    try {
      if (config.protocol === "a2a") {
        const parsed = new URL(config.url);
        const candidates = [
          `${parsed.origin}/.well-known/agent.json`,
          `${trimTrailingSlash(config.url)}/.well-known/agent.json`,
          `${parsed.origin}/.well-known/agent-card.json`,
        ];
        let lastStatus = 0;
        for (const candidate of [...new Set(candidates)]) {
          const response = await fetch(candidate, { method: "GET", headers, signal: requestSignal });
          lastStatus = response.status;
          if (!response.ok) continue;
          const card = (await response.json()) as Record<string, unknown>;
          if (typeof card.url === "string" && card.url.trim().length > 0) {
            this.discoveredRpcUrls.set(alias, card.url.trim());
          }
          return {
            alias,
            protocol: config.protocol,
            url: config.url,
            ...(config.description ? { description: config.description } : {}),
            card,
          };
        }
        throw new Error(`discovery returned HTTP ${lastStatus}`);
      }

      if (config.protocol === "orchivox") {
        const base = trimTrailingSlash(config.url);
        for (const path of [`${base}/.well-known/agent.json`, `${base}/openapi.json`]) {
          const response = await fetch(path, { method: "GET", headers, signal: requestSignal });
          if (!response.ok) continue;
          const card = (await response.json()) as Record<string, unknown>;
          return {
            alias,
            protocol: config.protocol,
            url: config.url,
            ...(config.description ? { description: config.description } : {}),
            card,
          };
        }
        throw new Error("Orchivox endpoint did not expose agent card or openapi.json");
      }

      const base = trimTrailingSlash(config.url);
      const modelsUrl = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      const response = await fetch(modelsUrl, { method: "GET", headers, signal: requestSignal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const card = (await response.json()) as Record<string, unknown>;
      return {
        alias,
        protocol: config.protocol,
        url: config.url,
        ...(config.description ? { description: config.description } : {}),
        card,
      };
    } catch (error) {
      return {
        alias,
        protocol: config.protocol,
        url: config.url,
        ...(config.description ? { description: config.description } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async call(alias: string, input: RemoteAgentCallInput): Promise<RemoteAgentResult> {
    const config = this.requireAgent(alias);
    const wait = input.wait !== false;

    if (config.protocol === "a2a") {
      const endpoint = await this.resolveA2ARpcUrl(alias, config, input.signal);
      const metadata: Record<string, unknown> = {};
      if (input.profile) metadata.profile = input.profile;
      if (input.agent) metadata.agent = input.agent;
      if (input.writeIsolation !== undefined) metadata.write_isolation = input.writeIsolation;

      const result = await this.postA2ARpc(
        endpoint,
        config,
        "message/send",
        {
          message: {
            role: "user",
            parts: [{ kind: "text", type: "text", text: input.task }],
          },
          configuration: {
            blocking: wait,
            timeoutMs: config.timeout_ms,
          },
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        },
        input.signal,
      );
      return this.formatA2AResult(alias, config.protocol, result);
    }

    if (config.protocol === "orchivox") {
      const base = trimTrailingSlash(config.url);
      const headers = resolveRemoteHeaders(config);
      const requestSignal = combineSignals(config.timeout_ms, input.signal);
      const createResponse = await fetch(`${base}/v1/agent/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          task: input.task,
          ...(input.profile ? { profile: input.profile } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          ...(input.writeIsolation !== undefined ? { write_isolation: input.writeIsolation } : {}),
        }),
        signal: requestSignal,
      });
      if (!createResponse.ok) {
        throw new Error(`remote Orchivox task creation failed with HTTP ${createResponse.status}: ${await createResponse.text()}`);
      }
      let taskRecord = (await createResponse.json()) as Record<string, unknown>;
      const taskId = String(taskRecord.id ?? "");
      if (wait && taskId && !isTerminalState(String(taskRecord.status ?? ""))) {
        taskRecord = await this.pollOrchivoxTask(base, taskId, config, requestSignal);
      }
      return this.formatOrchivoxResult(alias, config.protocol, taskRecord);
    }

    const base = trimTrailingSlash(config.url);
    const completionsUrl = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
    const response = await fetch(completionsUrl, {
      method: "POST",
      headers: resolveRemoteHeaders(config),
      body: JSON.stringify({
        model: input.agent ?? input.profile ?? "orchivox-main",
        messages: [{ role: "user", content: input.task }],
        stream: false,
      }),
      signal: combineSignals(config.timeout_ms, input.signal),
    });
    if (!response.ok) {
      throw new Error(`remote OpenAI agent failed with HTTP ${response.status}: ${await response.text()}`);
    }
    const payload = (await response.json()) as {
      id?: string;
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    return {
      alias,
      protocol: config.protocol,
      ...(payload.id ? { taskId: payload.id } : {}),
      status: payload.choices?.[0]?.finish_reason ?? "completed",
      output: content,
      raw: payload,
    };
  }

  async getTask(alias: string, taskId: string, signal?: AbortSignal): Promise<RemoteAgentResult> {
    const config = this.requireAgent(alias);
    if (config.protocol === "a2a") {
      const endpoint = await this.resolveA2ARpcUrl(alias, config, signal);
      const result = await this.postA2ARpc(endpoint, config, "tasks/get", { id: taskId }, signal);
      return this.formatA2AResult(alias, config.protocol, result);
    }
    if (config.protocol === "orchivox") {
      const base = trimTrailingSlash(config.url);
      const headers = resolveRemoteHeaders(config);
      delete headers["content-type"];
      const response = await fetch(`${base}/v1/agent/tasks/${encodeURIComponent(taskId)}`, {
        method: "GET",
        headers,
        signal: combineSignals(config.timeout_ms, signal),
      });
      if (!response.ok) {
        throw new Error(`remote task lookup failed with HTTP ${response.status}: ${await response.text()}`);
      }
      const record = (await response.json()) as Record<string, unknown>;
      return this.formatOrchivoxResult(alias, config.protocol, record);
    }
    throw new Error(`remote agent "${alias}" uses stateless openai protocol and does not support task lookup`);
  }

  async sendMessage(
    alias: string,
    taskId: string,
    message: string,
    options: { wait?: boolean; signal?: AbortSignal } = {},
  ): Promise<RemoteAgentResult> {
    const config = this.requireAgent(alias);
    const wait = options.wait === true;

    if (config.protocol === "a2a") {
      const endpoint = await this.resolveA2ARpcUrl(alias, config, options.signal);
      const result = await this.postA2ARpc(
        endpoint,
        config,
        "message/send",
        {
          taskId,
          message: {
            role: "user",
            taskId,
            parts: [{ kind: "text", type: "text", text: message }],
          },
          configuration: {
            blocking: wait,
            timeoutMs: config.timeout_ms,
          },
        },
        options.signal,
      );
      return this.formatA2AResult(alias, config.protocol, result);
    }

    if (config.protocol === "orchivox") {
      const base = trimTrailingSlash(config.url);
      const requestSignal = combineSignals(config.timeout_ms, options.signal);
      const response = await fetch(`${base}/v1/agent/tasks/${encodeURIComponent(taskId)}/messages`, {
        method: "POST",
        headers: resolveRemoteHeaders(config),
        body: JSON.stringify({ message }),
        signal: requestSignal,
      });
      if (!response.ok) {
        throw new Error(`remote task message failed with HTTP ${response.status}: ${await response.text()}`);
      }
      let record = (await response.json()) as Record<string, unknown>;
      if (wait && !isTerminalState(String(record.status ?? ""))) {
        record = await this.pollOrchivoxTask(base, taskId, config, requestSignal);
      }
      return this.formatOrchivoxResult(alias, config.protocol, record);
    }

    throw new Error(`remote agent "${alias}" uses stateless openai protocol and does not support task messages`);
  }

  registerTools(registry: ToolRegistry): void {
    if (!this.hasAgents()) return;
    registry.register(this.createListTool());
    registry.register(this.createCallTool());
    registry.register(this.createStatusTool());
    registry.register(this.createMessageTool());
  }

  private createListTool(): AgentTool {
    return {
      name: "remote_agent_list",
      description:
        "List owner-configured external peer agents and optionally fetch their live discovery cards or skills.",
      parameters: z.object({
        discover: z.boolean().default(false).describe("Fetch live capabilities from each remote agent."),
      }),
      readOnly: true,
      allowInPlan: true,
      resolveWorkspaceArgs: false,
      concurrency: "shared",
      execute: async (args, context) => {
        const request = args as { discover: boolean };
        const entries = this.listAliases();
        if (!request.discover) {
          return JSON.stringify(entries, null, 2);
        }
        const discovered = await Promise.all(
          entries.map((entry) => this.discover(entry.alias, context?.signal)),
        );
        return JSON.stringify(discovered, null, 2);
      },
    };
  }

  private createCallTool(): AgentTool {
    return {
      name: "remote_agent_call",
      description: "Send a task to an owner-configured external remote agent (A2A, Orchivox HTTP, or OpenAI).",
      parameters: z.object({
        alias: z.string().min(1).describe("Configured alias name under remote_agents."),
        task: z.string().min(1).describe("Task prompt to send to the remote agent."),
        profile: z.enum(["orchivox-main", "orchivox-plan", "orchivox-ultrawork"]).optional(),
        agent: z.string().min(1).optional(),
        wait: z.boolean().default(true).describe("Wait for completion before returning."),
      }),
      readOnly: false,
      resolveWorkspaceArgs: false,
      execute: async (args, context) => {
        const request = args as {
          alias: string;
          task: string;
          profile?: string;
          agent?: string;
          wait: boolean;
        };
        const result = await this.call(request.alias, {
          task: request.task,
          profile: request.profile,
          agent: request.agent,
          wait: request.wait,
          signal: context?.signal,
        });
        return JSON.stringify(result, null, 2);
      },
    };
  }

  private createStatusTool(): AgentTool {
    return {
      name: "remote_agent_status",
      description: "Inspect the status and output of a task on a configured remote A2A or Orchivox agent.",
      parameters: z.object({
        alias: z.string().min(1),
        task_id: z.string().min(1),
      }),
      readOnly: true,
      allowInPlan: true,
      resolveWorkspaceArgs: false,
      concurrency: "shared",
      execute: async (args, context) => {
        const request = args as { alias: string; task_id: string };
        const result = await this.getTask(request.alias, request.task_id, context?.signal);
        return JSON.stringify(result, null, 2);
      },
    };
  }

  private createMessageTool(): AgentTool {
    return {
      name: "remote_agent_message",
      description: "Send a live steering or follow-up message to an existing task on a remote A2A or Orchivox agent.",
      parameters: z.object({
        alias: z.string().min(1),
        task_id: z.string().min(1),
        message: z.string().min(1),
        wait: z.boolean().default(false),
      }),
      readOnly: false,
      resolveWorkspaceArgs: false,
      execute: async (args, context) => {
        const request = args as { alias: string; task_id: string; message: string; wait: boolean };
        const result = await this.sendMessage(request.alias, request.task_id, request.message, {
          wait: request.wait,
          signal: context?.signal,
        });
        return JSON.stringify(result, null, 2);
      },
    };
  }

  private requireAgent(alias: string): RemoteAgentConfig {
    const config = this.agents.get(alias);
    if (!config) {
      throw new Error(`unknown or disabled remote agent "${alias}"`);
    }
    return config;
  }

  private async resolveA2ARpcUrl(
    alias: string,
    config: RemoteAgentConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.discoveredRpcUrls.get(alias);
    if (cached) return cached;

    const parsed = new URL(config.url);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      const discovery = await this.discover(alias, signal);
      const discovered = discovery.card?.url;
      if (typeof discovered === "string" && discovered.trim().length > 0) {
        this.discoveredRpcUrls.set(alias, discovered.trim());
        return discovered.trim();
      }
      return `${trimTrailingSlash(config.url)}/a2a`;
    }
    return config.url;
  }

  private async postA2ARpc(
    endpoint: string,
    config: RemoteAgentConfig,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.rpcCounter += 1;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: resolveRemoteHeaders(config),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `rpc-${this.rpcCounter}`,
        method,
        params,
      }),
      signal: combineSignals(config.timeout_ms, signal),
    });
    const text = await response.text();
    let payload: { result?: Record<string, unknown>; error?: { code?: number; message?: string } };
    try {
      payload = JSON.parse(text) as { result?: Record<string, unknown>; error?: { code?: number; message?: string } };
    } catch {
      throw new Error(`remote A2A endpoint returned invalid JSON (HTTP ${response.status}): ${text.slice(0, 300)}`);
    }
    if (!response.ok || payload.error) {
      throw new Error(
        payload.error?.message
          ? `remote A2A error (${payload.error.code ?? response.status}): ${payload.error.message}`
          : `remote A2A HTTP ${response.status}`,
      );
    }
    return payload.result ?? {};
  }

  private async pollOrchivoxTask(
    base: string,
    taskId: string,
    config: RemoteAgentConfig,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const headers = resolveRemoteHeaders(config);
    delete headers["content-type"];
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (signal.aborted) break;
      const response = await fetch(`${base}/v1/agent/tasks/${encodeURIComponent(taskId)}`, {
        method: "GET",
        headers,
        signal,
      });
      if (!response.ok) {
        throw new Error(`remote Orchivox poll failed with HTTP ${response.status}`);
      }
      const record = (await response.json()) as Record<string, unknown>;
      if (isTerminalState(String(record.status ?? ""))) {
        return record;
      }
    }
    return { id: taskId, status: "running" };
  }

  private formatA2AResult(
    alias: string,
    protocol: RemoteAgentConfig["protocol"],
    record: Record<string, unknown>,
  ): RemoteAgentResult {
    const statusObj = record.status as { state?: unknown } | undefined;
    return {
      alias,
      protocol,
      ...(typeof record.id === "string" ? { taskId: record.id } : {}),
      status: typeof statusObj?.state === "string" ? statusObj.state : "unknown",
      output: extractA2AOutput(record),
      raw: record,
    };
  }

  private formatOrchivoxResult(
    alias: string,
    protocol: RemoteAgentConfig["protocol"],
    record: Record<string, unknown>,
  ): RemoteAgentResult {
    const result = record.result as { output?: unknown; error?: { message?: unknown } } | undefined;
    const output =
      typeof result?.output === "string"
        ? result.output
        : typeof result?.error?.message === "string"
          ? result.error.message
          : undefined;
    return {
      alias,
      protocol,
      ...(typeof record.id === "string" ? { taskId: record.id } : {}),
      status: typeof record.status === "string" ? record.status : "unknown",
      ...(output !== undefined ? { output } : {}),
      raw: record,
    };
  }
}
