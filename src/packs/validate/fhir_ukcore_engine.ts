import { z } from "zod";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import {
  FhirUkCoreProfileSchema,
  ValidateFhirUkCoreOutputSchema,
  type FhirUkCoreProfile,
  type ValidateFhirUkCoreInput,
  type ValidateFhirUkCoreOutput,
  type ValidationIssue,
} from "./schemas.js";

const TEN_DIGITS_RE = /^\d{10}$/;
const FHIR_RESOURCE_TYPE_RE = /^[A-Z][A-Za-z]+$/;
const FHIR_DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const URI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/;
const SNOMED_CODE_RE = /^\d{6,18}$/;
const PRACTITIONER_ID_VALUE_RE = /^[A-Za-z0-9-]{4,20}$/;

const GMC_NUMBER_SYSTEM = "https://fhir.hl7.org.uk/Id/gmc-number";
const NMC_NUMBER_SYSTEM = "https://fhir.hl7.org.uk/Id/nmc-number";

const UkCoreProfileRuleSchema = z
  .object({
    resourceType: z.string().nullable(),
    requiredFields: z.array(z.string()),
    requireNhsNumber: z.boolean().optional(),
    allowedGender: z.array(z.string()).optional(),
    requireOdsCode: z.boolean().optional(),
    requireSdsOrGmc: z.boolean().optional(),
  })
  .strict();

const UkCoreRulePackSchema = z
  .object({
    fhirVersion: z.string(),
    ukCoreRelease: z.string(),
    nhsNumberSystem: z.string().url(),
    odsOrganizationSystem: z.string().url(),
    sdsUserIdSystem: z.string().url(),
    snomedSystem: z.string().url(),
    dmdSystem: z.string().url(),
    odsCodePattern: z.string().min(1),
    profiles: z.record(FhirUkCoreProfileSchema, UkCoreProfileRuleSchema),
  })
  .strict();

type UkCoreRulePack = z.infer<typeof UkCoreRulePackSchema>;

export function validateNhsNumber(rawValue: string): boolean {
  if (!TEN_DIGITS_RE.test(rawValue)) {
    return false;
  }
  let weightedSum = 0;
  for (let i = 0; i < 9; i += 1) {
    const digit = rawValue.charCodeAt(i) - 48;
    weightedSum += digit * (10 - i);
  }
  const remainder = weightedSum % 11;
  const rawCheckDigit = 11 - remainder;
  // NHS Modulus-11 specification: remainder 1 (check digit 10) is never a valid NHS Number.
  if (rawCheckDigit === 10) {
    return false;
  }
  const expectedCheckDigit = rawCheckDigit === 11 ? 0 : rawCheckDigit;
  const actualCheckDigit = rawValue.charCodeAt(9) - 48;
  return actualCheckDigit === expectedCheckDigit;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyFieldValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return true;
}

