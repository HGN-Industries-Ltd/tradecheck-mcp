import type { ServerResponse } from "node:http";

export interface SecurityHeaderOptions {
  readonly noStore?: boolean;
}

export function applySecurityHeaders(
  res: ServerResponse,
  options: SecurityHeaderOptions = {}
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (options.noStore) {
    res.setHeader("Cache-Control", "no-store");
  }
}
