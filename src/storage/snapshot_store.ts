import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { z } from "zod";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

export const SnapshotManifestSchema = z
  .object({
    schemaVersion: z.literal("1.0.0"),
    builtAtUtc: z.string().datetime(),
    sqliteSha256: z.string().regex(/^[a-f0-9]{64}$/),
    rowCounts: z.record(z.string(), z.number().int().nonnegative()),
  })
  .strict();

export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>;

export class SnapshotIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotIntegrityError";
  }
}

export class SnapshotMissError extends Error {
  readonly domain: string;
  readonly lookupKey: string;

  constructor(domain: string, lookupKey: string) {
    super(`Snapshot does not contain ${domain} record for '${lookupKey}'.`);
    this.name = "SnapshotMissError";
    this.domain = domain;
    this.lookupKey = lookupKey;
  }
}

export interface UkTariffRecord {
  readonly code: string;
  readonly description: string;
  readonly thirdCountryDutyPct: number;
  readonly vatRatePct: number;
  readonly preferentialRates: Readonly<Record<string, number>>;
  readonly supplementaryUnit: string | null;
  readonly effectiveFrom: string;
}

export interface UsHtsRecord {
  readonly htsCode: string;
  readonly description: string;
  readonly generalRatePct: number;
  readonly specialRates: Readonly<Record<string, number>>;
  readonly col2RatePct: number | null;
  readonly unitOfQty: string | null;
  readonly section301List: string | null;
  readonly section232RatePct: number;
}

export interface UsTradeRemedyRecord {
  readonly remedyId: string;
  readonly listCode: string;
  readonly originIso2: string;
  readonly additionalRatePct: number;
  readonly htsPrefix: string;
  readonly legalAuthority: string;
}

export interface SanctionsEntryRecord {
  readonly id: string;
  readonly source: "UK_FCDO" | "US_OFAC";
  readonly uniqueRef: string;
  readonly entityType: "INDIVIDUAL" | "ENTITY" | "VESSEL";
  readonly primaryName: string;
  readonly normalizedName: string;
  readonly regime: string;
  readonly listedOn: string | null;
  readonly country: string | null;
  readonly aliases: readonly { readonly aliasName: string; readonly normalizedAlias: string }[];
}

export interface UkCompanyRecord {
  readonly companyNumber: string;
  readonly companyName: string;
  readonly normalizedName: string;
  readonly companyStatus: string;
  readonly companyCategory: string;
  readonly incorporationDate: string | null;
  readonly sicCodes: readonly string[];
  readonly insolvencyFlag: boolean;
}

export interface ValidationRulePackRecord {
  readonly packKey: string;
  readonly version: string;
  readonly schema: Record<string, unknown>;
  readonly sourceUrl: string;
}

export interface GpdoStatutoryRuleRecord {
  readonly ruleId: string;
  readonly siCitation: string;
  readonly classCode: string;
  readonly rule: Record<string, unknown>;
  readonly effectiveFrom: string;
}

const NumberMapSchema = z.record(z.string(), z.number());
const StringArraySchema = z.array(z.string());
const JsonObjectSchema = z.record(z.string(), z.unknown());

const CORE_SNAPSHOT_TABLES = [
  "uk_tariff_commodities",
  "us_hts_commodities",
  "us_trade_remedies",
  "sanctions_entries",
  "sanctions_aliases",
  "uk_companies",
  "validation_rule_packs",
  "gpdo_statutory_rules",
] as const;

