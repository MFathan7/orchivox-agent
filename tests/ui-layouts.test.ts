import { expect, test } from "bun:test";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import React from "react";

import { AppConfigSchema, parseConfigText } from "../src/config/loader";
import { saveTheme, saveUiLayout } from "../src/config/writer";
import { ProviderRouter } from "../src/provider/router";
import { resolveProjectState } from "../src/runtime-paths";
import { OrchivoxApp, type ChatEntryView, type OrchivoxAppProps } from "../src/tui/app";
import { copyTextToClipboard } from "../src/tui/clipboard";
import { FrameClock } from "../src/tui/frame-clock";
import { buildActivityPhrases, extractThinkingHeadline } from "../src/tui/activity-label";
import {
  SHIMMER_CYCLE_MS,
  SHIMMER_HALF_CYCLE_MS,
  SHIMMER_PAUSE_MS,
  SHIMMER_SWEEP_MS,
  contrastRatio,
  shimmerCenter,
} from "../src/tui/motion";
import { rowContent } from "../src/tui/rows";
import { displayWidth } from "../src/tui/text-wrap";
import {
  DEFAULT_THEME,
  REASONING_COLORS,
  THEME_NAMES,
  THEMES,
  getTheme,
  reasoningEffortColor,
  resolveThemeSelection,
  type ThemeSelection,
} from "../src/tui/theme";
import { buildTranscriptRows } from "../src/tui/transcript-lines";
import { ScrollableChatViewport } from "../src/tui/viewport";
import { UI_LAYOUTS, type UiLayout } from "../src/types/ui-layout";

test("older theme settings keep their palette and gain the default layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchivox-ui-layout-"));
  const path = join(root, "config.yaml");
  try {
    const original = "theme: orbit-dark\nui:\n  animations: false\n";
    expect(parseConfigText(original, path).ui.layout).toBe("orchivox");
    await writeFile(path, original);
    await saveUiLayout(path, "review");
    expect(parseConfigText(await Bun.file(path).text(), path).theme).toBe("orbit-dark");
    await saveTheme(path, "paper");
    const reopened = parseConfigText(await Bun.file(path).text(), path);
    expect(reopened.theme).toBe("paper");
    expect(reopened.ui).toEqual({ animations: false, layout: "review" });
  } finally {
    if (await Bun.file(path).exists()) await unlink(path);
    await rmdir(root);
  }
});

