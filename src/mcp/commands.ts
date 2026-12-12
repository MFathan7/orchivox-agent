import { resolve } from "node:path";
import { MCP_SCOPE_LABELS, parseMcpImportDocument, type McpConfigScope, type McpConfigStore } from "./config";
import { redactSecrets } from "../security/secrets";
import type { McpClientManager } from "./client";
import { isMcpServerName } from "./names";
import { normalizeToolOutput, toolResultText } from "../tools/result";
import { PromptQuerySchema, ResourceQuerySchema, type McpCatalogQuery, type McpCatalogView } from "./catalog";
import type { AgentMode } from "../types/schema";

export const MCP_HELP = [
  "/mcp                    Connection status",
  "/mcp tools <name>       List server tools",
  "/mcp logs <name>        Show stderr, protocol logs, and diagnostics",
  "/mcp resources <name> [cursor]  List resource metadata",
  "/mcp templates <name> [cursor]  List URI templates",
  "/mcp read <name> <URI or JSON>  Read one resource",
  "/mcp prompts <name> [cursor]    List prompt metadata",
  "/mcp prompt <name> <JSON>       Get {\"name\":\"…\",\"arguments\":{}}",
  "/mcp skill <name> <URI>         Select a resource skill for this runtime",
  "/mcp auth <name>               Authentication status and storage options",
  "/mcp login <name> native|session  Start sign-in with chosen storage",
  "/mcp open <name>               Open the pending sign-in page",
  "/mcp cancel <name>             Cancel pending sign-in",
  "/mcp logout <name>             Disconnect and delete saved OAuth credentials",
  "/mcp refresh <name>            Refresh saved OAuth credentials",
  "/mcp add                Open guided server setup",
  "/mcp add <name> <url|cmd|JSON>  Add a global server",
  "/mcp add --project <name> <url|cmd|JSON>  Add a server for this project",
  "/mcp import [--project] <path>  Import servers from a JSON/YAML file",
  "/mcp enable <name>      Save enabled and connect",
  "/mcp disable <name>     Save disabled and disconnect",
  "/mcp remove <name>      Remove from config and disconnect",
  "/mcp reload [name]      Reconnect using the saved server settings",
  "/mcp configure <name> <JSON>  Update connection settings",
  "Changes require idle main/worker/side tasks. Non-destructive MCP tools, resources, and prompts remain active in PLAN mode.",
].join("\n");

export const MCP_CONNECTION_ACTIONS = new Set(["add", "configure", "enable", "disable", "remove", "reload", "login", "logout", "refresh", "import"]);

export function splitCliArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
        hasToken = true;
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export async function mcpCatalogView(query: McpCatalogQuery, options: { manager: McpClientManager; mode?: AgentMode; root?: string; signal?: AbortSignal }): Promise<McpCatalogView> {
  const output = await options.manager.query(query, options.signal);
  const result = await normalizeToolOutput(crypto.randomUUID(), output, { root: options.root ?? process.cwd() });
  const data = result.outcome?.data as { items?: McpCatalogView["items"]; nextCursor?: string } | undefined;
  const catalog = (result.metadata?.ui as Record<string, unknown> | undefined)?.mcp_catalog as { stale?: boolean } | undefined;
  return { text: toolResultText(result), status: result.outcome!.status, items: data?.items ?? [], stale: catalog?.stale, ...(data?.nextCursor !== undefined ? { nextCursor: data.nextCursor } : {}) };
}

