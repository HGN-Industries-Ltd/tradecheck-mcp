import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AppConfig, PackId } from "../config.js";
import type { ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";
import { renderLlmsTxt } from "./llms_txt.js";
import { handleStatelessMcpRequest } from "./mcp_adapter.js";
import { applySecurityHeaders } from "./security_headers.js";

export const MAX_MCP_BODY_BYTES = 262_144;

export interface PaymentGateContext {
  readonly req: IncomingMessage;
  readonly toolName: string;
  readonly packId: PackId | "custom";
  readonly priceUsd: number;
  readonly requestSha256: string;
  readonly snapshotSha256: string;
}

export type PaymentGateResult =
  | {
      readonly action: "allow";
      readonly responseHeaders?: Readonly<Record<string, string>>;
    }
  | {
      readonly action: "reject";
      readonly statusCode: 402;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Record<string, unknown>;
    }
  | {
      readonly action: "redirect";
      readonly statusCode: 303;
      readonly location: string;
    };

export type PaymentGateHandler = (
  context: PaymentGateContext
) => Promise<PaymentGateResult> | PaymentGateResult;

export interface PaidMcpServerDeps {
  readonly config: AppConfig;
  readonly registry: DeterministicToolRegistry;
  readonly snapshotStore: ReadOnlySnapshotStore;
  readonly paymentGate?: PaymentGateHandler;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds maximum allowed size of ${MAX_MCP_BODY_BYTES} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

function readBoundedBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_MCP_BODY_BYTES) {
        settled = true;
        reject(new PayloadTooLargeError());
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>
): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end(JSON.stringify(body));
}

export function prefersHtmlResponse(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) {
    return false;
  }
  const lower = acceptHeader.toLowerCase();
  const htmlIndex = lower.indexOf("text/html");
  if (htmlIndex === -1) {
    return false;
  }
  const jsonIndex = lower.indexOf("application/json");
  return jsonIndex === -1 || htmlIndex < jsonIndex;
}

function extractToolCallName(parsedBody: unknown): string | null {
  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    return null;
  }
  const msg = parsedBody as Record<string, unknown>;
  if (msg["method"] !== "tools/call") {
    return null;
  }
  const params = msg["params"];
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return "";
  }
  const name = (params as Record<string, unknown>)["name"];
  return typeof name === "string" ? name : "";
}

export function createPaidMcpHttpServer(deps: PaidMcpServerDeps): Server {
  const { config, registry, snapshotStore, paymentGate } = deps;

  return createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const message = err instanceof Error ? err.message : "Internal server error";
      applySecurityHeaders(res, { noStore: true });
      sendJson(res, 500, { error: "internal_server_error", message });
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (pathname === "/health") {
      applySecurityHeaders(res, { noStore: true });
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const meta = snapshotStore.getMetadata();
      sendJson(res, 200, {
        status: "ok",
        activePacks: config.ACTIVE_PACKS,
        toolCount: registry.listTools().length,
        snapshot: {
          schemaVersion: meta.schemaVersion,
          builtAtUtc: meta.builtAtUtc,
          sqliteSha256: meta.sqliteSha256,
        },
      });
      return;
    }

    if (pathname === "/llms.txt") {
      applySecurityHeaders(res);
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const body = renderLlmsTxt(config, registry, snapshotStore.getMetadata());
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(body);
      return;
    }

    if (pathname === "/mcp") {
      applySecurityHeaders(res, { noStore: true });
      if (method === "GET") {
        if (prefersHtmlResponse(req.headers.accept) && config.STRIPE_CHECKOUT_URL) {
          res.statusCode = 303;
          res.setHeader("Location", config.STRIPE_CHECKOUT_URL);
          res.end();
          return;
        }
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }

      const contentType = (req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        sendJson(res, 415, {
          error: "unsupported_media_type",
          message: "POST /mcp requires Content-Type: application/json.",
        });
        return;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await readBoundedBody(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: "payload_too_large", message: err.message });
          return;
        }
        throw err;
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBytes.toString("utf8")) as unknown;
      } catch {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON payload." },
        });
        return;
      }

      const toolCallName = extractToolCallName(parsedBody);
      if (toolCallName !== null) {
        if (!toolCallName || !registry.has(toolCallName)) {
          const reqId =
            typeof parsedBody === "object" && parsedBody !== null && "id" in parsedBody
              ? (parsedBody as { id?: unknown }).id ?? null
              : null;
          sendJson(res, 404, {
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32602,
              message: `Unknown deterministic tool '${toolCallName}'.`,
            },
          });
          return;
        }

        if (paymentGate) {
          const tool = registry.getTool(toolCallName);
          const requestSha256 = createHash("sha256").update(rawBytes).digest("hex");
          const gateResult = await paymentGate({
            req,
            toolName: tool.name,
            packId: tool.packId ?? "custom",
            priceUsd: tool.priceUsd,
            requestSha256,
            snapshotSha256: snapshotStore.getMetadata().sqliteSha256,
          });

          if (gateResult.action === "redirect") {
            res.statusCode = gateResult.statusCode;
            res.setHeader("Location", gateResult.location);
            res.end();
            return;
          }
          if (gateResult.action === "reject") {
            sendJson(res, gateResult.statusCode, gateResult.body, gateResult.headers);
            return;
          }
          if (gateResult.responseHeaders) {
            for (const [key, value] of Object.entries(gateResult.responseHeaders)) {
              res.setHeader(key, value);
            }
          }
        }
      }

      // Ensure StreamableHTTPServerTransport accepts standard JSON-RPC agent requests cleanly.
      const accept = req.headers.accept ?? "";
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
        req.headers.accept = "application/json, text/event-stream";
      }

      await handleStatelessMcpRequest(registry, req, res, parsedBody);
      return;
    }

    applySecurityHeaders(res, { noStore: true });
    sendJson(res, 404, { error: "not_found", path: pathname });
  }
}
