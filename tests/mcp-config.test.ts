import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import React from "react";
import { stringify } from "yaml";

import { resolveConfigPaths } from "../src/config/paths";
import { McpAuthManager } from "../src/mcp/auth";
import { McpClientManager } from "../src/mcp/client";
import { mcpCommand } from "../src/mcp/commands";
import { McpConfigStore } from "../src/mcp/config";
import { ToolRegistry } from "../src/tools/registry";
import { McpMenu, type McpMenuAction } from "../src/tui/mcp-menu";

async function withProjects(run: (root: string) => Promise<void>): Promise<void> {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "orchivox-mcp-test-"));
  try { await run(root); }
  finally {
    const target = await realpath(root);
    if (/^orchivox-mcp-test-[a-z0-9]+$/i.test(relative(temp, target))) await rm(target, { recursive: true, force: true });
  }
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
}

test("a server added directly to Orchivox connects and exposes its tools in another project", async () => {
  await withProjects(async (root) => {
    const home = join(root, "home");
    const cwdA = join(root, "alpha");
    const cwdB = join(root, "beta");
    await write(join(cwdA, ".agent", "config.yaml"), stringify({ theme: "paper" }));
    await write(join(cwdB, ".agent", "config.yaml"), stringify({ theme: "tokyonight" }));
    const pathsA = await resolveConfigPaths({ cwd: cwdA, home, env: {} });
    const pathsB = await resolveConfigPaths({ cwd: cwdB, home, env: {} });
    const fixture = join(root, "server.mjs");
    await write(join(cwdA, "mcp-fixture-dir"), "fixture");
    await write(fixture, [
      'import { existsSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'if (!existsSync("mcp-fixture-dir")) process.exit(1);',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const request = JSON.parse(line);',
      '  const result = request.method === "initialize" ? {',
      '    protocolVersion: request.params.protocolVersion,',
      '    capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" }',
      '  } : { tools: [{ name: "observe", inputSchema: { type: "object" } }] };',
      '  if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");',
      '}',
    ].join("\n"));
    const first = new McpConfigStore(pathsA);
    first.apply(await first.read());
    const managerA = new McpClientManager({ registry: new ToolRegistry() });
    const managerB = new McpClientManager({ registry: new ToolRegistry() });
    try {
      const command = JSON.stringify({
        command: process.execPath, args: [fixture], cwd: cwdA,
        connect_timeout_ms: 4000, request_timeout_ms: 8000,
      });
      const added = await mcpCommand(`add shared ${command}`, { manager: managerA, config: first, busy: false });
      expect(added).toContain("shared · Global: connected · 1 tools");
      expect(first.servers.shared).toMatchObject({ cwd: cwdA, connect_timeout_ms: 4000, request_timeout_ms: 8000 });
      expect(await Bun.file(pathsA.configPath).text()).toBe("theme: paper\n");
      expect(await Bun.file(pathsA.globalMcpPath).exists()).toBe(true);

      const local = JSON.stringify({ command: process.execPath, args: [fixture], enabled: false });
      await mcpCommand(`add --project local ${local}`, { manager: managerA, config: first, busy: false });
      expect(first.scope("local")).toBe("project");
      const second = new McpConfigStore(pathsB);
      second.apply(await second.read());
      expect(Object.keys(second.servers)).toEqual(["shared"]);
      const report = await managerB.connectAll(second.servers);
      expect(report).toEqual({ connected: [{ server: "shared", tools: ["mcp__shared__observe"] }], failed: [] });

      await mcpCommand("disable shared", { manager: managerA, config: first, busy: false });
      await mcpCommand("reload shared", { manager: managerB, config: second, busy: false });
      expect(second.servers.shared.enabled).toBe(false);
      expect(managerB.toolNames("shared")).toEqual([]);
    } finally {
      await Promise.all([managerA.close(), managerB.close()]);
    }
  });
});

