import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const BLOCKED_LICENSE_PATTERNS = [
  /(?:^|[\s(/])AGPL-3\.0(?:-only|-or-later|\+)?(?:$|[\s)/])/i,
  /(?:^|[\s(/])SSPL(?:-[0-9.]+)?(?:$|[\s)/])/i,
  /(?:^|[\s(/])(?:BSL|BUSL)-1\.1(?:$|[\s)/])/i,
  /Commons[- ]Clause/i,
];

function extractLicenseString(entry) {
  if (typeof entry.license === "string" && entry.license.trim()) {
    return entry.license.trim();
  }
  if (Array.isArray(entry.licenses)) {
    const names = entry.licenses
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter((val) => typeof val === "string" && val.trim().length > 0);
    if (names.length > 0) {
      return names.join(" OR ");
    }
  }
  return "UNKNOWN";
}

function isBlockedLicense(licenseExpr) {
  return BLOCKED_LICENSE_PATTERNS.some((pattern) => pattern.test(licenseExpr));
}

function packageNameFromLockKey(lockKey, entry) {
  if (typeof entry.name === "string" && entry.name.trim()) {
    return entry.name.trim();
  }
  const idx = lockKey.lastIndexOf("node_modules/");
  if (idx !== -1) {
    return lockKey.slice(idx + "node_modules/".length);
  }
  return lockKey;
}

export function evaluateNodeLockfile(lockData) {
  const packages = lockData?.packages ?? {};
  const components = [];
  const blocked = [];
  const disallowedResolved = [];

  for (const [lockKey, entry] of Object.entries(packages)) {
    // Skip root project ("") so HGN's own outbound AGPL-3.0-only server license is not self-flagged as an upstream dependency.
    if (lockKey === "" || !entry || typeof entry !== "object") {
      continue;
    }
    const name = packageNameFromLockKey(lockKey, entry);
    const version = typeof entry.version === "string" ? entry.version : "0.0.0";
    const license = extractLicenseString(entry);
    const resolved = typeof entry.resolved === "string" ? entry.resolved.trim() : "";
    if (resolved && !resolved.startsWith("https://registry.npmjs.org/")) {
      disallowedResolved.push({ name, version, resolved });
    }
    const component = {
      ecosystem: "npm",
      name,
      version,
      license,
      purl: `pkg:npm/${name.replace("@", "%40")}@${version}`,
      dev: Boolean(entry.dev),
    };
    components.push(component);
    if (isBlockedLicense(license)) {
      blocked.push(component);
    }
  }

  components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { components, blocked, disallowedResolved };
}

export function evaluatePythonPyproject(pyprojectText) {
  const deps = [];
  const seen = new Set();
  const lines = pyprojectText.split(/\r?\n/);
  let inDeps = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!inDeps) {
      if (/^(dependencies\s*=|dev\s*=)/.test(line) && line.includes("[")) {
        if (line.includes("]")) {
          const matches = line.matchAll(/"([^"]+)"/g);
          for (const m of matches) {
            const spec = m[1].trim();
            const pkgName = spec.split(/[<>=!~;\[\s]/)[0].trim().toLowerCase();
            if (pkgName && !seen.has(pkgName)) {
              seen.add(pkgName);
              deps.push({ ecosystem: "pypi", name: pkgName, spec, license: "DECLARED_IN_PYPROJECT" });
            }
          }
        } else {
          inDeps = true;
        }
      }
      continue;
    }

    if (line.startsWith("]")) {
      inDeps = false;
      continue;
    }
    for (const m of line.matchAll(/"([^"]+)"/g)) {
      const spec = m[1].trim();
      const pkgName = spec.split(/[<>=!~;\[\s]/)[0].trim().toLowerCase();
      if (pkgName && !seen.has(pkgName)) {
        seen.add(pkgName);
        deps.push({ ecosystem: "pypi", name: pkgName, spec, license: "DECLARED_IN_PYPROJECT" });
      }
    }
  }

  return deps.sort((a, b) => a.name.localeCompare(b.name));
}

export function runComplianceGate(options) {
  const repoRoot = resolve(options.repoRoot);
  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const lockPath = resolve(repoRoot, "package-lock.json");
  if (!existsSync(lockPath)) {
    throw new Error(`package-lock.json not found at '${lockPath}'.`);
  }
  const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  const nodeEval = evaluateNodeLockfile(lockJson);

  const pyprojectPath = resolve(repoRoot, "supervisor/pyproject.toml");
  const pythonDeps = existsSync(pyprojectPath)
    ? evaluatePythonPyproject(readFileSync(pyprojectPath, "utf8"))
    : [];

  const allBlocked = [...nodeEval.blocked];
  const allComponents = [
    ...nodeEval.components,
    ...pythonDeps.map((dep) => ({
      ecosystem: "pypi",
      name: dep.name,
      version: "declared",
      license: dep.license,
      purl: `pkg:pypi/${dep.name}`,
      dev: false,
    })),
  ];

  const bom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      component: {
        type: "application",
        name: lockJson.name ?? "tariffbench-mcp",
        version: lockJson.version ?? "0.2.1",
        licenses: [{ license: { id: "AGPL-3.0-only" } }],
      },
    },
    components: allComponents.map((comp) => ({
      type: "library",
      name: comp.name,
      version: comp.version,
      purl: comp.purl,
      licenses: [{ license: { name: comp.license } }],
    })),
  };

  const noticesLines = [
    "THIRD-PARTY SOFTWARE NOTICES — HGN Industries Ltd (Company No. SC910709)",
    "Generated by scripts/check_sbom_and_licenses.mjs (COMP-IP-11)",
    "",
    ...allComponents.map((c) => `- ${c.ecosystem}:${c.name}@${c.version} | License: ${c.license}`),
    "",
  ];

  const sbomPath = resolve(outputDir, "bom.cdx.json");
  const noticesPath = resolve(outputDir, "THIRD_PARTY_NOTICES.txt");
  writeFileSync(sbomPath, `${JSON.stringify(bom, null, 2)}\n`, "utf8");
  writeFileSync(noticesPath, noticesLines.join("\n"), "utf8");

  if (allBlocked.length > 0) {
    const summary = allBlocked.map((b) => `${b.name}@${b.version} (${b.license})`).join(", ");
    throw new Error(`Blocked copyleft/source-available dependency licenses detected: ${summary}`);
  }
  if (nodeEval.disallowedResolved.length > 0) {
    const summary = nodeEval.disallowedResolved
      .map((d) => `${d.name}@${d.version} (${d.resolved})`)
      .join(", ");
    throw new Error(`Disallowed non-npmjs resolved URLs detected in lockfile: ${summary}`);
  }

  return {
    componentCount: allComponents.length,
    blockedCount: 0,
    sbomPath,
    noticesPath,
  };
}

function parseCliArgs(argv) {
  let repoRoot = process.cwd();
  let outputDir = resolve(repoRoot, "build/compliance");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo-root" && argv[i + 1]) {
      repoRoot = resolve(argv[++i]);
    } else if (arg === "--output-dir" && argv[i + 1]) {
      outputDir = resolve(argv[++i]);
    }
  }
  return { repoRoot, outputDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runComplianceGate(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
