import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { z } from "zod";
import { sanitizePreview64 } from "../tools/error_sanitizer.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

export const SnapshotManifestSchema = z
  .object({
    schemaVersion: z.literal("1.0.0"),
    builtAtUtc: z.string().datetime(),
    sqliteSha256: z.string().regex(/^[a-f0-9]{64}$/),
    rowCounts: z.record(z.string(), z.number().int().nonnegative()),
    ed25519Signature: z.string().min(1).optional(),
    ed25519KeyId: z.string().min(1).optional(),
  })
  .strict();

export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>;

export function canonicalManifestSigningPayload(
  manifest: Pick<SnapshotManifest, "schemaVersion" | "builtAtUtc" | "sqliteSha256" | "rowCounts">
): string {
  const sortedRowCounts: Record<string, number> = {};
  for (const key of Object.keys(manifest.rowCounts).sort()) {
    sortedRowCounts[key] = manifest.rowCounts[key]!;
  }
  return JSON.stringify({
    builtAtUtc: manifest.builtAtUtc,
    rowCounts: sortedRowCounts,
    schemaVersion: manifest.schemaVersion,
    sqliteSha256: manifest.sqliteSha256,
  });
}

export function verifyManifestEd25519Signature(
  manifest: SnapshotManifest,
  publicKeyPem: string
): boolean {
  if (!manifest.ed25519Signature) {
    return false;
  }
  const sigBytes = Buffer.from(manifest.ed25519Signature, "base64");
  if (sigBytes.byteLength !== 64) {
    return false;
  }
  const payload = canonicalManifestSigningPayload(manifest);
  const keyObj = createPublicKey(publicKeyPem);
  return cryptoVerify(null, Buffer.from(payload, "utf8"), keyObj, sigBytes);
}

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
    const safeDomain = sanitizePreview64(domain);
    const safeKey = sanitizePreview64(lookupKey);
    super(`Snapshot does not contain ${safeDomain} record for '${safeKey}'.`);
    this.name = "SnapshotMissError";
    this.domain = safeDomain;
    this.lookupKey = safeKey;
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
  readonly validityEndDate: string | null;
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

export type CbamSector =
  | "CEMENT"
  | "IRON_AND_STEEL"
  | "ALUMINIUM"
  | "FERTILISERS"
  | "HYDROGEN"
  | "ELECTRICITY";

export type CbamEuEmissionsScope = "DIRECT_ONLY" | "DIRECT_AND_INDIRECT";

export interface CbamCnRuleRecord {
  readonly cnCode: string;
  readonly sector: CbamSector;
  readonly description: string;
  readonly ukCbamInScope: boolean;
  readonly euCbamInScope: boolean;
  readonly ukDefaultTco2ePerTonne: number | null;
  readonly ukMarkupPct: number;
  readonly euEmissionsScope: CbamEuEmissionsScope;
  readonly statutorySource: string;
  readonly effectiveFrom: string;
}

export interface CbamSectorSummary {
  readonly sector: CbamSector;
  readonly totalCodes: number;
  readonly ukInScopeCount: number;
  readonly euInScopeCount: number;
  readonly minUkDefaultTco2e: number | null;
  readonly maxUkDefaultTco2e: number | null;
  readonly sampleCnCode: string;
  readonly sampleDescription: string;
}

export type AmlFatfStatus = "BLACK_LIST" | "GREY_LIST" | "NONE";
export type AmlEuTaxStatus = "ANNEX_I_BLACKLIST" | "ANNEX_II_GREYLIST" | "NONE";

export interface AmlCountryRiskRecord {
  readonly iso2: string;
  readonly countryName: string;
  readonly fatfStatus: AmlFatfStatus;
  readonly ukMlrHighRisk: boolean;
  readonly euTaxStatus: AmlEuTaxStatus;
  readonly ukArmsEmbargo: boolean;
  readonly ofacComprehensiveEmbargo: boolean;
  readonly euRestrictiveMeasures: boolean;
  readonly statutorySources: readonly string[];
  readonly effectiveFrom: string;
}

