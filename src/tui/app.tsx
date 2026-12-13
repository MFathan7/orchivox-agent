import React from "react";
import { Box, Text, render, useInput, useStdin } from "ink";

import type { AgentMode, Message } from "../types/schema";
import { DEFAULT_UI_LAYOUT, type UiLayout } from "../types/ui-layout";
import { freezeDebugEnabled, logFreeze } from "../agent/freeze-debug";
import { modeContract } from "../agent/modes";
import type { SubagentWorkerState } from "../agent/subagent";
import type { SkillDiagnostic, SkillDocument } from "../agent/skills";
import type { SkillDependencyReport } from "../agent/skill-dependencies";
import type { TaskItem } from "../agent/task-board";
import type { ApprovalDecision, ApprovalRequest } from "../agent/permissions";
import type { ProviderRouter } from "../provider/router";
import type { MemoryDatabase, SessionRecord } from "../memory/sqlite";
import type { RestoreResult, SnapshotManager } from "../vcs/snapshot";
import type { SavedReplyChanges } from "../vcs/reply-changes";
import type { ApprovalPreset, AutoDelegateMode, WorkerFallbackMode } from "../config/loader";
import type { BackgroundConfig, DelegationPolicy, LimitsConfig } from "../config/loader";
import type { ConfigMode, ConfigRole } from "../config/writer";
import { AgentHub, type AgentHubTab } from "./agent-hub";
import { ToolApprovalModal } from "./approval-modal";
import { ChoiceModal } from "./choice-modal";
import { UpdatePanel, type UpdateView } from "./update-panel";
import { ThemePicker } from "./theme-picker";
import { McpMenu, type McpMenuProps } from "./mcp-menu";
import { PluginsMenu, type PluginsMenuProps } from "./plugins-menu";
import { CommandPaletteModal, REASONING_LEVELS, reasoningLevelsFor, type ReasoningEffortLevel } from "./command-palette";
import { PromptComposer, type FileAttachmentRef } from "./composer";
import { HelpOverlay } from "./help-overlay";
import { BtwPanel } from "./btw-panel";
import { QueuePanel, type QueueView } from "./queue-panel";
import type { PromptSubmitPayload } from "./composer";
import type { BtwTurn } from "../agent/btw";
import type { InputAction } from "./input-routing";
import { installKeyNormalizer, subscribeRawInput } from "./key-normalize";
import { LAYOUT_PRESETS } from "./layout";
import { ReportModal } from "./report-modal";
import { ReplyChangesModal } from "./reply-changes";
import { QuestionModal, type PendingQuestion } from "./question-modal";
import type { QuestionAnswer } from "../tools/question";
import { ModelConfigModal } from "./model-modal";
import { SessionTimeTravelModal, type SessionModalTab } from "./session-modal";
import { SettingsModal, type SettingsMode } from "./settings-modal";
import { SkillsModal } from "./skills-modal";
import { WorkspaceTrustPrompt } from "./trust-modal";
import { COMPACT_LOGO_TEXT, OrchivoxLogo } from "./logo";
import {
  contextUsagePercent,
  fitSegments,
  formatContextUsage,
  formatContextWindow,
  formatSessionCost,
  formatTokenCount,
  summarizeSubagents,
  truncateText,
  type DisplaySegment,
} from "./format";
import { isMouseSequence, parseMouseWheel } from "./mouse";
import { RESET_ATTRIBUTES, resetBeforeErase } from "./terminal-protocol";
import { LiveStatus, RunningToolRows } from "./spinner";
import { MotionProvider } from "./motion";
import type { FrameClock } from "./frame-clock";
import { agentActivityCounts } from "./agent-activity";
import { SubagentStatus, subagentStatusRows } from "./subagent-status";
import {
  DEFAULT_THEME,
  ThemeProvider,
  getTheme,
  reasoningEffortColor,
  type TerminalAppearance,
  type ThemeName,
  type ThemeSelection,
} from "./theme";
import {
  ScrollableChatViewport,
  WorkspaceSidebar,
  countWrappedLines,
  useTerminalSize,
  type SidebarFile,
  type SidebarSubagent,
  type SidebarTodo,
} from "./viewport";

export const SYNC_START = "\u001b[?2026h";
export const SYNC_END = "\u001b[?2026l";

export interface WriteTarget {
  write(chunk: string | Uint8Array, callback?: () => void): boolean;
  writableNeedDrain?: boolean;
  once?: (event: "drain", listener: () => void) => unknown;
  removeListener?: (event: "drain", listener: () => void) => unknown;
}

export interface SyncedOutputHandle {
  flush: () => void;
  uninstall: () => void;
  /** True when frames are queueing faster than the terminal can consume them. */
  isBackpressured: () => boolean;
}

export type { InputAction } from "./input-routing";

export interface ChatToolDiffView {
  oldText: string;
  newText: string;
  oldLabel?: string;
  newLabel?: string;
  additions?: number;
  deletions?: number;
  action?: "edit" | "create" | "delete" | "move";
}

export interface ChatToolCallView {
  id?: string;
  name: string;
  label?: string;
  detail?: string;
  filePath?: string;
  command?: string;
  output?: string;
  diff?: ChatToolDiffView;
  argumentsSummary: string;
  workerIds?: string[];
  durationMs?: number;
  status?: "running" | import("../types/schema").ToolEndEvent["status"];
  outcome?: import("../types/schema").ToolOutcome;
  metadata?: import("../types/schema").ToolResultBlock["metadata"];
  startedAt?: number;
  lspStatus?: string;
  progress?: import("../types/tool-output").ToolProgress;
}

export interface ChatFileChangeView {
  path: string;
  oldText: string;
  newText: string;
  additions?: number;
  deletions?: number;
}

export interface ChatCompactionView {
  beforeTokens: number;
  afterTokens: number;
  removedMessages: number;
  auto?: boolean;
  reason?: "auto" | "manual" | "retry" | "output_limit" | "request_size";
  trigger?: "tokens" | "request_size" | "overflow" | "output_limit" | "manual";
  requestBytes?: number;
  maxRequestBytes?: number;
  inputBudget?: number;
  bufferTokens?: number;
  status?: "running" | "done" | "error";
  error?: string;
  attempt?: number;
  maxAttempts?: number;
}

export interface ThinkingSegmentView {
  id: string;
  kind?: "thinking" | "text";
  text: string;
  startedAt: number;
  completedAt?: number;
  toolIndex: number;
}

export interface ChatEntryView {
  id: string;
  role: "user" | "assistant" | "system" | "compaction";
  kind?: "recap";
  text: string;
  thinking?: string;
  thinkingSegments?: ThinkingSegmentView[];
  thinkingStartedAt?: number;
  thinkingCompletedAt?: number;
  toolCalls?: ChatToolCallView[];
  files?: ChatFileChangeView[];
  live?: boolean;
  /** A paused live entry keeps its full text and tool history while the user scrolls. */
  frozenLive?: boolean;
  startedAt?: number;
  completedAt?: number;
  responseDurationMs?: number;
  step?: number;
  stepLimit?: number;
  toolLimit?: number;
  timeLimitSeconds?: number;
  mode?: AgentMode;
  model?: string;
  tokensPerSecond?: number;
  turnTokens?: number;
  turnPromptTokens?: number;
  turnCompletionTokens?: number;
  turnRequests?: number;
  filesChanged?: number;
  replyChangeId?: string;
  replyChangeCount?: number;
  replyChangesReverted?: boolean;
  diff?: { oldText: string; newText: string; oldLabel?: string; newLabel?: string; unified?: boolean };
  compaction?: ChatCompactionView;
}

