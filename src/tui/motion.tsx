import React from "react";
import { Text, useStdout } from "ink";

import { graphemeClusters, displayWidth } from "./text-wrap";
import { useTheme } from "./theme";
import { fallbackFrameClock, type FrameClock } from "./frame-clock";

const MotionContext = React.createContext(true);
const FrameClockContext = React.createContext(fallbackFrameClock);
const noSubscription = () => () => undefined;

export function animationsEnabled(enabled: boolean, tty: boolean, env = process.env): boolean {
  return enabled && tty && env.TERM !== "dumb" && env.NO_COLOR === undefined;
}

export function MotionProvider({ enabled, children, clock = fallbackFrameClock }: { enabled: boolean; children: React.ReactNode; clock?: FrameClock }) {
  const { stdout } = useStdout();
  return <FrameClockContext.Provider value={clock}><MotionContext.Provider value={animationsEnabled(enabled, Boolean(stdout.isTTY))}>{children}</MotionContext.Provider></FrameClockContext.Provider>;
}

export function useMotion(): boolean {
  return React.useContext(MotionContext);
}

export function useSteppedClockMs(active: boolean, stepMs = 100): number {
  const enabled = useMotion();
  const clock = React.useContext(FrameClockContext);
  const running = active && enabled;
  const snapshot = React.useCallback(
    () => (running ? Math.floor(clock.snapshot() / stepMs) * stepMs : 0),
    [clock, running, stepMs],
  );
  return React.useSyncExternalStore(running ? clock.subscribe : noSubscription, snapshot, snapshot);
}

export function useAnimationFrame(active: boolean, frames: number, frameMs = 100): number {
  const enabled = useMotion();
  const clock = React.useContext(FrameClockContext);
  const running = active && enabled;
  const snapshot = React.useCallback(() => running ? Math.floor(clock.snapshot() / frameMs) % frames : 0, [clock, frameMs, frames, running]);
  return React.useSyncExternalStore(running ? clock.subscribe : noSubscription, snapshot, snapshot);
}

export function useElapsedSeconds(startedAt?: number): number | undefined {
  const enabled = useMotion();
  const clock = React.useContext(FrameClockContext);
  const snapshot = React.useCallback(() => startedAt === undefined
    ? undefined
    : Math.max(0, Math.floor((Date.now() - startedAt) / 1000)), [startedAt]);
  return React.useSyncExternalStore(enabled && startedAt !== undefined ? clock.subscribe : noSubscription, snapshot, snapshot);
}

export function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const rgb = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
    const linear = rgb.map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function blendColor(base: string, highlight: string, strength: number): string {
  const amount = Math.max(0, Math.min(1, strength));
  const channels = [1, 3, 5].map((offset) => {
    const a = parseInt(base.slice(offset, offset + 2), 16);
    const b = parseInt(highlight.slice(offset, offset + 2), 16);
    return Math.round(a + (b - a) * amount).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

export function shimmerColor(base: string, highlight: string, background: string, strength: number): string {
  const color = blendColor(base, highlight, strength);
  return contrastRatio(color, background) >= 4.5 ? color : base;
}

export function useReasoningSweep(effort: string | undefined, route: string | undefined, active: boolean): number {
  const clock = React.useContext(FrameClockContext);
  const enabled = useMotion() && active;
  const previous = React.useRef({ effort, route });
  const [startedAt, setStartedAt] = React.useState<number>();
  React.useEffect(() => {
    const selected = previous.current.route === route && previous.current.effort !== effort;
    previous.current = { effort, route };
    setStartedAt(selected && effort && enabled ? performance.now() : undefined);
  }, [effort, route, enabled]);

  const snapshot = React.useCallback(() => enabled && effort && startedAt !== undefined
    ? Math.max(0, Math.min(1, (clock.snapshot() - startedAt) / 1600))
    : 1, [enabled, effort, startedAt, clock]);
  const subscribe = React.useCallback((notify: () => void) => {
    if (snapshot() === 1) return noSubscription();
    const unsubscribe = clock.subscribe(() => {
      if (snapshot() === 1) unsubscribe();
      notify();
    });
    return unsubscribe;
  }, [clock, snapshot]);
  return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

export const SHIMMER_SWEEP_MS = 2600;
export const SHIMMER_PAUSE_MS = 1000;
export const SHIMMER_HALF_CYCLE_MS = SHIMMER_SWEEP_MS + SHIMMER_PAUSE_MS;
export const SHIMMER_CYCLE_MS = SHIMMER_HALF_CYCLE_MS * 2;

function easeInOutSine(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return -(Math.cos(Math.PI * clamped) - 1) / 2;
}

export function shimmerCenter(elapsedMs: number, width: number): number | undefined {
  const cycleMs = ((elapsedMs % SHIMMER_CYCLE_MS) + SHIMMER_CYCLE_MS) % SHIMMER_CYCLE_MS;
  if (cycleMs < SHIMMER_SWEEP_MS) {
    return easeInOutSine(cycleMs / SHIMMER_SWEEP_MS) * (width + 8) - 4;
  }
  if (cycleMs < SHIMMER_HALF_CYCLE_MS) {
    return undefined;
  }
  const returnMs = cycleMs - SHIMMER_HALF_CYCLE_MS;
  if (returnMs < SHIMMER_SWEEP_MS) {
    return (1 - easeInOutSine(returnMs / SHIMMER_SWEEP_MS)) * (width + 8) - 4;
  }
  return undefined;
}

export function ActivityText({
  text,
  phrases,
  active = true,
  prefix = "",
  maxWidth,
}: {
  text?: string;
  phrases?: readonly string[];
  active?: boolean;
  prefix?: string;
  maxWidth?: number;
}) {
  const theme = useTheme();
  const enabled = useMotion();
  const frames = 216;
  const frameMs = SHIMMER_CYCLE_MS / frames;
  const nowMs = useSteppedClockMs(active, frameMs);
  const items = phrases && phrases.length > 0 ? phrases : [text ?? ""];
  const phraseIndex =
    active && enabled && items.length > 1
      ? Math.floor(nowMs / SHIMMER_HALF_CYCLE_MS) % items.length
      : 0;
  const rawLabel = `${prefix}${items[phraseIndex] ?? text ?? ""}`;
  const renderedText = maxWidth === undefined ? rawLabel : truncateDisplayToWidth(rawLabel, maxWidth);
  const width = displayWidth(renderedText);
  const center = active && enabled ? shimmerCenter(nowMs, width) : undefined;
  let column = 0;
  return <Text wrap="truncate">{graphemeClusters(renderedText).map((glyph, index) => {
    const distance = center === undefined ? Infinity : Math.abs(column - center);
    column += displayWidth(glyph);
    const strength = active && enabled && center !== undefined ? Math.max(0, 1 - distance / 4) : 0;
    return <Text key={index} bold color={shimmerColor(theme.muted, theme.text, theme.background, strength)}>{glyph}</Text>;
  })}</Text>;
}

function truncateDisplayToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return text.slice(0, maxWidth);
  let out = "";
  let used = 0;
  for (const glyph of graphemeClusters(text)) {
    const w = displayWidth(glyph);
    if (used + w > maxWidth - 3) break;
    out += glyph;
    used += w;
  }
  return `${out}...`;
}
