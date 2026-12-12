import React from "react";
import { Box, Text, useInput, useStdin } from "ink";

import type { PluginStatusRecord } from "../plugins/types";
import { subscribeRawInput } from "./key-normalize";
import { isMouseSequence, parseMouseWheel } from "./mouse";
import { displayWidth, fitDisplayText, singleLine, wrapPreservingWhitespace } from "./text-wrap";
import { useActiveTheme, type Theme } from "./theme";

export interface PluginsMenuProps {
  records: PluginStatusRecord[];
  width?: number;
  height?: number;
  theme?: Theme;
  onToggle?: (name: string, enabled: boolean) => void;
  onReload?: () => void;
  onClose: () => void;
}

function statusBadge(record: PluginStatusRecord): string {
  if (record.status === "deferred_untrusted") return "deferred";
  return record.status;
}

function statusTint(record: PluginStatusRecord, theme: Theme): string {
  if (record.status === "active") return theme.status.success;
  if (record.status === "failed") return theme.status.error;
  if (record.status === "deferred_untrusted") return theme.status.warning;
  return theme.muted;
}

function contributionSummary(record: PluginStatusRecord): string {
  const parts: string[] = [];
  if (record.tools.length > 0) {
    parts.push(`${record.tools.length} tool${record.tools.length === 1 ? "" : "s"}`);
  }
  if (record.commands.length > 0) {
    parts.push(`${record.commands.length} cmd${record.commands.length === 1 ? "" : "s"}`);
  }
  if (record.agents.length > 0) {
    parts.push(`${record.agents.length} agent${record.agents.length === 1 ? "" : "s"}`);
  }
  if (record.hooks.length > 0) {
    parts.push(`${record.hooks.length} hook${record.hooks.length === 1 ? "" : "s"}`);
  }
  if (record.instructionsCount > 0) {
    parts.push(`${record.instructionsCount} inst`);
  }
  return parts.join(" · ");
}

