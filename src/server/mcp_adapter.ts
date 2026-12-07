import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError, z } from "zod";
import { CurrencyMismatchError } from "../packs/tariff/engine.js";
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

interface CachedMcpToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: ReturnType<typeof toMcpInputSchema>;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const mcpToolCatalogCache = new WeakMap<
  DeterministicToolRegistry,
  { readonly toolCount: number; readonly tools: readonly CachedMcpToolDescriptor[] }
>();

export function getCachedMcpTools(
  registry: DeterministicToolRegistry
): readonly CachedMcpToolDescriptor[] {
  const toolCount = registry.listNames().length;
  const cached = mcpToolCatalogCache.get(registry);
  if (cached && cached.toolCount === toolCount) {
    return cached.tools;
  }
  const tools: CachedMcpToolDescriptor[] = registry.listTools().map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: `[${tool.packId} | $${tool.priceUsd.toFixed(2)}/call] ${tool.description}`,
    inputSchema: toMcpInputSchema(
      z.toJSONSchema(tool.inputSchema, { target: "draft-7" }) as Record<string, unknown>
    ),
    annotations: {
      title: tool.title,
      readOnlyHint: tool.annotations.readOnlyHint,
      destructiveHint: tool.annotations.destructiveHint,
      idempotentHint: tool.annotations.idempotentHint,
      openWorldHint: tool.annotations.openWorldHint,
    },
  }));
  mcpToolCatalogCache.set(registry, { toolCount, tools });
  return tools;
}

export function createMcpServer(registry: DeterministicToolRegistry): Server {
  const server = new Server(
    {
      name: "tradecheck-mcp",
      version: "0.2.1",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: [...getCachedMcpTools(registry)] };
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
        error instanceof CurrencyMismatchError ||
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
  if (res.destroyed || res.closed) {
    return;
  }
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