function computeFileSha256(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function loadVerifiedDatabase(
  sqlitePath: string,
  manifestPath: string
): { db: DatabaseSyncType; manifest: SnapshotManifest } {
  if (!existsSync(sqlitePath)) {
    throw new SnapshotIntegrityError(`SQLite snapshot not found at '${sqlitePath}'.`);
  }
  if (!existsSync(manifestPath)) {
    throw new SnapshotIntegrityError(`Snapshot manifest not found at '${manifestPath}'.`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(
      `Malformed snapshot manifest JSON at '${manifestPath}': ${detail}`
    );
  }

  const parsed = SnapshotManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    throw new SnapshotIntegrityError(
      `Invalid snapshot manifest at '${manifestPath}': ${parsed.error.message}`
    );
  }
  const actualSha = computeFileSha256(sqlitePath);
  if (actualSha !== parsed.data.sqliteSha256) {
    throw new SnapshotIntegrityError(
      `Snapshot SHA-256 mismatch for '${sqlitePath}': expected ${parsed.data.sqliteSha256}, got ${actualSha}.`
    );
  }

  let db: DatabaseSyncType;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(`Failed to open SQLite snapshot '${sqlitePath}': ${detail}`);
  }

  try {
    // Ensure SQLite rejects any accidental DDL/DML writes at the engine layer.
    db.exec("PRAGMA query_only = ON;");

    const quickCheckRow = db.prepare("PRAGMA quick_check(1)").get() as
      | Record<string, unknown>
      | undefined;
    const quickCheckValue = quickCheckRow ? Object.values(quickCheckRow)[0] : undefined;
    if (quickCheckValue !== "ok") {
      throw new SnapshotIntegrityError(
        `SQLite quick_check failed for '${sqlitePath}': ${String(quickCheckValue ?? "no result")}.`
      );
    }

    for (const table of CORE_SNAPSHOT_TABLES) {
      const expectedCount = parsed.data.rowCounts[table];
      if (expectedCount === undefined) {
        continue;
      }
      const countRow = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as
        | Record<string, unknown>
        | undefined;
      const actualCount = Number(countRow?.["count"]);
      if (actualCount !== expectedCount) {
        throw new SnapshotIntegrityError(
          `Snapshot row count mismatch for '${table}': expected ${expectedCount}, got ${actualCount}.`
        );
      }
    }

    return { db, manifest: parsed.data };
  } catch (err: unknown) {
    db.close();
    if (err instanceof SnapshotIntegrityError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(
      `SQLite snapshot integrity check failed for '${sqlitePath}': ${detail}`
    );
  }
}

export class ReadOnlySnapshotStore {
  private db: DatabaseSyncType;
  private manifest: SnapshotManifest;
  private sanctionsCache: {
    readonly snapshotSha256: string;
    readonly entries: readonly SanctionsEntryRecord[];
  } | null = null;

  private constructor(db: DatabaseSyncType, manifest: SnapshotManifest) {
    this.db = db;
    this.manifest = manifest;
  }

  static open(sqlitePath: string, manifestPath: string): ReadOnlySnapshotStore {
    const { db, manifest } = loadVerifiedDatabase(sqlitePath, manifestPath);
    return new ReadOnlySnapshotStore(db, manifest);
  }

  swapFromVerifiedFiles(newSqlitePath: string, newManifestPath: string): void {
    const next = loadVerifiedDatabase(newSqlitePath, newManifestPath);
    const previous = this.db;
    this.db = next.db;
    this.manifest = next.manifest;
    this.sanctionsCache = null;
    previous.close();
  }

  getMetadata(): SnapshotManifest {
    return this.manifest;
  }

  close(): void {
    this.sanctionsCache = null;
    this.db.close();
  }

  getUkCommodity(rawCode: string): UkTariffRecord {
    const normalized = rawCode.replace(/\./g, "").trim();
    const row = this.db
      .prepare(
        `SELECT code, description, third_country_duty_pct, vat_rate_pct,
                preferential_rates_json, supplementary_unit, effective_from
         FROM uk_tariff_commodities
         WHERE code = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    if (!row) {
      throw new SnapshotMissError("uk_tariff_commodities", normalized);
    }

    return {
      code: String(row["code"]),
      description: String(row["description"]),
      thirdCountryDutyPct: Number(row["third_country_duty_pct"]),
      vatRatePct: Number(row["vat_rate_pct"]),
      preferentialRates: NumberMapSchema.parse(JSON.parse(String(row["preferential_rates_json"]))),
      supplementaryUnit: row["supplementary_unit"] === null ? null : String(row["supplementary_unit"]),
      effectiveFrom: String(row["effective_from"]),
    };
  }

  getUsHts(rawCode: string): UsHtsRecord {
    const digitsOnly = rawCode.replace(/\./g, "").trim();
    const dotted =
      digitsOnly.length === 10
        ? `${digitsOnly.slice(0, 4)}.${digitsOnly.slice(4, 6)}.${digitsOnly.slice(6, 8)}.${digitsOnly.slice(8, 10)}`
        : rawCode.trim();

    const row = this.db
      .prepare(
        `SELECT hts_code, description, general_rate_pct, special_rates_json,
                col2_rate_pct, unit_of_qty, section_301_list, section_232_rate_pct
         FROM us_hts_commodities
         WHERE hts_code = ? OR replace(hts_code, '.', '') = ?`
      )
      .get(dotted, digitsOnly) as Record<string, unknown> | undefined;

    if (!row) {
      throw new SnapshotMissError("us_hts_commodities", dotted);
    }

    return {
      htsCode: String(row["hts_code"]),
      description: String(row["description"]),
      generalRatePct: Number(row["general_rate_pct"]),
      specialRates: NumberMapSchema.parse(JSON.parse(String(row["special_rates_json"]))),
      col2RatePct: row["col2_rate_pct"] === null ? null : Number(row["col2_rate_pct"]),
      unitOfQty: row["unit_of_qty"] === null ? null : String(row["unit_of_qty"]),
      section301List: row["section_301_list"] === null ? null : String(row["section_301_list"]),
      section232RatePct: Number(row["section_232_rate_pct"]),
    };
  }

  getUsRemedies(htsCode: string, originIso2: string): readonly UsTradeRemedyRecord[] {
    const digits = htsCode.replace(/\./g, "").trim();
    const rows = this.db
      .prepare(
        `SELECT remedy_id, list_code, origin_iso2, additional_rate_pct, hts_prefix, legal_authority
         FROM us_trade_remedies
         WHERE origin_iso2 IN (?, '*')`
      )
      .all(originIso2.toUpperCase()) as Array<Record<string, unknown>>;

    return rows
      .filter((row) => digits.startsWith(String(row["hts_prefix"]).replace(/\./g, "")))
      .map((row) => ({
        remedyId: String(row["remedy_id"]),
        listCode: String(row["list_code"]),
        originIso2: String(row["origin_iso2"]),
        additionalRatePct: Number(row["additional_rate_pct"]),
        htsPrefix: String(row["hts_prefix"]),
        legalAuthority: String(row["legal_authority"]),
      }));
  }

  private loadAllSanctionsEntries(): readonly SanctionsEntryRecord[] {
    const snapshotSha256 = this.manifest.sqliteSha256;
    if (this.sanctionsCache !== null && this.sanctionsCache.snapshotSha256 === snapshotSha256) {
      return this.sanctionsCache.entries;
    }

    const entryRows = this.db
      .prepare(
        `SELECT id, source, unique_ref, entity_type, primary_name, normalized_name,
                regime, listed_on, country
         FROM sanctions_entries
         ORDER BY id ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const aliasRows = this.db
      .prepare(
        `SELECT entry_id, alias_name, normalized_alias
         FROM sanctions_aliases
         ORDER BY entry_id ASC, id ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const aliasesByEntryId = new Map<
      string,
      Array<{ readonly aliasName: string; readonly normalizedAlias: string }>
    >();
    for (const aliasRow of aliasRows) {
      const entryId = String(aliasRow["entry_id"]);
      let list = aliasesByEntryId.get(entryId);
      if (list === undefined) {
        list = [];
        aliasesByEntryId.set(entryId, list);
      }
      list.push({
        aliasName: String(aliasRow["alias_name"]),
        normalizedAlias: String(aliasRow["normalized_alias"]),
      });
    }

    const entries: readonly SanctionsEntryRecord[] = entryRows.map((row) => {
      const id = String(row["id"]);
      return {
        id,
        source: String(row["source"]) as "UK_FCDO" | "US_OFAC",
        uniqueRef: String(row["unique_ref"]),
        entityType: String(row["entity_type"]) as "INDIVIDUAL" | "ENTITY" | "VESSEL",
        primaryName: String(row["primary_name"]),
        normalizedName: String(row["normalized_name"]),
        regime: String(row["regime"]),
        listedOn: row["listed_on"] === null ? null : String(row["listed_on"]),
        country: row["country"] === null ? null : String(row["country"]),
        aliases: aliasesByEntryId.get(id) ?? [],
      };
    });

    this.sanctionsCache = { snapshotSha256, entries };
    return entries;
  }

  listSanctionsEntries(
    sources: readonly ("UK_FCDO" | "US_OFAC")[],
    entityType: "INDIVIDUAL" | "ENTITY" | "VESSEL" | "ANY"
  ): readonly SanctionsEntryRecord[] {
    if (sources.length === 0) {
      return [];
    }
    const allEntries = this.loadAllSanctionsEntries();
    const sourceSet = new Set(sources);
    if (entityType === "ANY" && sourceSet.has("UK_FCDO") && sourceSet.has("US_OFAC")) {
      return allEntries;
    }
    return allEntries.filter(
      (entry) =>
        sourceSet.has(entry.source) && (entityType === "ANY" || entry.entityType === entityType)
    );
  }

  getUkCompanyByNumber(companyNumber: string): UkCompanyRecord | null {
    const normalized = companyNumber.trim().toUpperCase();
    const row = this.db
      .prepare(
        `SELECT company_number, company_name, normalized_name, company_status,
                company_category, incorporation_date, sic_codes_json, insolvency_flag
         FROM uk_companies
         WHERE company_number = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    return row ? this.mapUkCompany(row) : null;
  }

  getUkCompanyByNormalizedName(normalizedName: string): UkCompanyRecord | null {
    const row = this.db
      .prepare(
        `SELECT company_number, company_name, normalized_name, company_status,
                company_category, incorporation_date, sic_codes_json, insolvency_flag
         FROM uk_companies
         WHERE normalized_name = ?`
      )
      .get(normalizedName) as Record<string, unknown> | undefined;

    return row ? this.mapUkCompany(row) : null;
  }

  getValidationRulePack(packKey: string): ValidationRulePackRecord {
    const row = this.db
      .prepare(
        `SELECT pack_key, version, schema_json, source_url
         FROM validation_rule_packs
         WHERE pack_key = ?`
      )
      .get(packKey) as Record<string, unknown> | undefined;

    if (!row) {
      throw new SnapshotMissError("validation_rule_packs", packKey);
    }

    return {
      packKey: String(row["pack_key"]),
      version: String(row["version"]),
      schema: JsonObjectSchema.parse(JSON.parse(String(row["schema_json"]))),
      sourceUrl: String(row["source_url"]),
    };
  }

  getGpdoRule(classCode: "CLASS_A" | "CLASS_B" | "CLASS_E"): GpdoStatutoryRuleRecord {
    const row = this.db
      .prepare(
        `SELECT rule_id, si_citation, class_code, rule_json, effective_from
         FROM gpdo_statutory_rules
         WHERE class_code = ?`
      )
      .get(classCode) as Record<string, unknown> | undefined;

    if (!row) {
      throw new SnapshotMissError("gpdo_statutory_rules", classCode);
    }

    return {
      ruleId: String(row["rule_id"]),
      siCitation: String(row["si_citation"]),
      classCode: String(row["class_code"]),
      rule: JsonObjectSchema.parse(JSON.parse(String(row["rule_json"]))),
      effectiveFrom: String(row["effective_from"]),
    };
  }

  private mapUkCompany(row: Record<string, unknown>): UkCompanyRecord {
    return {
      companyNumber: String(row["company_number"]),
      companyName: String(row["company_name"]),
      normalizedName: String(row["normalized_name"]),
      companyStatus: String(row["company_status"]),
      companyCategory: String(row["company_category"]),
      incorporationDate: row["incorporation_date"] === null ? null : String(row["incorporation_date"]),
      sicCodes: StringArraySchema.parse(JSON.parse(String(row["sic_codes_json"]))),
      insolvencyFlag: Number(row["insolvency_flag"]) === 1,
    };
  }
}
