import React from "react";
import { Box, Text, useInput, useStdin } from "ink";
import type { McpServerConfig } from "../config/loader";
import { MCP_SCOPE_LABELS, type McpConfigScope } from "../mcp/config";
import { splitCliArgs } from "../mcp/commands";
import { isMcpServerName } from "../mcp/names";
import { PromptComposer } from "./composer";
import { subscribeRawInput } from "./key-normalize";
import { isMouseSequence, parseMouseWheel } from "./mouse";
import { fitDisplayText, wrapPreservingWhitespace } from "./text-wrap";
import { useActiveTheme, type Theme } from "./theme";
import { McpBrowser, type McpBrowserProps } from "./mcp-browser";
import type { McpCapabilities } from "../mcp/catalog";
import { McpAuthPanel, type McpAuthProps } from "./mcp-auth";
import type { McpAuthStatus } from "../mcp/auth";

export type McpConnectionFields = Pick<McpServerConfig, "transport" | "command" | "args" | "url">;

export interface McpMenuToolDetail {
  publishedName: string;
  name: string;
  description?: string;
  readOnly: boolean;
  destructive?: boolean;
  requiredParams?: string[];
}

export interface McpMenuServer extends McpConnectionFields {
  name: string;
  scope: McpConfigScope;
  sourceLabel?: string;
  sourcePath?: string;
  missingEnv?: string[];
  logs?: string[];
  enabled: boolean;
  status: "connected" | "failed" | "disabled" | "disconnected" | "connecting" | "reconnecting";
  tools: string[];
  toolDetails?: McpMenuToolDetail[];
  error?: string;
  capabilities?: McpCapabilities;
  auth?: McpAuthStatus;
  cachedTools?: string[];
  stale?: boolean;
  catalogRevision?: string;
}

export interface McpMenuAction {
  kind: "add" | "configure" | "enable" | "disable" | "reload" | "remove";
  name?: string;
  config?: McpConnectionFields;
  scope?: McpConfigScope;
}

export interface McpMenuProps {
  servers: McpMenuServer[];
  diagnostics?: string[];
  changing?: boolean;
  width: number;
  height: number;
  theme?: Theme;
  onAction: (action: McpMenuAction) => Promise<string | void>;
  onClose: () => void;
  onBrowse?: McpBrowserProps["onQuery"];
  onSelectSkill?: McpBrowserProps["onSelectSkill"];
  onAuthenticate?: (server: string, ...args: Parameters<McpAuthProps["onAction"]>) => Promise<string>;
  authServer?: string;
  addScopes: readonly McpConfigScope[];
  initialAddScope?: McpConfigScope;
}

type Page = "list" | "name" | "transport" | "address" | "args" | "review" | "remove" | "tools" | "logs" | "browser" | "auth";
const TRANSPORTS = ["http", "stdio", "sse"] as const;

