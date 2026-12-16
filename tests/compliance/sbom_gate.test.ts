import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateNodeLockfile,
  evaluatePythonPyproject,
  runComplianceGate,
} from "../../scripts/check_sbom_and_licenses.mjs";

describe("CI/CD SBOM & Copyleft License Gate (COMP-IP-11)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores root package AGPL-3.0-only license while scanning all production/transitive npm dependencies", () => {
    const mockLock = {
      name: "tariffbench-mcp",
      packages: {
        "": { name: "tariffbench-mcp", version: "0.2.1", license: "AGPL-3.0-only" },
        "node_modules/zod": { version: "4.6.7", license: "MIT" },
        "node_modules/stripe": { version: "23.2.0", license: "MIT" },
        "node_modules/ajv": { version: "8.20.0", license: "MIT", dev: false },
      },
    };
    const result = evaluateNodeLockfile(mockLock);
    expect(result.blocked).toEqual([]);
    expect(result.components.map((c) => c.name)).toEqual(["ajv", "stripe", "zod"]);
  });

  it("rejects direct and transitive AGPL-3.0*, SSPL*, BSL-1.1, BUSL-1.1, and Commons Clause dependencies", () => {
    for (const badLicense of [
      "AGPL-3.0-only",
      "AGPL-3.0-or-later",
      "SSPL-1.0",
      "BSL-1.1",
      "BUSL-1.1",
      "MIT AND Commons-Clause",
    ]) {
      const res = evaluateNodeLockfile({
        name: "app",
        packages: {
          "": { name: "app", version: "1.0.0", license: "AGPL-3.0-only" },
          "node_modules/foo/node_modules/evil-dep": { version: "1.2.3", license: badLicense },
        },
      });
      expect(res.blocked).toHaveLength(1);
      expect(res.blocked[0]?.name).toBe("evil-dep");
    }
  });

  it("parses supervisor/pyproject.toml dependencies cleanly", () => {
    const pyproject = `
[project]
name = "paidmcp-supervisor"
dependencies = [
  "httpx>=0.28.1",
  "pydantic>=2.10.6",
]
[project.optional-dependencies]
dev = ["pytest>=8.3.4"]
`;
    const deps = evaluatePythonPyproject(pyproject);
    expect(deps.map((d) => d.name)).toEqual(["httpx", "pydantic", "pytest"]);
  });

  it("generates valid CycloneDX 1.5 bom.cdx.json and THIRD_PARTY_NOTICES.txt for Tariffbench MCP repo with 0 blocked deps", () => {
    const outDir = mkdtempSync(join(tmpdir(), "paidmcp-sbom-"));
    dirs.push(outDir);

    const summary = runComplianceGate({
      repoRoot: process.cwd(),
      outputDir: outDir,
    });
    expect(summary.blockedCount).toBe(0);
    expect(summary.componentCount).toBeGreaterThan(20);
    expect(existsSync(summary.sbomPath)).toBe(true);
    expect(existsSync(summary.noticesPath)).toBe(true);

    const bom = JSON.parse(readFileSync(summary.sbomPath, "utf8")) as {
      bomFormat: string;
      specVersion: string;
      components: unknown[];
    };
    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.specVersion).toBe("1.5");
    expect(bom.components.length).toBeGreaterThan(20);

    const notices = readFileSync(summary.noticesPath, "utf8");
    expect(notices).toContain("THIRD-PARTY SOFTWARE NOTICES");
    expect(notices).toContain("zod");

    // Verify fails loudly if a synthetic lockfile has SSPL-1.0
    const badRepo = mkdtempSync(join(tmpdir(), "paidmcp-bad-sbom-"));
    dirs.push(badRepo);
    writeFileSync(
      join(badRepo, "package-lock.json"),
      JSON.stringify({
        name: "bad",
        packages: {
          "": { name: "bad", version: "1.0.0" },
          "node_modules/badpkg": { version: "0.1.0", license: "SSPL-1.0" },
        },
      }),
      "utf8"
    );
    expect(() => runComplianceGate({ repoRoot: badRepo, outputDir: outDir })).toThrow(/Blocked/);
  });
});