export interface OrchivoxAppProps {
  loadReplyChanges?: (id: string) => SavedReplyChanges | undefined;
  onUndoReplyChanges?: (id: string) => void;
  mcpMenu?: Pick<McpMenuProps, "servers" | "changing" | "onBrowse" | "onSelectSkill" | "onAuthenticate" | "authServer" | "addScopes" | "initialAddScope">;
  onMcpAction?: McpMenuProps["onAction"];
  onMcpClose?: () => void;
  pluginsMenu?: Pick<PluginsMenuProps, "records" | "onToggle" | "onReload">;
  onPluginsClose?: () => void;
  updateNotice?: string;
  updateView?: UpdateView;
  onUpdateDecision?: (approved: boolean) => void;
  queue?: QueueView;
  queuedCount?: number;
  queuePaused?: boolean;
  queuePauseDetail?: string;
  onQueueOpen?: () => void;
  onQueueEdit?: (id: string) => void;
  onQueueSave?: (payload: PromptSubmitPayload) => boolean;
  onQueueDiscard?: () => void;
  onQueueCancel?: (id: string) => void;
  onQueueResume?: () => void;
  onQueueStop?: (id: string) => void;
  onQueueClose?: () => void;
  btwRunning?: boolean;
  btw?: { turns: BtwTurn[]; topicId?: string };
  onBtwSelect?: (topicId: string) => void;
  onBtwFollowup?: (topicId: string, question: string, attachments?: FileAttachmentRef[]) => boolean;
  onBtwCancel?: () => void;
  onBtwClose?: () => void;
  frameClock?: FrameClock;
  limits?: LimitsConfig;
  onLimitsChange?: (patch: Partial<LimitsConfig>) => void;
  delegation?: DelegationPolicy;
  onDelegationChange?: (value: DelegationPolicy) => void;
  workerTimeoutSeconds?: number;
  onWorkerTimeoutChange?: (seconds: number) => void;
  workerFallback?: WorkerFallbackMode;
  onWorkerFallbackChange?: (value: WorkerFallbackMode) => void;
  animations?: boolean;
  onAnimationsChange?: (enabled: boolean) => void;
  layout?: UiLayout;
  onLayoutChange?: (layout: UiLayout) => void;
  memoryEnabled?: boolean;
  onMemoryEnabledChange?: (enabled: boolean) => void;
  background?: BackgroundConfig;
  onBackgroundChange?: (patch: Partial<BackgroundConfig>) => void;
  onDraftChange?: (hasDraft: boolean) => void;
  onInteractionBlockedChange?: (blocked: boolean) => void;
  projectName?: string;
  branch?: string;
  mcpCount?: number;
  pluginCount?: number;
  totalTokens?: number;
  contextTokens?: number;
  contextRequestLabel?: string;
  maxRequestLabel?: string;
  totalCostUsd?: number;
  costIncomplete?: boolean;
  contextSource?: "reported" | "estimated";
  entries: ChatEntryView[];
  streamingText?: string;
  liveEntry?: ChatEntryView;
  busy?: boolean;
  mode?: AgentMode;
  onModeChange?: (mode: AgentMode) => void;
  onSubmit?: (text: string, action: InputAction, attachments?: FileAttachmentRef[]) => boolean | void;
  onAbort?: () => void;
  workers?: SubagentWorkerState[];
  onSteer?: (workerId: string, instruction: string) => void;
  onKill?: (workerId: string) => void;
  onKillAll?: () => void;
  pendingApproval?: ApprovalRequest;
  onApprovalDecision?: (decision: ApprovalDecision) => void;
  pendingQuestion?: PendingQuestion;
  onQuestionAnswer?: (answer: QuestionAnswer) => void;
  router?: ProviderRouter;
  database?: MemoryDatabase;
  snapshots?: SnapshotManager;
  activeSessionId?: string;
  activeSessionMessages?: Message[];
  currentTheme?: ThemeName;
  themeSelection?: ThemeSelection;
  terminalAppearance?: TerminalAppearance;
  onThemeChange?: (theme: ThemeSelection) => void;
  reasoningEffort?: ReasoningEffortLevel;
  onReasoningEffortChange?: (effort: ReasoningEffortLevel, source?: "shortcut") => void;
  onModeModelChange?: (mode: ConfigMode, provider: string, model: string) => void;
  onModeReasoningChange?: (mode: ConfigMode, reasoning: string) => void;
  onForkSession?: (forkedSession: SessionRecord) => void;
  onResumeSession?: (sessionId: string) => void;
  onNewSession?: () => void;
  onSessionDeleted?: (sessionId: string) => void;
  onRestoreSnapshot?: (result: RestoreResult) => void;
  onRequestRestoreSnapshot?: (snapshotId: string) => boolean | void;
  todos?: SidebarTodo[];
  modifiedFiles?: SidebarFile[];
  lspStatus?: string;
  mcpServers?: string[];
  statusMessage?: string;
  onStatusMessage?: (message: string) => void;
  helpOpen?: boolean;
  onHelpOpenChange?: (open: boolean) => void;
  report?: { title: string; text: string };
  onReportClose?: () => void;
  modelsOpen?: boolean;
  modelsView?: "models" | "providers";
  onModelsOpenChange?: (open: boolean) => void;
  onModelsViewChange?: (view: "models" | "providers") => void;
  hubOpen?: boolean;
  onHubOpenChange?: (open: boolean) => void;
  hubTab?: AgentHubTab;
  onHubTabChange?: (tab: AgentHubTab) => void;
  tasks?: TaskItem[];
  onCancelTask?: (id: string) => void;
  onDispatchTasks?: () => void;
  onMergeTask?: (id: string) => void;
  skills?: SkillDocument[];
  skillDiagnostics?: SkillDiagnostic[];
  skillDependencies?: SkillDependencyReport[];
  activeSkills?: string[];
  skillsOpen?: boolean;
  onSkillsOpenChange?: (open: boolean) => void;
  onReloadSkills?: () => void;
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  approvalsPreset?: ApprovalPreset;
  autoDelegate?: AutoDelegateMode;
  modeSteps?: Record<SettingsMode, number>;
  configSource?: string;
  onApprovalsPresetChange?: (preset: ApprovalPreset) => void;
  onAutoDelegateChange?: (mode: AutoDelegateMode) => void;
  onModeStepsChange?: (mode: SettingsMode, steps: number) => void;
  paletteOpen?: boolean;
  onPaletteOpenChange?: (open: boolean) => void;
  sessionTab?: SessionModalTab | null;
  onSessionTabChange?: (tab: SessionModalTab | null) => void;
  onRoleChange?: (role: ConfigRole, provider: string, model: string) => void;
  configPath?: string;
  secretsPath?: string;
  isWorkspaceTrusted?: boolean;
  workspacePath?: string;
  onTrustWorkspace?: () => void;
  onExitWorkspace?: () => void;
}

const MODE_ORDER: AgentMode[] = ["plan", "build", "ultrawork"];

const MODE_HINTS: Record<AgentMode, string> = {
  plan: "read-only",
  build: "workspace autonomy",
  ultrawork: "autonomous",
};

