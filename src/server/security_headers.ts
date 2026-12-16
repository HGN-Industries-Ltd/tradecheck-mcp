import type { ServerResponse } from "node:http";

export interface SecurityHeaderOptions {
  readonly noStore?: boolean;
  readonly contentSecurityPolicy?: string;
}

export function applySecurityHeaders(
  res: ServerResponse,
  options: SecurityHeaderOptions = {}
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    options.contentSecurityPolicy ?? "default-src 'none'; frame-ancestors 'none'"
  );
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (options.noStore) {
    res.setHeader(
      "Cache-Control",
      "private, no-store, no-cache, max-age=0, must-revalidate"
    );
    res.setHeader("Pragma", "no-cache");
  }
}
