import type { ZodType } from "zod";

const FATAL_HTTP_STATUSES = new Set([400, 401, 403]);
export const MAX_UPSTREAM_RESPONSE_BYTES = 65_536;

export class FatalUpstreamHttpError extends Error {
  readonly statusCode: number;
  readonly url: string;
  readonly bodySnippet: string;

  constructor(url: string, statusCode: number, bodySnippet: string) {
    super(`Upstream HTTP ${statusCode} from '${url}': ${bodySnippet}`);
    this.name = "FatalUpstreamHttpError";
    this.statusCode = statusCode;
    this.url = url;
    this.bodySnippet = bodySnippet;
  }
}

export class UpstreamTimeoutError extends Error {
  readonly url: string;
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs: number) {
    super(`Upstream request to '${url}' timed out after ${timeoutMs}ms.`);
    this.name = "UpstreamTimeoutError";
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

export class UpstreamResponseTooLargeError extends Error {
  readonly url: string;
  readonly maxBytes: number;

  constructor(url: string, maxBytes: number) {
    super(`Upstream response from '${url}' exceeded maximum allowed size of ${maxBytes} bytes.`);
    this.name = "UpstreamResponseTooLargeError";
    this.url = url;
    this.maxBytes = maxBytes;
  }
}

export interface StrictFetchOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

async function readBoundedResponseText(
  response: Response,
  url: string,
  maxBytes: number
): Promise<string> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    const parsedLength = Number(rawContentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      if (response.body && !response.bodyUsed) {
        await response.body.cancel();
      }
      throw new UpstreamResponseTooLargeError(url, maxBytes);
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new UpstreamResponseTooLargeError(url, maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      chunks.length = 0;
      await reader.cancel();
      throw new UpstreamResponseTooLargeError(url, maxBytes);
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export async function strictFetchJson<T>(
  url: string,
  options: StrictFetchOptions,
  responseSchema: ZodType<T>
): Promise<T> {
  const maxRetries = options.maxRetries ?? 0;
  if (maxRetries !== 0) {
    throw new Error(`HTTP_MAX_RETRIES must be 0; got ${maxRetries}.`);
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }

  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  let response: Response;
  try {
    const reqInit: RequestInit = {
      method: options.method ?? "GET",
      redirect: "error",
      signal: effectiveSignal,
    };
    if (options.headers) {
      reqInit.headers = options.headers;
    }
    if (options.body !== undefined) {
      reqInit.body = options.body;
    }
    response = await fetchFn(url, reqInit);
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new UpstreamTimeoutError(url, timeoutMs);
    }
    throw error;
  }

  const rawText = await readBoundedResponseText(response, url, MAX_UPSTREAM_RESPONSE_BYTES);
  if (FATAL_HTTP_STATUSES.has(response.status) || !response.ok) {
    throw new FatalUpstreamHttpError(url, response.status, rawText.slice(0, 300));
  }

  const jsonPayload = JSON.parse(rawText) as unknown;
  return responseSchema.parse(jsonPayload);
}