test("theme picker and prompt controls work across terminal sizes and layouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchivox-theme-picker-"));
  const previousStateHome = process.env.ORCHIVOX_STATE_HOME;
  process.env.ORCHIVOX_STATE_HOME = root;
  const { history, dataDir } = resolveProjectState();
  const ready = Promise.withResolvers<void>();
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (enabled: boolean) => { if (enabled) ready.resolve(); },
    ref() {},
    unref() {},
  });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      screen = stripVTControlCharacters(chunk.toString()).trimEnd();
      callback();
    },
  }), { columns: 40, rows: 16 });
  let layout: UiLayout = "orchivox";
  let color: ThemeSelection = "auto";
  const submissions: Array<Parameters<NonNullable<OrchivoxAppProps["onSubmit"]>>> = [];
  const modeChanges: string[] = [];
  let aborts = 0;
  const props: OrchivoxAppProps = {
    router: new ProviderRouter(parseConfigText("{}", join(root, "config.yaml"))),
    entries: [{ id: "message", role: "user", text: "Check the project layout." }],
    currentTheme: DEFAULT_THEME,
    terminalAppearance: "dark",
    animations: false,
    onLayoutChange(next) { layout = next; redraw(); },
    onThemeChange(next) {
      color = next;
      props.currentTheme = resolveThemeSelection(next, "dark");
      redraw();
    },
    onSubmit(...submission) { submissions.push(submission); return true; },
    onModeChange(mode) { modeChanges.push(mode); },
    onAbort() { aborts++; },
  };
  const node = () => React.createElement(OrchivoxApp, { ...props, layout, themeSelection: color });
  const app = render(node(), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });
  const redraw = () => app.rerender(node());
  const waitUntil = async (predicate: () => boolean) => {
    const deadline = Date.now() + 1800;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
    if (!predicate()) throw new Error(`Expected terminal state was not reached.\n${screen}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const send = async (input: string, predicate: () => boolean) => {
    stdin.write(input);
    await waitUntil(predicate);
  };
  const contains = (line: string) => () => screen.includes(line);
  const layoutTab = contains("Theme  [Layout]  Colors");
  const colorsTab = contains("Theme  Layout  [Colors]");
  const typeCommand = async (input: string, predicate: () => boolean) => {
    await send(input, contains(input));
    await send("\r", predicate);
  };
  const expectBounds = () => {
    expect(screen.split("\n").length).toBeLessThanOrEqual(stdout.rows);
    expect(screen.split("\n").every((line) => displayWidth(line) <= stdout.columns)).toBe(true);
  };
  const promptFrame = () => screen.split("\n").find((line) => /^ *┌─+┐$/.test(line));

  try {
    await ready.promise;
    await typeCommand("/theme", layoutTab);
    expect(screen).toContain("❯ Orchivox · active");
    expectBounds();
    await send("\x1b[B", contains("❯ Claude Code"));
    expect(layout).toBe("orchivox");
    await send("\r", contains("Claude Code · active"));
    expect(layoutTab()).toBe(true);
    expect<UiLayout>(layout).toBe("reading");

    await send("\t", colorsTab);
    expect(screen).toContain("❯ Auto (Tokyo Night) · active");
    await send("\x1b[<65;1;1M", contains("❯ Orbit Dark"));
    await send("\r", contains("Orbit Dark · active"));
    expect<ThemeSelection>(color).toBe("orbit-dark");
    expect(colorsTab()).toBe(true);
    await send("\x1b[B", contains("Requires a light terminal"));
    await send("\r", contains("Requires a light terminal"));
    await send("\x1b[Z", layoutTab);
    expect<ThemeSelection>(color).toBe("orbit-dark");
    expect(modeChanges).toEqual([]);
    await send("\x1b[B", contains("❯ Codex"));
    await send("\x1b", () => !layoutTab());
    expect<UiLayout>(layout).toBe("reading");

    await send("\x10", contains("Palette"));
    expectBounds();
    await send("theme", contains("❯ Theme · Layout and colors"));
    await send("\r", layoutTab);
    expect(screen).toContain("❯ Claude Code · active");
    await send("\x1b[B", contains("❯ Codex"));
    await send("\r", contains("❯ Codex · active"));
    await send("\x1b", () => !layoutTab());
    expect<UiLayout>(layout).toBe("review");

    stdout.columns = 160;
    stdout.rows = 26;
    stdout.emit("resize");
    await waitUntil(() => screen.split("\n").some((line) => /^ ─{158}$/.test(line.trimEnd())));
    expect(screen).not.toContain("Modified files");
    await send("\x02", contains("Modified files"));
    await typeCommand("/theme monochrome", () => submissions.length === 1);
    expect(submissions[0][1]).toMatchObject({ kind: "command", command: "/theme", args: "monochrome" });

    layout = "compact";
    redraw();
    await waitUntil(contains("> Ask Orchivox"));
    layout = "review";
    redraw();
    await waitUntil(contains("› Ask Orchivox"));
    layout = "reading";
    redraw();
    await waitUntil(contains("❯ Ask Orchivox"));
    const activeRule = " " + "─".repeat(Math.floor((stdout.columns - 2) * 0.72));
    const linesAround = (text: string) => {
      const lines = screen.split("\n").map((line) => line.trimEnd());
      const index = lines.findIndex((line) => line.includes(text));
      return lines.slice(Math.max(0, index - 1), index + 2);
    };
    expect(linesAround("❯ Ask Orchivox")).toEqual([activeRule, "  ❯ Ask Orchivox", activeRule]);
    await send("Check rendering", contains("❯ Check rendering"));
    await send("\n", contains("1 │ Check rendering"));
    await send("Second line", contains("2 │ Second line"));
    expect(linesAround("1 │ Check rendering")[0]).toBe(activeRule);
    expect(linesAround("2 │ Second line").at(-1)).toBe(activeRule);
    await send("\x1b", contains("❯ Ask Orchivox"));

    layout = "orchivox";
    redraw();
    const splitWidth = Math.floor((stdout.columns - 2) * 0.72);
    const splitRule = " " + "─".repeat(splitWidth);
    await waitUntil(() =>
      screen.includes("▌ Check the project layout.") &&
      screen.split("\n").some((line) => line.trimEnd() === splitRule),
    );
    expect(promptFrame()).toBeUndefined();
    layout = "reading";
    redraw();
    await waitUntil(() =>
      screen.includes("❯ Check the project layout.") &&
      screen.split("\n").some((line) => line.trimEnd() === splitRule),
    );
    expect(screen).toContain("Modified files");
    await send("\x02", () => !screen.includes("Modified files"));
    expect(screen.split("\n").some((line) => /^ ─{158}$/.test(line.trimEnd()))).toBe(true);
    expect(promptFrame()).toBeUndefined();
    layout = "compact";
    redraw();
    await waitUntil(() => screen.trimEnd().split("\n").at(-1)?.includes("ctx ") === true);

    for (const [columns, rows] of [[80, 24], [40, 16]]) {
      stdout.columns = columns;
      stdout.rows = rows;
      stdout.emit("resize");
      await waitUntil(() => screen.includes("Ask Orchivox") && !screen.includes("Modified files"));
      for (const theme of THEME_NAMES) {
        props.currentTheme = theme;
        for (const value of UI_LAYOUTS) {
          layout = value;
          redraw();
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(screen).toContain("Ask Orchivox");
          expectBounds();
        }
      }
    }

    props.entries = Array.from({ length: 16 }, (_, index) => ({
      id: `previous-${index}`, role: "user", text: `Previous prompt ${index}`,
    }));
    props.busy = true;
    props.liveEntry = {
      id: "active", role: "assistant", live: true, text: "Current **answer**",
      toolCalls: [{ name: "shell", command: "git status", status: "running", argumentsSummary: "" }],
    };
    const runningExpected: Record<UiLayout, string> = {
      orchivox: "● Running $ git status · Running",
      reading: "● Bash(git status) · Running",
      review: "• Running git status · Running",
      compact: "$ git status · running",
    };
    for (const value of UI_LAYOUTS) {
      layout = value;
      redraw();
      await waitUntil(contains(runningExpected[value]));
      expect(screen).toContain("Current answer");
      expectBounds();
      await send("\x1b[5~", contains("AUTO-SCROLL PAUSED"));
      await send("\x1b[F", () => !screen.includes("AUTO-SCROLL PAUSED"));
    }
    props.liveEntry = undefined;
    props.busy = false;
    redraw();
    await waitUntil(() => !screen.includes("Current answer"));

    const pasted = `Check @README.md:2-3\n${"A long pasted line with no shortcut sequences. ".repeat(12).trimEnd()}`;
    for (const value of UI_LAYOUTS) {
      layout = value;
      redraw();
      await send(`\x1b[200~${pasted}\x1b[201~`, contains("[Pasted"));
      expectBounds();
      const expectedCount = submissions.length + 1;
      await send("\r", () => submissions.length === expectedCount);
      expect(submissions.at(-1)?.[0]).toBe(pasted);
      expect(submissions.at(-1)?.[2]).toMatchObject([{ filePath: "README.md", startLine: 2, endLine: 3, kind: "text" }]);
      expect(submissions.at(-1)?.[2]?.[0]).not.toHaveProperty("context");
      await waitUntil(contains("Ask Orchivox"));
    }
    await send("\x1b[Z", () => modeChanges.length === 1);
    props.busy = true;
    redraw();
    await waitUntil(contains("Thinking"));
    await send("\x1b", contains("Press Esc again"));
    await send("\x1b", () => aborts === 1);
  } finally {
    app.unmount();
    app.cleanup();
    if (previousStateHome === undefined) delete process.env.ORCHIVOX_STATE_HOME;
    else process.env.ORCHIVOX_STATE_HOME = previousStateHome;
    if (await Bun.file(history).exists()) await unlink(history);
    await rmdir(dataDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(root);
  }
}, 15000);

test("the same transcript renders distinct tool and diff styles at the same width", () => {
  const entries: ChatEntryView[] = [{
    id: "same-user", role: "user", text: "Change the branch name.",
  }, {
    id: "same-assistant", role: "assistant", text: "## Updated\n\nThe branch name is now main.",
    toolCalls: [
      { name: "shell", command: "git status --short", status: "ok", argumentsSummary: "" },
      { name: "hash_edit", filePath: "config.ts", status: "ok", argumentsSummary: "",
        diff: { oldText: "branch: old", newText: "branch: main" } },
    ],
  }];
  const transcript = (layout: UiLayout) => buildTranscriptRows(entries, {
    layout, width: 72, theme: getTheme(DEFAULT_THEME), collapsed: false,
    expandedGroups: new Set(), thinkingExpanded: false,
  }).map((row) => rowContent(row.node).text.trimEnd()).join("\n");
  const [orchivox, claude, codex, pi] = UI_LAYOUTS.map(transcript);
  expect(orchivox).toContain("▌ Change the branch name.");
  expect(orchivox).toContain("● Run $ git status --short");
  expect(orchivox).toContain("● Edit config.ts");
  expect(orchivox).not.toContain("┌─");
  expect(orchivox).not.toContain("· Done");
  expect(claude).toContain("❯ Change the branch name.");
  expect(claude).toContain("● Bash(git status --short)");
  expect(claude).toContain("● Edit(config.ts)");
  expect(claude).toContain("  ⎿  ");
  expect(claude).toContain("● Updated");
  expect(claude).not.toContain("· Done");
  expect(codex).toContain("› Change the branch name.");
  expect(codex).toContain("• Ran git status --short");
  expect(codex).toContain("• Edited config.ts");
  expect(codex).toContain("    1 + branch: main");
  expect(codex).toContain("• ## Updated");
  expect(pi).toContain("> Change the branch name.");
  expect(pi).toContain("$ git status --short");
  expect(pi).toContain("edit config.ts");
  expect(pi.split("\n").length).toBeLessThanOrEqual(orchivox.split("\n").length);
  expect(transcript("orchivox")).toBe(orchivox);
});

test("Claude Code, Codex, and Pi show live status through tool updates and cancellation", async () => {
  const previousTerminal = process.env.TERM;
  const previousNoColor = process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  delete process.env.NO_COLOR;
  const callbacks = new Set<() => void>();
  const clock = new FrameClock();
  let time = 0;
  clock.snapshot = () => time;
  clock.subscribe = (callback) => {
    callbacks.add(callback);
    return () => { callbacks.delete(callback); };
  };
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      const frame = stripVTControlCharacters(chunk.toString());
      if (frame.includes("Ask Orchivox")) screen = frame;
      callback();
    },
  }), { isTTY: true, columns: 80, rows: 24 });
  const turn: ChatEntryView = { id: "turn", role: "assistant", text: "", live: true, toolCalls: [] };
  const props: OrchivoxAppProps = {
    layout: "reading",
    frameClock: clock,
    entries: [{ id: "request", role: "user", text: "Check the entry point." }],
    busy: true,
    liveEntry: turn,
    onAbort() {
      props.entries = [...props.entries, { ...turn, live: false, toolCalls: [
        { ...turn.toolCalls![0], status: "cancelled" },
      ] }];
      props.busy = false;
      props.liveEntry = undefined;
      props.streamingText = undefined;
      redraw();
    },
  };
  const node = () => React.createElement(OrchivoxApp, { ...props });
  const app = render(node(), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });
  const redraw = () => app.rerender(node());
  const rendered = async (text: string) => {
    const deadline = Date.now() + 1000;
    while (!screen.includes(text) && Date.now() < deadline) await Bun.sleep(5);
    expect(screen).toContain(text);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const advance = (milliseconds = 90) => {
    time += milliseconds;
    for (const callback of callbacks) callback();
  };
  const promptRow = () => screen.split("\n").findIndex((row) => row.includes("Ask Orchivox"));

  try {
    await rendered("· Thinking");
    const composerRow = promptRow();
    advance();
    await rendered("✢ Thinking");
    expect(callbacks.size).toBe(1);

    turn.toolCalls = [
      { name: "read_file", id: "read", filePath: "src/index.ts", argumentsSummary: "", status: "running" },
      { name: "grep_search", id: "search", detail: "entry point", argumentsSummary: "", status: "running" },
    ];
    redraw();
    await rendered("✢ Running 2 tools");
    expect(screen).toContain("• Reading file · src/index.ts");
    expect(screen).toContain("• Searching code · entry point");
    expect(callbacks.size).toBe(1);
    advance();
    await rendered("✳ Running 2 tools");

    turn.toolCalls = [
      { ...turn.toolCalls[0], status: "ok" },
      { ...turn.toolCalls[1], progress: { progress: 2, total: 5, message: "Scanning" } },
    ];
    redraw();
    await rendered("● Read(src/index.ts)");
    expect(screen).toContain("● Grep(entry point) · Running · 2/5 · Scanning");

    turn.toolCalls = [turn.toolCalls[0], { ...turn.toolCalls[1], status: "error", output: "Search failed to open the directory." }];
    turn.text = "The entry point is registered.";
    props.streamingText = turn.text;
    redraw();
    await rendered("✳ Answering");
    expect(screen).toContain("Search failed to open the directory.");
    expect(screen).toContain("The entry point is registered.");
    expect(promptRow()).toBe(composerRow);

    turn.toolCalls = [{ name: "shell", command: "git status", argumentsSummary: "", status: "running" }];
    turn.text = "";
    props.streamingText = undefined;
    const command = turn.toolCalls[0];
    turn.toolCalls = [{ ...command, status: "ok", output: "first row\nsecond row\nthird row\nlast row" }];
    redraw();
    await rendered("2 more rows · Ctrl+O");
    expect(screen).not.toContain("last row");
    stdin.write("\x0f");
    await rendered("last row");
    stdin.write("\x0f");
    await rendered("2 more rows · Ctrl+O");

    turn.toolCalls = [command];
    props.animations = false;
    redraw();
    await rendered("● Bash(git status) · Running");
    expect(callbacks.size).toBe(0);
    props.animations = true;
    redraw();
    await rendered("✳ Running shell · git status");
    expect(callbacks.size).toBe(1);

    stdout.columns = 40;
    stdout.rows = 16;
    stdout.emit("resize");
    await rendered("✳ Running shell · git status");
    expect(screen.split("\n").every((row) => displayWidth(row) <= 40)).toBe(true);
    stdin.write("\x1b");
    await rendered("Press Esc again");
    stdin.write("\x1b");
    await rendered("Bash(git status) · Cancelled");
    expect(callbacks.size).toBe(0);

    props.layout = "review";
    props.entries = props.entries.slice(0, 1);
    props.busy = true;
    props.liveEntry = turn;
    turn.startedAt = Date.now() - 2000;
    turn.toolCalls = [];
    redraw();
    await rendered("Working ·");
    expect(screen).toMatch(/Working · \d+s · Esc twice to stop/);
    const codexComposerRow = promptRow();
    expect(callbacks.size).toBe(2);

    const read = {
      name: "read_file", label: "Reading file", argumentsSummary: "", status: "running" as const,
      filePath: String.raw`src\config\providers\local-model-settings.ts`,
      progress: { progress: 2, total: 5 },
    };
    turn.toolCalls = [read];
    redraw();
    await rendered("└ Reading file · 2/5");
    expect(screen).toContain("• Reading src\\config\\providers\\lo");
    expect(promptRow()).toBe(codexComposerRow);
    expect(callbacks.size).toBe(3);
    advance(400);
    await rendered("· Reading src\\config\\providers\\lo");
    expect(screen.split("\n").every((row) => displayWidth(row) <= 40)).toBe(true);

    stdout.columns = 80;
    stdout.rows = 24;
    stdout.emit("resize");
    await rendered(read.filePath);
    const codexWideComposerRow = promptRow();
    turn.toolCalls = [read, { ...command, label: "Running command" }];
    redraw();
    await rendered("└ Running 2 tools");
    await rendered("· Running command · $ git status");
    advance(400);
    await rendered("• Running command · $ git status");
    expect(screen).toContain("• Reading file · 2/5");
    expect(promptRow()).toBe(codexWideComposerRow);
    expect(callbacks.size).toBe(4);
    turn.toolCalls = [{ ...read, status: "ok" }, { ...command, status: "error", output: "The command failed." }];
    turn.text = "The workspace was checked.";
    props.streamingText = turn.text;
    redraw();
    await rendered("Answering ·");
    await rendered("• The workspace was checked.");
    advance(400);
    await rendered("· The workspace was checked.");
    expect(screen).toContain("• Read src\\config\\providers\\local-model-settings.ts");
    expect(screen).toContain("• Ran git status · Error");
    expect(screen).not.toContain("└ Running 2 tools");
    expect(screen).toContain("The command failed.");
    expect(promptRow()).toBe(codexWideComposerRow);
    expect(callbacks.size).toBe(3);

    props.entries = [...props.entries, { ...turn, live: false }];
    props.liveEntry = undefined;
    props.streamingText = undefined;
    props.busy = false;
    redraw();
    await rendered("• The workspace was checked.");
    expect(callbacks.size).toBe(0);

    props.entries = props.entries.slice(0, 1);
    props.liveEntry = turn;
    props.busy = true;
    props.animations = false;
    turn.toolCalls = [{ ...command, label: "Running command" }];
    turn.text = "";
    props.streamingText = undefined;
    redraw();
    await rendered("└ Running command · $ git status");
    expect(screen).toContain("• Running git status · Running");
    expect(callbacks.size).toBe(0);
    stdin.write("\x1b");
    await rendered("Press Esc again");
    stdin.write("\x1b");
    await rendered("Ran git status · Cancelled");
    expect(screen).not.toContain("Working ·");
    expect(screen).not.toContain("└ Running command");
    expect(callbacks.size).toBe(0);

    props.layout = "compact";
    props.entries = props.entries.slice(0, 1);
    props.busy = true;
    props.liveEntry = turn;
    props.animations = true;
    turn.toolCalls = [];
    time = 0;
    redraw();
    await rendered("⠋ Thinking");
    advance(100);
    await rendered("⠙ Thinking");
    const piComposerRow = promptRow();
    const piFooterRow = screen.split("\n").findIndex((row) => row.includes("ctx "));
    expect(piFooterRow).toBeGreaterThan(piComposerRow);

    turn.toolCalls = [
      { ...command, id: "command", progress: { progress: 1, total: 5, message: "Scanning" } },
      read,
    ];
    redraw();
    await rendered("⠙ Running 2 tools");
    await rendered("• Running command · 1/5 · $ git status · Scanning");
    expect(callbacks.size).toBe(1);
    turn.toolCalls = [
      { ...turn.toolCalls[0], progress: { progress: 4, total: 5, message: "Finishing" } },
      { ...read, status: "ok" },
    ];
    redraw();
    await rendered("$ git status · running · 4/5 · Finishing");
    expect(screen).not.toContain("1/5");
    expect(promptRow()).toBe(piComposerRow);

    turn.toolCalls = [
      { ...turn.toolCalls[0], status: "ok", output: "First result\nSecond result\nThird result" },
      turn.toolCalls[1],
    ];
    turn.text = "The checks finished.";
    props.streamingText = turn.text;
    redraw();
    await rendered("⠙ Answering");
    await rendered("2 more rows · Ctrl+O");
    expect(screen).toContain("First result");
    expect(screen).not.toContain("Second result");
    expect(screen).not.toContain("4/5");
    stdin.write("\x0f");
    await rendered("Third result");
    expect(promptRow()).toBe(piComposerRow);
    expect(screen.split("\n").findIndex((row) => row.includes("ctx "))).toBe(piFooterRow);

    turn.toolCalls = [command];
    props.animations = false;
    turn.text = "";
    props.streamingText = undefined;
    redraw();
    await rendered("● Running shell");
    expect(callbacks.size).toBe(0);
    stdout.columns = 40;
    stdout.rows = 16;
    stdout.emit("resize");
    await rendered("● Running shell");
    expect(screen.split("\n").every((row) => displayWidth(row) <= 40)).toBe(true);
    stdin.write("\x1b");
    await rendered("Press Esc again");
    stdin.write("\x1b");
    await rendered("$ git status · cancelled");
    expect(callbacks.size).toBe(0);
  } finally {
    app.unmount();
    app.cleanup();
    clock.dispose();
    if (previousTerminal === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerminal;
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
  }
});

test("dragging Windows chat text copies the selected cells on release", async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      screen = stripVTControlCharacters(chunk.toString());
      callback();
    },
  }), { columns: 40, rows: 10 });
  const copies: string[] = [];
  const app = render(React.createElement(ScrollableChatViewport, {
    entries: [{ id: "message", role: "assistant", text: "Start café 界 end" }],
    width: stdout.columns,
    height: stdout.rows,
    platform: "win32",
    onCopyText(text) {
      copies.push(text);
    },
  }), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });

  try {
    const lines = screen.split("\n");
    const row = lines.findIndex((line) => line.includes("Start café 界 end"));
    expect(row).toBeGreaterThanOrEqual(0);
    const line = lines[row];
    const first = displayWidth(line.slice(0, line.indexOf("café"))) + 1;
    const last = displayWidth(line.slice(0, line.indexOf("界") + 1));
    const sendMouse = (code: number, column: number, suffix = "M") =>
      stdin.write(`\x1b[<${code};${column};${row + 1}${suffix}`);

    sendMouse(0, first);
    sendMouse(0, first, "m");
    sendMouse(0, first);
    sendMouse(32, last);
    await Bun.sleep(0);
    expect(copies).toEqual([]);

    sendMouse(0, last, "m");
    await Bun.sleep(0);
    expect(copies).toEqual(["café 界"]);
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
  }
});

test("Windows copies multiline Unicode through PowerShell stdin before trying the terminal", async () => {
  const text = "café 界\nWrite-Output 'literal text'";
  const commands: Array<{ argv: string[]; input: string }> = [];
  const terminalWrites: string[] = [];
  const result = await copyTextToClipboard(text, {
    platform: "win32",
    isTTY: true,
    env: { TERM: "xterm" },
    run: async (argv, input) => {
      commands.push({ argv, input });
      return true;
    },
    write: (sequence) => terminalWrites.push(sequence),
  });

  expect(result).toBe("system");
  expect(commands).toEqual([{ argv: expect.arrayContaining(["powershell.exe", "-EncodedCommand"]), input: text }]);
  const script = Buffer.from(commands[0].argv.at(-1)!, "base64").toString("utf16le");
  expect(script).toContain("OpenStandardInput");
  expect(script).toContain("Set-Clipboard");
  expect(script).not.toContain(text);
  expect(terminalWrites).toEqual([]);
});

test("Windows writes the terminal clipboard sequence when system copy fails", async () => {
  const text = "café 界";
  const terminalWrites: string[] = [];
  const result = await copyTextToClipboard(text, {
    platform: "win32",
    isTTY: true,
    env: { TERM: "xterm" },
    run: async () => false,
    write: (sequence) => terminalWrites.push(sequence),
  });

  expect(result).toBe("terminal");
  expect(terminalWrites).toEqual([`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`]);
});

test("Shift+arrows step reasoning by mode and assemble MAX in the input frame", async () => {
  const previousTerminal = process.env.TERM;
  const previousNoColor = process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  delete process.env.NO_COLOR;
  const model = (name: string) => ({ provider: "test", model: name });
  const router = new ProviderRouter(AppConfigSchema.parse({
    providers: {
      test: {
        kind: "openai",
        base_url: "http://127.0.0.1:1",
        models: ["build-model", "plan-model", "plain-model"],
        model_capabilities: {
          "build-model": { reasoning: true, reasoning_efforts: ["low", "high", "max"] },
          "plan-model": { reasoning: true, reasoning_efforts: ["medium", "xhigh"] },
        },
      },
    },
    roles: { main_model: model("build-model") },
    modes: {
      plan: { model: model("plan-model"), reasoning: "medium" },
      ultrawork: { model: model("plain-model") },
    },
  }));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let screen = "";
  let rawScreen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      const raw = chunk.toString();
      const frame = stripVTControlCharacters(raw);
      if (frame.includes("[BUILD]") || frame.includes("[PLAN]") || frame.includes("[ULTRAWORK]")) {
        screen = frame;
        rawScreen = raw;
      }
      callback();
    },
  }), { isTTY: true, columns: 40, rows: 16 });
  const clock = new FrameClock();
  const callbacks = new Set<() => void>();
  let now = performance.now();
  clock.snapshot = () => now;
  clock.subscribe = (callback) => {
    callbacks.add(callback);
    return () => { callbacks.delete(callback); };
  };
  const selections: Array<[string, string, string | undefined]> = [];
  const props: OrchivoxAppProps = {
    router,
    entries: [],
    frameClock: clock,
    mode: "build",
    reasoningEffort: "default",
    onModeChange(next) {
      props.mode = next;
      props.reasoningEffort = router.getModeReasoning(next) ?? "default";
      redraw();
    },
    onReasoningEffortChange(effort, source) {
      const current = props.mode!;
      selections.push([current, effort, source]);
      router.setModeReasoning(current, effort);
      props.reasoningEffort = effort;
      redraw();
    },
    onStatusMessage(message) {
      props.statusMessage = message;
      redraw();
    },
  };
  const node = () => React.createElement(OrchivoxApp, { ...props });
  const app = render(node(), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });
  const redraw = () => app.rerender(node());
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 1500;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
    if (!predicate()) throw new Error(`Reasoning state did not update. Selections: ${JSON.stringify(selections)}\n${screen}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const show = async (label: string) => {
    await waitFor(() => screen.includes(label));
    expect(screen.split("\n").every((line) => displayWidth(line) <= stdout.columns)).toBe(true);
  };
  const up = "\x1b[1;2A";
  const down = "\x1b[1;2B";
  const advanceSweep = (elapsed: number) => {
    now = performance.now() + elapsed;
    for (const callback of callbacks) callback();
  };
  const draftRow = () => screen.split("\n").findIndex((line) => line.includes("keep this draft"));
  const inputRule = (offset: -1 | 1) => screen.split("\n")[draftRow() + offset] ?? "";
  const letterColors = (offset: -1 | 1) => {
    const line = rawScreen.split("\n")[draftRow() + offset] ?? "";
    const colors: Array<string | undefined> = [];
    let foreground: string | undefined;
    for (const [, control, letter] of line.matchAll(/\x1b\[([\d;]*)m|([MAX])/g)) {
      if (control?.startsWith("38;2;")) foreground = control.slice(5);
      if (control === "39" || control === "0") foreground = undefined;
      if (letter) colors.push(foreground);
    }
    return colors;
  };
  const trueColor = process.env.FORCE_COLOR === "3";

  try {
    await show("[BUILD] [default]");
    stdin.write("keep this draft");
    await show("keep this draft");
    const originalDraftRow = draftRow();
    stdin.write("\x1b[A");
    expect(selections).toEqual([]);

    stdin.write(up);
    stdin.write(up);
    stdin.write(up);
    await show("[BUILD] [max]");
    await waitFor(() => callbacks.size === 1);
    await waitFor(() => /^ *[─━]*━[─━]*$/.test(inputRule(-1)));
    expect(inputRule(1)).toMatch(/^ *[─━]*━[─━]*$/);
    advanceSweep(300);
    await waitFor(() => /M[─━]+A[─━]+X/.test(inputRule(-1)));
    const approaching = inputRule(-1);
    const leading = approaching.search(/\S/);
    const center = leading + Math.floor((approaching.length - leading - 1) / 2);
    expect(approaching.indexOf("A")).toBe(center);
    if (trueColor) {
      const colors = letterColors(-1);
      expect(colors).toHaveLength(3);
      expect(colors[1]).toBeDefined();
      expect(colors[1]).not.toBe("255;85;102");
    }
    expect(inputRule(-1)).toContain("━");
    expect(draftRow()).toBe(originalDraftRow);
    stdin.write("!");
    await show("keep this draft!");
    expect(inputRule(-1)).toContain("━");
    advanceSweep(900);
    await waitFor(() => inputRule(-1).includes("MAX"));
    const joined = inputRule(-1);
    expect(joined).toContain("┫MAX┣");
    expect(joined).toMatch(/[█▓▒]/);
    expect(joined.indexOf("M")).toBeGreaterThan(approaching.indexOf("M"));
    expect(joined.indexOf("A")).toBe(center);
    expect(joined.indexOf("X")).toBeLessThan(approaching.indexOf("X"));
    if (trueColor) expect(letterColors(-1)).toEqual(["255;85;102", "255;85;102", "255;85;102"]);
    advanceSweep(1430);
    await waitFor(() => inputRule(-1) !== joined);
    expect(inputRule(-1)).toContain("MAX");
    if (trueColor) {
      expect(letterColors(-1)).toHaveLength(3);
      expect(letterColors(-1)).not.toContain("255;85;102");
    }
    expect(selections).toEqual([["build", "low", "shortcut"], ["build", "high", "shortcut"], ["build", "max", "shortcut"]]);
    expect(screen).toContain("keep this draft");
    stdin.write(up);
    await Bun.sleep(0);
    expect(selections).toHaveLength(3);
    advanceSweep(1650);
    await waitFor(() => callbacks.size === 0);
    await waitFor(() => /^ *─+$/.test(inputRule(-1)));
    expect(draftRow()).toBe(originalDraftRow);

    stdin.write("\x1b[Z");
    await show("[ULTRAWORK]");
    stdin.write(up);
    await show("No reasoning levels for this model.");
    expect(selections).toHaveLength(3);
    stdin.write("\x1b[Z");
    await show("[PLAN] [medium]");
    props.animations = false;
    redraw();
    stdin.write("\x1b[65;2u");
    await show("[PLAN] [xhigh]");
    expect(callbacks.size).toBe(0);
    expect(screen).not.toContain("━");
    stdin.write(down);
    await show("[PLAN] [medium]");
    props.animations = true;
    redraw();
    stdin.write("\x1b[Z");
    await show("[BUILD] [max]");
    expect(callbacks.size).toBe(0);
    expect(router.getModeReasoning("build")).toBe("max");
    expect(router.getModeReasoning("plan")).toBe("medium");

    stdout.columns = 80;
    stdout.rows = 24;
    stdout.emit("resize");
    for (const layout of ["reading", "review", "compact"] as const) {
      props.layout = layout;
      if (layout === "compact") props.currentTheme = "paper";
      redraw();
      stdin.write(down);
      await show("[BUILD] [high]");
      now = performance.now();
      const row = draftRow();
      stdin.write(up);
      await show("[BUILD] [max]");
      const sweepRow = layout === "compact" ? 1 : -1;
      await waitFor(() => inputRule(sweepRow).includes("━"));
      expect(draftRow()).toBe(row);
      advanceSweep(900);
      await waitFor(() => inputRule(sweepRow).includes("MAX"));
      if (trueColor && layout === "compact") expect(letterColors(sweepRow)).toEqual(["176;16;42", "176;16;42", "176;16;42"]);
      advanceSweep(1650);
      await waitFor(() => callbacks.size === 0 && !inputRule(sweepRow).includes("━"));
    }
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
    clock.dispose();
    if (previousTerminal === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerminal;
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
  }
});

test("consecutive same-type tool calls group into a TreeView without tool boxes", () => {
  const entries: ChatEntryView[] = [
    { id: "tree-user", role: "user", text: "Inspect, update, and verify the module." },
    {
      id: "tree-assistant",
      role: "assistant",
      text: "Updated the module.",
      toolCalls: [
        { name: "read_file", id: "r1", filePath: "src/index.ts", status: "ok", durationMs: 20, argumentsSummary: "" },
        { name: "read_file", id: "r2", filePath: "src/tui/app.tsx", status: "ok", durationMs: 12, argumentsSummary: "" },
        { name: "read_file", id: "r3", filePath: "src/tui/layout.ts", status: "ok", durationMs: 10, argumentsSummary: "" },
        {
          name: "hash_edit",
          id: "e1",
          filePath: "src/tui/layout.ts",
          status: "ok",
          durationMs: 40,
          argumentsSummary: "",
          diff: { oldText: "a", newText: "b", additions: 12, deletions: 3 },
        },
        {
          name: "hash_edit",
          id: "e2",
          filePath: "src/tui/tool-groups.ts",
          status: "ok",
          durationMs: 30,
          argumentsSummary: "",
          diff: { oldText: "x", newText: "y", additions: 6, deletions: 2 },
        },
        {
          name: "hash_edit",
          id: "e3",
          filePath: "src/tui/theme.ts",
          status: "ok",
          durationMs: 30,
          argumentsSummary: "",
          diff: { oldText: "m", newText: "n", additions: 2, deletions: 1 },
        },
        { name: "shell", id: "s1", command: "bun run typecheck", status: "ok", durationMs: 120, argumentsSummary: "" },
        { name: "shell", id: "s2", command: "bun run check:secrets", status: "ok", durationMs: 80, argumentsSummary: "" },
        { name: "shell", id: "s3", command: "git diff --check", status: "ok", durationMs: 50, argumentsSummary: "" },
      ],
    },
  ];

  const lines = buildTranscriptRows(entries, {
    layout: "orchivox",
    width: 76,
    theme: getTheme(DEFAULT_THEME),
    collapsed: false,
    expandedGroups: new Set(),
    thinkingExpanded: false,
  }).map((row) => rowContent(row.node).text.trimEnd());
  const output = lines.join("\n");

  expect(output).toContain("● Read 3 files · 0.04s");
  expect(output).toContain("  ├─ src/index.ts");
  expect(output).toContain("  ├─ src/tui/app.tsx");
  expect(output).toContain("  └─ src/tui/layout.ts");

  expect(output).toContain("● Edit 3 files +20 -6 · 0.10s");
  expect(output).toContain("  ├─ src/tui/layout.ts (+12 -3)");
  expect(output).toContain("  ├─ src/tui/tool-groups.ts (+6 -2)");
  expect(output).toContain("  └─ src/tui/theme.ts (+2 -1)");

  expect(output).toContain("● Run 3 commands · 0.25s");
  expect(output).toContain("  ├─ $ bun run typecheck");
  expect(output).toContain("  ├─ $ bun run check:secrets");
  expect(output).toContain("  └─ $ git diff --check");

  expect(output).not.toContain("┌─");
  expect(output).not.toContain("└─┘");
  expect(output).not.toContain("· Done");
  expect(lines.every((line) => displayWidth(line) <= 76)).toBe(true);
});

test("TreeView shows failed child errors inline, expands output on Ctrl+O, and fits 40 columns", () => {
  const entries: ChatEntryView[] = [
    { id: "err-user", role: "user", text: "Run checks." },
    {
      id: "err-assistant",
      role: "assistant",
      text: "One check failed.",
      toolCalls: [
        { name: "read_file", id: "ok1", filePath: "src/index.ts", status: "ok", output: "1:aaa| line one", argumentsSummary: "" },
        { name: "read_file", id: "bad", filePath: "src/missing.ts", status: "error", output: "ENOENT: file not found", argumentsSummary: "" },
        { name: "read_file", id: "ok2", filePath: "src/tui/app.tsx", status: "ok", output: "1:bbb| line two", argumentsSummary: "" },
        {
          name: "hash_edit",
          id: "edit1",
          filePath: "src/tui/theme.ts",
          status: "ok",
          argumentsSummary: "",
          diff: { oldText: "old line", newText: "new line", additions: 1, deletions: 1 },
        },
        {
          name: "hash_edit",
          id: "edit2",
          filePath: "src/tui/layout.ts",
          status: "ok",
          argumentsSummary: "",
          diff: { oldText: "before", newText: "after", additions: 1, deletions: 1 },
        },
      ],
    },
  ];

  const compactRows = buildTranscriptRows(entries, {
    layout: "orchivox",
    width: 40,
    theme: getTheme(DEFAULT_THEME),
    collapsed: false,
    expandedGroups: new Set(),
    thinkingExpanded: false,
    diffExpanded: false,
  }).map((row) => rowContent(row.node).text.trimEnd());
  const compactText = compactRows.join("\n");
  expect(compactText).toContain("● Read 3 files · 1 error");
  expect(compactText).toContain("src/missing.ts · Error");
  expect(compactText).toContain("│  ENOENT: file not found");
  expect(compactRows.every((line) => displayWidth(line) <= 40)).toBe(true);

  const expandedRows = buildTranscriptRows(entries, {
    layout: "orchivox",
    width: 40,
    theme: getTheme(DEFAULT_THEME),
    collapsed: false,
    expandedGroups: new Set(),
    thinkingExpanded: false,
    diffExpanded: true,
  }).map((row) => rowContent(row.node).text.trimEnd());
  const expandedText = expandedRows.join("\n");
  expect(expandedText).toContain("old line");
  expect(expandedText).toContain("new line");
  expect(expandedText).toContain("before");
  expect(expandedText).toContain("after");
  expect(expandedRows.every((line) => displayWidth(line) <= 40)).toBe(true);
});

test("authentic Claude, Codex, and Pi color palettes register and meet WCAG 4.5:1 contrast", () => {
  for (const name of ["claude", "codex", "pi"] as const) {
    expect(THEME_NAMES).toContain(name);
    const theme = getTheme(name);
    expect(theme.name).toBe(name);
    const foregrounds = [
      theme.text,
      theme.muted,
      theme.accent,
      theme.status.success,
      theme.status.warning,
      theme.status.error,
      theme.status.info,
      theme.diff.added,
      theme.diff.removed,
      theme.modes.plan.primary,
      theme.modes.build.primary,
      theme.modes.ultrawork.primary,
    ];
    for (const fg of foregrounds) {
      expect(contrastRatio(fg, theme.background)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("shimmerCenter sweeps left to right, pauses 1s, reverses right to left, and pauses 1s", () => {
  expect(SHIMMER_PAUSE_MS).toBe(1000);
  expect(SHIMMER_HALF_CYCLE_MS).toBe(SHIMMER_SWEEP_MS + 1000);
  expect(SHIMMER_CYCLE_MS).toBe(SHIMMER_HALF_CYCLE_MS * 2);

  const width = 20;
  const start = shimmerCenter(0, width)!;
  const midForward = shimmerCenter(SHIMMER_SWEEP_MS / 2, width)!;
  const endForward = shimmerCenter(SHIMMER_SWEEP_MS - 1, width)!;
  expect(start).toBeLessThan(midForward);
  expect(midForward).toBeLessThan(endForward);

  // First 1s rest pause
  expect(shimmerCenter(SHIMMER_SWEEP_MS, width)).toBeUndefined();
  expect(shimmerCenter(SHIMMER_SWEEP_MS + 500, width)).toBeUndefined();
  expect(shimmerCenter(SHIMMER_HALF_CYCLE_MS - 1, width)).toBeUndefined();

  // Reverse right to left
  const startBack = shimmerCenter(SHIMMER_HALF_CYCLE_MS, width)!;
  const midBack = shimmerCenter(SHIMMER_HALF_CYCLE_MS + SHIMMER_SWEEP_MS / 2, width)!;
  const endBack = shimmerCenter(SHIMMER_HALF_CYCLE_MS + SHIMMER_SWEEP_MS - 1, width)!;
  expect(startBack).toBeGreaterThan(midBack);
  expect(midBack).toBeGreaterThan(endBack);

  // Second 1s rest pause before repeating
  expect(shimmerCenter(SHIMMER_HALF_CYCLE_MS + SHIMMER_SWEEP_MS, width)).toBeUndefined();
  expect(shimmerCenter(SHIMMER_CYCLE_MS - 1, width)).toBeUndefined();
  expect(shimmerCenter(SHIMMER_CYCLE_MS, width)).toBeCloseTo(start, 4);
});

test("extractThinkingHeadline and buildActivityPhrases support reasoning and non-reasoning models", () => {
  expect(extractThinkingHeadline("**Inspecting auth flow**\nLet me verify tokens.")).toBe("Inspecting auth flow");
  expect(
    extractThinkingHeadline("**First phase**\nWait\n**Verifying edge cases in router**"),
  ).toBe("Verifying edge cases in router");
  expect(
    extractThinkingHeadline("### Comparing theme contrasts\n```ts\nconst x = 1;\n```"),
  ).toBe("Comparing theme contrasts");
  expect(
    extractThinkingHeadline("Checking theme files first.\n```ts\nconst x = 1;\n```\nVerified theme contrast ratio."),
  ).toBe("Verified theme contrast ratio.");
  expect(extractThinkingHeadline("```ts\nconst x = 1;\n```\n---\n{}")).toBeUndefined();

  const reasoningPhrases = buildActivityPhrases({
    answering: false,
    thinkingText: "**Mapping subagent mailbox**\nChecking session scope.",
    completedTools: 0,
  });
  expect(reasoningPhrases).toEqual(["Thinking · Mapping subagent mailbox"]);

  const nonReasoningRead = buildActivityPhrases({
    answering: false,
    lastToolName: "read_file",
    lastToolTarget: "src/tui/motion.tsx",
    completedTools: 1,
  });
  expect(nonReasoningRead[0]).toBe("Thinking");
  expect(nonReasoningRead).toContain("Reviewing motion.tsx");

  const idleNonReasoning = buildActivityPhrases({
    answering: false,
    completedTools: 0,
  });
  expect(idleNonReasoning).toEqual(["Thinking", "Analyzing request", "Mapping approach", "Working through details"]);

  expect(buildActivityPhrases({ answering: true, completedTools: 2 })[0]).toBe("Answering");
});

test("reasoning effort colors cover default/low/high/xhigh/max, meet WCAG 4.5:1 across themes, and render in top bar", async () => {
  for (const name of THEME_NAMES) {
    const theme = getTheme(name);
    for (const effort of ["default", "low", "medium", "high", "xhigh", "max"] as const) {
      const hex = reasoningEffortColor(effort, theme);
      expect(hex).toBe(REASONING_COLORS[theme.appearance][effort]);
      expect(contrastRatio(hex, theme.background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(reasoningEffortColor("off", theme)).toBe(theme.muted);
  }

  const router = new ProviderRouter(AppConfigSchema.parse({
    providers: {
      test: {
        kind: "openai",
        base_url: "http://127.0.0.1:1",
        models: ["m1"],
        model_capabilities: { m1: { reasoning: true, reasoning_efforts: ["low", "high", "xhigh", "max"] } },
      },
    },
    roles: { main_model: { provider: "test", model: "m1" } },
  }));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let screen = "";
  let rawScreen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      const frame = chunk.toString();
      rawScreen = frame;
      screen = stripVTControlCharacters(frame);
      callback();
    },
  }), { isTTY: true, columns: 80, rows: 24 });

  const props: OrchivoxAppProps = {
    layout: "orchivox",
    router,
    entries: [],
    mode: "build",
    reasoningEffort: "default",
    onModeChange() {},
  };
  const app = render(React.createElement(OrchivoxApp, { ...props }), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });

  const hexToRgbTuple = (hex: string) =>
    `${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}`;

  try {
    const levels = ["default", "low", "high", "xhigh", "max"] as const;
    for (const level of levels) {
      app.rerender(React.createElement(OrchivoxApp, { ...props, reasoningEffort: level }));
      const deadline = Date.now() + 1000;
      while (!screen.includes(`[${level}]`) && Date.now() < deadline) await Bun.sleep(5);
      expect(screen).toContain(`[${level}]`);
      if (process.env.FORCE_COLOR === "3") {
        const expectedRgb = hexToRgbTuple(REASONING_COLORS.dark[level]);
        expect(rawScreen).toContain(`\x1b[38;2;${expectedRgb}m`);
      }
    }
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
  }
});
