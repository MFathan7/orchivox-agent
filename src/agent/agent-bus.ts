import { z } from "zod";

import type { AgentTool, ToolRegistry } from "../tools/registry";
import type { SubagentState } from "../types/schema";
import { currentTurnContext } from "./turn-context";

export type AgentBusMessageKind = "message" | "question" | "reply" | "broadcast";

export interface AgentBusMessage {
  id: string;
  sessionId: string;
  from: string;
  to: string;
  kind: AgentBusMessageKind;
  body: string;
  channel?: string;
  replyTo?: string;
  createdAt: number;
  readBy: string[];
}

export interface AgentBusWorkerRef {
  id: string;
  status: SubagentState;
  agent?: string;
  description?: string;
}

export interface AgentMessageBusOptions {
  listSessionWorkers: (sessionId: string) => AgentBusWorkerRef[];
  steerWorker: (workerId: string, instruction: string) => boolean;
  onParentMessage?: (message: AgentBusMessage) => void;
  onWorkerTranscript?: (workerId: string, line: string) => void;
  maxMessagesPerSession?: number;
}

export interface AgentBusSendInput {
  sessionId: string;
  from: string;
  to: string;
  body: string;
  replyTo?: string;
  kind?: AgentBusMessageKind;
}

export interface AgentBusSendResult {
  message: AgentBusMessage;
  deliveredTo: string[];
  offlineTargets: string[];
  resolvedQuestionId?: string;
}

export interface AgentBusAskInput {
  sessionId: string;
  workerId: string;
  question: string;
  context?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AgentBusAskResult {
  question: AgentBusMessage;
  reply?: AgentBusMessage;
  timedOut: boolean;
}

export interface AgentBusListInput {
  sessionId: string;
  viewer: string;
  channel?: string;
  from?: string;
  unreadOnly?: boolean;
  limit?: number;
  markRead?: boolean;
}

interface PendingQuestion {
  sessionId: string;
  message: AgentBusMessage;
  resolve: (reply?: AgentBusMessage) => void;
}

const DEFAULT_MAX_MESSAGES_PER_SESSION = 500;
const ACTIVE_WORKER_STATUSES = new Set<SubagentState>(["queued", "preparing", "running", "finalizing"]);

function isBroadcastTarget(target: string): boolean {
  return target === "all" || target.startsWith("#");
}

function visibleToViewer(message: AgentBusMessage, viewer: string): boolean {
  if (viewer === "parent") return true;
  return (
    message.to === viewer ||
    message.from === viewer ||
    message.to === "all" ||
    message.to.startsWith("#")
  );
}

function formatSteerText(message: AgentBusMessage): string {
  const headerParts = [
    message.to === "all" || message.to.startsWith("#") ? `agent-bus ${message.to}` : "agent-bus",
    `from=${message.from}`,
    `id=${message.id}`,
  ];
  if (message.replyTo) headerParts.push(`reply_to=${message.replyTo}`);
  return `[${headerParts.join(" ")}]: ${message.body}`;
}

function cloneMessage(message: AgentBusMessage): AgentBusMessage {
  return { ...message, readBy: [...message.readBy] };
}

export class AgentMessageBus {
  private readonly listSessionWorkers: (sessionId: string) => AgentBusWorkerRef[];
  private readonly steerWorker: (workerId: string, instruction: string) => boolean;
  private readonly onParentMessage?: (message: AgentBusMessage) => void;
  private readonly onWorkerTranscript?: (workerId: string, line: string) => void;
  private readonly maxMessagesPerSession: number;
  private readonly messagesBySession = new Map<string, AgentBusMessage[]>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly messageListeners = new Set<(message: AgentBusMessage) => void>();
  private readonly questionListeners = new Set<(message: AgentBusMessage) => void>();
  private counter = 0;