function isValidFhirDate(value: string): boolean {
  const match = FHIR_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const monthStr = match[2];
  const dayStr = match[3];
  if (monthStr === undefined) {
    return year >= 1;
  }
  const month = Number(monthStr);
  if (month < 1 || month > 12) {
    return false;
  }
  if (dayStr === undefined) {
    return true;
  }
  const day = Number(dayStr);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function validateCodingsRecursive(
  node: unknown,
  pointer: string,
  rules: UkCoreRulePack,
  visited: WeakSet<object>,
  issues: ValidationIssue[]
): void {
  if (typeof node !== "object" || node === null) {
    return;
  }
  if (visited.has(node)) {
    return;
  }
  visited.add(node);

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      validateCodingsRecursive(node[i], `${pointer}/${i}`, rules, visited, issues);
    }
    return;
  }

  const record = node as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "coding")) {
    const codingVal = record["coding"];
    const codingPointer = `${pointer}/coding`;
    if (!Array.isArray(codingVal)) {
      issues.push({
        pointer: codingPointer,
        severity: "error",
        ruleId: "fhir.invalid_coding_array",
        message: "FHIR 'coding' property must be an array of Coding objects.",
      });
    } else {
      for (let i = 0; i < codingVal.length; i += 1) {
        const entry = codingVal[i];
        const entryPointer = `${codingPointer}/${i}`;
        if (!isPlainRecord(entry)) {
          issues.push({
            pointer: entryPointer,
            severity: "error",
            ruleId: "fhir.invalid_coding_entry",
            message: "Each FHIR Coding entry must be a JSON object.",
          });
          continue;
        }

        const system = entry["system"];
        const code = entry["code"];

        if (typeof code !== "string" || code.trim().length === 0) {
          issues.push({
            pointer: `${entryPointer}/code`,
            severity: "error",
            ruleId: "fhir.missing_coding_code",
            message: "FHIR Coding entry must include a non-empty string 'code'.",
          });
        }

        if (typeof system !== "string" || system.trim().length === 0) {
          issues.push({
            pointer: `${entryPointer}/system`,
            severity: "error",
            ruleId: "ukcore.missing_coding_system",
            message: "FHIR Coding entry must include a canonical 'system' URI.",
          });
          continue;
        }

        if (!URI_RE.test(system)) {
          issues.push({
            pointer: `${entryPointer}/system`,
            severity: "error",
            ruleId: "fhir.invalid_coding_system_uri",
            message: `Coding.system '${system}' is not a valid absolute URI.`,
          });
          continue;
        }

        const lowerSystem = system.toLowerCase();
        if (lowerSystem.includes("snomed")) {
          if (system !== rules.snomedSystem) {
            issues.push({
              pointer: `${entryPointer}/system`,
              severity: "error",
              ruleId: "ukcore.invalid_snomed_system_uri",
              message: `SNOMED CT Coding.system must be exact canonical URI '${rules.snomedSystem}', got '${system}'.`,
            });
          } else if (typeof code === "string" && !SNOMED_CODE_RE.test(code)) {
            issues.push({
              pointer: `${entryPointer}/code`,
              severity: "error",
              ruleId: "ukcore.invalid_snomed_code",
              message: `SNOMED CT code '${code}' must be a 6-18 digit SCTID.`,
            });
          }
        } else if (lowerSystem.includes("dmd.nhs.uk")) {
          if (system !== rules.dmdSystem) {
            issues.push({
              pointer: `${entryPointer}/system`,
              severity: "error",
              ruleId: "ukcore.invalid_dmd_system_uri",
              message: `NHS dm+d Coding.system must be exact canonical URI '${rules.dmdSystem}', got '${system}'.`,
            });
          } else if (typeof code === "string" && !SNOMED_CODE_RE.test(code)) {
            issues.push({
              pointer: `${entryPointer}/code`,
              severity: "error",
              ruleId: "ukcore.invalid_dmd_code",
              message: `NHS dm+d code '${code}' must be a 6-18 digit numeric identifier.`,
            });
          }
        }
      }
    }
  }

  for (const [key, child] of Object.entries(record)) {
    if (key === "coding") {
      continue;
    }
    validateCodingsRecursive(child, `${pointer}/${key}`, rules, visited, issues);
  }
}

export class FhirUkCoreValidatorEngine {
  private readonly store: ReadOnlySnapshotStore;
  private cachedSnapshotSha256: string | null = null;
  private cachedRules: UkCoreRulePack | null = null;
  private cachedOdsRegex: RegExp | null = null;

  constructor(store: ReadOnlySnapshotStore) {
    this.store = store;
  }