test("project additions leave app settings selection intact and explicit configs remain isolated", async () => {
  await withProjects(async (root) => {
    const location = { cwd: join(root, "project"), home: join(root, "home"), env: {} };
    const first = await resolveConfigPaths(location);
    const settings = new McpConfigStore(first);
    settings.apply(await settings.read());
    const manager = new McpClientManager({ registry: new ToolRegistry() });
    try {
      const global = { url: "https://global.example/mcp", enabled: false };
      const local = { url: "https://local.example/mcp", enabled: false };
      await mcpCommand(`add service ${JSON.stringify(global)}`, { manager, config: settings, busy: false });
      await mcpCommand(`add --project service ${JSON.stringify(local)}`, { manager, config: settings, busy: false });
      expect(settings.servers.service.url).toBe(local.url);
      expect(settings.servers.service.transport).toBe("http");
      expect((await resolveConfigPaths(location)).configSource).toBe("global");
      expect(await Bun.file(join(location.cwd, ".agent", "config.yaml")).exists()).toBe(false);
      await mcpCommand("remove service", { manager, config: settings, busy: false });
      expect(settings.servers.service.url).toBe(global.url);
      expect(settings.scope("service")).toBe("global");

      const explicitPath = join(root, "custom.yaml");
      await write(explicitPath, "{}\n");
      const isolated = new McpConfigStore(await resolveConfigPaths({ ...location, configFlag: explicitPath }));
      isolated.apply(await isolated.read());
      expect(Object.keys(isolated.servers)).toEqual([]);
      expect(isolated.addScopes).toEqual(["config"]);
      await mcpCommand(`add selected ${JSON.stringify(local)}`, { manager, config: isolated, busy: false });
      expect(isolated.pathFor(isolated.servers.selected)).toBe(explicitPath);
    } finally { await manager.close(); }
  });
});

test("legacy MCP scopes preserve credential identity and editing preserves environment references", async () => {
  await withProjects(async (root) => {
    const home = join(root, "home");
    const first = await resolveConfigPaths({ home, cwd: join(root, "one"), env: {} });
    const project = join(root, "two");
    await write(first.globalConfigPath, stringify({
      mcp: { servers: {
        oauth: { transport: "http", url: "https://example.com/mcp" },
        token: { transport: "http", url: "https://example.com/mcp", enabled: false, headers: {
          Authorization: "Bearer ${ORCHIVOX_TEST_MCP_TOKEN}",
        } },
      } },
    }));
    await write(join(project, ".agent", "config.yaml"), "theme: paper\n");
    const second = await resolveConfigPaths({ home, cwd: project, env: {} });
    const third = await resolveConfigPaths({ home, cwd: join(root, "three"), env: {} });
    await write(third.projectMcpPath, stringify({
      mcp: { servers: { oauth: { transport: "http", url: "https://example.com/mcp" } } },
    }));
    const authKeys: string[] = [];
    const native = {
      label: "fixture", available: true,
      read: async (key: string) => { authKeys.push(key); return undefined; },
      write: async () => {}, remove: async () => {},
    };
    const outstanding: McpAuthManager[] = [];
    const previousToken = process.env.ORCHIVOX_TEST_MCP_TOKEN;
    process.env.ORCHIVOX_TEST_MCP_TOKEN = "fixture-only";
    try {
      for (const paths of [first, second, third]) {
        const settings = new McpConfigStore(paths);
        settings.apply(await settings.read());
        const auth = new McpAuthManager({ configPath: paths.configPath, configPathFor: (server) => settings.pathFor(server), native });
        outstanding.push(auth);
        await auth.provider("oauth", settings.servers.oauth);
        if (paths === second) await settings.edit("configure", "token", { patch: { args: ["fixture"] } });
      }
      expect(authKeys).toHaveLength(3);
      expect(authKeys[0]).toBe(authKeys[1]);
      expect(authKeys[2]).not.toBe(authKeys[0]);
      const saved = await Bun.file(first.globalConfigPath).text();
      expect(saved).toContain("${ORCHIVOX_TEST_MCP_TOKEN}");
      expect(saved).not.toContain("fixture-only");
    } finally {
      await Promise.all(outstanding.map((auth) => auth.close()));
      if (previousToken === undefined) delete process.env.ORCHIVOX_TEST_MCP_TOKEN;
      else process.env.ORCHIVOX_TEST_MCP_TOKEN = previousToken;
    }
  });
});

