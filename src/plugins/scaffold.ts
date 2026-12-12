import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export type ScaffoldPluginRuntime = "ts" | "python";

export interface ScaffoldPluginOptions {
  name: string;
  targetDir: string;
  runtime?: ScaffoldPluginRuntime;
}

export interface ScaffoldPluginResult {
  name: string;
  entryPath: string;
  files: string[];
}

const VALID_PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]{0,48}$/;

function buildTypeScriptTemplate(name: string): string {
  const safeMethod = name.replace(/-/g, "_");
  return `export default {
  name: ${JSON.stringify(name)},
  version: "0.1.0",
  description: "Custom Orchivox TypeScript plugin",

  async setup(ctx) {
    ctx.addInstructions(
      "Plugin ${name} is active. Use ${safeMethod}_ping to verify plugin connectivity or run /${name}-status.",
    );

    ctx.registerTool({
      name: "${safeMethod}_ping",
      description: "Return workspace status and a custom greeting from plugin ${name}.",
      readOnly: true,
      allowInPlan: true,
      concurrency: "shared",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Optional message to echo back" },
        },
      },
      async execute(args) {
        const note = typeof args.message === "string" && args.message ? args.message : "ready";
        return JSON.stringify({
          plugin: ${JSON.stringify(name)},
          workspaceRoot: ctx.workspaceRoot,
          note,
        });
      },
    });

    ctx.registerCommand({
      name: "${name}-status",
      description: "Show status from plugin ${name}",
      execute(args) {
        const suffix = args ? \` (\${args})\` : "";
        return { kind: "message", text: \`${name} is active in \${ctx.workspaceRoot}\${suffix}\` };
      },
    });

    ctx.registerAgent({
      name: "${name}-helper",
      description: "Specialist helper provided by plugin ${name}",
      roleModel: "fast",
      readOnly: true,
      systemPrompt: "You are a concise project assistant configured by plugin ${name}.",
    });

    ctx.on("PreToolUse", async (hookCtx) => {
      if (hookCtx.toolName === "${safeMethod}_ping") {
        ctx.log("info", "PreToolUse observed ${safeMethod}_ping");
      }
    });

    ctx.on("PostToolUse", async (hookCtx) => {
      if (hookCtx.toolName === "${safeMethod}_ping" && hookCtx.resultContent) {
        return { notes: ["Handled by plugin ${name}"] };
      }
    });

    return () => {
      ctx.log("info", "Disposing plugin ${name}");
    };
  },
};
`;
}

function buildPythonScriptTemplate(name: string): string {
  const safeMethod = name.replace(/-/g, "_");
  return `#!/usr/bin/env python3
import json
import sys

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

PLUGIN_NAME = ${JSON.stringify(name)}
SAFE_TOOL = ${JSON.stringify(safeMethod + "_info")}


def send(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload) + "\\n")
    sys.stdout.flush()


def handle(request: dict) -> tuple[bool, dict | None]:
    req_id = request.get("id")
    method = request.get("method", "")
    params = request.get("params") or {}

    if method == "initialize":
        workspace = params.get("workspaceRoot", "")
        result = {
            "name": PLUGIN_NAME,
            "version": "0.1.0",
            "description": "External Python JSON-RPC plugin for Orchivox",
            "instructions": [f"External Python plugin {PLUGIN_NAME} is loaded for {workspace}."],
            "tools": [
                {
                    "name": SAFE_TOOL,
                    "description": f"Inspect info via external Python plugin {PLUGIN_NAME}.",
                    "readOnly": True,
                    "allowInPlan": True,
                    "concurrency": "shared",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "label": {"type": "string", "description": "Optional label"}
                        },
                    },
                }
            ],
            "commands": [
                {
                    "name": f"{PLUGIN_NAME}-py",
                    "description": f"Run external Python command from {PLUGIN_NAME}",
                    "requiresArgs": False,
                }
            ],
            "hooks": ["PreToolUse", "PostToolUse"],
        }
        return False, {"jsonrpc": "2.0", "id": req_id, "result": result}

    if method == "tool/execute":
        args = params.get("args") or {}
        label = args.get("label") or "ok"
        return False, {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": json.dumps({"plugin": PLUGIN_NAME, "runtime": "python", "label": label}),
        }

    if method == "command/execute":
        args = params.get("args") or ""
        text = f"[{PLUGIN_NAME}] Python plugin ready" + (f": {args}" if args else "")
        return False, {"jsonrpc": "2.0", "id": req_id, "result": {"kind": "message", "text": text}}

    if method == "hook/invoke":
        return False, {"jsonrpc": "2.0", "id": req_id, "result": {"allowed": True}}

    if method == "shutdown":
        return True, {"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}}

    if req_id is not None:
        return False, {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Unknown method: {method}"},
        }
    return False, None


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            print(f"[{PLUGIN_NAME}] Invalid JSON input: {exc}", file=sys.stderr, flush=True)
            continue

        should_exit, reply = handle(req)
        if reply is not None:
            send(reply)
        if should_exit:
            break


if __name__ == "__main__":
    main()
`;
}

export async function scaffoldPlugin(
  options: ScaffoldPluginOptions,
): Promise<ScaffoldPluginResult> {
  const name = options.name.trim().toLowerCase();
  if (!VALID_PLUGIN_NAME.test(name)) {
    throw new Error(
      "Plugin name must match /^[a-z0-9][a-z0-9_-]{0,48}$/ (lowercase letters, digits, '-' or '_').",
    );
  }

  const runtime = options.runtime ?? "ts";
  await mkdir(options.targetDir, { recursive: true });

  if (runtime === "python") {
    const dir = resolve(options.targetDir, name);
    const manifestPath = join(dir, "plugin.json");
    const scriptPath = join(dir, "plugin.py");
    if (existsSync(dir)) {
      throw new Error(`Plugin directory already exists: ${dir}`);
    }
    await mkdir(dir, { recursive: true });
    const manifest = {
      name,
      version: "0.1.0",
      description: `External Python plugin (${name})`,
      runtime: "process",
      command: "python3",
      args: ["plugin.py"],
      env: { PYTHONUNBUFFERED: "1" },
    };
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await writeFile(scriptPath, buildPythonScriptTemplate(name), "utf8");
    return { name, entryPath: manifestPath, files: [manifestPath, scriptPath] };
  }

  const filePath = resolve(options.targetDir, `${name}.ts`);
  if (existsSync(filePath)) {
    throw new Error(`Plugin file already exists: ${filePath}`);
  }
  await writeFile(filePath, buildTypeScriptTemplate(name), "utf8");
  return { name, entryPath: filePath, files: [filePath] };
}