export type ExportControlRegimeList = "DUAL_USE_ANNEX_I" | "UK_MILITARY_LIST";

export interface ExportControlEntryRecord {
  readonly controlCode: string;
  readonly category: number;
  readonly groupCode: string;
  readonly regimeList: ExportControlRegimeList;
  readonly title: string;
  readonly technicalSummary: string;
  readonly statutoryCitation: string;
  readonly effectiveFrom: string;
}

export interface ExportControlCorrelationMatch {
  readonly cnPrefix: string;
  readonly matchNote: string;
  readonly entry: ExportControlEntryRecord;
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
  "cbam_cn_rules",
  "aml_country_risk",
  "export_control_entries",
  "export_control_cn_correlations",
] as const;

function computeFileSha256(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function loadVerifiedDatabase(
  sqlitePath: string,
  manifestPath: string,
  publicKeyPem?: string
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
  if (publicKeyPem && !verifyManifestEd25519Signature(parsed.data, publicKeyPem)) {
    throw new SnapshotIntegrityError(
      `Snapshot manifest Ed25519 signature verification failed for '${manifestPath}'.`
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

function detectUkValidityEndDateColumn(db: DatabaseSyncType): boolean {
  const columns = db.prepare("PRAGMA table_info(uk_tariff_commodities)").all() as ReadonlyArray<
    Record<string, unknown>
  >;
  return columns.some((col) => col["name"] === "validity_end_date");
}

export class ReadOnlySnapshotStore {
  private db: DatabaseSyncType;
  private manifest: SnapshotManifest;
  private sanctionsCache: {
    readonly snapshotSha256: string;
    readonly entries: readonly SanctionsEntryRecord[];
  } | null = null;
  private hasUkValidityEndDateColumn: boolean;

  private constructor(db: DatabaseSyncType, manifest: SnapshotManifest) {
    this.db = db;
    this.manifest = manifest;
    this.hasUkValidityEndDateColumn = detectUkValidityEndDateColumn(db);
  }

  static open(
    sqlitePath: string,
    manifestPath: string,
    publicKeyPem?: string
  ): ReadOnlySnapshotStore {
    const { db, manifest } = loadVerifiedDatabase(sqlitePath, manifestPath, publicKeyPem);
    return new ReadOnlySnapshotStore(db, manifest);
  }

  swapFromVerifiedFiles(
    newSqlitePath: string,
    newManifestPath: string,
    publicKeyPem?: string
  ): void {
    const next = loadVerifiedDatabase(newSqlitePath, newManifestPath, publicKeyPem);
    const previous = this.db;
    this.db = next.db;
    this.manifest = next.manifest;
    this.sanctionsCache = null;
    this.hasUkValidityEndDateColumn = detectUkValidityEndDateColumn(next.db);
    previous.close();
  }

  getMetadata(): SnapshotManifest {
    return this.manifest;
  }

  getSnapshotMetaValue(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM snapshot_meta WHERE key = ?")
      .get(key) as Record<string, unknown> | undefined;
    return row?.["value"] !== undefined && row["value"] !== null ? String(row["value"]) : null;
  }

  close(): void {
    this.sanctionsCache = null;
    this.db.close();
  }

  getUkCommodity(rawCode: string): UkTariffRecord {
    const normalized = rawCode.replace(/\./g, "").trim();
    const selectClause = this.hasUkValidityEndDateColumn
      ? `code, description, third_country_duty_pct, vat_rate_pct,
                preferential_rates_json, supplementary_unit, effective_from, validity_end_date`
      : `code, description, third_country_duty_pct, vat_rate_pct,
                preferential_rates_json, supplementary_unit, effective_from`;
    const row = this.db
      .prepare(
        `SELECT ${selectClause}
         FROM uk_tariff_commodities
         WHERE code = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    if (!row) {
      throw new SnapshotMissError("uk_tariff_commodities", normalized);
    }

    const rawValidityEnd = row["validity_end_date"];
    return {
      code: String(row["code"]),
      description: String(row["description"]),
      thirdCountryDutyPct: Number(row["third_country_duty_pct"]),
      vatRatePct: Number(row["vat_rate_pct"]),
      preferentialRates: NumberMapSchema.parse(JSON.parse(String(row["preferential_rates_json"]))),
      supplementaryUnit: row["supplementary_unit"] === null ? null : String(row["supplementary_unit"]),
      effectiveFrom: String(row["effective_from"]),
      validityEndDate:
        rawValidityEnd === undefined || rawValidityEnd === null ? null : String(rawValidityEnd),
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

  getCbamRule(cnCode: string): CbamCnRuleRecord | null {
    const digits = cnCode.replace(/[\s.]/g, "");
    if (!/^\d{8,}$/.test(digits)) {
      return null;
    }
    const normalized = digits.slice(0, 8);
    const row = this.db
      .prepare(
        `SELECT cn_code, sector, description, uk_cbam_in_scope, eu_cbam_in_scope,
                uk_default_tco2e_per_tonne, uk_markup_pct, eu_emissions_scope,
                statutory_source, effective_from
         FROM cbam_cn_rules
         WHERE cn_code = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    return {
      cnCode: String(row["cn_code"]),
      sector: String(row["sector"]) as CbamSector,
      description: String(row["description"]),
      ukCbamInScope: Number(row["uk_cbam_in_scope"]) === 1,
      euCbamInScope: Number(row["eu_cbam_in_scope"]) === 1,
      ukDefaultTco2ePerTonne:
        row["uk_default_tco2e_per_tonne"] === null
          ? null
          : Number(row["uk_default_tco2e_per_tonne"]),
      ukMarkupPct: Number(row["uk_markup_pct"]),
      euEmissionsScope: String(row["eu_emissions_scope"]) as CbamEuEmissionsScope,
      statutorySource: String(row["statutory_source"]),
      effectiveFrom: String(row["effective_from"]),
    };
  }

  listCbamSectorSummaries(): readonly CbamSectorSummary[] {
    const rows = this.db
      .prepare(
        `SELECT agg.sector,
                agg.total_codes,
                agg.uk_in_scope_count,
                agg.eu_in_scope_count,
                agg.min_uk_default,
                agg.max_uk_default,
                sample.cn_code AS sample_cn_code,
                sample.description AS sample_description
         FROM (
           SELECT sector,
                  COUNT(*) AS total_codes,
                  SUM(uk_cbam_in_scope) AS uk_in_scope_count,
                  SUM(eu_cbam_in_scope) AS eu_in_scope_count,
                  MIN(uk_default_tco2e_per_tonne) AS min_uk_default,
                  MAX(uk_default_tco2e_per_tonne) AS max_uk_default,
                  MIN(cn_code) AS sample_cn_code
           FROM cbam_cn_rules
           GROUP BY sector
         ) AS agg
         INNER JOIN cbam_cn_rules AS sample
           ON sample.cn_code = agg.sample_cn_code
         ORDER BY agg.uk_in_scope_count DESC, agg.sector ASC`
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      sector: String(row["sector"]) as CbamSector,
      totalCodes: Number(row["total_codes"]),
      ukInScopeCount: Number(row["uk_in_scope_count"]),
      euInScopeCount: Number(row["eu_in_scope_count"]),
      minUkDefaultTco2e:
        row["min_uk_default"] === null ? null : Number(row["min_uk_default"]),
      maxUkDefaultTco2e:
        row["max_uk_default"] === null ? null : Number(row["max_uk_default"]),
      sampleCnCode: String(row["sample_cn_code"]),
      sampleDescription: String(row["sample_description"]),
    }));
  }

  getAmlCountryRisk(iso2: string): AmlCountryRiskRecord | null {
    const normalized = iso2.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(normalized)) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT iso2, country_name, fatf_status, uk_mlr_high_risk, eu_tax_status,
                uk_arms_embargo, ofac_comprehensive_embargo, eu_restrictive_measures,
                statutory_sources_json, effective_from
         FROM aml_country_risk
         WHERE iso2 = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    return {
      iso2: String(row["iso2"]),
      countryName: String(row["country_name"]),
      fatfStatus: String(row["fatf_status"]) as AmlFatfStatus,
      ukMlrHighRisk: Number(row["uk_mlr_high_risk"]) === 1,
      euTaxStatus: String(row["eu_tax_status"]) as AmlEuTaxStatus,
      ukArmsEmbargo: Number(row["uk_arms_embargo"]) === 1,
      ofacComprehensiveEmbargo: Number(row["ofac_comprehensive_embargo"]) === 1,
      euRestrictiveMeasures: Number(row["eu_restrictive_measures"]) === 1,
      statutorySources: StringArraySchema.parse(
        JSON.parse(String(row["statutory_sources_json"]))
      ),
      effectiveFrom: String(row["effective_from"]),
    };
  }

  getExportControlEntry(controlCode: string): ExportControlEntryRecord | null {
    const normalized = controlCode.trim().toUpperCase();
    if (normalized.length === 0) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT control_code, category, group_code, regime_list, title,
                technical_summary, statutory_citation, effective_from
         FROM export_control_entries
         WHERE control_code = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;

    return row ? this.mapExportControlEntry(row) : null;
  }

  searchExportControlEntries(params: {
    readonly category?: number | undefined;
    readonly keyword?: string | undefined;
    readonly limit?: number | undefined;
  }): readonly ExportControlEntryRecord[] {
    const clauses: string[] = [];
    const bindings: Array<string | number> = [];

    if (params.category !== undefined) {
      clauses.push("category = ?");
      bindings.push(params.category);
    }

    const trimmedKeyword = params.keyword?.trim().toLowerCase();
    if (trimmedKeyword !== undefined && trimmedKeyword.length > 0) {
      const escaped = trimmedKeyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      clauses.push(
        "(LOWER(control_code) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(technical_summary) LIKE ? ESCAPE '\\' OR LOWER(statutory_citation) LIKE ? ESCAPE '\\')"
      );
      bindings.push(pattern, pattern, pattern, pattern);
    }

    const resolvedLimit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT control_code, category, group_code, regime_list, title,
                technical_summary, statutory_citation, effective_from
         FROM export_control_entries
         ${whereSql}
         ORDER BY category ASC, control_code ASC
         LIMIT ?`
      )
      .all(...bindings, resolvedLimit) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapExportControlEntry(row));
  }

  findExportControlCorrelationsByCn(cnCode: string): readonly ExportControlCorrelationMatch[] {
    const digits = cnCode.replace(/[\s.]/g, "");
    if (!/^\d{4,}$/.test(digits)) {
      return [];
    }

    const prefixes = new Set<string>();
    for (const len of [4, 6, 8, 10]) {
      if (digits.length >= len) {
        prefixes.add(digits.slice(0, len));
      }
    }
    prefixes.add(digits);
    const prefixList = Array.from(prefixes);
    const placeholders = prefixList.map(() => "?").join(", ");

    const rows = this.db
      .prepare(
        `SELECT c.cn_prefix, c.match_note,
                e.control_code, e.category, e.group_code, e.regime_list,
                e.title, e.technical_summary, e.statutory_citation, e.effective_from
         FROM export_control_cn_correlations AS c
         INNER JOIN export_control_entries AS e ON e.control_code = c.control_code
         WHERE c.cn_prefix IN (${placeholders})
         ORDER BY LENGTH(c.cn_prefix) DESC, e.control_code ASC, c.id ASC`
      )
      .all(...prefixList) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      cnPrefix: String(row["cn_prefix"]),
      matchNote: String(row["match_note"]),
      entry: this.mapExportControlEntry(row),
    }));
  }

  private mapExportControlEntry(row: Record<string, unknown>): ExportControlEntryRecord {
    return {
      controlCode: String(row["control_code"]),
      category: Number(row["category"]),
      groupCode: String(row["group_code"]),
      regimeList: String(row["regime_list"]) as ExportControlRegimeList,
      title: String(row["title"]),
      technicalSummary: String(row["technical_summary"]),
      statutoryCitation: String(row["statutory_citation"]),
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