export function McpMenu(props: McpMenuProps): React.ReactElement {
  const theme = useActiveTheme(props.theme);
  const [selected, setSelected] = React.useState(0);
  const [page, setPage] = React.useState<Page>(props.initialAddScope ? "name" : "list");
  const [name, setName] = React.useState("");
  const [editing, setEditing] = React.useState(false);
  const [scope, setScope] = React.useState<McpConfigScope>(props.initialAddScope ?? props.addScopes[0]);
  const [fields, setFields] = React.useState<McpConnectionFields>({ transport: "http", args: [] });
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [detailOffset, setDetailOffset] = React.useState(0);
  const [browserKind, setBrowserKind] = React.useState<McpBrowserProps["kind"]>("resources");

  React.useEffect(() => {
    if (!props.authServer || !props.onAuthenticate) return;
    const index = props.servers.findIndex((server) => server.name === props.authServer);
    if (index >= 0) { setSelected(index); setPage("auth"); }
  }, [props.authServer]);

  const currentIndex = Math.max(0, Math.min(selected, props.servers.length - 1));
  const server = props.servers[currentIndex];
  const busy = pending || props.changing;
  const width = Math.max(1, props.width);
  const height = Math.max(6, props.height);
  const listHeight = Math.max(1, height - 6);
  const start = Math.max(0, Math.min(currentIndex - Math.floor(listHeight / 2), props.servers.length - listHeight));
  const line = (text: string) => fitDisplayText(text.replace(/[\r\n]/g, " "), width);

  const toolLines = React.useMemo(() => {
    if (!server) return [];
    if (server.toolDetails && server.toolDetails.length > 0) {
      return server.toolDetails.flatMap((detail) => {
        const tag = detail.destructive ? " [destructive]" : detail.readOnly ? " [read-only]" : "";
        const params = detail.requiredParams?.length ? ` (${detail.requiredParams.join(", ")})` : "";
        const summary = detail.description ? ` — ${detail.description}` : "";
        return wrapPreservingWhitespace(`${detail.publishedName}${tag}${params}${summary}`, width);
      });
    }
    const fallback = server.tools.length ? server.tools : server.cachedTools ?? [];
    return fallback.flatMap((tool) => wrapPreservingWhitespace(tool, width));
  }, [server, width]);

  const logLines = React.useMemo(() => {
    if (!server && !(props.diagnostics && props.diagnostics.length > 0)) return [];
    const sections: string[] = [];
    if (server) {
      sections.push(`Source: ${server.sourceLabel ?? MCP_SCOPE_LABELS[server.scope]}${server.sourcePath ? ` (${server.sourcePath})` : ""}`);
      sections.push(`Status: ${server.status}`);
      if (server.missingEnv?.length) {
        sections.push(`Missing env vars: ${server.missingEnv.join(", ")}`);
      }
      if (server.error) {
        sections.push(`Error: ${server.error}`);
      }
      sections.push("");
      if (server.logs?.length) {
        sections.push(...server.logs);
      } else {
        sections.push("(no stderr or protocol log output captured)");
      }
    }
    if (props.diagnostics?.length) {
      sections.push("", "Config diagnostics:", ...props.diagnostics.map((item) => `- ${item}`));
    }
    return wrapPreservingWhitespace(sections.join("\n"), width);
  }, [server, props.diagnostics, width]);

  const detailLineCount = page === "tools" ? toolLines.length : page === "logs" ? logLines.length : 0;

  const move = React.useCallback((delta: number) => {
    if (page === "tools" || page === "logs") {
      setDetailOffset((value) => Math.max(0, Math.min(Math.max(0, detailLineCount - listHeight), value + delta)));
    } else if (page === "list") {
      setSelected((value) => Math.max(0, Math.min(props.servers.length - 1, Math.min(value, props.servers.length - 1) + delta)));
    }
  }, [page, listHeight, props.servers.length, detailLineCount]);

  const { stdin, internal_eventEmitter } = useStdin();
  React.useEffect(() => {
    return subscribeRawInput(
      internal_eventEmitter as Parameters<typeof subscribeRawInput>[0],
      stdin as Parameters<typeof subscribeRawInput>[1],
      (data) => { const delta = parseMouseWheel(data); if (delta) move(-delta * 3); },
    );
  }, [internal_eventEmitter, stdin, move]);

  const apply = async (action: McpMenuAction) => {
    if (busy) return;
    setPending(true); setError(""); setNotice("");
    try { setNotice(await props.onAction(action) ?? ""); setPage("list"); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setPending(false); }
  };

  const begin = (configure: boolean) => {
    if (busy || configure && !server) return;
    setEditing(configure); setName(configure ? server!.name : "");
    setScope(configure ? (server!.scope === "external" ? props.addScopes[0] : server!.scope) : props.addScopes[0]);
    setFields(configure ? { transport: server!.transport, command: server!.command, args: [...server!.args], url: server!.url } : { transport: "http", args: [] });
    setError(""); setPage(configure ? "transport" : "name");
  };

  useInput((input, key) => {
    if (page === "browser" || page === "auth") return;
    if (isMouseSequence(input)) return;
    if (key.escape) { if (page === "list") props.onClose(); else if (!busy) { setPage("list"); setError(""); } return; }
    if (page === "list" && input === "i" && server?.auth && props.onAuthenticate) { setError(""); setPage("auth"); return; }
    if ((page === "list" || page === "tools" || page === "logs") && (key.upArrow || key.downArrow)) { move(key.upArrow ? -1 : 1); return; }
    if (busy) return;
    if (page === "transport") {
      const index = TRANSPORTS.indexOf(fields.transport);
      if (key.upArrow || key.downArrow) setFields({ ...fields, transport: TRANSPORTS[(index + (key.upArrow ? 2 : 1)) % 3] });
      else if (key.return) setPage("address");
      return;
    }
    if (page === "review") {
      if (key.tab && !editing && props.addScopes.length > 1) {
        setScope(props.addScopes[(props.addScopes.indexOf(scope) + 1) % props.addScopes.length]);
        setError("");
      }
      if (key.return) void apply({ kind: editing ? "configure" : "add", name, config: fields, scope });
      return;
    }
    if (page === "remove" && key.return && server) { void apply({ kind: "remove", name: server.name }); return; }
    if (page !== "list" && page !== "tools" && page !== "logs") return;
    if (key.upArrow) move(-1);
    else if (key.downArrow) move(1);
    else if (key.pageUp) move(-listHeight);
    else if (key.pageDown) move(listHeight);
    else if (page === "logs") {
      if (input === "r" && server) void apply({ kind: "reload", name: server.name });
    } else if (page === "list") {
      if (input === "a") begin(false);
      else if (input === "c") begin(true);
      else if (input === "r") void apply({ kind: "reload", name: server?.name });
      else if (input === "R") void apply({ kind: "reload" });
      else if (input === "e" && server) void apply({ kind: server.enabled ? "disable" : "enable", name: server.name });
      else if (input === "x" && server) {
        if (server.scope === "external") {
          setError(`Defined in ${server.sourceLabel ?? "external config"}. Press e to disable it in Orchivox.`);
          return;
        }
        setError(""); setPage("remove");
      }
      else if (input === "l" && (server || props.diagnostics?.length)) { setDetailOffset(0); setError(""); setPage("logs"); }
      else if (["u", "t", "p"].includes(input) && server && props.onBrowse) {
        const kind = input === "u" ? "resources" : input === "t" ? "templates" : "prompts";
        if (!server.capabilities?.[kind === "templates" ? "resources" : kind]) { setError(`Server does not provide ${kind}.`); return; }
        setError(""); setBrowserKind(kind); setPage("browser");
      }
      else if (key.return && server) { setDetailOffset(0); setPage("tools"); }
    }
  });

  const form = page === "name" || page === "address" || page === "args";
  const title = page === "name" ? "Server name" : page === "address" ? fields.transport === "stdio" ? "Executable" : "Server URL" : "Arguments (CLI flags or JSON array)";
  const initial = page === "address" ? fields.transport === "stdio" ? fields.command ?? "" : fields.url ?? "" : page === "args" ? JSON.stringify(fields.args) : name;
  const chooseScope = page === "review" && !editing && props.addScopes.length > 1;

  if (page === "browser" && server && props.onBrowse) return <McpBrowser server={server.name} kind={browserKind} width={width} height={height} theme={theme}
    revision={server.catalogRevision} stale={server.stale} onQuery={props.onBrowse} onSelectSkill={props.onSelectSkill} onClose={() => setPage("list")} />;
  if (page === "auth" && server?.auth && props.onAuthenticate) return <McpAuthPanel server={server.name} status={server.auth} width={width} height={height} theme={theme}
    onAction={(...args) => props.onAuthenticate!(server.name, ...args)} onClose={() => setPage("list")} />;

  const headerTitle =
    page === "list"
      ? props.onAuthenticate ? "Servers · i auth · l logs" : "Servers"
      : page === "tools"
        ? `${server?.name ?? "Server"} tools`
        : page === "logs"
          ? `${server?.name ?? "Config"} logs & diagnostics`
          : editing
            ? `Configure ${name}`
            : `Add server · ${MCP_SCOPE_LABELS[scope]}`;

  return <Box flexDirection="column" width={width} height={height} overflow="hidden">
    <Text bold color={theme.accent} wrap="truncate">{line(`MCP · ${headerTitle}`)}</Text>
    <Text color={theme.muted} wrap="truncate">{line(busy ? "Updating connections…" : page === "list" ? notice : "")}</Text>
    <Box flexDirection="column" flexGrow={1} overflow="hidden">
      {page === "list" ? <>
        {!props.servers.length ? <Text color={theme.text}>No servers configured. Press a to add.</Text> : null}
        {props.servers.slice(start, start + listHeight).map((entry, index) => <Text key={entry.name} color={start + index === currentIndex ? theme.selection : theme.text} bold={start + index === currentIndex} wrap="truncate">
          {line(`${start + index === currentIndex ? "❯" : " "} ${entry.name} · ${entry.sourceLabel ?? MCP_SCOPE_LABELS[entry.scope]} · ${entry.status} · ${entry.tools.length} tools`)}
        </Text>)}
        {server ? <Text color={theme.muted} wrap="truncate">{line(props.onBrowse && server.capabilities ? [server.capabilities.resources ? "u resources · t templates" : "", server.capabilities.prompts ? "p prompts" : ""].filter(Boolean).join(" · ") || "No resources or prompts." : `${server.transport} · ${server.enabled ? "enabled" : "disabled"}`)}</Text> : null}
        {server?.missingEnv?.length ? <Text color={theme.status.warning} wrap="truncate">{line(`Missing env: ${server.missingEnv.join(", ")}`)}</Text> : null}
        {server?.error ? <Text color={theme.status.error} wrap="truncate">{line(server.error)}</Text> : null}
        {props.diagnostics?.length ? <Text color={theme.status.warning} wrap="truncate">{line(`${props.diagnostics.length} config notice(s) · press l to inspect`)}</Text> : null}
      </> : page === "tools" ? <>
        {server?.stale && toolLines.length ? <Text color={theme.muted} wrap="truncate">{line("Cached metadata · stale · not callable")}</Text> : null}
        {!toolLines.length ? <Text color={theme.muted}>No connected tools.</Text> : null}
        {toolLines.slice(detailOffset, detailOffset + listHeight).map((entry, index) => <Text key={index} color={theme.text} wrap="truncate">{line(entry)}</Text>)}
      </> : page === "logs" ? <>
        {logLines.slice(detailOffset, detailOffset + listHeight).map((entry, index) => <Text key={index} color={theme.text} wrap="truncate">{entry || " "}</Text>)}
      </> : page === "transport" ? TRANSPORTS.map((transport) => <Text key={transport} color={transport === fields.transport ? theme.selection : theme.text} wrap="truncate">{transport === fields.transport ? "❯" : " "} {transport}</Text>) : form ? <>
        <Text color={theme.text} wrap="truncate">{title}</Text>
        <PromptComposer key={`${page}-${name}`} width={width} maxHeight={Math.max(4, height - 5)} maxRows={2} theme={theme}
          historyFilePath={false}
          initialText={initial} hint="Enter next · Esc cancel" placeholder={page === "name" ? "browser" : page === "args" ? "-y @modelcontextprotocol/server-everything" : fields.transport === "stdio" ? "Executable path or command" : "https://…"}
          disabled={busy} onSubmit={({ rawText }) => {
            try {
              if (page === "name") {
                const next = rawText.trim();
                if (!isMcpServerName(next)) throw new Error("Use letters, numbers, _ or -; reserved names are unavailable.");
                setName(next); setPage("transport");
              } else if (page === "address") {
                const value = rawText.trim();
                if (!value) throw new Error("Enter a connection value.");
                if (fields.transport === "stdio") { setFields({ ...fields, command: value, url: undefined }); setPage("args"); }
                else {
                  const url = new URL(value);
                  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an HTTP or HTTPS URL.");
                  setFields({ ...fields, url: value, command: undefined, args: [] }); setPage("review");
                }
              } else {
                const trimmedArgs = rawText.trim();
                let args: string[];
                if (!trimmedArgs) {
                  args = [];
                } else if (trimmedArgs.startsWith("[")) {
                  const parsed: unknown = JSON.parse(trimmedArgs);
                  if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string")) {
                    throw new Error("Use CLI flags or a JSON array of strings.");
                  }
                  args = parsed;
                } else {
                  args = splitCliArgs(trimmedArgs);
                }
                setFields({ ...fields, args }); setPage("review");
              }
              setError(""); return true;
            } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return false; }
          }} />
      </> : <>
        <Text color={theme.text} wrap="truncate">{line(page === "remove" && server ? `Remove ${server.name} from ${MCP_SCOPE_LABELS[server.scope]}?` : `${name} · ${fields.transport}`)}</Text>
        {page === "review" ? <Text color={theme.text} wrap="truncate">{line(fields.transport === "stdio" ? `Executable: ${fields.command} · ${fields.args.length} arguments` : `Server: ${new URL(fields.url!).origin}${new URL(fields.url!).pathname}`)}</Text> : null}
        {page === "review" ? <Text color={theme.text} wrap="truncate">{line(`Scope: ${MCP_SCOPE_LABELS[scope]}${scope === "global" ? " · all projects" : scope === "project" ? " · this project" : ""}`)}</Text> : null}
      </>}
    </Box>
    {error ? <Text color={theme.status.error} wrap="truncate">{line(error)}</Text> : null}
    <Text color={theme.muted} wrap="truncate">{line(
      page === "list"
        ? width < 60 ? "↑/↓ · Enter tools · e toggle · r/R reload" : "↑/↓ Wheel · Enter tools · e toggle · r reload · R all"
        : page === "logs"
          ? "↑/↓ Wheel · r reload · Esc back"
          : page === "tools"
            ? "↑/↓ Wheel · Esc back"
            : chooseScope
              ? "Tab scope · Enter save · Esc cancel"
              : page === "review" || page === "remove"
                ? "Enter confirm · Esc cancel"
                : page === "transport"
                  ? "↑/↓ select · Enter next · Esc cancel"
                  : "Esc back",
    )}</Text>
    {page === "list" ? <Text color={theme.muted} wrap="truncate">{line("a add · c edit · x remove · l logs · Esc close")}</Text> : null}
  </Box>;
}
