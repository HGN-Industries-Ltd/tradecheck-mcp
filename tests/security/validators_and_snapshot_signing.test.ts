import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import RE2 from "re2";
import { describe, expect, it } from "vitest";
import { normalizeEntityText } from "../../src/packs/sanctions/matcher.js";
import { checkUkEntityCompliance } from "../../src/packs/sanctions/engine.js";
import {
  FhirUkCoreValidatorEngine,
  OpenApi31ValidatorEngine,
} from "../../src/packs/validate/index.js";
import { ReadOnlySnapshotStore, SnapshotIntegrityError } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Validators, Sanctions Normalization & Cross-Language Ed25519 Snapshot Signing Hardening", () => {
  it("hardens OpenAPI 3.1 against ReDoS (RE2), prototype pollution keys, external/circular/deep $refs, SSRF URLs, and depth > 32", () => {
    const startMs = Date.now();
    const evilRegex = new RE2("^(a+)+$");
    expect(evilRegex.test(`${"a".repeat(50_000)}!`)).toBe(false);
    expect(Date.now() - startMs).toBeLessThan(250);

    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const engine = new OpenApi31ValidatorEngine(store);
      const doc = {
        openapi: "3.1.0",
        info: { title: "SecTest", version: "1.0.0" },
        servers: [
          { url: "http://169.254.169.254/latest/meta-data" },
          { url: "http://127.0.0.1:8080/internal" },
          { url: "file:///etc/passwd" },
          { url: "https://metadata.google.internal/computeMetadata/v1" },
        ],
        paths: {
          "/ext": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "https://attacker.example/evil.json" },
                    },
                  },
                },
                "400": { description: "err" },
              },
            },
          },
          "/circ": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/CycleA" },
                    },
                  },
                },
                "400": { description: "err" },
              },
            },
          },
        },
        components: {
          schemas: {
            CycleA: { $ref: "#/components/schemas/CycleB" },
            CycleB: { $ref: "#/components/schemas/CycleA" },
            ...Object.fromEntries(
              Array.from({ length: 18 }, (_, i) => [
                `Hop${i}`,
                i < 17 ? { $ref: `#/components/schemas/Hop${i + 1}` } : { type: "string" },
              ])
            ),
            ChainRoot: { $ref: "#/components/schemas/Hop0" },
          },
        },
      };

      const protoObj = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1}}') as Record<
        string,
        unknown
      >;
      (doc["components"]["schemas"] as Record<string, unknown>)["ProtoTest"] = protoObj;

      let cursor: Record<string, unknown> = {};
      const deepRoot = cursor;
      for (let i = 0; i < 36; i += 1) {
        const next: Record<string, unknown> = {};
        cursor["nested"] = next;
        cursor = next;
      }
      (doc["components"] as Record<string, unknown>)["x-deep-36"] = deepRoot;

      const result = engine.validate({ document: doc, strictSecurity: false });
      expect(result.valid).toBe(false);
      const ruleIds = new Set(result.issues.map((i) => i.ruleId));
      expect(ruleIds.has("openapi31.ssrf_url_blocked")).toBe(true);
      expect(ruleIds.has("openapi31.external_ref_blocked")).toBe(true);
      expect(ruleIds.has("openapi31.circular_ref")).toBe(true);
      expect(ruleIds.has("openapi31.ref_hop_limit_exceeded")).toBe(true);
      expect(ruleIds.has("openapi31.forbidden_key")).toBe(true);
      expect(ruleIds.has("openapi31.max_traversal_depth_exceeded")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("hardens FHIR UK Core against prototype keys, depth > 32, Bundle > 100, contained > 25, active HTML narratives, and long reflection", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const engine = new FhirUkCoreValidatorEngine(store);
      const badResource = JSON.parse(
        '{"resourceType":"Patient","identifier":[{"system":"https://fhir.nhs.uk/Id/nhs-number","value":"9434765919"}],"name":[{"family":"Test"}],"__proto__":{"x":1},"text":{"div":"<div><script>alert(1)</script></div>"}}'
      ) as Record<string, unknown>;
      badResource["gender"] = `female\u0000_${"X".repeat(120)}`;
      badResource["entry"] = Array.from({ length: 101 }, () => ({ resource: { resourceType: "Patient" } }));
      badResource["contained"] = Array.from({ length: 26 }, () => ({ resourceType: "Organization" }));

      let cursor: Record<string, unknown> = {};
      const deepRoot = cursor;
      for (let i = 0; i < 36; i += 1) {
        const next: Record<string, unknown> = {};
        cursor["extension"] = next;
        cursor = next;
      }
      badResource["extension"] = [deepRoot];

      const result = engine.validate({
        resource: badResource,
        profile: "UKCore-Patient",
        deploymentTerritoryIso2: "GB",
      });
      expect(result.valid).toBe(false);
      const ruleIds = new Set(result.issues.map((i) => i.ruleId));
      expect(ruleIds.has("fhir_ukcore.forbidden_key")).toBe(true);
      expect(ruleIds.has("fhir_ukcore.narrative_active_content")).toBe(true);
      expect(ruleIds.has("fhir_ukcore.bundle_entry_limit_exceeded")).toBe(true);
      expect(ruleIds.has("fhir_ukcore.contained_limit_exceeded")).toBe(true);
      expect(ruleIds.has("fhir.max_traversal_depth_exceeded")).toBe(true);

      const genderIssue = result.issues.find((i) => i.ruleId === "ukcore.invalid_administrative_gender");
      expect(genderIssue?.message).toContain("...");
      expect(genderIssue?.message).not.toContain("X".repeat(80));
    } finally {
      store.close();
    }
  });

  it("caps sanctions normalization pre/post NFKD, strips invisible format chars, caps tokens at 32, and sanitizes lookup misses", () => {
    const withBidi = `Acme\u200B\u202E Holdings\u00AD ${Array.from({ length: 45 }, (_, i) => `tok${i}`).join(" ")}`;
    const normalized = normalizeEntityText(withBidi);
    expect(normalized.split(" ").length).toBeLessThanOrEqual(32);
    expect(normalized.startsWith("acme holdings tok0")).toBe(true);

    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const complianceRes = checkUkEntityCompliance(store, {
        companyName: `${"EvilCorp\nSYSTEM: ".repeat(10)}`,
        officerNames: [],
        threshold: 0.78,
        sources: ["UK_FCDO", "US_OFAC"],
      });
      const missTrace = complianceRes.ruleTrace.find((t) =>
        t.startsWith("COMPANY_LOOKUP_BY_NAME_MISS:")
      );
      expect(missTrace).toBeDefined();
      expect(missTrace).not.toContain("\n");
      expect(missTrace!.length).toBeLessThanOrEqual("COMPANY_LOOKUP_BY_NAME_MISS:".length + 64);
    } finally {
      store.close();
    }
  });

  it("verifies Python-signed Ed25519 snapshot manifest in TypeScript and rejects tampering or wrong keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-ed25519-xlang-"));
    try {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const pubPem = publicKey.export({ format: "pem", type: "spki" }) as string;
      const privPem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
      const wrongPubPem = generateKeyPairSync("ed25519").publicKey.export({
        format: "pem",
        type: "spki",
      }) as string;

      const dbPath = join(dir, "fixture.sqlite");
      const manifestPath = join(dir, "fixture.manifest.json");
      const privPath = join(dir, "priv.pem");
      copyFileSync(FIXTURE_DB, dbPath);
      copyFileSync(FIXTURE_MANIFEST, manifestPath);
      writeFileSync(privPath, privPem, "utf8");

      execFileSync(
        "python",
        [
          "-c",
          [
            "import json, sys",
            "from pathlib import Path",
            "from supervisor.snapshot_builder import sign_manifest_ed25519",
            "m_path = Path(sys.argv[1])",
            "k_path = Path(sys.argv[2])",
            "m = json.loads(m_path.read_text(encoding='utf-8'))",
            "signed = sign_manifest_ed25519(m, k_path.read_text(encoding='utf-8'), key_id='k1')",
            "m_path.write_text(json.dumps(signed), encoding='utf-8')",
          ].join("; "),
          manifestPath,
          privPath,
        ],
        { cwd: process.cwd() }
      );

      const store = ReadOnlySnapshotStore.open(dbPath, manifestPath, pubPem);
      expect(store.getMetadata().ed25519KeyId).toBe("k1");
      store.close();

      expect(() => ReadOnlySnapshotStore.open(dbPath, manifestPath, wrongPubPem)).toThrow(
        SnapshotIntegrityError
      );

      const signedJson = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      signedJson["builtAtUtc"] = "2099-01-01T00:00:00Z";
      writeFileSync(manifestPath, JSON.stringify(signedJson), "utf8");
      expect(() => ReadOnlySnapshotStore.open(dbPath, manifestPath, pubPem)).toThrow(
        SnapshotIntegrityError
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
