import React from "react";
import { Box, Text } from "ink";

import { toolDisplay } from "../agent/tool-display";
import type { ChatToolCallView } from "./app";
import { buildActivityPhrases } from "./activity-label";
import { fitSegments, formatElapsed } from "./format";
import type { ActivityIndicator } from "./layout";
import { fitDisplayText, singleLine } from "./text-wrap";
import { useTheme } from "./theme";
import {
  ActivityText,
  SHIMMER_HALF_CYCLE_MS,
  shimmerColor,
  useAnimationFrame,
  useElapsedSeconds,
  useMotion,
  useSteppedClockMs,
} from "./motion";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PULSE_FRAMES = [
  { glyph: "·", highlight: 0.2 },
  { glyph: "✢", highlight: 0.45 },
  { glyph: "✳", highlight: 0.7 },
  { glyph: "✶", highlight: 0.9 },
  { glyph: "✻", highlight: 1 },
  { glyph: "✽", highlight: 0.85 },
  { glyph: "✻", highlight: 0.65 },
  { glyph: "✶", highlight: 0.45 },
];

export function useSpinner(active: boolean): string {
  const frame = useAnimationFrame(active, SPINNER_FRAMES.length);
  const enabled = useMotion();
  return active && enabled ? SPINNER_FRAMES[frame] : "●";
}

/** Animation ticks stay inside the indicator rather than re-rendering the transcript. */
export function Spinner({
  active,
  color,
  bold = true,
  frame,
}: {
  active: boolean;
  color?: string;
  bold?: boolean;
  frame?: number;
}): React.ReactElement {
  const enabled = useMotion();
  const autoFrame = useAnimationFrame(active && frame === undefined, SPINNER_FRAMES.length);
  const glyph = active && enabled ? SPINNER_FRAMES[frame ?? autoFrame] : "●";
  return (
    <Text color={color} bold={bold}>
      {glyph}{" "}
    </Text>
  );
}

export function PulsingDot({ text, color, bold }: { text: string; color: string; bold?: boolean }) {
  const frame = useAnimationFrame(true, 2, 400);
  return <Text color={color} bold={bold}>{frame === 0 ? text : `·${text.slice(1)}`}</Text>;
}

function PulseStatus({
  text,
  phrases,
  prefix = "",
  detail,
  width,
}: {
  text: string;
  phrases?: readonly string[];
  prefix?: string;
  detail?: string;
  width?: number;
}): React.ReactElement {
  const theme = useTheme();
  const enabled = useMotion();
  const nowMs = useSteppedClockMs(true, 90);
  const index = Math.floor(nowMs / 90) % PULSE_FRAMES.length;
  const frame = enabled ? PULSE_FRAMES[index] : PULSE_FRAMES[4];
  const items = phrases && phrases.length > 0 ? phrases : [text];
  const phraseIndex = enabled && items.length > 1 ? Math.floor(nowMs / SHIMMER_HALF_CYCLE_MS) % items.length : 0;
  const current = items[phraseIndex] ?? text;
  const labeled = `${prefix}${current}`;
  const fullText = detail ? `${labeled} · ${detail}` : labeled;
  const displayText = width === undefined ? fullText : fitDisplayText(fullText, width - 2);
  const color = shimmerColor(theme.muted, theme.accent, theme.background, frame.highlight);
  return <Text color={theme.muted} wrap="truncate">
    <Text color={color} bold>{frame.glyph} </Text>
    {displayText}
  </Text>;
}

function SpinnerStatus({
  label,
  phrases,
  prefix = "",
  active,
  width,
}: {
  label: string;
  phrases?: readonly string[];
  prefix?: string;
  active: boolean;
  width?: number;
}): React.ReactElement {
  const theme = useTheme();
  const enabled = useMotion();
  const nowMs = useSteppedClockMs(active, 100);
  const spinnerFrame = Math.floor(nowMs / 100) % SPINNER_FRAMES.length;
  const items = phrases && phrases.length > 0 ? phrases : [label];
  const phraseIndex = active && enabled && items.length > 1
    ? Math.floor(nowMs / SHIMMER_HALF_CYCLE_MS) % items.length
    : 0;
  const current = `${prefix}${items[phraseIndex] ?? label}`;
  return <Text color={theme.muted} wrap="truncate">
    <Spinner active={active} color={theme.accent} frame={spinnerFrame} />
    {width === undefined ? current : fitDisplayText(current, width - 2)}
  </Text>;
}

export interface LiveStatusProps {
  agentCounts?: { active: number; failed: number };
  active: boolean;
  answering: boolean;
  startedAt?: number;
  completedTools: number;
  completedToolCalls?: readonly ChatToolCallView[];
  thinkingText?: string;
  runningLabel?: string;
  runningDetail?: string;
  runningTools?: readonly ChatToolCallView[];
  canInterrupt?: boolean;
  runningStartedAt?: number;
  step?: number;
  stepLimit?: number;
  toolLimit?: number;
  timeLimitSeconds?: number;
  contextPercent?: number;
  requestLabel?: string;
  width?: number;
  indicator?: ActivityIndicator;
}