  constructor(options: AgentMessageBusOptions) {
    this.listSessionWorkers = options.listSessionWorkers;
    this.steerWorker = options.steerWorker;
    this.onParentMessage = options.onParentMessage;
    this.onWorkerTranscript = options.onWorkerTranscript;
    this.maxMessagesPerSession = Math.max(10, options.maxMessagesPerSession ?? DEFAULT_MAX_MESSAGES_PER_SESSION);
  }

  onMessage(listener: (message: AgentBusMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onQuestion(listener: (message: AgentBusMessage) => void): () => void {
    this.questionListeners.add(listener);
    return () => this.questionListeners.delete(listener);
  }

  send(input: AgentBusSendInput): AgentBusSendResult {
    const sessionId = input.sessionId || "default";
    const from = input.from.trim();
    const to = input.to.trim();
    const body = input.body.trim();
    if (!from) throw new Error("sender must not be empty");
    if (!to) throw new Error("recipient must not be empty");
    if (!body) throw new Error("message body must not be empty");

    const sessionWorkers = this.listSessionWorkers(sessionId);
    const broadcast = isBroadcastTarget(to);
    if (to !== "parent" && !broadcast) {
      const targetExists = sessionWorkers.some((worker) => worker.id === to);
      if (!targetExists) {
        throw new Error(`unknown worker "${to}" in this session`);
      }
    }

    const pendingToResolve = this.findResolvableQuestion(sessionId, from, to, input.replyTo);
    const resolvedQuestionId = pendingToResolve?.message.id;
    const replyTo = input.replyTo ?? resolvedQuestionId;
    const channel = to.startsWith("#") ? to : to === "all" ? "all" : undefined;
    const kind: AgentBusMessageKind =
      input.kind ?? (replyTo ? "reply" : broadcast ? "broadcast" : "message");

    const message: AgentBusMessage = {
      id: this.nextId(),
      sessionId,
      from,
      to,
      kind,
      body,
      ...(channel ? { channel } : {}),
      ...(replyTo ? { replyTo } : {}),
      createdAt: Date.now(),
      readBy: [from],
    };

    this.appendMessage(message);

    if (pendingToResolve) {
      this.pendingQuestions.delete(pendingToResolve.message.id);
      pendingToResolve.resolve(cloneMessage(message));
    }

    const deliveredTo: string[] = [];
    const offlineTargets: string[] = [];
    const steerText = formatSteerText(message);

    if (to === "parent") {
      this.onParentMessage?.(cloneMessage(message));
      deliveredTo.push("parent");
    } else if (broadcast) {
      for (const worker of sessionWorkers) {
        if (worker.id === from) continue;
        if (this.tryDeliverToWorker(worker.id, steerText)) {
          deliveredTo.push(worker.id);
        } else {
          offlineTargets.push(worker.id);
        }
      }
      if (from !== "parent") {
        this.onParentMessage?.(cloneMessage(message));
        deliveredTo.push("parent");
      }
    } else {
      if (this.tryDeliverToWorker(to, steerText)) {
        deliveredTo.push(to);
      } else {
        offlineTargets.push(to);
      }
    }

    this.emitMessage(message);
    return {
      message: cloneMessage(message),
      deliveredTo,
      offlineTargets,
      ...(resolvedQuestionId ? { resolvedQuestionId } : {}),
    };
  }

  async askParent(input: AgentBusAskInput): Promise<AgentBusAskResult> {
    const sessionId = input.sessionId || "default";
    const workerId = input.workerId.trim();
    if (!workerId) throw new Error("workerId is required to ask parent");
    const questionText = input.question.trim();
    if (!questionText) throw new Error("question must not be empty");
    const contextText = input.context?.trim();
    const body = contextText ? `${questionText}\nContext: ${contextText}` : questionText;

    const questionMessage: AgentBusMessage = {
      id: this.nextId(),
      sessionId,
      from: workerId,
      to: "parent",
      kind: "question",
      body,
      createdAt: Date.now(),
      readBy: [workerId],
    };

    this.appendMessage(questionMessage);

    if (input.signal?.aborted) {
      this.emitMessage(questionMessage);
      return { question: cloneMessage(questionMessage), timedOut: true };
    }

    const reply = await new Promise<AgentBusMessage | undefined>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        if (onAbort && input.signal) input.signal.removeEventListener("abort", onAbort);
        this.pendingQuestions.delete(questionMessage.id);
      };

      const finish = (answer?: AgentBusMessage): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(answer);
      };

      this.pendingQuestions.set(questionMessage.id, {
        sessionId,
        message: questionMessage,
        resolve: finish,
      });

      const timeoutMs = Math.max(1, input.timeoutMs);
      timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();

      if (input.signal) {
        onAbort = () => finish(undefined);
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.onParentMessage?.(cloneMessage(questionMessage));
      this.onWorkerTranscript?.(workerId, `[agent-bus question id=${questionMessage.id} -> parent]: ${questionText}`);
      this.emitMessage(questionMessage);
    });