test("MCP add confirms Global by default and accepts Project from the keyboard", async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      screen = stripVTControlCharacters(chunk.toString());
      callback();
    },
  }), { columns: 40, rows: 16 });
  const actions: McpMenuAction[] = [];
  const app = render(React.createElement(McpMenu, {
    width: 38, height: 16, servers: [], addScopes: ["global", "project"], initialAddScope: "global",
    onClose() {},
    async onAction(action) {
      actions.push(action);
      return "Saved docs in Project settings.";
    },
  }), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });
  const show = async (text: string) => {
    const deadline = Date.now() + 1200;
    while (!screen.includes(text) && Date.now() < deadline) await Bun.sleep(5);
    expect(screen).toContain(text);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    await show("Add server · Global");
    await show("Server name");
    stdin.write("docs");
    await show("❯ docs");
    stdin.write("\r");
    await show("❯ http");
    stdin.write("\r");
    await show("Server URL");
    stdin.write("https://example.com/mcp");
    await show("❯ https://example.com/mcp");
    stdin.write("\r");
    await show("Global · all projects");
    stdin.write("\t");
    await show("Project · this project");
    stdin.write("\r");
    await show("Saved docs in Project settings.");
    expect(actions).toEqual([{
      kind: "add", name: "docs", scope: "project",
      config: { transport: "http", url: "https://example.com/mcp", args: [], command: undefined },
    }]);
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
  }
});