export function PluginsMenu(props: PluginsMenuProps): React.ReactElement {
  const { records, onToggle, onReload, onClose } = props;
  const theme = useActiveTheme(props.theme);
  const width = Math.max(4, props.width ?? 100);
  const height = Math.max(1, props.height ?? 18);
  const contentWidth = Math.max(1, width - 2);
  const headerRows = height >= 2 ? 1 : 0;
  const footerRows = height >= 7 ? 2 : height >= 3 ? 1 : 0;
  const bodyHeight = Math.max(1, height - headerRows - footerRows);

  const [tab, setTab] = React.useState<"plugins" | "issues">("plugins");
  const [selected, setSelected] = React.useState(0);
  const [detail, setDetail] = React.useState(false);
  const [offset, setOffset] = React.useState(0);

  const issues = React.useMemo(
    () =>
      records.filter(
        (entry) => entry.status === "failed" || entry.status === "deferred_untrusted",
      ),
    [records],
  );
  const items = tab === "plugins" ? records : issues;
  const count = items.length;
  const clamped = count > 0 ? Math.max(0, Math.min(count - 1, selected)) : 0;
  const current = items[clamped];

  const details = React.useMemo(() => {
    if (!current) return [];
    const lines: string[] = [
      `Name: ${current.name}${current.version ? ` v${current.version}` : ""}`,
      `Status: ${statusBadge(current)}`,
      `Runtime: ${current.runtime} · Scope: ${current.scope}`,
      `Path: ${current.path}`,
    ];
    if (current.description) {
      lines.push("", current.description);
    }
    if (current.status === "deferred_untrusted") {
      lines.push("", "Notice: Project plugin deferred until workspace is trusted.");
    }
    if (current.error) {
      lines.push("", `Error: ${current.error}`);
    }
    lines.push(
      "",
      `Tools (${current.tools.length}): ${current.tools.join(", ") || "none"}`,
      `Commands (${current.commands.length}): ${current.commands.map((c) => (c.startsWith("/") ? c : `/${c}`)).join(", ") || "none"}`,
      `Agents (${current.agents.length}): ${current.agents.map((a) => `@${a}`).join(", ") || "none"}`,
      `Hooks (${current.hooks.length}): ${current.hooks.join(", ") || "none"}`,
      `Instructions: ${current.instructionsCount}`,
    );
    if (current.logs.length > 0) {
      lines.push("", "Recent logs:", ...current.logs.slice(-12));
    }
    return lines;
  }, [current]);

  const detailLines = React.useMemo(
    () => details.flatMap((entry) => wrapPreservingWhitespace(entry, contentWidth)),
    [details, contentWidth],
  );
  const maxOffset = Math.max(0, detailLines.length - bodyHeight);
  const detailOffset = Math.min(offset, maxOffset);
  const previewRows = bodyHeight >= 5 && current ? 2 : 0;
  const visibleCount = Math.max(1, bodyHeight - previewRows);
  const start = Math.max(
    0,
    Math.min(clamped - Math.floor(visibleCount / 2), Math.max(0, count - visibleCount)),
  );
  const line = (value: string) => fitDisplayText(singleLine(value), contentWidth);

  const move = React.useCallback(
    (delta: number) => {
      if (detail) {
        setOffset((value) =>
          Math.max(0, Math.min(maxOffset, Math.min(value, maxOffset) + delta)),
        );
      } else {
        setSelected((value) =>
          count === 0 ? 0 : Math.max(0, Math.min(count - 1, Math.min(value, count - 1) + delta)),
        );
      }
    },
    [detail, maxOffset, count],
  );

  const { stdin, internal_eventEmitter } = useStdin();
  React.useEffect(() => {
    return subscribeRawInput(
      internal_eventEmitter as Parameters<typeof subscribeRawInput>[0],
      stdin as Parameters<typeof subscribeRawInput>[1],
      (data) => {
        const delta = parseMouseWheel(data);
        if (delta) move(-delta * 3);
      },
    );
  }, [internal_eventEmitter, stdin, move]);

  useInput((input, key) => {
    if (isMouseSequence(input)) return;
    if (key.escape) {
      if (detail) {
        setDetail(false);
        setOffset(0);
      } else {
        onClose();
      }
      return;
    }
    if (input === "r" && onReload) {
      onReload();
      return;
    }
    if (key.tab) {
      setTab((prev) => (prev === "plugins" ? "issues" : "plugins"));
      setSelected(0);
      setDetail(false);
      setOffset(0);
      return;
    }
    if (input === " " && current && onToggle) {
      if (current.status === "active") onToggle(current.name, false);
      else if (current.status === "disabled") onToggle(current.name, true);
      return;
    }
    if (key.return && count > 0) {
      setDetail((prev) => !prev);
      setOffset(0);
      return;
    }
    if (key.upArrow) move(-1);
    else if (key.downArrow) move(1);
    else if (key.pageUp) move(-(detail ? bodyHeight : visibleCount));
    else if (key.pageDown) move(detail ? bodyHeight : visibleCount);
  });

  const emptyMessage =
    tab === "plugins"
      ? "No plugins installed. Use /plugins init <name> or place .ts/plugin.json in ~/.orchivox/plugins or .agent/plugins."
      : "No plugin errors or deferred project plugins.";

  const rows = items.slice(start, start + visibleCount).map((record) => {
    const badge = statusBadge(record);
    const contrib = contributionSummary(record);
    const meta = `[${record.runtime}/${record.scope}]`;
    const suffix = contrib ? ` · ${contrib}` : "";
    return {
      key: `${record.scope}:${record.path}:${record.name}`,
      record,
      text: `${badge} · ${record.name} ${meta}${suffix}`,
    };
  });

  const previewText = current
    ? current.error
      ? `Error: ${current.error}`
      : current.status === "deferred_untrusted"
        ? "Deferred until workspace is trusted."
        : current.description || current.path
    : "";
  const previewLines =
    previewRows > 0 && previewText
      ? wrapPreservingWhitespace(previewText, contentWidth).slice(0, previewRows)
      : [];

  const fullControls = detail
    ? "Space toggle · r reload · ↑/↓ scroll · Esc back"
    : "Enter inspect · Space toggle · r reload · Tab switch · Esc close";
  const shortControls = detail
    ? "Space · r · ↑/↓ · Esc"
    : "Enter · Space · r · Tab · Esc";
  const controls = displayWidth(fullControls) <= contentWidth ? fullControls : shortControls;

  const listHeader = `${tab === "plugins" ? "[Plugins" : "Plugins"} (${records.length})${tab === "plugins" ? "]" : ""} · ${tab === "issues" ? "[Issues" : "Issues"} (${issues.length})${tab === "issues" ? "]" : ""}`;
  const detailHeader = `Plugin details · ${detailOffset + 1}-${Math.min(detailLines.length, detailOffset + bodyHeight)}/${detailLines.length}`;

  return (
    <Box flexDirection="column" width={width} height={height} paddingX={1} overflow="hidden">
      {headerRows > 0 ? (
        <Text bold color={theme.text} wrap="truncate">
          {line(detail ? detailHeader : listHeader)}
        </Text>
      ) : null}

      <Box flexDirection="column" height={bodyHeight} overflow="hidden">
        {detail && detailLines.length > 0 ? (
          detailLines.slice(detailOffset, detailOffset + bodyHeight).map((text, index) => (
            <Text key={detailOffset + index} color={theme.text} wrap="truncate">
              {line(text || " ")}
            </Text>
          ))
        ) : count === 0 ? (
          wrapPreservingWhitespace(emptyMessage, contentWidth)
            .slice(0, bodyHeight)
            .map((text, index) => (
              <Text key={index} color={theme.muted} wrap="truncate">
                {line(text)}
              </Text>
            ))
        ) : (
          <Box flexDirection="column" height={bodyHeight} overflow="hidden">
            {rows.map((row, index) => {
              const focused = start + index === clamped;
              const color = focused ? theme.selection : statusTint(row.record, theme);
              return (
                <Text
                  key={row.key}
                  bold={focused}
                  color={color}
                  wrap="truncate"
                >
                  {line(`${focused ? "❯ " : "  "}${row.text}`)}
                </Text>
              );
            })}
            {previewLines.map((text, index) => (
              <Text
                key={`preview-${index}`}
                color={current?.error ? theme.status.error : theme.muted}
                wrap="truncate"
              >
                {line(text)}
              </Text>
            ))}
          </Box>
        )}
      </Box>

      {footerRows > 0 ? (
        <Text color={theme.muted} wrap="truncate">
          {line(controls)}
        </Text>
      ) : null}
    </Box>
  );
}
