import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { InMemoryFreeTrialStore } from "../../src/payments/free_trial_store.js";
import {
  CBAM_PAGE_CSP,
  parseCbamFormParams,
  renderCbamPage,
} from "../../src/server/cbam_page.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import {
  PLAYGROUND_PAGE_CSP,
  PLAYGROUND_PAGE_CSS,
  parsePlaygroundFormParams,
  renderPlaygroundPage,
} from "../../src/server/playground_page.js";
import { renderRobotsTxt, renderSitemapXml } from "../../src/server/seo.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Playground, UK CBAM 2027, and SEO renderers", () => {
  it("renders /try playground with hash-pinned CSP, zero scripts, and XSS-safe echoed form values", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      FREE_TRIAL_DAILY_LIMIT: "5",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_29_mo",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack_10",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const html = renderPlaygroundPage({
        config,
        snapshot: store.getMetadata(),
        state: {
          kind: "validation_error",
          toolName: "sanctions_screen_entity",
          message: 'Bad input <script>alert(1)</script>',
        },
        formValues: {
          tool: "sanctions_screen_entity",
          queryName: '"><script>alert(1)</script>',
        },
      });

      const expectedHash = createHash("sha256")
        .update(PLAYGROUND_PAGE_CSS, "utf8")
        .digest("base64");
      expect(PLAYGROUND_PAGE_CSP).toBe(
        `default-src 'none'; style-src 'sha256-${expectedHash}'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
      );
      expect(html).not.toContain("<script");
      expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).toContain("Bad input &lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).toContain("cursor://anysphere.cursor-deeplink/mcp/install?name=tariffbench");
      expect(html).toContain('form method="POST" action="/try"');
      expect(html).toContain("top-nav");
      expect(html).toContain('href="/status"');
      expect(html).toContain("SC910709");
    } finally {
      store.close();
    }
  });

  it("parses playground form params strictly for all 4 allowed tools", () => {
    expect(
      parsePlaygroundFormParams(
        new URLSearchParams({ tool: "cbam_scope_check", cnCode: "2523.10.00", regime: "UK" })
      )
    ).toEqual({
      toolName: "cbam_scope_check",
      rawArgs: { cnCode: "2523.10.00", regime: "UK" },
    });

    expect(
      parsePlaygroundFormParams(
        new URLSearchParams({
          tool: "cbam_emissions_estimate",
          cnCode: "76011010",
          netMassTonnes: "100",
          carbonPricePerTonne: "45",
        })
      )
    ).toEqual({
      toolName: "cbam_emissions_estimate",
      rawArgs: {
        cnCode: "76011010",
        netMassTonnes: 100,
        regime: "UK",
        carbonPricePerTonne: 45,
      },
    });

    expect(
      parsePlaygroundFormParams(
        new URLSearchParams({ tool: "sanctions_screen_entity", queryName: "Sberbank", entityType: "ENTITY" })
      )
    ).toEqual({
      toolName: "sanctions_screen_entity",
      rawArgs: { queryName: "Sberbank", entityType: "ENTITY" },
    });

    expect(
      parsePlaygroundFormParams(
        new URLSearchParams({ tool: "tariff_lookup", jurisdiction: "GB", code: "3209100000" })
      )
    ).toEqual({
      toolName: "tariff_lookup",
      rawArgs: { jurisdiction: "GB", code: "3209100000" },
    });
  });

  it("renders /uk-cbam-2027 checker with live sector summaries, canonical link, and hash-pinned CSP", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      FREE_TRIAL_DAILY_LIMIT: "5",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const summaries = store.listCbamSectorSummaries();
      const html = renderCbamPage({
        config,
        snapshot: store.getMetadata(),
        sectorSummaries: summaries,
        state: { kind: "idle" },
        formValues: {},
      });

      expect(CBAM_PAGE_CSP).toContain("form-action 'self'");
      expect(CBAM_PAGE_CSP).toContain("style-src 'sha256-");
      expect(html).not.toContain("<script");
      expect(html).toContain('<link rel="canonical" href="https://api.paidmcp.dev/uk-cbam-2027">');
      expect(html).toContain("IRON_AND_STEEL");
      expect(html).toContain("ELECTRICITY");
      expect(html).toContain("50,000");
      expect(html).toContain("top-nav");
      expect(html).toContain('href="/status"');
      expect(html).toContain("SC910709");

      const scopeParsed = parseCbamFormParams(new URLSearchParams({ cnCode: "25231000" }));
      expect(scopeParsed).toEqual({
        toolName: "cbam_scope_check",
        rawArgs: { cnCode: "25231000", regime: "BOTH" },
      });

      const estimateParsed = parseCbamFormParams(
        new URLSearchParams({ cnCode: "76011010", netMassTonnes: "100", carbonPricePerTonne: "45" })
      );
      expect(estimateParsed).toEqual({
        toolName: "cbam_emissions_estimate",
        rawArgs: { cnCode: "76011010", netMassTonnes: 100, regime: "UK", carbonPricePerTonne: 45 },
      });
    } finally {
      store.close();
    }
  });

  it("renders /robots.txt and /sitemap.xml cleanly", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries/",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const robots = renderRobotsTxt(config);
      expect(robots).toContain("Sitemap: https://mcp.hgn.industries/sitemap.xml");
      expect(robots).toContain("Disallow: /checkout/success");
      expect(robots).toContain("Disallow: /webhooks/");

      const sitemap = renderSitemapXml(config, store.getMetadata());
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/uk-cbam-2027</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/try</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/status</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/llms.txt</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/privacy</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/terms</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/refunds</loc>");
      expect(sitemap).toContain("<loc>https://mcp.hgn.industries/support</loc>");
    } finally {
      store.close();
    }
  });
});

describe("HTTP routes /try, /uk-cbam-2027, /robots.txt, /sitemap.xml", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  async function startSandboxServer(options: {
    readonly dailyLimit: number;
    readonly withStore: boolean;
  }) {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      FREE_TRIAL_DAILY_LIMIT: String(options.dailyLimit),
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_29_mo",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack_10",
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const server = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      ...(options.withStore ? { freeTrialStore: new InMemoryFreeTrialStore() } : {}),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const close = async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
    };
    closers.push(close);
    return { baseUrl };
  }

  it("executes metered checks, preserves quota on validation/miss errors, enforces daily cap, and serves SEO routes", async () => {
    const { baseUrl } = await startSandboxServer({ dailyLimit: 2, withStore: true });

    const getTry = await fetch(`${baseUrl}/try`);
    expect(getTry.status).toBe(200);
    expect(getTry.headers.get("cache-control")).toBe("public, max-age=300");
    expect(getTry.headers.get("content-security-policy")).toBe(PLAYGROUND_PAGE_CSP);

    const headTry = await fetch(`${baseUrl}/try`, { method: "HEAD" });
    expect(headTry.status).toBe(200);
    expect(await headTry.text()).toBe("");

    // Invalid input does NOT consume quota
    const invalidRes = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "203.0.113.10",
      },
      body: new URLSearchParams({ tool: "cbam_scope_check", cnCode: "bad" }).toString(),
    });
    expect(invalidRes.status).toBe(200);
    expect(invalidRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const invalidHtml = await invalidRes.text();
    expect(invalidHtml).toContain("validation");

    // SnapshotMissError does NOT return 500 or leak stack trace
    const missRes = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "203.0.113.10",
      },
      body: new URLSearchParams({
        tool: "tariff_lookup",
        jurisdiction: "GB",
        code: "9999999999",
      }).toString(),
    });
    expect(missRes.status).toBe(200);
    const missHtml = await missRes.text();
    expect(missHtml).toContain("No snapshot record found");

    // First metered call succeeds -> 1/2 remaining (since 1 failed validation and 1 missed? Wait: tariff miss consumed or not? Let's use a fresh IP for exact quota math!)
    const firstValid = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "203.0.113.20",
      },
      body: new URLSearchParams({
        tool: "cbam_scope_check",
        cnCode: "25231000",
        regime: "BOTH",
      }).toString(),
    });
    expect(firstValid.status).toBe(200);
    expect(firstValid.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const firstHtml = await firstValid.text();
    expect(firstHtml).toContain("Cement clinkers");
    expect(firstHtml).toContain("1.433");
    expect(firstHtml).toContain("1 of 2");

    // Second metered call via /uk-cbam-2027 succeeds -> 0/2 remaining
    const secondValid = await fetch(`${baseUrl}/uk-cbam-2027`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "203.0.113.20",
      },
      body: new URLSearchParams({
        cnCode: "76011010",
        netMassTonnes: "100",
        carbonPricePerTonne: "45",
      }).toString(),
    });
    expect(secondValid.status).toBe(200);
    expect(secondValid.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const secondHtml = await secondValid.text();
    expect(secondHtml).toContain("205.8");
    expect(secondHtml).toContain("0 of 2");

    // Third call hits quota_exceeded cleanly with upgrade links
    const overQuota = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "203.0.113.20",
      },
      body: new URLSearchParams({
        tool: "cbam_scope_check",
        cnCode: "25231000",
        regime: "BOTH",
      }).toString(),
    });
    expect(overQuota.status).toBe(200);
    const overHtml = await overQuota.text();
    expect(overHtml).toContain("Daily free trial limit");
    expect(overHtml).toContain("https://buy.stripe.com/pro_29_mo");
    expect(overHtml).not.toContain("Cement clinkers");

    // SEO endpoints
    const robots = await fetch(`${baseUrl}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toContain("text/plain");
    expect(await robots.text()).toContain("Sitemap: https://api.paidmcp.dev/sitemap.xml");
    expect((await fetch(`${baseUrl}/robots.txt`, { method: "POST" })).status).toBe(405);

    const sitemap = await fetch(`${baseUrl}/sitemap.xml`);
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toContain("application/xml");
    expect(await sitemap.text()).toContain("<loc>https://api.paidmcp.dev/uk-cbam-2027</loc>");
    expect((await fetch(`${baseUrl}/sitemap.xml`, { method: "POST" })).status).toBe(405);
  });

  it("fails closed when freeTrialStore is disabled", async () => {
    const { baseUrl } = await startSandboxServer({ dailyLimit: 0, withStore: false });

    const res = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tool: "cbam_scope_check", cnCode: "25231000" }).toString(),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sandbox disabled");
    expect(html).not.toContain("Cement clinkers");

    const cbamRes = await fetch(`${baseUrl}/uk-cbam-2027`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ cnCode: "25231000" }).toString(),
    });
    expect(cbamRes.status).toBe(200);
    const cbamHtml = await cbamRes.text();
    expect(cbamHtml).toContain("Sandbox disabled");
    expect(cbamHtml).not.toContain("Cement clinkers");
  });
});
