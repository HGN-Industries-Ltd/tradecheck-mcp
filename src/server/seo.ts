import type { AppConfig } from "../config.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderRobotsTxt(config: AppConfig): string {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return [
    "User-agent: *",
    "Allow: /",
    "Disallow: /billing/portal",
    "Disallow: /checkout/success",
    "Disallow: /webhooks/",
    "",
    `Sitemap: ${baseUrl}/sitemap.xml`,
    "",
  ].join("\n");
}

export function renderSitemapXml(config: AppConfig, snapshot: SnapshotManifest): string {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const lastModDate = snapshot.builtAtUtc.slice(0, 10);
  const urls: ReadonlyArray<{ readonly path: string; readonly priority: string }> = [
    { path: "/", priority: "1.0" },
    { path: "/uk-cbam-2027", priority: "0.9" },
    { path: "/try", priority: "0.8" },
    { path: "/status", priority: "0.6" },
    { path: "/llms.txt", priority: "0.7" },
    { path: "/privacy", priority: "0.5" },
    { path: "/terms", priority: "0.4" },
    { path: "/refunds", priority: "0.4" },
    { path: "/support", priority: "0.4" },
  ];

  const items = urls
    .map(
      ({ path, priority }) =>
        `  <url>\n    <loc>${escapeXml(`${baseUrl}${path}`)}</loc>\n    <lastmod>${escapeXml(lastModDate)}</lastmod>\n    <priority>${priority}</priority>\n  </url>`
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`;
}