    if (reply) {
      return {
        question: cloneMessage(questionMessage),
        reply,
        timedOut: false,
      };
    }
    return {
      question: cloneMessage(questionMessage),
      timedOut: true,
    };
  }

  listMessages(input: AgentBusListInput): AgentBusMessage[] {
    const sessionId = input.sessionId || "default";
    const viewer = input.viewer.trim();
    const limit = Math.max(1, Math.min(100, input.limit ?? 20));
    const markRead = input.markRead ?? true;
    const list = this.messagesBySession.get(sessionId) ?? [];

    const matching: AgentBusMessage[] = [];
    for (const entry of list) {
      if (!visibleToViewer(entry, viewer)) continue;
      if (input.channel && entry.channel !== input.channel && entry.to !== input.channel) continue;
      if (input.from && entry.from !== input.from) continue;
      if (input.unreadOnly && entry.readBy.includes(viewer)) continue;
      matching.push(entry);
    }

    const sliced = matching.slice(-limit);
    const snapshot = sliced.map(cloneMessage);
    if (markRead && viewer.length > 0) {
      for (const entry of sliced) {
        if (!entry.readBy.includes(viewer)) entry.readBy.push(viewer);
      }
    }
    return snapshot;
  }

  getPendingQuestions(sessionId: string, workerIds?: string[]): AgentBusMessage[] {
    const effectiveSession = sessionId || "default";
    const allowedWorkers = workerIds ? new Set(workerIds) : undefined;
    const pending: AgentBusMessage[] = [];
    for (const item of this.pendingQuestions.values()) {
      if (item.sessionId !== effectiveSession) continue;
      if (allowedWorkers && !allowedWorkers.has(item.message.from)) continue;
      pending.push(cloneMessage(item.message));
    }
    return pending;
  }

