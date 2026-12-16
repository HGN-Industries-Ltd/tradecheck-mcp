export const CORPORATE_DISCLOSURE =
  "HGN Industries Ltd (Registered in Scotland, Company No. SC910709) - Office 857, 18 Young Street, Unit LGE, Edinburgh, EH2 4JB, United Kingdom";

export const CUSTOMS_NON_BROKER_NOTICE =
  "HGN Industries Ltd is not a licensed customs broker (19 U.S.C. § 1641; CBP Ruling H290535). This tool performs deterministic lookups and arithmetic solely on user-supplied commodity/HTS codes and never classifies merchandise for customs entry.";

export const FCRA_NON_CRA_NOTICE =
  "HGN Industries Ltd is not a Consumer Reporting Agency under the US Fair Credit Reporting Act (15 U.S.C. § 1681). Do not use sanctions or UK entity screening outputs to determine consumer credit, employment, tenant, or insurance eligibility.";

export const FATF_CITATION =
  "[FATF (Oct 2026), High-Risk Jurisdictions subject to a Call for Action & Jurisdictions under Increased Monitoring, https://www.fatf-gafi.org/en/countries/black-and-grey-lists.html (accessed 2026-12-16)]";

export const FATF_VERBATIM_ADAPTATION_DISCLAIMER =
  "This is an adaptation of an original work by the Financial Action Task Force (FATF). The opinions expressed and arguments employed in this adaptation should not be reported as representing the official views of the FATF or of its Members or of its Secretariat.";

export const SNOMED_NON_CLINICAL_NOTICE =
  "Syntactic schema validation only — not a medical device, clinical decision support tool, or substitute for clinical judgement. SNOMED CT validation checks canonical URI and numeric SCTID syntax only (no SNOMED CT terminology files are distributed); use in Non-Member Territories requires SNOMED International MLDS Affiliate licensing.";

export const SNOMED_MEMBER_TERRITORIES: ReadonlySet<string> = new Set([
  "AR",
  "AT",
  "AU",
  "BE",
  "BH",
  "BN",
  "CA",
  "CH",
  "CL",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GB",
  "GR",
  "HK",
  "HR",
  "HU",
  "IE",
  "IL",
  "IN",
  "IS",
  "IT",
  "JO",
  "KR",
  "LT",
  "LU",
  "MT",
  "MY",
  "NL",
  "NO",
  "NZ",
  "PL",
  "PT",
  "QA",
  "SA",
  "SE",
  "SG",
  "SI",
  "SK",
  "UA",
  "US",
  "UY",
]);

export function normalizeSnomedTerritory(rawIso2: string): string {
  const upper = rawIso2.trim().toUpperCase();
  return upper === "UK" ? "GB" : upper;
}

export function isSnomedMemberTerritory(rawIso2: string): boolean {
  return SNOMED_MEMBER_TERRITORIES.has(normalizeSnomedTerritory(rawIso2));
}

export class SnomedTerritoryLicenseError extends Error {
  readonly deploymentTerritoryIso2: string;

  constructor(deploymentTerritoryIso2: string) {
    const normalized = normalizeSnomedTerritory(deploymentTerritoryIso2);
    super(
      `Territory '${normalized}' is not a SNOMED International Member Territory. Register an Affiliate licence via SNOMED International MLDS (https://mlds.ihtsdotools.org/) before validating SNOMED CT identifiers outside Member Territories.`
    );
    this.name = "SnomedTerritoryLicenseError";
    this.deploymentTerritoryIso2 = normalized;
  }
}

export const OGL_V3_ATTRIBUTIONS = {
  hmrc: "Contains public sector information licensed under the Open Government Licence v3.0 (Crown copyright, HM Revenue & Customs / UK Trade Tariff).",
  usitc: "US Harmonized Tariff Schedule (USITC) public-domain statutory data.",
  fcdo: "Contains UK Sanctions List public sector information licensed under the Open Government Licence v3.0 (Foreign, Commonwealth & Development Office) alongside US Treasury OFAC public lists.",
  companiesHouse:
    "Contains Companies House public sector information licensed under the Open Government Licence v3.0 (preview sample dataset), cross-checked against UK FCDO (OGL v3.0) and US OFAC SDN lists.",
  gpdo: "Contains UK statutory legislation (Town and Country Planning (General Permitted Development) (England) Order 2015, SI 2015/596 via legislation.gov.uk) licensed under the Open Government Licence v3.0.",
  nhsEngland:
    "Contains NHS England UK Core & TRUD UKTC reference rules licensed under the Open Government Licence v3.0 (Crown copyright, NHS England) and NHS TRUD UKTC Affiliate sub-licence flow-down terms.",
  ecju: "Contains UK Strategic Export Control Lists public sector information licensed under the Open Government Licence v3.0 (Export Control Joint Unit) and EU Dual-Use Regulation (EU) 2021/821 Annex I reference correlations.",
  openapi: "OpenAPI Specification 3.1.0 validation rules (Apache-2.0 schema).",
} as const;

export function buildSnapshotAccuracyNotice(
  snapshotSha256: string,
  builtAtUtc: string,
  datasetLabel: string
): string {
  return `Deterministic output for ${datasetLabel} bounded strictly to immutable SQLite snapshot ${snapshotSha256} built at ${builtAtUtc}. Verify against official government publications before filing or executing regulated transactions.`;
}