  validate(input: ValidateFhirUkCoreInput): ValidateFhirUkCoreOutput {
    const { rules, odsRegex, snapshotSha256 } = this.getRulePack();
    const profileRule = rules.profiles[input.profile];
    if (!profileRule) {
      throw new Error(`UK Core rule pack does not define profile '${input.profile}'.`);
    }

    const resource = input.resource;
    const issues: ValidationIssue[] = [];
    const checksExecuted: string[] = [];

    checksExecuted.push("fhir.resource_type");
    const rawResourceType = resource["resourceType"];
    const resourceType =
      typeof rawResourceType === "string" && rawResourceType.trim().length > 0
        ? rawResourceType
        : null;

    if (resourceType === null) {
      issues.push({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "fhir.missing_resource_type",
        message: "FHIR resource must declare a non-empty string 'resourceType'.",
      });
    } else if (!FHIR_RESOURCE_TYPE_RE.test(resourceType)) {
      issues.push({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "fhir.invalid_resource_type",
        message: `FHIR resourceType '${resourceType}' must be a valid PascalCase resource name.`,
      });
    } else if (profileRule.resourceType !== null && resourceType !== profileRule.resourceType) {
      issues.push({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "ukcore.resource_type_mismatch",
        message: `Profile '${input.profile}' requires resourceType '${profileRule.resourceType}', got '${resourceType}'.`,
      });
    }

    checksExecuted.push("ukcore.required_fields");
    for (const field of profileRule.requiredFields) {
      if (field === "resourceType") {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(resource, field) || !isNonEmptyFieldValue(resource[field])) {
        issues.push({
          pointer: `/${field}`,
          severity: "error",
          ruleId: "ukcore.missing_required_field",
          message: `Profile '${input.profile}' requires non-empty field '${field}'.`,
        });
      }
    }

    const rawIdentifier = resource["identifier"];
    if (rawIdentifier !== undefined && !Array.isArray(rawIdentifier)) {
      issues.push({
        pointer: "/identifier",
        severity: "error",
        ruleId: "fhir.invalid_identifier_array",
        message: "FHIR 'identifier' property must be an array of Identifier objects.",
      });
    }
    const identifiers = Array.isArray(rawIdentifier) ? rawIdentifier : [];

    if (profileRule.requireNhsNumber) {
      checksExecuted.push("ukcore.patient.nhs_number");
      let foundNhsSystem = false;
      for (let i = 0; i < identifiers.length; i += 1) {
        const entry = identifiers[i];
        if (!isPlainRecord(entry)) {
          continue;
        }
        if (entry["system"] === rules.nhsNumberSystem) {
          foundNhsSystem = true;
          const value = entry["value"];
          if (typeof value !== "string" || !validateNhsNumber(value)) {
            issues.push({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_nhs_number_checksum",
              message: `NHS Number '${String(value ?? "")}' failed 10-digit Modulus-11 check digit validation.`,
            });
          }
        }
      }
      if (!foundNhsSystem) {
        issues.push({
          pointer: "/identifier",
          severity: "error",
          ruleId: "ukcore.missing_nhs_number_system",
          message: `UKCore-Patient requires an identifier with system '${rules.nhsNumberSystem}'.`,
        });
      }
    }

    if (profileRule.allowedGender) {
      checksExecuted.push("ukcore.patient.gender");
      const gender = resource["gender"];
      if (gender !== undefined) {
        if (typeof gender !== "string" || !profileRule.allowedGender.includes(gender)) {
          issues.push({
            pointer: "/gender",
            severity: "error",
            ruleId: "ukcore.invalid_administrative_gender",
            message: `Patient.gender must be one of [${profileRule.allowedGender.join(", ")}], got '${String(gender)}'.`,
          });
        }
      }
    }

    if (input.profile === "UKCore-Patient" && resource["birthDate"] !== undefined) {
      checksExecuted.push("ukcore.patient.birth_date");
      const birthDate = resource["birthDate"];
      if (typeof birthDate !== "string" || !isValidFhirDate(birthDate)) {
        issues.push({
          pointer: "/birthDate",
          severity: "error",
          ruleId: "ukcore.invalid_birth_date",
          message: `Patient.birthDate '${String(birthDate)}' must be a valid FHIR date (YYYY, YYYY-MM, or YYYY-MM-DD).`,
        });
      }
    }

    if (profileRule.requireOdsCode) {
      checksExecuted.push("ukcore.organization.ods_code");
      let foundOdsSystem = false;
      for (let i = 0; i < identifiers.length; i += 1) {
        const entry = identifiers[i];
        if (!isPlainRecord(entry)) {
          continue;
        }
        if (entry["system"] === rules.odsOrganizationSystem) {
          foundOdsSystem = true;
          const value = entry["value"];
          if (typeof value !== "string" || !odsRegex.test(value)) {
            issues.push({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_ods_code",
              message: `ODS organization code '${String(value ?? "")}' must match ${rules.odsCodePattern}.`,
            });
          }
        }
      }
      if (!foundOdsSystem) {
        issues.push({
          pointer: "/identifier",
          severity: "error",
          ruleId: "ukcore.missing_ods_system",
          message: `UKCore-Organization requires an identifier with system '${rules.odsOrganizationSystem}'.`,
        });
      }
    }

    if (profileRule.requireSdsOrGmc) {
      checksExecuted.push("ukcore.practitioner.identifier");
      const allowedPractitionerSystems = new Set<string>([
        rules.sdsUserIdSystem,
        GMC_NUMBER_SYSTEM,
        NMC_NUMBER_SYSTEM,
      ]);
      let foundAcceptedSystem = false;
      for (let i = 0; i < identifiers.length; i += 1) {
        const entry = identifiers[i];
        if (!isPlainRecord(entry)) {
          continue;
        }
        const system = entry["system"];
        if (typeof system === "string" && allowedPractitionerSystems.has(system)) {
          foundAcceptedSystem = true;
          const value = entry["value"];
          if (typeof value !== "string" || !PRACTITIONER_ID_VALUE_RE.test(value)) {
            issues.push({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_practitioner_identifier",
              message: `Practitioner identifier value '${String(value ?? "")}' for system '${system}' is invalid.`,
            });
          }
        }
      }
      if (!foundAcceptedSystem) {
        issues.push({
          pointer: "/identifier",
          severity: "error",
          ruleId: "ukcore.missing_practitioner_identifier",
          message: `UKCore-Practitioner requires an SDS User ID ('${rules.sdsUserIdSystem}'), GMC ('${GMC_NUMBER_SYSTEM}'), or NMC ('${NMC_NUMBER_SYSTEM}') identifier.`,
        });
      }
    }

    checksExecuted.push("ukcore.coding_terminology");
    validateCodingsRecursive(resource, "", rules, new WeakSet<object>(), issues);

    const valid = issues.every((issue) => issue.severity !== "error");

    return ValidateFhirUkCoreOutputSchema.parse({
      valid,
      resourceType,
      profile: input.profile as FhirUkCoreProfile,
      issues,
      checksExecuted,
      snapshotSha256,
    });
  }

  private getRulePack(): {
    rules: UkCoreRulePack;
    odsRegex: RegExp;
    snapshotSha256: string;
  } {
    const snapshotSha256 = this.store.getMetadata().sqliteSha256;
    if (
      this.cachedRules !== null &&
      this.cachedOdsRegex !== null &&
      this.cachedSnapshotSha256 === snapshotSha256
    ) {
      return {
        rules: this.cachedRules,
        odsRegex: this.cachedOdsRegex,
        snapshotSha256,
      };
    }

    const record = this.store.getValidationRulePack("ukcore_fhir_r4");
    const rules = UkCoreRulePackSchema.parse(record.schema);
    const odsRegex = new RegExp(rules.odsCodePattern);
    this.cachedSnapshotSha256 = snapshotSha256;
    this.cachedRules = rules;
    this.cachedOdsRegex = odsRegex;
    return { rules, odsRegex, snapshotSha256 };
  }
}
