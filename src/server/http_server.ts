import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProtectedResourceMetadata } from "../auth/mcp_oauth.js";
import type { AppConfig, PackId } from "../config.js";
import { CurrencyMismatchError } from "../packs/tariff/engine.js";
import type { ApiKeyStore } from "../payments/api_key_store.js";
import type { WelcomeEmailSender } from "../payments/key_email_sender.js";
import {
  extractClientIp,
  hashClientIpDaily,
  type FreeTrialStore,
} from "../payments/free_trial_store.js";
import { createZeroRetryStripeClient } from "../payments/stripe_mpp_verifier.js";
import { handleStripeWebhook } from "../payments/stripe_webhook.js";
import { verifyTurnstileToken } from "../payments/turnstile.js";
import { SnapshotMissError, type ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import { formatSafeValidationError, sanitizePreview64 } from "../tools/error_sanitizer.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";
import { CBAM_PAGE_CSP, parseCbamFormParams, renderCbamPage } from "./cbam_page.js";
import {
  BILLING_PAGE_CSP,
  type CheckoutPlan,
  buildCheckoutPageCsp,
  renderBillingPortalPage,
  renderCheckoutGatePage,
} from "./billing_pages.js";
import { CHECKOUT_SUCCESS_CSP, renderCheckoutSuccessPage } from "./checkout_success_page.js";
import { LANDING_PAGE_CSP, renderLandingPage } from "./landing_page.js";
import { renderLlmsTxt } from "./llms_txt.js";
import { getCachedMcpTools, handleStatelessMcpRequest } from "./mcp_adapter.js";
import {
  PLAYGROUND_PAGE_CSP,
  type SandboxExecutionState,
  parsePlaygroundFormParams,
  renderPlaygroundPage,
} from "./playground_page.js";
import { PRIVACY_PAGE_CSP, renderPrivacyPage } from "./privacy_page.js";
import { STATUS_PAGE_CSP, renderStatusPage } from "./status_page.js";
import {
  LEGAL_PAGE_CSP,
  renderRefundsPage,
  renderSupportPage,
  renderTermsPage,
} from "./legal_pages.js";
import {
  InMemoryIpRateLimiter,
  type IpRateLimiter,
  type UnauthenticatedRateLimitConfig,
} from "./rate_limiter.js";
import { applySecurityHeaders } from "./security_headers.js";
import { renderRobotsTxt, renderSitemapXml } from "./seo.js";

export const MAX_MCP_BODY_BYTES = 262_144;
const MAX_FORM_BODY_BYTES = 4096;
const STRIPE_CHECKOUT_SESSION_ID_PATTERN = /^cs_(?:test_|live_)?[a-zA-Z0-9_]{8,128}$/;
const DEFAULT_RATE_LIMITS: UnauthenticatedRateLimitConfig = {
  mcpDiscoveryPerMinute: 60,
  checkoutSuccessPerMinute: 20,
  publicPagesPerMinute: 120,
  windowMs: 60_000,
};

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../public");
const ICON_PNG_BYTES: Buffer = readFileSync(resolve(PUBLIC_DIR, "icon.png"));
const ICON_SVG_BYTES: Buffer = readFileSync(resolve(PUBLIC_DIR, "icon.svg"));
const GLAMA_CLAIM_BYTES: Buffer = readFileSync(resolve(PUBLIC_DIR, ".well-known/glama.json"));
const SECURITY_TXT_BYTES: Buffer = readFileSync(resolve(PUBLIC_DIR, ".well-known/security.txt"));
const STRICT_NO_STORE_VALUE = "private, no-store, no-cache, max-age=0, must-revalidate";
const wrappedNoStoreResponses = new WeakSet<ServerResponse>();

export function enforceStrictNoStoreResponse(res: ServerResponse): void {
  res.setHeader("Cache-Control", STRICT_NO_STORE_VALUE);
  res.setHeader("Pragma", "no-cache");
  if (wrappedNoStoreResponses.has(res)) {
    return;
  }
  wrappedNoStoreResponses.add(res);
  const originalWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  res.writeHead = ((statusCode: number, ...rest: unknown[]): ServerResponse => {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (Array.isArray(arg)) {
        rest[i] = arg.filter(
          (v, idx) =>
            idx % 2 === 1 ||
            (String(v).toLowerCase() !== "cache-control" && String(v).toLowerCase() !== "pragma")
        );
      } else if (typeof arg === "object" && arg !== null) {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(arg as Record<string, unknown>)) {
          const lower = k.toLowerCase();
          if (lower !== "cache-control" && lower !== "pragma") {
            cleaned[k] = v;
          }
        }
        rest[i] = cleaned;
      }
    }
    res.setHeader("Cache-Control", STRICT_NO_STORE_VALUE);
    res.setHeader("Pragma", "no-cache");
    return originalWriteHead(statusCode, ...rest);
  }) as typeof res.writeHead;
}

export interface PaymentGateContext {
  readonly req: IncomingMessage;
  readonly toolName: string;
  readonly packId: PackId | "custom";
  readonly priceUsd: number;
  readonly requestSha256: string;
  readonly snapshotSha256: string;
  readonly method?: string;
  readonly path?: string;
  readonly argumentsObj?: Record<string, unknown>;
  readonly edgeVerified?: boolean;
  readonly signal?: AbortSignal;
  readonly precheck?: () => void;
}