const MODE_CHOICES: Array<{ id: AgentMode; label: string; description: string }> = [
  { id: "plan", label: "Plan", description: "Read-only. Inspect and plan, no file changes." },
  {
    id: "build",
    label: "Build",
    description: "Normal work. Workspace edits and safe commands run automatically.",
  },
  {
    id: "ultrawork",
    label: "Ultrawork",
    description: "Autonomous. Keeps working without stopping for approval.",
  },
];

export function interpretInput(text: string): InputAction {
  const trimmed = text.trim();
  if (trimmed.startsWith("/")) {
    const spaceIndex = trimmed.indexOf(" ");
    const command = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
    const args = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();
    return { kind: "command", command, args, raw: trimmed };
  }
  const lower = trimmed.toLowerCase();
  const ultrawork = /^(ulw|ultrawork)\b/.test(lower);
  return { kind: "submit", text: trimmed, ultrawork };
}

export { formatCost } from "./format";

export function computeViewportHeight(rows: number, chromeRows: number, composerRows: number): number {
  const available = rows - chromeRows - composerRows;
  const gap = available > 6 ? 1 : 0;
  return Math.max(1, available - gap);
}



export function installSynchronizedOutput(
  options: { frameMs?: number; target?: WriteTarget; onFrame?: (frame: string) => void; platform?: NodeJS.Platform },
): SyncedOutputHandle {
  const target = options.target ?? (process.stdout as unknown as WriteTarget);
  const frameMs = options.frameMs ?? 16;
  const originalWrite = target.write.bind(target);
  let pending: Array<string | Uint8Array> = [];
  let callbacks: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingBytes = 0;
  let pendingFrames = 0;
  let waitingForDrain = false;

  const onDrain = (): void => {
    waitingForDrain = false;
    flush();
  };

  const flush = (force = false): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.length === 0 || (waitingForDrain && !force)) return;
    const chunks = pending;
    const done = callbacks;
    const frames = pendingFrames;
    const bytes = pendingBytes;
    pending = [];
    callbacks = [];
    pendingBytes = 0;
    pendingFrames = 0;
    const startedAt = Date.now();
    const frame = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    const payload = (options.platform ?? process.platform) === "win32"
      ? `${RESET_ATTRIBUTES}${resetBeforeErase(frame.toString("utf8"))}${RESET_ATTRIBUTES}`
      : frame;
    const output = typeof payload === "string"
      ? `${SYNC_START}${payload}${SYNC_END}`
      : Buffer.concat([Buffer.from(SYNC_START), payload, Buffer.from(SYNC_END)]);
    // Keep the closing escape in the same write even when the stream fills up.
    const accepted = originalWrite(output, () => {
      for (const callback of done) callback();
    });
    if (!accepted && !waitingForDrain && target.once) {
      waitingForDrain = true;
      target.once("drain", onDrain);
    }
    const elapsed = Date.now() - startedAt;
    if (freezeDebugEnabled() && (elapsed > 50 || frames > 20 || bytes > 1_000_000)) {
      logFreeze("stdout", { frames, bytes, ms: elapsed });
    }
    if (options.onFrame) {
      options.onFrame(frame.toString("utf8"));
    }
  };

  (target as unknown as { write: unknown }).write = ((
    chunk: string | Uint8Array,
    encoding?: unknown,
    callback?: unknown,
  ) => {
    pending.push(chunk);
    pendingBytes += typeof chunk === "string" ? chunk.length : chunk.byteLength;
    pendingFrames += 1;
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") callbacks.push(done as () => void);
    if (timer === undefined) timer = setTimeout(flush, frameMs);
    return !waitingForDrain && !target.writableNeedDrain;
  }) as unknown as WriteTarget["write"];

  return {
    flush,
    isBackpressured: () => waitingForDrain || Boolean(target.writableNeedDrain) || pendingBytes > 8_000_000 || pendingFrames > 60,
    uninstall: () => {
      flush(true);
      target.removeListener?.("drain", onDrain);
      (target as unknown as { write: unknown }).write = originalWrite;
    },
  };
}

