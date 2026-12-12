import type { UiLayout } from "../types/ui-layout";

export type ComposerFrame = "box" | "rules" | "top-rule" | "none";
export type DiffStyle = "hashline" | "numbered" | "minimal";
export type ActivityIndicator = "shimmer" | "pulse" | "work" | "spinner";
export type ToolTranscriptStyle = "tree" | "claude" | "codex" | "pi";

export interface TranscriptStyle {
  userMarker: string;
  assistantMarker?: string;
  tools: ToolTranscriptStyle;
  animateTools?: boolean;
  pulseMarkers?: boolean;
  dense?: boolean;
  diff: DiffStyle;
}

interface LayoutPreset {
  label: string;
  description: string;
  divider?: boolean;
  contextInFooter?: boolean;
  minimalFooter?: boolean;
  composer: { frame: ComposerFrame; marker: string };
  transcript: TranscriptStyle;
  activity: ActivityIndicator;
}

export const LAYOUT_PRESETS: Record<UiLayout, LayoutPreset> = {
  orchivox: {
    label: "Orchivox",
    description: "Clean tree tool groups and ruled prompt",
    divider: false,
    composer: { frame: "rules", marker: "❯ " },
    transcript: { userMarker: "▌ ", tools: "tree", diff: "hashline" },
    activity: "shimmer",
  },
  reading: {
    label: "Claude Code",
    description: "Dot tool calls, result branches, star spinner",
    composer: { frame: "rules", marker: "❯ " },
    transcript: { userMarker: "❯ ", assistantMarker: "● ", tools: "claude", animateTools: false, diff: "minimal" },
    activity: "pulse",
  },
  review: {
    label: "Codex",
    description: "Verb bullets, work status, numbered diffs",
    composer: { frame: "top-rule", marker: "› " },
    transcript: { userMarker: "› ", assistantMarker: "• ", tools: "codex", animateTools: false, pulseMarkers: true, diff: "numbered" },
    activity: "work",
  },
  compact: {
    label: "Pi",
    description: "Dense inline tools and minimal status footer",
    contextInFooter: true,
    minimalFooter: true,
    composer: { frame: "none", marker: "> " },
    transcript: { userMarker: "> ", tools: "pi", animateTools: false, dense: true, diff: "minimal" },
    activity: "spinner",
  },
};
