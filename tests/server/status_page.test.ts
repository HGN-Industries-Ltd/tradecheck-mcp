import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import {
  STATUS_PAGE_CSP,
  STATUS_PAGE_CSS,
  renderStatusPage,
} from "../../src/server/status_page.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("renderStatusPage", () => {
  it("renders operational status, live snapshot checksum, dataset row counts, pack table, and hash-pinned CSP", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      GCP_REGION: "europe-west2",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const snapshot = store.getMetadata();
      const html = renderStatusPage(config, registry, snapshot, true);

      expect(html).toContain("<!DOCTYPE html>");
      expect(html).toContain("Tariffbench MCP");
      expect(html).toContain("Operational");
      expect(html).toContain("SC910709");
      expect(html).toContain(snapshot.builtAtUtc);
      expect(html).toContain(snapshot.sqliteSha256);
      expect(html).toContain(snapshot.schemaVersion);
      expect(html).toContain(`${registry.listTools().length} tools`);
      for (const pack of config.ACTIVE_PACKS) {
        expect(html).toContain(pack);
      }
      expect(html).toContain("UK CBAM 2027");
      expect(html).toContain('href="/health"');
      expect(html).toContain('href="/ready"');
      expect(html).toContain('href="/llms.txt"');
      expect(html).toContain("top-nav");
      expect(html).toContain('aria-current="page"');
      expect(html).not.toContain("<script");

      const expectedHash = createHash("sha256")
        .update(STATUS_PAGE_CSS, "utf8")
        .digest("base64");
      expect(STATUS_PAGE_CSP).toBe(
        `default-src 'none'; style-src 'sha256-${expectedHash}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
      );
      expect(STATUS_PAGE_CSP).not.toContain("unsafe-inline");
    } finally {
      store.close();
    }
  });

  it("renders draining state when not ready and escapes dynamic snapshot/config fields", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: 'https://mcp.hgn.industries/?x=<script>alert(1)</script>',
    });
    const registry = new DeterministicToolRegistry();
    const html = renderStatusPage(
      config,
      registry,
      {
        schemaVersion: "v1<img src=x onerror=alert(1)>",
        builtAtUtc: "2026-12-08T00:00:00Z",
        sqliteSha256: "bad<script>sha",
        rowCounts: {},
      },
      false
    );

    expect(html).toContain("Draining");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("v1&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("bad&lt;script&gt;sha");
  });
});