export function OrchivoxApp(props: OrchivoxAppProps) {
  const {
    projectName = "orchivox-agent",
    branch = "main",
    contextTokens = 0,
    totalCostUsd = 0,
    costIncomplete = true,
    contextSource = "estimated",
    entries,
    streamingText,
    liveEntry,
    busy = false,
    workers: allWorkers = [],
    onSteer = () => undefined,
    onKill = () => undefined,
    onSubmit = () => undefined,
    onModeChange = () => undefined,
    onAbort,
    todos = [],
    modifiedFiles = [],
    lspStatus = "ready",
    mcpServers = [],
    statusMessage,
    onStatusMessage,
    onRoleChange,
    configPath = `${globalThis.process.cwd()}/.agent/config.yaml`,
    configSource = "project",
    secretsPath = `${globalThis.process.cwd()}/.agent/secrets.yaml`,
    approvalsPreset = "safer",
    autoDelegate = "off",
    modeSteps = { plan: 0, build: 0, ultrawork: 0 },
  } = props;
  const workers = allWorkers.filter((worker) => worker.parentSessionId === props.activeSessionId);
  const tasks = (props.tasks ?? []).filter((task) => task.parentSessionId === props.activeSessionId);

  const [internalMode, setInternalMode] = React.useState<AgentMode>("build");
  const mode = props.mode ?? internalMode;

  const [internalHelpOpen, setInternalHelpOpen] = React.useState(false);
  const [internalModelsOpen, setInternalModelsOpen] = React.useState(false);
  const [internalModelsView, setInternalModelsView] = React.useState<"models" | "providers">(
    "models",
  );
  const [internalSkillsOpen, setInternalSkillsOpen] = React.useState(false);
  const [internalSettingsOpen, setInternalSettingsOpen] = React.useState(false);
  const [internalHubOpen, setInternalHubOpen] = React.useState(false);
  const [internalHubTab, setInternalHubTab] = React.useState<AgentHubTab>("workers");
  const [internalPaletteOpen, setInternalPaletteOpen] = React.useState(false);
  const [internalSessionTab, setInternalSessionTab] = React.useState<SessionModalTab | null>(null);
  const [modePickerOpen, setModePickerOpen] = React.useState(false);
  const [reasoningPickerOpen, setReasoningPickerOpen] = React.useState(false);
  const [themePickerOpen, setThemePickerOpen] = React.useState(false);
  const [replyChangesOpen, setReplyChangesOpen] = React.useState(false);

  const helpOpen = props.helpOpen ?? internalHelpOpen;
  const setHelpOpen = (open: boolean) => {
    if (props.helpOpen === undefined) setInternalHelpOpen(open);
    props.onHelpOpenChange?.(open);
  };

  const modelsOpen = props.modelsOpen ?? internalModelsOpen;
  const setModelsOpen = (open: boolean) => {
    if (props.modelsOpen === undefined) setInternalModelsOpen(open);
    props.onModelsOpenChange?.(open);
  };
  const modelsView = props.modelsView ?? internalModelsView;
  const setModelsView = (view: "models" | "providers") => {
    if (props.modelsView === undefined) setInternalModelsView(view);
    props.onModelsViewChange?.(view);
  };

  const hubOpen = props.hubOpen ?? internalHubOpen;
  const setHubOpen = (open: boolean) => {
    if (props.hubOpen === undefined) setInternalHubOpen(open);
    props.onHubOpenChange?.(open);
  };

  const hubTab = props.hubTab ?? internalHubTab;
  const setHubTab = (tab: AgentHubTab) => {
    if (props.hubTab === undefined) setInternalHubTab(tab);
    props.onHubTabChange?.(tab);
  };

  const skillsOpen = props.skillsOpen ?? internalSkillsOpen;
  const setSkillsOpen = (open: boolean) => {
    if (props.skillsOpen === undefined) setInternalSkillsOpen(open);
    props.onSkillsOpenChange?.(open);
  };

  const settingsOpen = props.settingsOpen ?? internalSettingsOpen;
  const setSettingsOpen = (open: boolean) => {
    if (props.settingsOpen === undefined) setInternalSettingsOpen(open);
    props.onSettingsOpenChange?.(open);
  };

  const paletteOpen = props.paletteOpen ?? internalPaletteOpen;
  const setPaletteOpen = (open: boolean) => {
    if (props.paletteOpen === undefined) setInternalPaletteOpen(open);
    props.onPaletteOpenChange?.(open);
  };

  const sessionTab = props.sessionTab ?? internalSessionTab;
  const setSessionTab = (tab: SessionModalTab | null) => {
    if (props.sessionTab === undefined) setInternalSessionTab(tab);
    props.onSessionTabChange?.(tab);
  };

  const terminalSize = useTerminalSize();
  const theme = getTheme(props.currentTheme ?? DEFAULT_THEME);
  const activeThemeSelection = props.themeSelection ?? props.currentTheme ?? DEFAULT_THEME;
  const modePalette = theme.modes[mode] ?? theme.modes.build;
  const modeInfo = modeContract(mode);
  const reasoningOptions = props.router
    ? props.router.reasoningOptionsForMode(mode)
    : REASONING_LEVELS.map((level) => level.id);
  const reasoningLevels = reasoningLevelsFor(reasoningOptions);
  const reasoningEffort = props.reasoningEffort ?? "default";
  const modeModel = props.router?.getModeModel(mode);
  const modeCapabilities = props.router?.capabilitiesForMode(mode);
  const contextPercent = contextUsagePercent(contextTokens, modeCapabilities?.context_window);
  const contextColor =
    contextPercent === undefined
      ? theme.muted
      : contextPercent >= 95
        ? theme.status.error
        : contextPercent >= 80
          ? theme.badge.running
          : theme.muted;
  const layout = props.layout ?? DEFAULT_UI_LAYOUT;
  const preset = LAYOUT_PRESETS[layout];
  const [sidebarVisible, setSidebarVisible] = React.useState(false);
  const toggleSidebar = () => setSidebarVisible((visible) => !visible);
  const [isWorkspaceTrusted, setIsWorkspaceTrusted] = React.useState(props.isWorkspaceTrusted ?? true);
  React.useEffect(() => {
    if (props.isWorkspaceTrusted !== undefined) {
      setIsWorkspaceTrusted(props.isWorkspaceTrusted);
    }
  }, [props.isWorkspaceTrusted]);
  const [composerRows, setComposerRows] = React.useState(4);
  const [chatOffsetFromBottom, setChatOffsetFromBottom] = React.useState(0);
  const handleComposerRows = React.useCallback((rows: number) => setComposerRows(rows), []);
  const [escArmed, setEscArmed] = React.useState(false);
  const escTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const streaming = busy || Boolean(streamingText);
  const completedCalls = (liveEntry?.toolCalls ?? []).filter(
    (call) => call.status !== undefined && call.status !== "running",
  );
  const completedTools = completedCalls.length;
  const openThinkingSegment = liveEntry?.thinkingSegments?.findLast(
    (segment) => segment.kind !== "text" && segment.completedAt === undefined,
  );
  const activeThinkingText = openThinkingSegment?.text ?? (
    !liveEntry?.thinkingSegments?.length ? liveEntry?.thinking : undefined
  );
  const runningCalls = (liveEntry?.toolCalls ?? []).filter(
    (call) => call.status === "running",
  );
  const runningLabel =
    runningCalls.length > 1
      ? `Running ${runningCalls.length} tools`
      : runningCalls[0]
        ? runningCalls[0].name === "task_wait" && runningCalls[0].workerIds?.length
          ? `Waiting for worker ${runningCalls[0].workerIds.join(", ")}`
          : (runningCalls[0].label ?? `Running ${runningCalls[0].name}`)
        : undefined;
  const runningDetail = runningCalls.length === 1
    ? runningCalls[0].filePath ?? runningCalls[0].command ?? runningCalls[0].detail
    : undefined;
  const runningStartedAt = runningCalls.reduce<number | undefined>(
    (earliest, call) =>
      call.startedAt === undefined
        ? earliest
        : earliest === undefined
          ? call.startedAt
          : Math.min(earliest, call.startedAt),
    undefined,
  );
  React.useEffect(() => {
    if (!streaming) {
      setEscArmed(false);
      if (escTimerRef.current) clearTimeout(escTimerRef.current);
      escTimerRef.current = undefined;
    }
  }, [streaming]);

  React.useEffect(() => {
    return () => {
      if (escTimerRef.current) clearTimeout(escTimerRef.current);
    };
  }, []);

  const setMode = (next: AgentMode): void => {
    if (props.mode === undefined) setInternalMode(next);
    onModeChange(next);
  };

  const reportOpen = Boolean(props.report);
  const conversationPanelActive = isWorkspaceTrusted && !props.pendingApproval && !props.pendingQuestion && !props.updateView && !helpOpen && !reportOpen && !props.mcpMenu;
  const conversationPanelOpen = Boolean(props.queue || props.btw);
  const hasModalOpen =
    !isWorkspaceTrusted ||
    Boolean(props.pendingApproval) ||
    Boolean(props.pendingQuestion) ||
    Boolean(props.updateView) ||
    helpOpen ||
    reportOpen ||
    Boolean(props.mcpMenu) ||
    Boolean(props.pluginsMenu) ||
    Boolean(props.btw) ||
    Boolean(props.queue) ||
    modelsOpen ||
    skillsOpen ||
    settingsOpen ||
    paletteOpen ||
    Boolean(sessionTab) ||
    replyChangesOpen ||
    hubOpen ||
    modePickerOpen ||
    reasoningPickerOpen ||
    themePickerOpen;
  const interactionCallback = React.useRef(props.onInteractionBlockedChange);
  interactionCallback.current = props.onInteractionBlockedChange;
  React.useEffect(() => { interactionCallback.current?.(hasModalOpen); }, [hasModalOpen]);
  // The turn status belongs next to the composer, not between the thinking
  // block and the answer.

  useInput((input, key) => {
    if (isMouseSequence(input)) return;
    if (key.escape) {
      if (hasModalOpen) return;
      if (!streaming || !onAbort) return;
      if (escArmed) {
        if (escTimerRef.current) clearTimeout(escTimerRef.current);
        escTimerRef.current = undefined;
        setEscArmed(false);
        onAbort();
        return;
      }
      setEscArmed(true);
      if (escTimerRef.current) clearTimeout(escTimerRef.current);
      escTimerRef.current = setTimeout(() => {
        escTimerRef.current = undefined;
        setEscArmed(false);
      }, 2500);
      return;
    }

    if (hasModalOpen) return;

    if (key.ctrl && input === "q") { props.onQueueOpen?.(); return; }
    if (key.ctrl && input === "r" && props.loadReplyChanges && props.onUndoReplyChanges) {
      if (streaming) onStatusMessage?.("Wait for the active turn to finish before reviewing changes.");
      else setReplyChangesOpen(true);
      return;
    }

    if ((key as { end?: boolean }).end) {
      setChatOffsetFromBottom(0);
      return;
    }

    if (escArmed) {
      if (escTimerRef.current) clearTimeout(escTimerRef.current);
      escTimerRef.current = undefined;
      setEscArmed(false);
    }

    if (key.ctrl && input === "b") {
      toggleSidebar();
    }
  });

  const sidebarSubagents: SidebarSubagent[] = workers.map((worker) => ({
    id: worker.id,
    status: worker.status,
    task: worker.task,
  }));
  const subagentSummary = summarizeSubagents(workers);

  const outerPadding = 1;
  const innerWidth = Math.max(1, terminalSize.columns - outerPadding * 2);
  const headerRows = preset.contextInFooter ? 0 : 1 + Number(Boolean(preset.divider));
  const showSidebar = sidebarVisible && innerWidth >= 120;
  const headerProjectLimit =
    innerWidth >= 150 ? 24 : innerWidth >= 100 ? 20 : innerWidth >= 80 ? 16 : innerWidth >= 60 ? 14 : 10;
  const headerModelLimit = innerWidth >= 150 ? 28 : innerWidth >= 100 ? 22 : innerWidth >= 80 ? 16 : 12;
  const showReasoning = reasoningOptions.length > 1 || reasoningEffort !== "default";
  const headerReasoning = showReasoning ? ` [${truncateText(reasoningEffort, 10)}]` : "";
  const atHighestEffort = reasoningEffort === "max" ||
    (reasoningEffort !== "default" && reasoningEffort !== "off" && reasoningEffort === reasoningOptions.at(-1));
  const statusText = escArmed ? "Press Esc again to stop the current turn" : statusMessage;
  const compacting = entries.some((entry) => entry.role === "compaction" && entry.compaction?.status === "running");
  const statusRows = statusText ? countWrappedLines(statusText, innerWidth) : 0;
  const showLiveStatus = streaming && !hasModalOpen && !statusText && !compacting;
  const liveStatusRows = showLiveStatus ? (preset.activity === "work" ? 2 : 1) : 0;
  const liveStatusGapRows = preset.divider && liveStatusRows > 0 ? 1 : 0;
  const agentCounts = agentActivityCounts(workers, tasks);
  const queueRows = !hasModalOpen && ((props.queuedCount ?? 0) > 0 || props.queuePaused) ? (props.queuePaused && props.queuePauseDetail ? 2 : 1) : 0;
  const panelStatusRows = conversationPanelOpen && conversationPanelActive ? 1 : 0;
  const idleMainRow = !streaming && !hasModalOpen && !panelStatusRows && agentCounts.active > 0 ? 1 : 0;
  const sideStatusRows = !hasModalOpen && props.btwRunning ? 1 : 0;
  const updateRows = !hasModalOpen && props.updateNotice ? 1 : 0;
  const composerHeight = conversationPanelOpen ? 0 : composerRows;
  const baseChromeRows = headerRows + Number(Boolean(preset.contextInFooter)) + statusRows + liveStatusRows + liveStatusGapRows + idleMainRow + queueRows + panelStatusRows + sideStatusRows + updateRows;
  const minChatRows = 3;
  const detailSpace = Math.max(0, terminalSize.rows - baseChromeRows - composerHeight - minChatRows - 2);
  const activitySlots = hasModalOpen ? 0 : Math.min(4, detailSpace);
  const parallelTools = streaming && runningCalls.length > 1;
  const toolRows = parallelTools ? runningCalls.slice(0, activitySlots) : [];
  const singleTool = runningCalls.length === 1 ? runningCalls[0] : undefined;
  const workerControlCall = singleTool?.name === "task_wait" || singleTool?.name === "spawn_subagents";
  const toolSlots = toolRows.length + Number(Boolean(singleTool && !workerControlCall));
  const workerRows = hasModalOpen ? [] : subagentStatusRows({
    workers, tasks, width: innerWidth, detailLimit: Math.max(0, activitySlots - toolSlots),
  });
  const activityRows = toolRows.length + workerRows.length;
  const statusGapRows = liveStatusRows < 2 && statusRows + liveStatusRows + activityRows > 0 ? 1 : 0;
  const chromeRows = baseChromeRows + activityRows + statusGapRows;
  const viewportHeight = computeViewportHeight(terminalSize.rows, chromeRows, composerHeight);
  const chatWheelStep = 3;
  const chatPageStep = Math.max(1, viewportHeight - 2);
  const { stdin, internal_eventEmitter } = useStdin();
  React.useLayoutEffect(
    () => installKeyNormalizer(internal_eventEmitter),
    [internal_eventEmitter],
  );
  React.useEffect(() => {
    return subscribeRawInput(
      internal_eventEmitter as Parameters<typeof subscribeRawInput>[0],
      stdin as Parameters<typeof subscribeRawInput>[1],
      (data) => {
        const delta = parseMouseWheel(data);
        if (delta === 0 || hasModalOpen) return;
        setChatOffsetFromBottom((previous) => Math.max(0, previous + delta * chatWheelStep));
      },
    );
  }, [internal_eventEmitter, stdin, hasModalOpen, chatWheelStep]);
  const chatWidth = showSidebar ? Math.floor(innerWidth * 0.72) : innerWidth;
  const sidebarWidth = innerWidth - chatWidth;
  const divider = "─".repeat(innerWidth);
  const contextLabel =
    innerWidth < 70
      ? `ctx ${contextSource === "estimated" ? "~" : ""}${formatTokenCount(contextTokens)}/${formatContextWindow(modeCapabilities?.context_window)}`
      : `ctx ${contextSource === "estimated" ? "~" : ""}${formatContextUsage(contextTokens, modeCapabilities?.context_window)}`;
  const requestLabel = props.contextRequestLabel
    ? `${props.contextRequestLabel}${props.maxRequestLabel ? `/${props.maxRequestLabel}` : ""}`
    : undefined;
  const headerProject = truncateText(projectName, headerProjectLimit);
  const headerBranch = branch && branch !== "unknown" ? truncateText(branch, 16) : "";
  const headerModel = modeModel
    ? truncateText(modeModel.model, headerModelLimit)
    : "";
  const headerParts: Array<DisplaySegment & { node: React.ReactNode }> = [
    {
      key: "mode",
      text: `[${modeInfo.label}]${headerReasoning}`,
      dropOrder: 100,
      node: (
        <Text key="mode" bold color={modePalette.primary}>
          [{modeInfo.label}]
          {headerReasoning ? (
            <Text
              color={reasoningEffortColor(reasoningEffort, theme)}
              bold={reasoningEffort === "max" || reasoningEffort === "xhigh"}
            >
              {headerReasoning}
            </Text>
          ) : null}
        </Text>
      ),
    },
  ];
  if (!preset.minimalFooter && modeInfo.hint) {
    headerParts.push({
      key: "hint",
      text: ` ${modeInfo.hint}`,
      dropOrder: 0,
      node: (
        <Text key="hint" color={theme.muted}>
          {" "}
          {modeInfo.hint}
        </Text>
      ),
    });
  }
  if (!preset.minimalFooter) {
    headerParts.push({
      key: "logo",
      text: ` ${COMPACT_LOGO_TEXT}`,
      dropOrder: 1,
      node: (
        <Text key="logo">{" "}<OrchivoxLogo variant="compact" theme={theme} /></Text>
      ),
    });
  }
  headerParts.push({
    key: "project",
    text: ` ${headerProject}`,
    dropOrder: 100,
    node: (
      <Text key="project" bold color={theme.text}>
        {" "}
        {headerProject}
      </Text>
    ),
  });
  if (headerBranch) {
    headerParts.push({
      key: "branch",
      text: ` (${headerBranch})`,
      dropOrder: 3,
      node: (
        <Text key="branch" color={theme.muted}>
          {" "}
          ({headerBranch})
        </Text>
      ),
    });
  }
  if (headerModel) {
    headerParts.push({
      key: "model",
      text: ` · ${headerModel}`,
      dropOrder: 4,
      node: (
        <Text key="model" color={theme.muted}>
          {" · "}
          {headerModel}
        </Text>
      ),
    });
  }
  headerParts.push({
    key: "context",
    text: ` · ${contextLabel}`,
    dropOrder: 100,
    node: (
      <React.Fragment key="context">
        <Text color={theme.muted}> · </Text>
        <Text color={contextColor}>{contextLabel}</Text>
      </React.Fragment>
    ),
  });
  headerParts.push({
    key: "cost",
    text: ` · ${formatSessionCost(totalCostUsd, costIncomplete)}`,
    dropOrder: 5,
    node: (
      <React.Fragment key="cost">
        <Text color={theme.muted}> · </Text>
        <Text color={theme.text}>{formatSessionCost(totalCostUsd, costIncomplete)}</Text>
      </React.Fragment>
    ),
  });
  if (subagentSummary.active > 0) {
    headerParts.push({
      key: "agents",
      text: ` · agents ${subagentSummary.active}`,
      dropOrder: 4,
      node: (
        <React.Fragment key="agents">
          <Text color={theme.muted}> · </Text>
          <Text color={subagentSummary.failed > 0 ? theme.status.error : theme.badge.running}>
            agents {subagentSummary.active}
          </Text>
        </React.Fragment>
      ),
    });
  }
  if (requestLabel) {
    headerParts.push({
      key: "request",
      text: ` · req ${requestLabel}`,
      dropOrder: 2,
      node: (
        <Text key="request" color={theme.muted}>
          {" · req "}
          {requestLabel}
        </Text>
      ),
    });
  }
  const headerSelected = fitSegments(headerParts, innerWidth);
  const workspaceLine = <Text wrap="truncate">
    {headerParts.filter((part) => headerSelected.has(part.key)).map((part) => part.node)}
  </Text>;

  const runCommand = (command: string): void => {
    onSubmit(command, { kind: "command", command, raw: command });
  };

  return (
    <ThemeProvider theme={props.currentTheme ?? DEFAULT_THEME}>
      <MotionProvider enabled={props.animations !== false && (!hasModalOpen || Boolean(props.updateView && !props.pendingApproval && !props.pendingQuestion) || Boolean(props.btw && conversationPanelActive && !props.queue))} clock={props.frameClock}>
      <Box flexDirection="column" paddingX={outerPadding}>
        {preset.contextInFooter ? null : workspaceLine}
        {preset.divider ? <Text color={theme.border.passive}>{divider}</Text> : null}

        {hasModalOpen ? (
          <Box
            flexDirection="column"
            height={Math.max(1, viewportHeight)}
            overflow="hidden"
          >
            {!isWorkspaceTrusted ? (
              <WorkspaceTrustPrompt
            workspacePath={props.workspacePath ?? globalThis.process.cwd()}
            onTrust={() => {
              setIsWorkspaceTrusted(true);
              props.onTrustWorkspace?.();
            }}
            onExit={() => {
              props.onExitWorkspace?.();
            }}
            theme={theme}
          />
        ) : props.pendingApproval && props.onApprovalDecision ? (
          <ToolApprovalModal
            request={props.pendingApproval}
            onDecision={props.onApprovalDecision}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
          />
        ) : props.pendingQuestion && props.onQuestionAnswer ? (
          <QuestionModal
            request={props.pendingQuestion}
            onAnswer={props.onQuestionAnswer}
            theme={theme}
          />
        ) : props.updateView ? (
          <UpdatePanel view={props.updateView} width={innerWidth} height={viewportHeight} theme={theme}
            onDecision={(approved) => props.onUpdateDecision?.(approved)} />
        ) : helpOpen ? (
          <HelpOverlay
            theme={theme}
            width={innerWidth}
            height={Math.max(
              1,
              Math.min(
                terminalSize.rows - 2,
                Math.max(3, terminalSize.rows - 8),
              ),
            )}
            onClose={() => setHelpOpen(false)}
          />
        ) : props.report ? (
          <ReportModal
            title={props.report.title}
            text={props.report.text}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
            onClose={() => props.onReportClose?.()}
          />
        ) : replyChangesOpen && props.loadReplyChanges && props.onUndoReplyChanges ? (
          <ReplyChangesModal
            key={props.activeSessionId}
            entries={entries.filter((entry) => entry.replyChangeId).reverse()}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
            load={props.loadReplyChanges}
            undo={props.onUndoReplyChanges}
            onClose={() => setReplyChangesOpen(false)}
          />
        ) : props.mcpMenu ? (
          <McpMenu {...props.mcpMenu} width={innerWidth} height={viewportHeight} theme={theme}
            onAction={props.onMcpAction ?? (async () => { throw new Error("MCP controls are unavailable."); })} onClose={() => props.onMcpClose?.()} />
        ) : props.pluginsMenu ? (
          <PluginsMenu
            {...props.pluginsMenu}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
            onClose={() => props.onPluginsClose?.()}
          />
        ) : conversationPanelOpen ? null : modePickerOpen ? (
          <ChoiceModal
            title="Mode"
            subtitle={`Current: ${mode}`}
            options={MODE_CHOICES.map((choice) => ({
              id: choice.id,
              label: choice.label,
              description: choice.description,
              current: choice.id === mode,
            }))}
            initialIndex={Math.max(0, MODE_CHOICES.findIndex((choice) => choice.id === mode))}
            width={innerWidth}
            theme={theme}
            onSelect={(id) => {
              setMode(id as AgentMode);
              setModePickerOpen(false);
            }}
            onCancel={() => setModePickerOpen(false)}
          />
        ) : themePickerOpen ? (
          <ThemePicker
            layout={layout}
            selection={activeThemeSelection}
            appearance={props.terminalAppearance ?? theme.appearance}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
            onSelectLayout={props.onLayoutChange}
            onSelectColor={props.onThemeChange}
            onCancel={() => setThemePickerOpen(false)}
          />
        ) : reasoningPickerOpen ? (
          <ChoiceModal
            title="Thinking effort"
            subtitle={`Current: ${props.reasoningEffort ?? "default"}`}
            options={reasoningLevels.map((level) => ({
              id: level.id,
              label: level.label,
              description: level.description,
              current: level.id === (props.reasoningEffort ?? "default"),
            }))}
            initialIndex={Math.max(
              0,
              reasoningLevels.findIndex(
                (level) => level.id === (props.reasoningEffort ?? "default"),
              ),
            )}
            width={innerWidth}
            theme={theme}
            onSelect={(id) => {
              props.onReasoningEffortChange?.(id as ReasoningEffortLevel);
              setReasoningPickerOpen(false);
            }}
            onCancel={() => setReasoningPickerOpen(false)}
          />
        ) : settingsOpen ? (
          <SettingsModal
            limits={props.limits}
            onLimitsChange={props.onLimitsChange}
            delegation={props.delegation}
            onDelegationChange={props.onDelegationChange}
            workerTimeoutSeconds={props.workerTimeoutSeconds}
            onWorkerTimeoutChange={props.onWorkerTimeoutChange}
            background={props.background}
            onBackgroundChange={props.onBackgroundChange}
            workerFallback={props.workerFallback}
            onWorkerFallbackChange={props.onWorkerFallbackChange}
            height={viewportHeight}
            animations={props.animations}
            onAnimationsChange={props.onAnimationsChange}
            memoryEnabled={props.memoryEnabled}
            onMemoryEnabledChange={props.onMemoryEnabledChange}
            preset={approvalsPreset}
            autoDelegate={autoDelegate}
            steps={modeSteps}
            configPath={configPath}
            configSource={configSource}
            width={innerWidth}
            theme={theme}
            onPresetChange={(next) => props.onApprovalsPresetChange?.(next)}
            onAutoDelegateChange={(next) => props.onAutoDelegateChange?.(next)}
            onStepsChange={(nextMode, steps) => props.onModeStepsChange?.(nextMode, steps)}
            onClose={() => setSettingsOpen(false)}
          />
        ) : skillsOpen ? (
          <SkillsModal
            skills={props.skills ?? []}
            diagnostics={props.skillDiagnostics}
            dependencies={props.skillDependencies}
            activeSkills={props.activeSkills}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
            onReload={props.onReloadSkills}
            onClose={() => setSkillsOpen(false)}
          />
        ) : modelsOpen && props.router ? (
          <ModelConfigModal
            router={props.router}
            configPath={configPath}
            secretsPath={secretsPath}
            theme={theme}
            initialView={modelsView}
            initialTarget="main"
            onClose={() => setModelsOpen(false)}
            onViewChange={setModelsView}
            onSaved={(message) => onStatusMessage?.(message)}
            onRoleChange={onRoleChange}
            onModeModelChange={props.onModeModelChange}
            onModeReasoningChange={props.onModeReasoningChange}
            reasoningEffort={props.reasoningEffort}
            onReasoningChange={props.onReasoningEffortChange}
            height={viewportHeight}
          />
        ) : paletteOpen && props.router ? (
          <CommandPaletteModal
            router={props.router}
            width={innerWidth}
            height={viewportHeight}
            reasoningEffort={props.reasoningEffort}
            reasoningLevels={reasoningOptions}
            onSelectReasoning={props.onReasoningEffortChange}
            onOpenModels={() => {
              setModelsView("models");
              setModelsOpen(true);
            }}
            onAction={(action) => {
              if (action === "open_models") {
                setModelsView("models");
                setModelsOpen(true);
              } else if (action === "open_connect") {
                setModelsView("providers");
                setModelsOpen(true);
              } else if (action === "open_skills") {
                props.onReloadSkills?.();
                setSkillsOpen(true);
              } else if (action === "open_settings") {
                setSettingsOpen(true);
              } else if (action === "open_theme") {
                setThemePickerOpen(true);
              } else if (action === "open_tasks") {
                setHubTab("tasks");
                setHubOpen(true);
              } else if (action === "open_hub") {
                setHubOpen(true);
              } else if (action === "open_sessions") {
                setSessionTab("sessions");
              } else if (action === "open_timeline") {
                setSessionTab("timeline");
              } else if (action === "open_fork") {
                setSessionTab("fork");
              } else if (action === "toggle_sidebar") {
                toggleSidebar();
              } else if (action === "run_commit") {
                runCommand("/commit");
              } else if (action === "run_compact") {
                runCommand("/compact");
              } else if (action === "run_plugins") {
                runCommand("/plugins");
              } else if (action === "run_stats") {
                runCommand("/stats");
              } else if (action === "run_turn_report") {
                runCommand("/turn-report");
              }
            }}
            onClose={() => setPaletteOpen(false)}
          />
        ) : sessionTab && props.database && props.snapshots ? (
          <SessionTimeTravelModal
            database={props.database}
            snapshots={props.snapshots}
            activeSessionId={props.activeSessionId}
            activeSessionMessages={props.activeSessionMessages}
            initialTab={sessionTab}
            busy={busy}
            onResumeSession={props.onResumeSession}
            onForkSession={props.onForkSession}
            onNewSession={props.onNewSession}
            onSessionDeleted={props.onSessionDeleted}
            onRestoreSnapshot={props.onRestoreSnapshot}
            onRequestRestoreSnapshot={props.onRequestRestoreSnapshot}
            onClose={() => setSessionTab(null)}
            height={viewportHeight}
            theme={theme}
          />
        ) : hubOpen ? (
          <AgentHub
            workers={workers}
            tasks={tasks}
            initialTab={hubTab}
            onTabChange={setHubTab}
            onSteer={(workerId, instruction) => onSteer(workerId, instruction)}
            onKill={onKill}
            onKillAll={props.onKillAll}
            onCancelTask={props.onCancelTask}
            onDispatchTasks={props.onDispatchTasks}
            onMergeTask={props.onMergeTask}
            onExit={() => setHubOpen(false)}
            width={innerWidth}
            height={viewportHeight}
            theme={theme}
          />
        ) : null}
            {props.queue ? <Box key="queue-panel" flexDirection="column" height={conversationPanelActive ? viewportHeight : 0} overflow="hidden">
              <QueuePanel {...props.queue} width={innerWidth} height={viewportHeight} theme={theme} active={conversationPanelActive}
                onEdit={(id) => props.onQueueEdit?.(id)} onSave={(payload) => props.onQueueSave?.(payload) ?? false}
                onDiscard={() => props.onQueueDiscard?.()} onCancel={(id) => props.onQueueCancel?.(id)}
                onResume={() => props.onQueueResume?.()} onStop={(id) => props.onQueueStop?.(id)} onClose={() => props.onQueueClose?.()} />
            </Box> : null}
            {props.btw ? <Box key="btw-panel" flexDirection="column" height={conversationPanelActive && !props.queue ? viewportHeight : 0} overflow="hidden">
              <BtwPanel turns={props.btw.turns} topicId={props.btw.topicId} width={innerWidth} height={viewportHeight} theme={theme} layout={layout} active={conversationPanelActive && !props.queue}
                onSelect={(topicId) => props.onBtwSelect?.(topicId)} onFollowup={(topicId, question, attachments) => props.onBtwFollowup?.(topicId, question, attachments) ?? false}
                onCancel={() => props.onBtwCancel?.()} onClose={() => props.onBtwClose?.()} />
            </Box> : null}
          </Box>
        ) : (
          <Box width={innerWidth}>
            <Box width={chatWidth} flexDirection="column">
              <ScrollableChatViewport
                entries={entries}
                streamingText={streamingText}
                liveEntry={liveEntry}
                hideRunningTools={parallelTools}
                width={chatWidth}
                height={viewportHeight}
                theme={theme}
                layout={layout}
                initiallyCollapsed={false}
                active={!hasModalOpen}
                repoPath={globalThis.process.cwd()}
                branch={branch}
                resetKey={props.activeSessionId}
                offsetFromBottom={chatOffsetFromBottom}
                onOffsetChange={setChatOffsetFromBottom}
                topOffset={headerRows}
                leftOffset={outerPadding}
                onCopyError={(error) => onStatusMessage?.(error.message)}
              />
            </Box>
            {showSidebar ? (
              <Box width={sidebarWidth} height={viewportHeight} overflow="hidden" flexDirection="column">
                <WorkspaceSidebar
                  todos={todos}
                  modifiedFiles={modifiedFiles}
                  lspStatus={lspStatus}
                  mcpServers={mcpServers}
                  subagents={sidebarSubagents}
                  theme={theme}
                />
              </Box>
            ) : null}
          </Box>
        )}

        <SubagentStatus rows={workerRows} />

        {liveStatusGapRows > 0 ? <Box height={1} /> : null}

        {escArmed ? (
          <Text color={theme.badge.running}>Press Esc again to stop the current turn</Text>
        ) : statusMessage ? (
          <Text color={theme.status.info}>{statusMessage}</Text>
        ) : showLiveStatus ? (
          <Box width={chatWidth} height={liveStatusRows}>
            <LiveStatus
              agentCounts={agentCounts}
              active={streaming}
              answering={Boolean(streamingText)}
              startedAt={props.liveEntry?.startedAt}
              completedTools={completedTools}
              completedToolCalls={completedCalls}
              thinkingText={activeThinkingText}
              runningLabel={runningLabel}
              runningDetail={runningDetail}
              runningTools={runningCalls}
              canInterrupt={Boolean(onAbort)}
              runningStartedAt={runningStartedAt}
              step={props.liveEntry?.step}
              stepLimit={props.liveEntry?.stepLimit}
              toolLimit={props.liveEntry?.toolLimit}
              timeLimitSeconds={props.liveEntry?.timeLimitSeconds}
              contextPercent={contextPercent}
              requestLabel={requestLabel}
              width={chatWidth}
              indicator={preset.activity}
            />
          </Box>
        ) : null}

        <RunningToolRows calls={toolRows} width={chatWidth} pulse={preset.transcript.pulseMarkers === true} />

        {idleMainRow ? <Text color={theme.muted} wrap="truncate">Main · Idle</Text> : null}
        {panelStatusRows ? <Text color={theme.muted} wrap="truncate">Main · {streaming ? compacting ? "Compacting" : runningLabel ?? (streamingText ? "Answering" : "Thinking") : "Idle"}</Text> : null}
        {statusGapRows > 0 ? <Box height={1} /> : null}

        {queueRows ? <Text color={theme.muted} wrap="truncate">Queued {props.queuedCount ?? 0}{props.queuePaused ? " · paused" : ""} · Ctrl+Q /queue</Text> : null}
        {queueRows && props.queuePaused && props.queuePauseDetail ? <Text color={theme.status.error} wrap="truncate">Paused: {props.queuePauseDetail.replace(/\s+/g, " ")}</Text> : null}
        {sideStatusRows ? <Text color={theme.muted} wrap="truncate">Side answer running · /btw to view</Text> : null}
        {updateRows ? <Text color={theme.status.info} wrap="truncate">{props.updateNotice}</Text> : null}
        <Box flexDirection="column" width={chatWidth} height={props.btw || props.queue ? 0 : undefined} overflow={props.btw || props.queue ? "hidden" : undefined}>
        <PromptComposer
            onDraftChange={props.onDraftChange}
            mode={mode}
            theme={theme}
            width={chatWidth}
            appearance={preset.composer}
            reasoningHighlight={{
              route: JSON.stringify([mode, modeModel?.provider, modeModel?.model]),
              effort: atHighestEffort ? reasoningEffort : undefined,
            }}
            maxRows={Math.max(
              1,
              Math.min(
                Math.floor(terminalSize.rows / 3),
                terminalSize.rows - chromeRows - 2,
              ),
            )}
            streaming={streaming}
            disabled={hasModalOpen}
            onLayoutRows={handleComposerRows}
            onModeToggle={() => {
              const index = MODE_ORDER.indexOf(mode);
              setMode(MODE_ORDER[(index + 1) % MODE_ORDER.length]);
            }}
            onReasoningStep={props.onReasoningEffortChange && ((direction) => {
              if (reasoningOptions.length < 2) {
                onStatusMessage?.("No reasoning levels for this model.");
                return;
              }
              const current = props.router?.getModeReasoning(mode) ?? reasoningEffort;
              const index = Math.max(0, reasoningOptions.indexOf(current));
              const next = reasoningOptions[index + direction];
              if (next !== undefined) props.onReasoningEffortChange?.(next, "shortcut");
            })}
            onOpenHelp={() => setHelpOpen(true)}
            onOpenHub={() => setHubOpen(true)}
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenSessions={() => setSessionTab("sessions")}
            onScrollLine={(delta) =>
              setChatOffsetFromBottom((value) => Math.max(0, value + delta))
            }
            onScrollPage={(delta) =>
              setChatOffsetFromBottom((value) => Math.max(0, value + delta * chatPageStep))
            }
            onScrollToBottom={() => setChatOffsetFromBottom(0)}
            onSubmit={(payload) => {
              setChatOffsetFromBottom(0);
              const action = interpretInput(payload.rawText);
              if (action.kind === "command") {
                if (action.command === "/queue" && props.onQueueOpen) { props.onQueueOpen(); return; }
                if (action.command === "/help") {
                  setHelpOpen(true);
                  return;
                }
                if (action.command === "/mode" && (action.args ?? "").trim().length === 0) {
                  setModePickerOpen(true);
                  return;
                }
                if (action.command === "/reasoning" && (action.args ?? "").trim().length === 0) {
                  setReasoningPickerOpen(true);
                  return;
                }
                if (action.command === "/theme" && (action.args ?? "").trim().length === 0) {
                  setThemePickerOpen(true);
                  return;
                }
                if (action.command === "/models") {
                  setModelsView("models");
                  setModelsOpen(true);
                  return;
                }
                if (action.command === "/connect") {
                  setModelsView("providers");
                  setModelsOpen(true);
                  return;
                }
                if (action.command === "/palette") {
                  setPaletteOpen(true);
                  return;
                }
                if (action.command === "/sessions") {
                  setSessionTab("sessions");
                  return;
                }
                if (action.command === "/fork") {
                  setSessionTab("fork");
                  return;
                }
                if (action.command === "/timeline") {
                  setSessionTab("timeline");
                  return;
                }
                if (action.command === "/changes" && props.loadReplyChanges && props.onUndoReplyChanges) {
                  if (streaming) onStatusMessage?.("Wait for the active turn to finish before reviewing changes.");
                  else setReplyChangesOpen(true);
                  return;
                }
                if (action.command === "/hub") {
                  setHubTab("workers");
                  setHubOpen(true);
                  return;
                }
              }
              if (!streaming && (payload.ultrawork || (action.kind === "submit" && action.ultrawork))) {
                setMode("ultrawork");
              }
              return onSubmit(payload.rawText, action, payload.attachments);
            }}
          />
        </Box>
        {preset.contextInFooter ? workspaceLine : null}
      </Box>
      </MotionProvider>
    </ThemeProvider>
  );
}

export function renderOrchivoxApp(
  props: OrchivoxAppProps,
  options: { onFrame?: (frame: string) => void } = {},
): { uninstall: () => void } {
  const synced = installSynchronizedOutput({ frameMs: 16, onFrame: options.onFrame });
  const instance = render(<OrchivoxApp {...props} />);
  void instance.waitUntilExit().then(() => synced.uninstall());
  return { uninstall: () => synced.uninstall() };
}