test("auto-discovers external MCP configs across harnesses with aliases, isolation, and non-destructive overrides", async () => {
  await withProjects(async (root) => {
    const home = join(root, "home");
    const appData = join(home, "AppData", "Roaming");
    const configDir = join(home, ".config");
    const cwd = join(root, "workspace");

    // Claude Desktop (global)
    await write(join(appData, "Claude", "claude_desktop_config.json"), JSON.stringify({
      mcpServers: {
        desktop_tool: { command: "node", args: ["desktop.js"] },
        shared_name: { url: "https://desktop.example/mcp" },
      },
    }));

    // Claude Code (~/.claude.json with per-project entry)
    await write(join(home, ".claude.json"), JSON.stringify({
      mcpServers: { claude_global: { type: "sse", url: "https://claude.example/sse" } },
      projects: {
        [cwd]: { mcpServers: { claude_proj: { command: "uvx", args: ["mcp-proj"] } } },
        [join(root, "other")]: { mcpServers: { unrelated_proj: { command: "uvx", args: ["other"] } } },
      },
    }));

    // OpenCode JSONC with comments, trailing comma, array command, environment, {env:VAR}, timeout
    await write(join(configDir, "opencode", "opencode.jsonc"), `{
      // OpenCode config
      "mcp": {
        "oc_local": {
          "type": "local",
          "command": ["npx", "-y", "@example/oc-mcp"],
          "environment": { "TOKEN": "{env:MISSING_OC_TOKEN}" },
          "timeout": 45000,
        },
        "oc_remote": {
          "type": "remote",
          "url": "https://opencode.example/mcp",
          "enabled": false,
        }
      }
    }`);

    // Pi & OMP
    await write(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({
      mcpServers: { pi_srv: { command: "pi-mcp" } },
    }));
    await write(join(home, ".omp", "agent", "mcp.json"), JSON.stringify({
      mcpServers: { omp_srv: { command: "omp-mcp" } },
    }));

    // VS Code (.vscode/mcp.json) + .mcp.json (project root)
    await write(join(cwd, ".vscode", "mcp.json"), `{
      "servers": {
        "vscode_srv": { "type": "stdio", "command": "node", "args": ["\${workspaceFolder}/srv.js"] }
      }
    }`);
    await write(join(cwd, ".mcp.json"), JSON.stringify({
      mcpServers: {
        shared_name: { url: "https://project-mcp.example/mcp" },
        broken_entry: { transport: "http" },
      },
    }));
    // Malformed external JSON must not abort discovery
    await write(join(cwd, ".cursor", "mcp.json"), "{ not valid json");

    const paths = await resolveConfigPaths({ cwd, home, env: { APPDATA: appData, XDG_CONFIG_HOME: configDir } });
    const store = new McpConfigStore(paths);
    const snapshot = await store.read({});
    store.apply(snapshot);

    expect(store.servers.desktop_tool).toMatchObject({ transport: "stdio", command: "node", args: ["desktop.js"] });
    expect(store.servers.claude_global).toMatchObject({ transport: "sse", url: "https://claude.example/sse" });
    expect(store.servers.claude_proj).toMatchObject({ transport: "stdio", command: "uvx", args: ["mcp-proj"] });
    expect(store.servers.unrelated_proj).toBeUndefined();
    expect(store.servers.oc_local).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "@example/oc-mcp"], request_timeout_ms: 45000 });
    expect(store.missingEnvVars("oc_local")).toEqual(["MISSING_OC_TOKEN"]);
    expect(store.servers.oc_remote.enabled).toBe(false);
    expect(store.servers.pi_srv.command).toBe("pi-mcp");
    expect(store.servers.omp_srv.command).toBe("omp-mcp");
    expect(store.servers.vscode_srv.args).toEqual([`${cwd}/srv.js`]);
    // Project .mcp.json overrides global Claude Desktop
    expect(store.servers.shared_name.url).toBe("https://project-mcp.example/mcp");
    expect(store.sourceLabel("omp_srv")).toBe("External · OMP");
    expect(store.diagnostics.some((d) => d.server === "broken_entry")).toBe(true);
    expect(store.diagnostics.some((d) => d.source.endsWith(join(".cursor", "mcp.json")))).toBe(true);

    // Disabling an external server creates an override in Orchivox config without touching .mcp.json
    const beforeExternal = await Bun.file(join(cwd, ".mcp.json")).text();
    const manager = new McpClientManager({ registry: new ToolRegistry() });
    try {
      await mcpCommand("disable shared_name", { manager, config: store, busy: false });
      expect(store.servers.shared_name.enabled).toBe(false);
      expect(store.scope("shared_name")).toBe("project");
      expect(await Bun.file(join(cwd, ".mcp.json")).text()).toBe(beforeExternal);

      // Removing external directly is refused with helpful message
      await expect(mcpCommand("remove omp_srv", { manager, config: store, busy: false })).rejects.toThrow(/External · OMP/);

      // auto_discover: false skips external layers
      await write(paths.globalConfigPath, stringify({ mcp: { auto_discover: false } }));
      const disabledAuto = new McpConfigStore(paths);
      disabledAuto.apply(await disabledAuto.read({}));
      expect(disabledAuto.servers.omp_srv).toBeUndefined();
      expect(disabledAuto.servers.shared_name.enabled).toBe(false);

      // /mcp import copies servers into Orchivox config
      const importFile = join(root, "export.json");
      await write(importFile, JSON.stringify({
        mcpServers: { imported_one: { url: "https://imported.example/mcp", disabled: true } },
      }));
      const importedText = await mcpCommand(`import ${importFile}`, { manager, config: store, busy: false, root: cwd });
      expect(importedText).toContain("Imported 1 server(s) into Global settings.");
      expect(store.servers.imported_one).toMatchObject({ transport: "http", url: "https://imported.example/mcp", enabled: false });
    } finally {
      await manager.close();
    }
  });
});
