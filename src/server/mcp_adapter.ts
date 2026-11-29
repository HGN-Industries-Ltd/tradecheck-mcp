import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError, z } from "zod";
import { SnapshotMissError } from "../storage/snapshot_store.js";
import { DeterministicToolRegistry, ToolNotFoundError } from "../tools/registry.js";

function toMcpInputSchema(schema: Record<string, unknown>): {
  type: "object";
  properties?: Record<string, object>;
  required?: string[];
  additionalProperties?: boolean;
} {
  const { $schema: _ignored, ...rest } = schema;
  return {
    type: "object",
    ...rest,
  };
}

export function createMcpServer(registry: DeterministicToolRegistry): Server {
  const server = new Server(
    {
      name: "paid-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = registry.listTools().map((tool) => ({
      name: tool.name,
      description: `[${tool.packId} | $${tool.priceUsd.toFixed(2)}/call] ${tool.description}`,
      inputSchema: toMcpInputSchema(
        z.toJSONSchema(tool.inputSchema, { target: "draft-7" }) as Record<string, unknown>
      ),
      annotations: {
        readOnlyHint: tool.annotations.readOnlyHint,
        idempotentHint: tool.annotations.idempotentHint,
        openWorldHint: tool.annotations.openWorldHint,
      },
    }));
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    try {
      const output = await registry.invoke(name, rawArgs ?? {});
      const structured =
        typeof output === "object" && output !== null
          ? (output as Record<string, unknown>)
          : { result: output };
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: structured,
      };
    } catch (error) {
      if (
        error instanceof ToolNotFoundError ||
        error instanceof SnapshotMissError ||
        error instanceof ZodError
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error.name,
                message: error.message,
              }),
            },
          ],
        };
      }
      throw error;
    }
  });

  return server;
}

export async function handleStatelessMcpRequest(
  registry: DeterministicToolRegistry,
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody: unknown
): Promise<void> {
  const server = createMcpServer(registry);
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
