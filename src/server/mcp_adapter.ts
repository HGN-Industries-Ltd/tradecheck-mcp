import { createHash } from "node:crypto";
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
import {
  canonicalizeJson,
  formatSafeValidationError,
  sanitizePreview64,
} from "../tools/error_sanitizer.js";
import {
  DeterministicToolRegistry,
  ToolNotFoundError,
  type ToolDescriptor,
} from "../tools/registry.js";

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

export function buildMcpToolDescriptor(tool: ToolDescriptor): CachedMcpToolDescriptor {
  return {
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
  };
}

export function getCachedMcpTools(
  registry: DeterministicToolRegistry
): readonly CachedMcpToolDescriptor[] {
  const toolCount = registry.listNames().length;
  const cached = mcpToolCatalogCache.get(registry);
  if (cached && cached.toolCount === toolCount) {
    return cached.tools;
  }
  const tools: CachedMcpToolDescriptor[] = registry.listTools().map(buildMcpToolDescriptor);
  mcpToolCatalogCache.set(registry, { toolCount, tools });
  return tools;
}

export function computeToolsListDigestFromDescriptors(
  descriptors: readonly CachedMcpToolDescriptor[]
): string {
  const sortedTools = [...descriptors].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  return createHash("sha256")
    .update(canonicalizeJson({ tools: sortedTools }), "utf8")
    .digest("hex");
}

export function computeCanonicalToolsListDigest(registry: DeterministicToolRegistry): string {
  return computeToolsListDigestFromDescriptors(getCachedMcpTools(registry));
}

export function createMcpServer(registry: DeterministicToolRegistry): Server {
  const server = new Server(
    {
      name: "tariffbench-mcp",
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
        let safeMessage: string;
        if (error instanceof ZodError) {
          const first = error.issues[0];
          const pointer = first && first.path.length > 0 ? `/${first.path.join("/")}` : "/";
          safeMessage = formatSafeValidationError(
            first?.code ?? "invalid_input",
            pointer,
            first?.message ?? "schema_validation_failed"
          );
        } else if (error instanceof ToolNotFoundError) {
          safeMessage = formatSafeValidationError("unknown_tool", "/params/name", name);
        } else {
          safeMessage = sanitizePreview64(error.message);
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error.name,
                message: safeMessage,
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

  let closed = false;
  const closeOnce = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    void transport.close();
    void server.close();
  };

  res.on("close", closeOnce);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    if (res.writableEnded || res.destroyed || res.closed) {
      closeOnce();
    }
  }
}
