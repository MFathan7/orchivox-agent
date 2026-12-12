import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import packageJson from "../../package.json";
import { MAX_TOOL_IMAGES, MAX_TOOL_IMAGE_BYTES, imageMediaType, readBoundedArtifact } from "../tools/artifacts";
import { toolParametersToJsonSchema, type AgentMode, type JsonSchemaObject, type ToolResult } from "../types/schema";
import type { ToolRegistry } from "../tools/registry";

export interface McpToolServerOptions {
  registry: ToolRegistry;
  mode?: AgentMode;
  serverName?: string;
  version?: string;
}

type OutboundContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function isExternalMcpBridgeTool(name: string): boolean {
  return name.startsWith("mcp__") || name === "mcp_resources" || name === "mcp_prompts";
}

async function toOutboundContent(result: ToolResult): Promise<OutboundContentBlock[]> {
  const blocks: OutboundContentBlock[] = [];
  if (typeof result.content === "string") {
    if (result.content.length > 0) blocks.push({ type: "text", text: result.content });
  } else {
    for (const block of result.content) {
      if (block.type === "text") {
        blocks.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        blocks.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
      } else {
        blocks.push({ type: "text", text: JSON.stringify(block) });
      }
    }
  }

  for (const artifact of (result.outcome?.images ?? []).slice(0, MAX_TOOL_IMAGES)) {
    try {
      if (!artifact.sha256 || !/^[a-f0-9]{64}$/.test(artifact.sha256)) continue;
      const bytes = await readBoundedArtifact(artifact.path, MAX_TOOL_IMAGE_BYTES, artifact.sha256);
      const detected = imageMediaType(bytes);
      if (!detected || (artifact.media_type && detected !== artifact.media_type)) continue;
      const mimeType: string = artifact.media_type ?? detected;
      blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType });
    } catch {
      // Skip unreadable image artifacts rather than failing the whole tool result.
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

export class McpToolServer {
  private readonly server: Server;
  private readonly registry: ToolRegistry;
  private readonly mode: AgentMode;
  private callCounter = 0;

  constructor(options: McpToolServerOptions) {
    this.registry = options.registry;
    this.mode = options.mode ?? "build";
    this.server = new Server(
      { name: options.serverName ?? "orchivox-agent", version: options.version ?? packageJson.version },
      { capabilities: { tools: {} } },
    );

    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.registry
        .list()
        .filter((tool) => !isExternalMcpBridgeTool(tool.name))
        .map((tool) => {
          const schema = (tool.parametersJsonSchema ?? toolParametersToJsonSchema(tool.parameters)) as JsonSchemaObject;
          return {
            name: tool.name,
            description: tool.description,
            inputSchema: { ...schema, type: "object" } as { type: "object" } & Record<string, unknown>,
            annotations: { readOnlyHint: tool.readOnly },
          };
        }),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (isExternalMcpBridgeTool(request.params.name)) {
        return {
          content: [{ type: "text" as const, text: `Tool "${request.params.name}" is an external MCP bridge tool and is not re-exported.` }],
          isError: true,
        };
      }
      this.callCounter += 1;
      const result = await this.registry.run(
        {
          id: `mcp-${this.callCounter}`,
          name: request.params.name,
          arguments: (request.params.arguments ?? {}) as Record<string, unknown>,
        },
        this.mode,
        extra?.signal,
      );
      return {
        content: await toOutboundContent(result),
        isError: result.is_error,
      };
    });
  }

  async startStdio(): Promise<void> {
    await this.server.connect(new StdioServerTransport());
  }

  async connect(transport: Parameters<Server["connect"]>[0]): Promise<void> {
    await this.server.connect(transport);
  }

  async close(): Promise<void> {
    await this.server.close();
  }
}
