import type { ZodType } from "zod";

const FATAL_HTTP_STATUSES = new Set([400, 401, 403]);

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

export interface StrictFetchOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly fetchImpl?: typeof fetch;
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

  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchFn = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    const reqInit: RequestInit = {
      method: options.method ?? "GET",
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (options.headers) {
      reqInit.headers = options.headers;
    }
    if (options.body !== undefined) {
      reqInit.body = options.body;
    }
    response = await fetchFn(url, reqInit);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new UpstreamTimeoutError(url, timeoutMs);
    }
    throw error;
  }

  if (FATAL_HTTP_STATUSES.has(response.status) || !response.ok) {
    const text = (await response.text()).slice(0, 300);
    throw new FatalUpstreamHttpError(url, response.status, text);
  }

  const jsonPayload = (await response.json()) as unknown;
  return responseSchema.parse(jsonPayload);
}