export type PaymentGateResult =
  | {
      readonly action: "allow";
      readonly responseHeaders?: Readonly<Record<string, string>>;
    }
  | {
      readonly action: "tool_error";
      readonly errorName: string;
      readonly message: string;
    }
  | {
      readonly action: "reject";
      readonly statusCode: 400 | 401 | 402 | 429;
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
  readonly apiKeyStore?: ApiKeyStore;
  readonly freeTrialStore?: FreeTrialStore;
  readonly welcomeEmailSender?: WelcomeEmailSender;
  readonly isReady?: () => boolean;
  readonly rateLimiter?: IpRateLimiter;
  readonly rateLimits?: Partial<UnauthenticatedRateLimitConfig> | false;
  readonly createCheckoutSession?: (params: {
    readonly plan: CheckoutPlan;
    readonly priceId: string;
    readonly successUrl: string;
    readonly cancelUrl: string;
    readonly attestedAtUtc: string;
  }) => Promise<string>;
  readonly createBillingPortalSession?: (params: {
    readonly customerId: string;
    readonly returnUrl: string;
  }) => Promise<string>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds maximum allowed size of ${MAX_MCP_BODY_BYTES} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super("Client disconnected before request completed.");
    this.name = "RequestAbortedError";
  }
}

function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number = MAX_MCP_BODY_BYTES
): Promise<Buffer> {
  const rawContentLength = req.headers["content-length"];
  if (rawContentLength !== undefined) {
    const headerValue = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
    const parsedLength = headerValue !== undefined ? Number(headerValue.trim()) : Number.NaN;
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return Promise.reject(new PayloadTooLargeError());
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (!settled) {
        settled = true;
        cleanup();
        const body = Buffer.concat(chunks, totalBytes);
        chunks.length = 0;
        resolve(body);
      }
    };

    const onError = (err: Error): void => {
      if (!settled) {
        settled = true;
        chunks.length = 0;
        cleanup();
        reject(err);
      }
    };

    const onAborted = (): void => {
      if (!settled) {
        settled = true;
        chunks.length = 0;
        cleanup();
        reject(new RequestAbortedError());
      }
    };

    const onClose = (): void => {
      if (!settled && !req.complete) {
        settled = true;
        chunks.length = 0;
        cleanup();
        reject(new RequestAbortedError());
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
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

function hasValidEdgeSecret(req: IncomingMessage, expectedSecret: string): boolean {
  const provided = req.headers["x-edge-secret"];
  if (typeof provided !== "string") {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  return providedBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(providedBuf, expectedBuf);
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

function extractRawHeaderValues(rawHeaders: readonly string[], targetName: string): string[] {
  const lowerTarget = targetName.toLowerCase();
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? "").toLowerCase() === lowerTarget) {
      values.push(rawHeaders[i + 1] ?? "");
    }
  }
  return values;
}

function normalizeHostHeader(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/@\\,]/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const match = /^(\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.exec(trimmed);
    return match?.[1] ?? null;
  }
  const match = /^([a-z0-9.-]+)(?::\d{1,5})?$/.exec(trimmed);
  return match?.[1] ?? null;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function isLoopbackRemote(req: IncomingMessage): boolean {
  const remote = (req.socket?.remoteAddress ?? "").trim().toLowerCase();
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

function isAcceptableMcpAcceptHeader(acceptHeader: string | undefined): boolean {
  if (!acceptHeader || acceptHeader.trim().length === 0) {
    return true;
  }
  const ranges = acceptHeader
    .split(",")
    .map((part) => (part.split(";")[0] ?? "").trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (ranges.length === 0) {
    return true;
  }
  return ranges.some(
    (range) =>
      range === "*/*" ||
      range === "application/*" ||
      range === "application/json" ||
      range === "text/event-stream"
  );
}

function validateMcpAlignmentHeaders(
  rawHeaders: readonly string[],
  msg: Record<string, unknown>,
  toolCallName: string | null,
  rawArgs: Record<string, unknown> | null
): string | null {
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = (rawHeaders[i] ?? "").toLowerCase();
    const val = rawHeaders[i + 1] ?? "";
    if (!key.startsWith("mcp-")) {
      continue;
    }
    if (/[\r\n]/.test(val)) {
      return `Header '${key}' contains forbidden control characters.`;
    }
    if (key === "mcp-method" && typeof msg["method"] === "string" && val.trim() !== msg["method"]) {
      return "Header 'Mcp-Method' does not match JSON-RPC method.";
    }
    if (key === "mcp-name" && toolCallName !== null && val.trim() !== toolCallName) {
      return "Header 'Mcp-Name' does not match tools/call tool name.";
    }
    if (key.startsWith("mcp-param-") && rawArgs !== null) {
      const paramName = key.slice("mcp-param-".length);
      if (!paramName) {
        return "Malformed 'Mcp-Param-' header name.";
      }
      const matchedKey = Object.keys(rawArgs).find((k) => k.toLowerCase() === paramName);
      if (matchedKey === undefined || String(rawArgs[matchedKey]) !== val.trim()) {
        return `Header '${key}' does not match tools/call argument.`;
      }
    }
  }
  return null;
}

export function createPaidMcpHttpServer(deps: PaidMcpServerDeps): Server {
  const {
    config,
    registry,
    snapshotStore,
    paymentGate,
    apiKeyStore,
    freeTrialStore,
    welcomeEmailSender,
    isReady = () => true,
  } = deps;
  const publicBaseParsed = new URL(config.PUBLIC_BASE_URL);
  const allowedHosts = new Set<string>([publicBaseParsed.hostname.toLowerCase()]);
  if (config.ALLOWED_HOSTS) {
    for (const rawEntry of config.ALLOWED_HOSTS.split(",")) {
      const normalized = normalizeHostHeader(rawEntry);
      if (normalized) {
        allowedHosts.add(normalized);
      }
    }
  }
  const allowedOrigins = new Set<string>([publicBaseParsed.origin.toLowerCase()]);
  if (config.ALLOWED_ORIGINS) {
    for (const rawEntry of config.ALLOWED_ORIGINS.split(",")) {
      const trimmed = rawEntry.trim();
      if (trimmed) {
        allowedOrigins.add(new URL(trimmed).origin.toLowerCase());
      }
    }
  }
  const rateLimiter: IpRateLimiter | null =
    deps.rateLimits === false ? null : deps.rateLimiter ?? new InMemoryIpRateLimiter();
  const rateLimitConfig: UnauthenticatedRateLimitConfig = {
    ...DEFAULT_RATE_LIMITS,
    ...(deps.rateLimits === false ? {} : deps.rateLimits),
  };

  function enforceRateLimit(
    req: IncomingMessage,
    res: ServerResponse,
    bucket: "mcp_discovery" | "checkout_success" | "public_pages",
    edgeVerified: boolean = false
  ): boolean {
    if (!rateLimiter) {
      return true;
    }
    const maxRequests =
      bucket === "mcp_discovery"
        ? rateLimitConfig.mcpDiscoveryPerMinute
        : bucket === "checkout_success"
          ? rateLimitConfig.checkoutSuccessPerMinute
          : rateLimitConfig.publicPagesPerMinute;
    const decision = rateLimiter.check(
      bucket,
      extractClientIp(req, { trustEdgeHeaders: edgeVerified }),
      maxRequests,
      rateLimitConfig.windowMs
    );
    if (decision.allowed) {
      return true;
    }
    applySecurityHeaders(res, { noStore: true });
    sendJson(
      res,
      429,
      {
        error: "rate_limit_exceeded",
        message: "Too many requests. Retry after Retry-After seconds.",
      },
      {
        "Retry-After": String(decision.retryAfterSec),
        "X-RateLimit-Limit": String(decision.limit),
        "X-RateLimit-Remaining": "0",
      }
    );
    return false;
  }

  if (config.NODE_ENV === "production" && !paymentGate) {
    throw new Error("Production mode requires a configured paymentGate.");
  }

  function sendPayloadTooLarge(req: IncomingMessage, res: ServerResponse, message: string): void {
    const sock = req.socket;
    res.once("finish", () => {
      // Allow graceful TCP FIN flush from Connection: close before forced teardown so clients read the 413 without RST.
      const destroyTimer = setTimeout(() => {
        if (!req.destroyed) {
          req.destroy();
        }
      }, 200);
      destroyTimer.unref();
      sock?.once("close", () => {
        clearTimeout(destroyTimer);
        if (!req.destroyed) {
          req.destroy();
        }
      });
    });
    sendJson(
      res,
      413,
      { error: "payload_too_large", message },
      { Connection: "close" }
    );
  }

  const webhookStripeClient = config.STRIPE_SECRET_KEY
    ? createZeroRetryStripeClient(config.STRIPE_SECRET_KEY)
    : undefined;
  const fetchCheckoutLineItemPriceIds = webhookStripeClient
    ? async (sessionId: string): Promise<readonly string[]> => {
        const lineItems = await webhookStripeClient.checkout.sessions.listLineItems(sessionId, {
          limit: 10,
        });
        return lineItems.data
          .map((item) => {
            const price = item.price;
            return typeof price === "string" ? price : price?.id ?? "";
          })
          .filter((id) => id.length > 0);
      }
    : undefined;

  getCachedMcpTools(registry);

  const server = createServer((req, res) => {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) {
        controller.abort(new RequestAbortedError());
      }
    });

    void handleRequest(req, res, controller).catch((err: unknown) => {
      if (err instanceof RequestAbortedError || controller.signal.aborted) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }
      const diagnostic = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `${JSON.stringify({ event: "http_unhandled_error", message: diagnostic })}\n`
      );
      if (res.headersSent || res.destroyed || res.writableEnded) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }
      applySecurityHeaders(res, { noStore: true });
      sendJson(res, 500, {
        error: "internal_server_error",
        message: "Internal server error",
      });
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  return server;

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    controller: AbortController
  ): Promise<void> {
    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://localhost");
    } catch {
      applySecurityHeaders(res, { noStore: true });
      sendJson(res, 400, { error: "invalid_request_url" });
      return;
    }
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const edgeVerified = Boolean(
      config.EDGE_ORIGIN_SECRET && hasValidEdgeSecret(req, config.EDGE_ORIGIN_SECRET)
    );

    const rawHostHeaders = extractRawHeaderValues(req.rawHeaders, "host");
    if (rawHostHeaders.length > 1) {
      applySecurityHeaders(res, { noStore: true });
      sendJson(res, 403, { error: "forbidden_host", message: "Duplicate Host headers are forbidden." });
      return;
    }
    if (rawHostHeaders.length === 1) {
      const normalizedHost = normalizeHostHeader(rawHostHeaders[0]!);
      const isTrustedHost =
        normalizedHost !== null &&
        (allowedHosts.has(normalizedHost) ||
          (isLoopbackHost(normalizedHost) &&
            (config.NODE_ENV !== "production" || isLoopbackRemote(req))) ||
          (normalizedHost.endsWith(".run.app") &&
            (edgeVerified || pathname === "/health" || pathname === "/ready")));
      if (!isTrustedHost) {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 403, { error: "forbidden_host", message: "Untrusted Host header." });
        return;
      }
    }

    const rawForwardedHost = req.headers["x-forwarded-host"];
    if (rawForwardedHost !== undefined) {
      const rawFwdValue = Array.isArray(rawForwardedHost) ? rawForwardedHost[0] : rawForwardedHost;
      const firstFwdSegment = rawFwdValue?.split(",")[0] ?? "";
      const normalizedFwdHost = normalizeHostHeader(firstFwdSegment);
      const isTrustedFwdHost =
        normalizedFwdHost !== null &&
        (allowedHosts.has(normalizedFwdHost) ||
          (isLoopbackHost(normalizedFwdHost) &&
            config.NODE_ENV !== "production" &&
            isLoopbackRemote(req)));
      if (!isTrustedFwdHost) {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 403, { error: "forbidden_host", message: "Untrusted X-Forwarded-Host header." });
        return;
      }
    }

    if (
      config.EDGE_ORIGIN_SECRET &&
      pathname !== "/health" &&
      pathname !== "/ready" &&
      !edgeVerified
    ) {
      applySecurityHeaders(res, { noStore: true });
      sendJson(res, 403, {
        error: "forbidden_direct_origin",
        message: "Direct origin access is forbidden.",
      });
      return;
    }

    const rawOriginValues = extractRawHeaderValues(req.rawHeaders, "origin");
    if (
      rawOriginValues.length > 0 &&
      (pathname === "/mcp" || (method === "POST" && pathname !== "/webhooks/stripe"))
    ) {
      const firstOrigin = rawOriginValues[0]?.trim() ?? "";
      let originTrusted = false;
      if (rawOriginValues.length === 1 && firstOrigin.length > 0 && firstOrigin !== "null") {
        let parsedOrigin: URL | null = null;
        if (URL.canParse(firstOrigin)) {
          parsedOrigin = new URL(firstOrigin);
        }
        if (parsedOrigin !== null) {
          const originStr = parsedOrigin.origin.toLowerCase();
          originTrusted =
            allowedOrigins.has(originStr) ||
            (config.NODE_ENV !== "production" &&
              isLoopbackRemote(req) &&
              isLoopbackHost(parsedOrigin.hostname.toLowerCase()));
        }
      }
      if (!originTrusted) {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 403, { error: "forbidden_origin", message: "Untrusted Origin header." });
        return;
      }
    }

    if (pathname === "/") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { contentSecurityPolicy: LANDING_PAGE_CSP });
      const html = renderLandingPage(config, registry, snapshotStore.getMetadata());
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (pathname === "/privacy") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { contentSecurityPolicy: PRIVACY_PAGE_CSP });
      const html = renderPrivacyPage();
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (pathname === "/terms" || pathname === "/refunds" || pathname === "/support") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { contentSecurityPolicy: LEGAL_PAGE_CSP });
      const html =
        pathname === "/terms"
          ? renderTermsPage()
          : pathname === "/refunds"
            ? renderRefundsPage()
            : renderSupportPage();
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (pathname === "/status") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { contentSecurityPolicy: STATUS_PAGE_CSP });
      const html = renderStatusPage(config, registry, snapshotStore.getMetadata(), isReady());
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=60");
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (pathname === "/robots.txt") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      applySecurityHeaders(res);
      const robotsTxt = renderRobotsTxt(config);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : robotsTxt);
      return;
    }

    if (pathname === "/sitemap.xml") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      applySecurityHeaders(res);
      const sitemapXml = renderSitemapXml(config, snapshotStore.getMetadata());
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : sitemapXml);
      return;
    }

    if (pathname === "/try" || pathname === "/uk-cbam-2027") {
      const csp = pathname === "/uk-cbam-2027" ? CBAM_PAGE_CSP : PLAYGROUND_PAGE_CSP;
      if (method === "GET" || method === "HEAD") {
        if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
          return;
        }
        applySecurityHeaders(res, { contentSecurityPolicy: csp });
        const meta = snapshotStore.getMetadata();
        const html =
          pathname === "/uk-cbam-2027"
            ? renderCbamPage({
                config,
                snapshot: meta,
                sectorSummaries: snapshotStore.listCbamSectorSummaries(),
                state: { kind: "idle" },
                formValues: {},
              })
            : renderPlaygroundPage({
                config,
                snapshot: meta,
                state: { kind: "idle" },
                formValues: {},
              });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=300");
        res.end(method === "HEAD" ? undefined : html);
        return;
      }
      if (method !== "POST") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD, POST" });
        return;
      }
      await handleMeteredBrowserForm(req, res, {
        csp,
        edgeVerified,
        parseForm: pathname === "/uk-cbam-2027" ? parseCbamFormParams : parsePlaygroundFormParams,
        renderPage: (state, formValues) => {
          const meta = snapshotStore.getMetadata();
          return pathname === "/uk-cbam-2027"
            ? renderCbamPage({
                config,
                snapshot: meta,
                sectorSummaries: snapshotStore.listCbamSectorSummaries(),
                state,
                formValues,
              })
            : renderPlaygroundPage({
                config,
                snapshot: meta,
                state,
                formValues,
              });
        },
      });
      return;
    }

    if (pathname === "/icon.png" || pathname === "/favicon.ico") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Content-Length", String(ICON_PNG_BYTES.byteLength));
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.end(method === "HEAD" ? undefined : ICON_PNG_BYTES);
      return;
    }

    if (pathname === "/icon.svg") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      res.setHeader("Content-Length", String(ICON_SVG_BYTES.byteLength));
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.end(method === "HEAD" ? undefined : ICON_SVG_BYTES);
      return;
    }

    if (pathname === "/.well-known/glama.json" || pathname === "/mcp/.well-known/glama.json") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(GLAMA_CLAIM_BYTES.byteLength));
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : GLAMA_CLAIM_BYTES);
      return;
    }

    if (pathname === "/.well-known/security.txt" || pathname === "/mcp/.well-known/security.txt") {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Length", String(SECURITY_TXT_BYTES.byteLength));
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : SECURITY_TXT_BYTES);
      return;
    }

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

    if (pathname === "/ready") {
      applySecurityHeaders(res, { noStore: true });
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      if (!isReady()) {
        sendJson(res, 503, { status: "not_ready", reason: "draining" });
        return;
      }
      const meta = snapshotStore.getMetadata();
      sendJson(res, 200, {
        status: "ready",
        snapshotSha256: meta.sqliteSha256,
        builtAtUtc: meta.builtAtUtc,
      });
      return;
    }

    if (pathname === "/llms.txt") {
      if (method !== "GET") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res);
      const body = renderLlmsTxt(config, registry, snapshotStore.getMetadata());
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(body);
      return;
    }

    if (pathname === "/webhooks/stripe") {
      enforceStrictNoStoreResponse(res);
      applySecurityHeaders(res, { noStore: true });
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      if (!config.STRIPE_WEBHOOK_SECRET || !apiKeyStore) {
        sendJson(res, 503, { error: "stripe_webhook_not_configured" });
        return;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await readBoundedBody(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err.message);
          return;
        }
        if (err instanceof RequestAbortedError) {
          return;
        }
        throw err;
      }

      const rawSig = req.headers["stripe-signature"];
      const signatureHeader = Array.isArray(rawSig) ? rawSig[0] : rawSig;
      const webhookResult = await handleStripeWebhook(rawBytes, signatureHeader, {
        webhookSecret: config.STRIPE_WEBHOOK_SECRET,
        apiKeyStore,
        ...(welcomeEmailSender ? { emailSender: welcomeEmailSender } : {}),
        publicBaseUrl: config.PUBLIC_BASE_URL,
        ...(config.STRIPE_PRO_PRICE_ID ? { proPriceId: config.STRIPE_PRO_PRICE_ID } : {}),
        ...(config.STRIPE_CREDIT_PACK_PRICE_ID
          ? { creditPackPriceId: config.STRIPE_CREDIT_PACK_PRICE_ID }
          : {}),
        ...(config.STRIPE_PRO_PAYMENT_LINK_ID
          ? { proPaymentLinkId: config.STRIPE_PRO_PAYMENT_LINK_ID }
          : {}),
        ...(config.STRIPE_CREDIT_PACK_PAYMENT_LINK_ID
          ? { creditPackPaymentLinkId: config.STRIPE_CREDIT_PACK_PAYMENT_LINK_ID }
          : {}),
        ...(fetchCheckoutLineItemPriceIds ? { fetchCheckoutLineItemPriceIds } : {}),
      });
      if (!webhookResult.ok) {
        sendJson(res, 400, { error: webhookResult.error });
        return;
      }
      sendJson(res, 200, {
        received: true,
        action: webhookResult.action,
        ...(webhookResult.emailSent !== undefined ? { emailSent: webhookResult.emailSent } : {}),
      });
      return;
    }

    if (pathname === "/checkout/success") {
      enforceStrictNoStoreResponse(res);
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "checkout_success", edgeVerified)) {
        return;
      }
      const sessionId = parsedUrl.searchParams.get("session_id")?.trim() ?? "";
      if (!STRIPE_CHECKOUT_SESSION_ID_PATTERN.test(sessionId)) {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 400, { error: "invalid_session_id" });
        return;
      }
      if (!apiKeyStore) {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 503, { error: "api_key_store_not_configured" });
        return;
      }
      applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: CHECKOUT_SUCCESS_CSP });
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (method === "HEAD") {
        res.end();
        return;
      }
      const revealResult = await apiKeyStore.revealCheckoutKeyOnce(sessionId);
    const html = renderCheckoutSuccessPage({
        result: revealResult,
        publicBaseUrl: config.PUBLIC_BASE_URL,
      });
      res.end(html);
      return;
    }

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res);
      const body = JSON.stringify(buildProtectedResourceMetadata(config));
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    if (pathname === "/checkout") {
      enforceStrictNoStoreResponse(res);
      const requestedPlan = parsedUrl.searchParams.get("plan");
      const plan: CheckoutPlan = requestedPlan === "credit_pack" ? "credit_pack" : "pro_monthly";
      const cancelled = parsedUrl.searchParams.get("cancelled") === "1";
      const checkoutCsp = buildCheckoutPageCsp(config);
      const turnstileProps = config.TURNSTILE_SITE_KEY
        ? { turnstileSiteKey: config.TURNSTILE_SITE_KEY }
        : {};

      if (method === "GET" || method === "HEAD") {
        if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
          return;
        }
        applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: checkoutCsp });
        const html = renderCheckoutGatePage({ config, plan, cancelled, ...turnstileProps });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(method === "HEAD" ? undefined : html);
        return;
      }

      if (method !== "POST") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD, POST" });
        return;
      }
      if (!enforceRateLimit(req, res, "checkout_success", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: checkoutCsp });
      const contentType = (req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/x-www-form-urlencoded")) {
        sendJson(res, 415, {
          error: "unsupported_media_type",
          message: "POST /checkout requires Content-Type: application/x-www-form-urlencoded.",
        });
        return;
      }
      let rawBytes: Buffer;
      try {
        rawBytes = await readBoundedBody(req, MAX_FORM_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err.message);
          return;
        }
        if (err instanceof RequestAbortedError) {
          return;
        }
        throw err;
      }

      const params = new URLSearchParams(rawBytes.toString("utf8"));
      const postPlan: CheckoutPlan =
        params.get("plan")?.trim() === "credit_pack" ? "credit_pack" : "pro_monthly";

      if (config.TURNSTILE_SECRET_KEY) {
        const turnstileToken = params.get("cf-turnstile-response") ?? "";
        const turnstileResult = await verifyTurnstileToken({
          secretKey: config.TURNSTILE_SECRET_KEY,
          token: turnstileToken,
          remoteIp: extractClientIp(req, { trustEdgeHeaders: edgeVerified }),
          expectedHostname: publicBaseParsed.hostname,
        });
        if (!turnstileResult.ok) {
          res.statusCode = 403;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            renderCheckoutGatePage({
              config,
              plan: postPlan,
              errorMessage:
                "Human verification (Turnstile) failed or timed out. Please complete the verification check and submit again.",
              ...turnstileProps,
            })
          );
          return;
        }
      }

      const attested = params.get("b2b_attestation")?.trim() === "confirmed";
      if (!attested) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          renderCheckoutGatePage({
            config,
            plan: postPlan,
            errorMessage:
              "You must confirm the B2B attestation, renewal disclosure, and legal terms before proceeding to checkout.",
            ...turnstileProps,
          })
        );
        return;
      }

      const publicOrigin = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
      const priceId =
        postPlan === "pro_monthly" ? config.STRIPE_PRO_PRICE_ID : config.STRIPE_CREDIT_PACK_PRICE_ID;
      const attestedAtUtc = new Date().toISOString();
      const clientReferenceId = `b2b_attested_${Date.now()}`;
      if (apiKeyStore?.recordCheckoutConsent) {
        const uaHeader = req.headers["user-agent"];
        await apiKeyStore.recordCheckoutConsent({
          plan: postPlan,
          attestedAtUtc,
          ipHash: hashClientIpDaily(
            extractClientIp(req, { trustEdgeHeaders: edgeVerified }),
            attestedAtUtc.slice(0, 10),
            config.SANDBOX_IP_PEPPER
          ),
          attestationVersion: "b2b_arl_2026_v1",
          clientReferenceId,
          userAgentPreview: sanitizePreview64(typeof uaHeader === "string" ? uaHeader : ""),
        });
      }

      if (priceId && (deps.createCheckoutSession || webhookStripeClient)) {
        const successUrl = `${publicOrigin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
        const cancelUrl = `${publicOrigin}/checkout?plan=${postPlan}&cancelled=1`;
        const redirectUrl = deps.createCheckoutSession
          ? await deps.createCheckoutSession({
              plan: postPlan,
              priceId,
              successUrl,
              cancelUrl,
              attestedAtUtc,
            })
          : (
              await webhookStripeClient!.checkout.sessions.create({
                mode: postPlan === "pro_monthly" ? "subscription" : "payment",
                line_items: [{ price: priceId, quantity: 1 }],
                success_url: successUrl,
                cancel_url: cancelUrl,
                client_reference_id: clientReferenceId,
                metadata: {
                  app: "tariffbench",
                  tier: postPlan,
                  b2b_attestation: "true",
                  b2b_attested_at_utc: attestedAtUtc,
                },
              })
            ).url;

        if (!redirectUrl) {
          sendJson(res, 503, { error: "stripe_checkout_url_unavailable" });
          return;
        }
        res.statusCode = 303;
        res.setHeader("Location", redirectUrl);
        res.end();
        return;
      }

      const paymentLinkRaw =
        postPlan === "pro_monthly" ? config.STRIPE_CHECKOUT_URL : config.STRIPE_CREDIT_PACK_URL;
      if (!paymentLinkRaw) {
        sendJson(res, 503, { error: "stripe_checkout_not_configured" });
        return;
      }
      const redirectDest = new URL(paymentLinkRaw);
      redirectDest.searchParams.set("client_reference_id", clientReferenceId);
      res.statusCode = 303;
      res.setHeader("Location", redirectDest.toString());
      res.end();
      return;
    }

    if (pathname === "/billing") {
      enforceStrictNoStoreResponse(res);
      if (method !== "GET" && method !== "HEAD") {
        applySecurityHeaders(res, { noStore: true });
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!enforceRateLimit(req, res, "public_pages", edgeVerified)) {
        return;
      }
      applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: BILLING_PAGE_CSP });
      const html = renderBillingPortalPage({ config });
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(method === "HEAD" ? undefined : html);
      return;
    }

    if (pathname === "/billing/portal") {
      enforceStrictNoStoreResponse(res);
      applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: BILLING_PAGE_CSP });
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      if (!enforceRateLimit(req, res, "checkout_success", edgeVerified)) {
        return;
      }
      const contentType = (req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/x-www-form-urlencoded")) {
        sendJson(res, 415, {
          error: "unsupported_media_type",
          message: "POST /billing/portal requires Content-Type: application/x-www-form-urlencoded.",
        });
        return;
      }
      let rawBytes: Buffer;
      try {
        rawBytes = await readBoundedBody(req, MAX_FORM_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err.message);
          return;
        }
        if (err instanceof RequestAbortedError) {
          return;
        }
        throw err;
      }

      const params = new URLSearchParams(rawBytes.toString("utf8"));
      const rawKey = params.get("apiKey")?.trim() ?? "";
      if (!apiKeyStore) {
        if (config.STRIPE_BILLING_PORTAL_URL) {
          res.statusCode = 303;
          res.setHeader("Location", config.STRIPE_BILLING_PORTAL_URL);
          res.end();
          return;
        }
        sendJson(res, 503, { error: "billing_portal_not_configured" });
        return;
      }

      const account = await apiKeyStore.lookupBillingAccountByApiKey(rawKey);
      if (!account.found) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          renderBillingPortalPage({
            config,
            errorMessage:
              "API key was not recognised. Paste your full pmcp_live_ key or use the hosted Stripe Customer Portal email login below.",
          })
        );
        return;
      }

      const returnUrl = `${config.PUBLIC_BASE_URL.replace(/\/+$/, "")}/billing`;
      if (account.stripeCustomerId && (deps.createBillingPortalSession || webhookStripeClient)) {
        const portalUrl = deps.createBillingPortalSession
          ? await deps.createBillingPortalSession({
              customerId: account.stripeCustomerId,
              returnUrl,
            })
          : (
              await webhookStripeClient!.billingPortal.sessions.create({
                customer: account.stripeCustomerId,
                return_url: returnUrl,
              })
            ).url;
        res.statusCode = 303;
        res.setHeader("Location", portalUrl);
        res.end();
        return;
      }

      if (config.STRIPE_BILLING_PORTAL_URL) {
        res.statusCode = 303;
        res.setHeader("Location", config.STRIPE_BILLING_PORTAL_URL);
        res.end();
        return;
      }

      res.statusCode = 503;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        renderBillingPortalPage({
          config,
          errorMessage:
            "Self-service Stripe Billing Portal is not configured in this environment. Email ops@hgn.industries for immediate cancellation.",
        })
      );
      return;
    }

    if (pathname === "/mcp") {
      enforceStrictNoStoreResponse(res);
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

      const rawContentType = req.headers["content-type"] ?? "";
      const mediaType = (rawContentType.split(";")[0] ?? "").trim().toLowerCase();
      if (mediaType !== "application/json") {
        sendJson(res, 415, {
          error: "unsupported_media_type",
          message: "POST /mcp requires Content-Type: application/json.",
        });
        return;
      }

      const acceptAllowsMcp = isAcceptableMcpAcceptHeader(req.headers.accept);
      const acceptPrefersHtml = prefersHtmlResponse(req.headers.accept);
      if (!acceptAllowsMcp && !acceptPrefersHtml) {
        sendJson(res, 406, {
          error: "not_acceptable",
          message: "Accept header must permit application/json or text/event-stream.",
        });
        return;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await readBoundedBody(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err.message);
          return;
        }
        if (err instanceof RequestAbortedError) {
          return;
        }
        throw err;
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBytes.toString("utf8")) as unknown;
      } catch {
        if (!enforceRateLimit(req, res, "mcp_discovery", edgeVerified)) {
          return;
        }
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON payload." },
        });
        return;
      }

      if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
        if (!enforceRateLimit(req, res, "mcp_discovery", edgeVerified)) {
          return;
        }
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: Array.isArray(parsedBody)
              ? "JSON-RPC batch requests are not supported."
              : "JSON-RPC payload must be a JSON object.",
          },
        });
        return;
      }

      const rpcMsg = parsedBody as Record<string, unknown>;
      if (typeof rpcMsg["method"] !== "string" && ("result" in rpcMsg || "error" in rpcMsg)) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Client JSON-RPC responses are not accepted on POST /mcp.",
          },
        });
        return;
      }

      const toolCallName = extractToolCallName(parsedBody);
      const rawParams = rpcMsg["params"];
      const rawArgsObj =
        toolCallName !== null &&
        typeof rawParams === "object" &&
        rawParams !== null &&
        !Array.isArray(rawParams) &&
        typeof (rawParams as Record<string, unknown>)["arguments"] === "object" &&
        (rawParams as Record<string, unknown>)["arguments"] !== null &&
        !Array.isArray((rawParams as Record<string, unknown>)["arguments"])
          ? ((rawParams as Record<string, unknown>)["arguments"] as Record<string, unknown>)
          : {};

      const mcpHeaderError = validateMcpAlignmentHeaders(
        req.rawHeaders,
        rpcMsg,
        toolCallName,
        toolCallName !== null ? rawArgsObj : null
      );
      if (mcpHeaderError !== null) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: mcpHeaderError },
        });
        return;
      }

      const isNotification =
        typeof rpcMsg["method"] === "string" &&
        (!Object.prototype.hasOwnProperty.call(rpcMsg, "id") || rpcMsg["id"] === undefined);
      if (isNotification) {
        if (!enforceRateLimit(req, res, "mcp_discovery", edgeVerified)) {
          return;
        }
        if (!acceptAllowsMcp) {
          sendJson(res, 406, {
            error: "not_acceptable",
            message: "Accept header must permit application/json or text/event-stream.",
          });
          return;
        }
        res.statusCode = 202;
        res.end();
        return;
      }

      if (toolCallName === null) {
        if (!acceptAllowsMcp) {
          sendJson(res, 406, {
            error: "not_acceptable",
            message: "Accept header must permit application/json or text/event-stream.",
          });
          return;
        }
        if (!enforceRateLimit(req, res, "mcp_discovery", edgeVerified)) {
          return;
        }
      }
      if (toolCallName !== null) {
        const msg = parsedBody as Record<string, unknown>;
        const rawId = msg["id"];
        const reqId =
          typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;

        if (!toolCallName || !registry.has(toolCallName)) {
          if (!enforceRateLimit(req, res, "mcp_discovery", edgeVerified)) {
            return;
          }
          sendJson(res, 404, {
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32602,
              message: `Unknown deterministic tool '${sanitizePreview64(toolCallName)}'.`,
            },
          });
          return;
        }

        if (msg["jsonrpc"] !== "2.0" || (typeof rawId !== "string" && typeof rawId !== "number")) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32600,
              message: "Invalid JSON-RPC 2.0 tools/call request.",
            },
          });
          return;
        }

        const tool = registry.getTool(toolCallName);
        const params = msg["params"] as Record<string, unknown>;
        const rawArgs = params["arguments"] ?? {};
        const validation = tool.inputSchema.safeParse(rawArgs);
        if (!validation.success) {
          const firstIssue = validation.error.issues[0];
          const issuePointer = firstIssue ? `/${firstIssue.path.join("/")}` : "/";
          const safeMessage = formatSafeValidationError(
            "invalid_arguments",
            issuePointer,
            firstIssue?.message ?? "Invalid tool arguments."
          );
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqId,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: validation.error.name,
                    message: safeMessage,
                  }),
                },
              ],
            },
          });
          return;
        }

        if (paymentGate) {
          const requestSha256 = createHash("sha256").update(rawBytes).digest("hex");
          const toolPrecheck = tool.precheck;
          const gateResult = await paymentGate({
            req,
            toolName: tool.name,
            packId: tool.packId ?? "custom",
            priceUsd: tool.priceUsd,
            requestSha256,
            snapshotSha256: snapshotStore.getMetadata().sqliteSha256,
            method,
            path: pathname,
            argumentsObj: validation.data as Record<string, unknown>,
            edgeVerified,
            signal: controller.signal,
            ...(toolPrecheck ? { precheck: () => toolPrecheck(validation.data) } : {}),
          });

          if (res.destroyed || res.closed || controller.signal.aborted) {
            return;
          }

          if (gateResult.action === "tool_error") {
            sendJson(
              res,
              200,
              {
                jsonrpc: "2.0",
                id: reqId,
                result: {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        error: gateResult.errorName,
                        message: gateResult.message,
                      }),
                    },
                  ],
                },
              },
              { "X-Tariffbench-Billed": "false" }
            );
            return;
          }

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

      if (res.destroyed || res.closed || controller.signal.aborted) {
        return;
      }

      if (!acceptAllowsMcp) {
        sendJson(res, 406, {
          error: "not_acceptable",
          message: "Accept header must permit application/json or text/event-stream.",
        });
        return;
      }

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

  async function handleMeteredBrowserForm(
    req: IncomingMessage,
    res: ServerResponse,
    options: {
      readonly csp: string;
      readonly edgeVerified: boolean;
      readonly parseForm: (params: URLSearchParams) => {
        readonly toolName: string;
        readonly rawArgs: Record<string, unknown>;
      };
      readonly renderPage: (
        state: SandboxExecutionState,
        formValues: Readonly<Record<string, string>>
      ) => string;
    }
  ): Promise<void> {
    applySecurityHeaders(res, { noStore: true, contentSecurityPolicy: options.csp });

    const contentType = (req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith("application/x-www-form-urlencoded")) {
      sendJson(res, 415, {
        error: "unsupported_media_type",
        message: "POST form requires Content-Type: application/x-www-form-urlencoded.",
      });
      return;
    }

    let rawBytes: Buffer;
    try {
      rawBytes = await readBoundedBody(req, MAX_FORM_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendPayloadTooLarge(req, res, err.message);
        return;
      }
      if (err instanceof RequestAbortedError) {
        return;
      }
      throw err;
    }

    const params = new URLSearchParams(rawBytes.toString("utf8"));
    const formValues = Object.fromEntries(params.entries());

    let state: SandboxExecutionState;
    if (!freeTrialStore || config.FREE_TRIAL_DAILY_LIMIT <= 0) {
      state = {
        kind: "disabled",
        message: "Interactive free sandbox is disabled on this server.",
      };
    } else {
      const { toolName, rawArgs } = options.parseForm(params);
      if (!registry.has(toolName)) {
        state = {
          kind: "validation_error",
          toolName,
          message: `Unknown sandbox tool '${toolName}'.`,
        };
      } else {
        const tool = registry.getTool(toolName);
        const validation = tool.inputSchema.safeParse(rawArgs);
        if (!validation.success) {
          const detail =
            validation.error.issues.map((issue) => issue.message).join("; ") ||
            validation.error.message;
          state = { kind: "validation_error", toolName, message: detail };
        } else {
          try {
            const toolPrecheck = tool.precheck;
            const trial = await freeTrialStore.consumeTrialCall({
              clientIp: extractClientIp(req, { trustEdgeHeaders: options.edgeVerified }),
              toolName,
              priceUsd: tool.priceUsd,
              dailyIpLimit: config.FREE_TRIAL_DAILY_LIMIT,
              globalDailyCap: config.FREE_TRIAL_GLOBAL_DAILY_CAP,
              ...(toolPrecheck ? { precheck: () => toolPrecheck(validation.data) } : {}),
            });
            if (!trial.ok) {
              state = { kind: "quota_exceeded", toolName, message: trial.reason };
            } else {
              const result = await registry.invoke(toolName, validation.data);
              state = {
                kind: "success",
                toolName,
                args: validation.data as Record<string, unknown>,
                result,
                trialRemaining: trial.trialRemaining,
                dailyLimit: trial.dailyLimit,
              };
            }
          } catch (err: unknown) {
            if (err instanceof SnapshotMissError) {
              state = {
                kind: "validation_error",
                toolName,
                message: `No snapshot record found for '${err.lookupKey}' in '${err.domain}'.`,
              };
            } else if (err instanceof CurrencyMismatchError) {
              state = {
                kind: "validation_error",
                toolName,
                message: err.message,
              };
            } else {
              throw err;
            }
          }
        }
      }
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(options.renderPage(state, formValues));
  }
}