  async waitForQuestion(
    sessionId: string,
    workerIds: string[] | undefined,
    signal?: AbortSignal,
  ): Promise<AgentBusMessage | undefined> {
    const existing = this.getPendingQuestions(sessionId, workerIds);
    if (existing.length > 0) return existing[0];
    if (signal?.aborted) return undefined;

    const effectiveSession = sessionId || "default";
    const allowedWorkers = workerIds ? new Set(workerIds) : undefined;
    return await new Promise<AgentBusMessage | undefined>((resolve) => {
      let settled = false;
      let onAbort: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;

      const finish = (question?: AgentBusMessage): void => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        resolve(question);
      };

      unsubscribe = this.onQuestion((question) => {
        if (question.sessionId !== effectiveSession) return;
        if (allowedWorkers && !allowedWorkers.has(question.from)) return;
        finish(cloneMessage(question));
      });

      if (signal) {
        onAbort = () => finish(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  clearSession(sessionId: string): void {
    const effectiveSession = sessionId || "default";
    this.messagesBySession.delete(effectiveSession);
    for (const [id, pending] of this.pendingQuestions) {
      if (pending.sessionId === effectiveSession) {
        this.pendingQuestions.delete(id);
        pending.resolve(undefined);
      }
    }
  }

  registerTools(registry: ToolRegistry): void {
    registry.register(this.createSendMessageTool());
    registry.register(this.createReadMessagesTool());
    registry.register(this.createAskParentTool());
  }

  private createSendMessageTool(): AgentTool {
    return {
      name: "agent_send_message",
      description:
        "Send a live coordination message on the session bus to 'parent', a sibling worker id, 'all', or a '#channel'. Use reply_to when answering an open worker question.",
      parameters: z.object({
        to: z.string().min(1).describe("Target recipient: 'parent', a worker id, 'all', or '#channel'."),
        message: z.string().min(1).describe("Message content to deliver."),
        reply_to: z.string().min(1).optional().describe("Optional question/message id being answered."),
      }),
      readOnly: true,
      allowInPlan: true,
      resolveWorkspaceArgs: false,
      execute: (args) => {
        const request = args as { to: string; message: string; reply_to?: string };
        const ctx = currentTurnContext();
        const sessionId = ctx?.sessionId ?? "default";
        const from = ctx?.workerId ?? "parent";
        const sent = this.send({
          sessionId,
          from,
          to: request.to,
          body: request.message,
          replyTo: request.reply_to,
        });
        const lines = [`sent message_id=${sent.message.id} to=${sent.message.to}`];
        if (sent.deliveredTo.length > 0) {
          lines.push(`delivered_to: ${sent.deliveredTo.join(", ")}`);
        }
        if (sent.offlineTargets.length > 0) {
          lines.push(`offline_targets: ${sent.offlineTargets.join(", ")}`);
          if (!isBroadcastTarget(request.to) && request.to !== "parent") {
            lines.push(
              `Target "${request.to}" is not currently active. Resume it with spawn_subagents(continue_from="${request.to}") if a follow-up turn is needed.`,
            );
          }
        }
        if (sent.resolvedQuestionId) {
          lines.push(`resolved_question: ${sent.resolvedQuestionId}`);
        }
        return lines.join("\n");
      },
    };
  }

  private createReadMessagesTool(): AgentTool {
    return {
      name: "agent_read_messages",
      description:
        "Read messages from the session agent bus (direct messages, broadcasts, and '#channel' threads), plus active peer worker ids and open worker questions.",
      parameters: z.object({
        channel: z.string().min(1).optional().describe("Optional filter such as '#api' or 'all'."),
        from: z.string().min(1).optional().describe("Optional sender id filter."),
        unread_only: z.boolean().default(false).describe("Return only messages not yet read by this caller."),
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of recent messages to return."),
      }),
      readOnly: true,
      allowInPlan: true,
      resolveWorkspaceArgs: false,
      concurrency: "shared",
      execute: (args) => {
        const request = args as {
          channel?: string;
          from?: string;
          unread_only: boolean;
          limit: number;
        };
        const ctx = currentTurnContext();
        const sessionId = ctx?.sessionId ?? "default";
        const viewer = ctx?.workerId ?? "parent";
        const messages = this.listMessages({
          sessionId,
          viewer,
          channel: request.channel,
          from: request.from,
          unreadOnly: request.unread_only,
          limit: request.limit,
          markRead: true,
        });
        const peers = this.listSessionWorkers(sessionId).filter((worker) => worker.id !== viewer);
        const activePeers = peers.filter((worker) => ACTIVE_WORKER_STATUSES.has(worker.status));
        const pendingQuestions = this.getPendingQuestions(sessionId);

        const sections: string[] = [];
        sections.push(
          activePeers.length > 0
            ? `active_peers: ${activePeers
                .map((worker) => `${worker.id}(${worker.agent ?? "worker"}:${worker.status})`)
                .join(", ")}`
            : "active_peers: none",
        );

        if (pendingQuestions.length > 0) {
          sections.push(
            [
              "open_questions:",
              ...pendingQuestions.map((question) => `- ${question.id} from=${question.from}: ${question.body}`),
            ].join("\n"),
          );
        }

        if (messages.length === 0) {
          sections.push("messages: none");
        } else {
          sections.push(
            [
              `messages (${messages.length}):`,
              ...messages.map((message) => {
                const replyNote = message.replyTo ? ` reply_to=${message.replyTo}` : "";
                return `- [${message.id}] (${message.kind}) from=${message.from} to=${message.to}${replyNote}: ${message.body}`;
              }),
            ].join("\n"),
          );
        }
        return sections.join("\n\n");
      },
    };
  }

  private createAskParentTool(): AgentTool {
    return {
      name: "agent_ask_parent",
      description:
        "Ask the parent orchestrator a blocking clarification question without terminating this worker. Waits for the parent's reply via agent_send_message.",
      parameters: z.object({
        question: z.string().min(1).describe("The decision or clarification needed from the parent orchestrator."),
        context: z.string().optional().describe("Optional brief context or options considered."),
        timeout_seconds: z.number().positive().max(120).default(45).describe("How long to wait before returning control gracefully."),
      }),
      readOnly: true,
      allowInPlan: true,
      resolveWorkspaceArgs: false,
      execute: async (args, context) => {
        const request = args as { question: string; context?: string; timeout_seconds: number };
        const turnCtx = currentTurnContext();
        const workerId = turnCtx?.workerId;
        if (!workerId) {
          throw new Error("agent_ask_parent can only be called inside a subagent worker");
        }
        const sessionId = turnCtx.sessionId ?? "default";
        const signal = context?.signal ?? turnCtx.signal;
        const result = await this.askParent({
          sessionId,
          workerId,
          question: request.question,
          context: request.context,
          timeoutMs: request.timeout_seconds * 1000,
          signal,
        });
        if (result.timedOut || !result.reply) {
          return [
            `Timed out waiting for parent reply to question_id=${result.question.id}.`,
            "Continue independent work if possible, check agent_read_messages later, or finish with Blockers noting this open question.",
          ].join(" ");
        }
        return [
          `Parent reply to question_id=${result.question.id} (reply_id=${result.reply.id}):`,
          result.reply.body,
        ].join("\n");
      },
    };
  }

  private findResolvableQuestion(
    sessionId: string,
    from: string,
    to: string,
    replyTo?: string,
  ): PendingQuestion | undefined {
    if (replyTo) {
      const direct = this.pendingQuestions.get(replyTo);
      if (direct && direct.sessionId === sessionId) return direct;
    }
    if (from === "parent" && !replyTo && to !== "parent" && !isBroadcastTarget(to)) {
      let oldest: PendingQuestion | undefined;
      for (const pending of this.pendingQuestions.values()) {
        if (pending.sessionId !== sessionId) continue;
        if (pending.message.from !== to) continue;
        if (!oldest || pending.message.createdAt < oldest.message.createdAt) {
          oldest = pending;
        }
      }
      return oldest;
    }
    return undefined;
  }

  private tryDeliverToWorker(workerId: string, steerText: string): boolean {
    try {
      const delivered = this.steerWorker(workerId, steerText);
      if (delivered) this.onWorkerTranscript?.(workerId, steerText);
      return delivered;
    } catch {
      return false;
    }
  }

  private appendMessage(message: AgentBusMessage): void {
    const list = this.messagesBySession.get(message.sessionId) ?? [];
    list.push(message);
    if (list.length > this.maxMessagesPerSession) {
      list.splice(0, list.length - this.maxMessagesPerSession);
    }
    this.messagesBySession.set(message.sessionId, list);
  }

  private emitMessage(message: AgentBusMessage): void {
    const snapshot = cloneMessage(message);
    for (const listener of this.messageListeners) {
      try {
        listener(snapshot);
      } catch {
        // Bus listeners must not break message delivery.
      }
    }
    if (message.kind === "question") {
      for (const listener of this.questionListeners) {
        try {
          listener(snapshot);
        } catch {
          // Question listeners must not break message delivery.
        }
      }
    }
  }

  private nextId(): string {
    this.counter += 1;
    return `msg-${this.counter}-${Date.now().toString(36)}`;
  }
}