export async function mcpCommand(raw: string, options: {
  manager: McpClientManager;
  config: McpConfigStore;
  busy: boolean;
  mode?: AgentMode;
  root?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const match = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/.exec(raw.trim());
  const action = match?.[1] ?? "list";
  let name = match?.[2];
  let value = match?.[3];
  let addScope: McpConfigScope | undefined;
  if ((action === "add" || action === "import") && (name === "--project" || name === "--global")) {
    addScope = name === "--project" ? "project" : "global";
    const scoped = /^(\S+)(?:\s+([\s\S]+))?$/.exec(value ?? "");
    name = scoped?.[1];
    value = scoped?.[2];
  }
  const { manager, config } = options;
  const { servers } = config;
  const status = () => [
    "MCP servers",
    ...Object.entries(servers).map(([id, serverConfig]) => {
      const missingEnv = config.missingEnvVars(id);
      const failure = manager.failure(id);
      const stateText = !serverConfig.enabled
        ? "disabled"
        : manager.listServers().includes(id)
          ? `connected · ${manager.toolNames(id).length} tools${manager.status(id).stale ? " · catalog stale" : ""}`
          : manager.status(id).phase;
      return [
        `${id} · ${config.sourceLabel(id)}: ${stateText}`,
        manager.status(id).stale && manager.status(id).cachedTools.length ? `${manager.status(id).cachedTools.length} cached tools (stale; unavailable)` : "",
        missingEnv.length ? `missing env: ${missingEnv.join(", ")}` : "",
        failure ? `error: ${redactSecrets(failure)}` : "",
      ].filter(Boolean).join(" · ");
    }),
    ...(Object.keys(servers).length ? [] : ["No servers configured."]),
    ...(config.diagnostics.length ? ["", "Config diagnostics:", ...config.diagnostics.map((item) => `- ${item.message}`)] : []),
    "",
    MCP_HELP,
  ].join("\n");

  if (action === "list" || action === "help") return status();
  if (action === "logs") {
    if (!name) {
      if (config.diagnostics.length === 0) return "Specify a configured MCP server: /mcp logs <name>";
      return ["Config diagnostics:", ...config.diagnostics.map((item) => `- ${item.message}`)].join("\n");
    }
    if (!Object.hasOwn(servers, name)) throw new Error("Specify a configured MCP server: /mcp logs <name>");
    const missingEnv = config.missingEnvVars(name);
    const failure = manager.failure(name);
    const logs = manager.logs(name);
    return [
      `Logs for ${name} (${config.sourceLabel(name)} · ${config.sourcePath(name) ?? "config"})`,
      `Status: ${servers[name].enabled ? manager.status(name).phase : "disabled"}`,
      ...(missingEnv.length ? [`Missing env vars: ${missingEnv.join(", ")}`] : []),
      ...(failure ? [`Last error: ${redactSecrets(failure)}`] : []),
      "",
      logs.length ? logs.join("\n") : "(no stderr or server log output captured yet)",
    ].join("\n");
  }
  if (["auth", "login", "logout", "refresh", "cancel", "open"].includes(action)) {
    if (!name || !Object.hasOwn(servers, name)) throw new Error("Specify a configured MCP server.");
    if (action === "auth") {
      const auth = manager.authStatus(name, servers[name]);
      if (!auth) return "OAuth is unavailable in this MCP host.";
      return [`Authentication for ${name}: ${auth.state}`, `Native storage: ${auth.nativeLabel} (${auth.nativeAvailable ? "detected; access checked on use" : "unavailable"})`,
        "Memory-only storage: cleared on process exit. No plaintext file fallback.", ...(auth.scope ? [`Granted scope: ${auth.scope}`] : []),
        "Use the authentication menu to view a pending sign-in URL. Disconnect keeps credentials; logout deletes local OAuth credentials."].join("\n");
    }
    if (!["cancel", "open"].includes(action) && options.busy) throw new Error("Wait for active tasks before changing MCP authentication.");
    if (action === "login" && value !== "native" && value !== "session") return "Choose storage before login: /mcp login <server> native or session. Native uses the OS credential store; session keeps credentials only until exit. Use /mcp auth <server> to check availability. No plaintext fallback.";
    return manager.authenticate(name, servers[name], action as "login" | "logout" | "refresh" | "cancel" | "open", value as "native" | "session" | undefined, options.signal);
  }
  if (action === "tools") {
    if (!name || !Object.hasOwn(servers, name)) throw new Error("Specify a configured MCP server: /mcp tools <name>");
    const infos = manager.toolInfos(name);
    const lines = infos.length
      ? infos.map((info) => {
          const tag = info.annotations?.destructiveHint ? " [destructive]" : info.readOnly ? " [read-only]" : "";
          const desc = info.description ? ` — ${info.description}` : "";
          return `${info.publishedName}${tag}${desc}`;
        })
      : manager.toolNames(name);
    return [`Tools for ${name}`, ...lines, ...(manager.failure(name) ? [`Connection failed: ${redactSecrets(manager.failure(name)!)}`] : []),
      ...(!lines.length && manager.status(name).cachedTools.length ? ["Cached metadata (stale; not callable):", ...manager.status(name).cachedTools] : []),
      lines.length ? "" : "No connected tools."].join("\n");
  }
  if (["resources", "templates", "read", "prompts", "prompt"].includes(action)) {
    if (!name || !Object.hasOwn(servers, name)) throw new Error("Specify a configured MCP server.");
    let query: McpCatalogQuery;
    if (action === "resources" || action === "templates") query = { kind: "resources", ...ResourceQuerySchema.parse({ server: name, action: action === "resources" ? "list" : "templates", cursor: value }) };
    else if (action === "read") query = { kind: "resources", ...ResourceQuerySchema.parse({ ...(value?.startsWith("{") ? JSON.parse(value) : { uri: value }), server: name, action: "read" }) };
    else query = { kind: "prompts", ...PromptQuerySchema.parse({ ...(action === "prompt" ? JSON.parse(value ?? "{}") : { cursor: value }), server: name, action: action === "prompt" ? "get" : "list" }) };
    return (await mcpCatalogView(query, options)).text;
  }
  if (action === "skill") {
    if (options.busy) throw new Error("Wait for active tasks before selecting a resource skill.");
    if (!name || !value) throw new Error("Use /mcp skill <server> <resource URI>.");
    return manager.selectSkill(name, value, options.signal);
  }
  if (!MCP_CONNECTION_ACTIONS.has(action)) throw new Error("Unknown MCP action. Use /mcp help.");
  if (options.busy) throw new Error("Wait for active main, worker and side tasks to finish before changing MCP connections.");
  if (action === "reload") {
    const snapshot = await config.read();
    if (name && !snapshot.entries.has(name) && !Object.hasOwn(servers, name)) throw new Error(`Unknown MCP server: ${name}`);
    manager.configureLifecycle(snapshot.lifecycle);
    const ids = name ? [name] : [...new Set([...Object.keys(servers), ...snapshot.entries.keys()])];
    for (const id of ids) await manager.disconnect(id);
    config.apply(snapshot, ids);
    const report = await manager.connectAll(Object.fromEntries(ids.filter((id) => Object.hasOwn(servers, id)).map((id) => [id, servers[id]])));
    return [status(), ...report.failed.map((entry) => `${entry.server}: ${redactSecrets(entry.error)}`)].join("\n");
  }
  if (action === "import") {
    const rawPath = [name, value].filter(Boolean).join(" ").trim();
    if (!rawPath) throw new Error("Provide a file path: /mcp import [--project|--global] <path>");
    const targetPath = resolve(options.root ?? process.cwd(), rawPath);
    const file = Bun.file(targetPath);
    if (!(await file.exists())) throw new Error(`MCP config file not found: ${targetPath}`);
    const parsed = parseMcpImportDocument(await file.text(), options.root ?? process.cwd());
    const targetScope = addScope ?? config.addScopes[0];
    const imported: string[] = [];
    for (const [serverName, entry] of Object.entries(parsed.rawEntries)) {
      const editKind = config.scope(serverName) === targetScope ? "configure" : "add";
      await config.edit(editKind, serverName, { scope: targetScope, patch: entry });
      imported.push(serverName);
    }
    const snapshot = await config.read();
    for (const serverName of imported) await manager.disconnect(serverName);
    config.apply(snapshot, imported);
    const toConnect = Object.fromEntries(imported.filter((id) => servers[id]?.enabled).map((id) => [id, servers[id]]));
    const report = Object.keys(toConnect).length > 0 ? await manager.connectAll(toConnect) : { connected: [], failed: [] };
    return [
      `Imported ${imported.length} server(s) into ${MCP_SCOPE_LABELS[targetScope]} settings.`,
      ...parsed.errors.map((err) => `Skipped ${err.server}: ${err.message}`),
      ...report.failed.map((entry) => `${entry.server}: ${redactSecrets(entry.error)}`),
      "",
      status(),
    ].join("\n");
  }

  if (!name || !isMcpServerName(name)) throw new Error("Use a non-reserved server name containing letters, numbers, _ or -.");
  let patch: Record<string, unknown> | undefined;
  if (action === "add" || action === "configure") {
    if (!value) throw new Error("Provide a server URL, stdio command, or JSON config.");
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) {
      try { patch = JSON.parse(trimmed); }
      catch { throw new Error("Invalid JSON server configuration."); }
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("MCP config must be an object.");
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/\s/.test(trimmed)) {
      patch = { transport: "http", url: trimmed };
    } else {
      const tokens = splitCliArgs(trimmed);
      if (tokens.length === 0) throw new Error("Provide a server URL, stdio command, or JSON config.");
      patch = { transport: "stdio", command: tokens[0], args: tokens.slice(1) };
    }
  } else if (action !== "remove" && action !== "enable" && action !== "disable") {
    throw new Error("Unknown MCP action. Use /mcp help.");
  }
  const layer = await config.edit(action, name, { scope: addScope, patch });
  const snapshot = await config.read();
  const message = `${action === "remove" ? "Removed" : "Saved"} ${name} in ${MCP_SCOPE_LABELS[layer.scope]} settings.`;
  if (action === "add" && snapshot.entries.get(name)?.layer.path !== layer.path) {
    return [message, "A higher-precedence config entry still takes priority here.", status()].join("\n");
  }
  await manager.disconnect(name);
  config.apply(snapshot, [name]);
  if (servers[name]?.enabled) await manager.connectAll({ [name]: servers[name] });
  return [message, status(), ...(manager.failure(name) ? [`${name}: ${redactSecrets(manager.failure(name)!)}`] : [])].join("\n");
}