function activeToolDetail(call: ChatToolCallView, label = call.label ?? toolDisplay(call.name).label): string {
  const { progress } = call;
  const counter = progress ? `${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}` : undefined;
  const target = call.filePath ?? (call.command ? `$ ${call.command}` : call.detail ?? call.workerIds?.join(", "));
  return [label, counter, target, progress?.message].map((part) => singleLine(part ?? "")).filter(Boolean).join(" · ");
}

export function RunningToolRows({ calls, width, pulse }: {
  calls: ChatToolCallView[];
  width: number;
  pulse: boolean;
}): React.ReactElement | null {
  const theme = useTheme();
  if (!calls.length) return null;
  const marker = width > 2 ? "• " : "";
  return (
    <Box flexDirection="column" width={width}>
      {calls.map((call, index) => (
        <Text key={call.id ?? index} color={theme.text} wrap="truncate">
          {pulse && marker ? <PulsingDot text={marker} color={theme.accent} /> : <Text color={theme.accent}>{marker}</Text>}
          {fitDisplayText(activeToolDetail(call), width - marker.length)}
        </Text>
      ))}
    </Box>
  );
}

function WorkStatus({
  title,
  runningLabel,
  runningTools = [],
  startedAt,
  canInterrupt,
  width = 80,
}: {
  title: string;
  runningLabel?: string;
  runningTools?: readonly ChatToolCallView[];
  startedAt?: number;
  canInterrupt?: boolean;
  width?: number;
}) {
  const theme = useTheme();
  const elapsed = useElapsedSeconds(startedAt);
  const heading = fitDisplayText(title, width);
  const parts = [{ key: "heading", text: heading, dropOrder: 100 }];
  if (elapsed !== undefined) parts.push({ key: "time", text: ` · ${formatElapsed(elapsed)}`, dropOrder: 2 });
  if (canInterrupt) parts.push({ key: "interrupt", text: " · Esc twice to stop", dropOrder: 1 });
  const fitted = fitSegments(parts, width);
  const detail = runningTools.length === 1
    ? activeToolDetail(runningTools[0], runningLabel)
    : runningLabel;
  return <Box flexDirection="column" width={width} flexShrink={0}>
    <Text color={theme.muted} wrap="truncate">
      <ActivityText text={heading} />
      {parts.slice(1).filter((part) => fitted.has(part.key)).map((part) => part.text).join("")}
    </Text>
    {detail ? <Text color={theme.muted} wrap="truncate">{fitDisplayText(`  └ ${detail}`, width)}</Text> : null}
  </Box>;
}

export function LiveStatus({
  active,
  answering,
  completedTools,
  completedToolCalls,
  thinkingText,
  runningLabel,
  runningDetail,
  runningTools,
  canInterrupt,
  agentCounts,
  startedAt,
  width,
  indicator = "shimmer",
}: LiveStatusProps): React.ReactElement | null {
  const theme = useTheme();
  if (!active) return null;
  const lastCompleted = completedToolCalls?.at(-1);
  const lastToolTarget = lastCompleted?.filePath ?? lastCompleted?.detail ?? lastCompleted?.command;
  const phrases = runningLabel
    ? [runningLabel]
    : buildActivityPhrases({
        answering,
        thinkingText,
        lastToolName: lastCompleted?.name,
        lastToolTarget,
        completedTools,
      });
  const baseLabel = phrases[0] ?? (answering ? "Answering" : "Thinking");
  const showOwner = agentCounts && agentCounts.active + agentCounts.failed > 0;
  const prefix = showOwner ? "Main · " : "";
  if (indicator === "work") {
    const phase = answering && !runningLabel ? "Answering" : "Working";
    return <WorkStatus title={`${prefix}${phase}`} startedAt={startedAt}
      runningLabel={runningLabel} runningTools={runningTools} canInterrupt={canInterrupt} width={width} />;
  }
  const label = `${prefix}${baseLabel}`;
  const cleanDetail = runningDetail ? singleLine(runningDetail) : undefined;
  if (indicator === "pulse" && (width === undefined || width > 2)) {
    return <PulseStatus text={baseLabel} phrases={phrases} prefix={prefix} detail={cleanDetail} width={width} />;
  }
  if (indicator === "spinner" && (width === undefined || width > 2)) {
    return <SpinnerStatus label={baseLabel} phrases={phrases} prefix={prefix} active={active} width={width} />;
  }
  if (indicator !== "shimmer") {
    return <Text color={theme.badge.running} wrap="truncate">{width === undefined ? label : fitDisplayText(label, width)}</Text>;
  }
  return <ActivityText text={baseLabel} phrases={phrases} prefix={prefix} maxWidth={width} active={active} />;
}
