import { z } from "zod";
import {
  OGL_V3_ATTRIBUTIONS,
  SNOMED_NON_CLINICAL_NOTICE,
  SnomedTerritoryLicenseError,
  buildSnapshotAccuracyNotice,
  isSnomedMemberTerritory,
  normalizeSnomedTerritory,
} from "../../compliance/attributions.js";
import {
  SnapshotIntegrityError,
  type ReadOnlySnapshotStore,
} from "../../storage/snapshot_store.js";
import { sanitizePreview64 } from "../../tools/error_sanitizer.js";
import {
  FhirUkCoreProfileSchema,
  MAX_POINTER_LENGTH,
  MAX_TRAVERSAL_DEPTH,
  MAX_VALIDATION_ISSUES,
  ValidateFhirUkCoreOutputSchema,
  type FhirUkCoreProfile,
  type ValidateFhirUkCoreInput,
  type ValidateFhirUkCoreOutput,
  type ValidationIssue,
} from "./schemas.js";

const MAX_ODS_PATTERN_LENGTH = 128;
const MAX_BUNDLE_ENTRIES = 100;
const MAX_CONTAINED_RESOURCES = 25;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ACTIVE_NARRATIVE_RE =
  /<\s*(?:script|iframe|object|embed|svg|math|form|base|link|meta)\b|\bon[a-z]+\s*=|javascript\s*:/i;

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

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function truncatePointer(pointer: string): string {
  return pointer.length > MAX_POINTER_LENGTH
    ? `${pointer.slice(0, MAX_POINTER_LENGTH - 3)}...`
    : pointer;
}

function appendPointerSegment(basePointer: string, segment: string): string {
  if (basePointer.length >= MAX_POINTER_LENGTH) {
    return basePointer.endsWith("...")
      ? basePointer
      : `${basePointer.slice(0, MAX_POINTER_LENGTH - 3)}...`;
  }
  const remaining = MAX_POINTER_LENGTH - basePointer.length;
  const boundedSegment = segment.length > remaining ? segment.slice(0, remaining) : segment;
  return truncatePointer(`${basePointer}/${escapePointerSegment(boundedSegment)}`);
}

function formatUnknownValue(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return sanitizePreview64(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return sanitizePreview64(String(value));
  }
  if (typeof value === "symbol") {
    return sanitizePreview64(value.description ?? "symbol");
  }
  return Array.isArray(value) ? "[array]" : "[object]";
}

function compileSafeOdsRegex(pattern: string): RegExp {
  if (pattern.length === 0 || pattern.length > MAX_ODS_PATTERN_LENGTH) {
    throw new SnapshotIntegrityError(
      `Unsafe odsCodePattern length (${pattern.length}); must be 1..${MAX_ODS_PATTERN_LENGTH} characters.`
    );
  }

  const groupStack: Array<{ hasQuantifierOrAlternation: boolean }> = [];
  let inCharClass = false;
  let lastClosedGroupHadQuantifierOrAlt = false;
  let prevWasQuantifier = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw new SnapshotIntegrityError("Unsafe odsCodePattern: trailing escape character.");
      }
      if (next >= "1" && next <= "9" && !inCharClass) {
        throw new SnapshotIntegrityError(
          "Unsafe odsCodePattern: regex backreferences are not permitted."
        );
      }
      i += 1;
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = false;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const next = pattern[i + 2];
        if (next === "=" || next === "!" || next === "<") {
          throw new SnapshotIntegrityError(
            "Unsafe odsCodePattern: regex lookarounds are not permitted."
          );
        }
        if (next === ":") {
          i += 2;
        }
      }
      groupStack.push({ hasQuantifierOrAlternation: false });
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === ")") {
      const frame = groupStack.pop();
      lastClosedGroupHadQuantifierOrAlt = frame?.hasQuantifierOrAlternation ?? false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      for (const frame of groupStack) {
        frame.hasQuantifierOrAlternation = true;
      }
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === "*" || ch === "+" || ch === "{") {
      if (lastClosedGroupHadQuantifierOrAlt || prevWasQuantifier) {
        throw new SnapshotIntegrityError(
          `Unsafe odsCodePattern '${pattern}': nested or consecutive quantifiers are not permitted.`
        );
      }
      for (const frame of groupStack) {
        frame.hasQuantifierOrAlternation = true;
      }
      if (ch === "{") {
        const closeBrace = pattern.indexOf("}", i + 1);
        if (closeBrace !== -1) {
          i = closeBrace;
        }
      }
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = true;
      continue;
    }

    if (ch === "?") {
      if (!prevWasQuantifier) {
        for (const frame of groupStack) {
          frame.hasQuantifierOrAlternation = true;
        }
      }
      lastClosedGroupHadQuantifierOrAlt = false;
      prevWasQuantifier = false;
      continue;
    }

    lastClosedGroupHadQuantifierOrAlt = false;
    prevWasQuantifier = false;
  }

  try {
    return new RegExp(pattern);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(`Invalid odsCodePattern regex '${pattern}': ${detail}`);
  }
}

interface BoundedIssueCollector {
  add(issue: ValidationIssue): void;
  isTruncated(): boolean;
  finalize(): ValidationIssue[];
}

function createFhirIssueCollector(): BoundedIssueCollector {
  const issues: ValidationIssue[] = [];
  let truncated = false;
  let droppedError = false;

  return {
    add(issue: ValidationIssue): void {
      const sanitized: ValidationIssue = {
        ...issue,
        pointer: truncatePointer(issue.pointer),
      };
      if (issues.length < MAX_VALIDATION_ISSUES) {
        issues.push(sanitized);
        return;
      }
      if (!truncated) {
        truncated = true;
        const displaced = issues[MAX_VALIDATION_ISSUES - 1];
        if (displaced?.severity === "error") {
          droppedError = true;
        }
      }
      if (sanitized.severity === "error") {
        droppedError = true;
      }
      issues[MAX_VALIDATION_ISSUES - 1] = {
        pointer: "/",
        severity: droppedError ? "error" : "warning",
        ruleId: "fhir.issues_truncated",
        message: `Validation issue limit (${MAX_VALIDATION_ISSUES}) reached; additional issues were truncated.`,
      };
    },
    isTruncated(): boolean {
      return truncated;
    },
    finalize(): ValidationIssue[] {
      return issues;
    },
  };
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
  depth: number,
  rules: UkCoreRulePack,
  visited: WeakSet<object>,
  collector: BoundedIssueCollector
): void {
  if (collector.isTruncated()) {
    return;
  }
  if (typeof node !== "object" || node === null) {
    return;
  }
  if (depth > MAX_TRAVERSAL_DEPTH) {
    collector.add({
      pointer: pointer === "" ? "/" : pointer,
      severity: "error",
      ruleId: "fhir.max_traversal_depth_exceeded",
      message: `Resource nesting exceeded maximum traversal depth of ${MAX_TRAVERSAL_DEPTH}.`,
    });
    return;
  }
  if (visited.has(node)) {
    return;
  }
  visited.add(node);

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (collector.isTruncated()) {
        return;
      }
      validateCodingsRecursive(
        node[i],
        appendPointerSegment(pointer, String(i)),
        depth + 1,
        rules,
        visited,
        collector
      );
    }
    return;
  }

  const record = node as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "coding")) {
    const codingVal = record["coding"];
    const codingPointer = appendPointerSegment(pointer, "coding");
    if (!Array.isArray(codingVal)) {
      collector.add({
        pointer: codingPointer,
        severity: "error",
        ruleId: "fhir.invalid_coding_array",
        message: "FHIR 'coding' property must be an array of Coding objects.",
      });
    } else {
      for (let i = 0; i < codingVal.length; i += 1) {
        if (collector.isTruncated()) {
          return;
        }
        const entry = codingVal[i];
        const entryPointer = appendPointerSegment(codingPointer, String(i));
        if (!isPlainRecord(entry)) {
          collector.add({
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
          collector.add({
            pointer: appendPointerSegment(entryPointer, "code"),
            severity: "error",
            ruleId: "fhir.missing_coding_code",
            message: "FHIR Coding entry must include a non-empty string 'code'.",
          });
        }

        if (typeof system !== "string" || system.trim().length === 0) {
          collector.add({
            pointer: appendPointerSegment(entryPointer, "system"),
            severity: "error",
            ruleId: "ukcore.missing_coding_system",
            message: "FHIR Coding entry must include a canonical 'system' URI.",
          });
          continue;
        }

        if (!URI_RE.test(system)) {
          collector.add({
            pointer: appendPointerSegment(entryPointer, "system"),
            severity: "error",
            ruleId: "fhir.invalid_coding_system_uri",
            message: `Coding.system '${sanitizePreview64(system)}' is not a valid absolute URI.`,
          });
          continue;
        }

        const lowerSystem = system.toLowerCase();
        if (lowerSystem.includes("snomed")) {
          if (system !== rules.snomedSystem) {
            collector.add({
              pointer: appendPointerSegment(entryPointer, "system"),
              severity: "error",
              ruleId: "ukcore.invalid_snomed_system_uri",
              message: `SNOMED CT Coding.system must be exact canonical URI '${rules.snomedSystem}', got '${sanitizePreview64(system)}'.`,
            });
          } else if (typeof code === "string" && !SNOMED_CODE_RE.test(code)) {
            collector.add({
              pointer: appendPointerSegment(entryPointer, "code"),
              severity: "error",
              ruleId: "ukcore.invalid_snomed_code",
              message: `SNOMED CT code '${sanitizePreview64(code)}' must be a 6-18 digit SCTID.`,
            });
          }
        } else if (lowerSystem.includes("dmd.nhs.uk")) {
          if (system !== rules.dmdSystem) {
            collector.add({
              pointer: appendPointerSegment(entryPointer, "system"),
              severity: "error",
              ruleId: "ukcore.invalid_dmd_system_uri",
              message: `NHS dm+d Coding.system must be exact canonical URI '${rules.dmdSystem}', got '${sanitizePreview64(system)}'.`,
            });
          } else if (typeof code === "string" && !SNOMED_CODE_RE.test(code)) {
            collector.add({
              pointer: appendPointerSegment(entryPointer, "code"),
              severity: "error",
              ruleId: "ukcore.invalid_dmd_code",
              message: `NHS dm+d code '${sanitizePreview64(code)}' must be a 6-18 digit numeric identifier.`,
            });
          }
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(record, "text")) {
    const textVal = record["text"];
    if (isPlainRecord(textVal) && typeof textVal["div"] === "string") {
      if (ACTIVE_NARRATIVE_RE.test(textVal["div"])) {
        collector.add({
          pointer: appendPointerSegment(appendPointerSegment(pointer, "text"), "div"),
          severity: "error",
          ruleId: "fhir_ukcore.narrative_active_content",
          message: "FHIR text.div narrative contains forbidden active content or event handlers.",
        });
      }
    }
  }

  for (const key of Object.getOwnPropertyNames(record)) {
    if (collector.isTruncated()) {
      return;
    }
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      collector.add({
        pointer: appendPointerSegment(pointer, key),
        severity: "error",
        ruleId: "fhir_ukcore.forbidden_key",
        message: `Forbidden prototype pollution key '${sanitizePreview64(key)}' is not allowed.`,
      });
      continue;
    }
    if (key === "coding") {
      continue;
    }
    const child = record[key];
    if (key === "entry" && Array.isArray(child) && child.length > MAX_BUNDLE_ENTRIES) {
      collector.add({
        pointer: appendPointerSegment(pointer, "entry"),
        severity: "error",
        ruleId: "fhir_ukcore.bundle_entry_limit_exceeded",
        message: `Bundle.entry exceeded maximum supported length (${MAX_BUNDLE_ENTRIES}).`,
      });
      continue;
    }
    if (key === "contained" && Array.isArray(child) && child.length > MAX_CONTAINED_RESOURCES) {
      collector.add({
        pointer: appendPointerSegment(pointer, "contained"),
        severity: "error",
        ruleId: "fhir_ukcore.contained_limit_exceeded",
        message: `FHIR contained resources exceeded maximum supported length (${MAX_CONTAINED_RESOURCES}).`,
      });
      continue;
    }
    validateCodingsRecursive(
      child,
      appendPointerSegment(pointer, key),
      depth + 1,
      rules,
      visited,
      collector
    );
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
    const deploymentTerritoryIso2 = normalizeSnomedTerritory(input.deploymentTerritoryIso2 ?? "GB");
    if (!isSnomedMemberTerritory(deploymentTerritoryIso2)) {
      throw new SnomedTerritoryLicenseError(deploymentTerritoryIso2);
    }

    const meta = this.store.getMetadata();
    const { rules, odsRegex, snapshotSha256 } = this.getRulePack();
    const profileRule = rules.profiles[input.profile];
    if (!profileRule) {
      throw new Error(`UK Core rule pack does not define profile '${input.profile}'.`);
    }

    const resource = input.resource;
    const collector = createFhirIssueCollector();
    const checksExecuted: string[] = [];

    checksExecuted.push("fhir.resource_type");
    const rawResourceType = resource["resourceType"];
    const resourceType =
      typeof rawResourceType === "string" && rawResourceType.trim().length > 0
        ? rawResourceType
        : null;

    if (resourceType === null) {
      collector.add({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "fhir.missing_resource_type",
        message: "FHIR resource must declare a non-empty string 'resourceType'.",
      });
    } else if (!FHIR_RESOURCE_TYPE_RE.test(resourceType)) {
      collector.add({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "fhir.invalid_resource_type",
        message: `FHIR resourceType '${sanitizePreview64(resourceType)}' must be a valid PascalCase resource name.`,
      });
    } else if (profileRule.resourceType !== null && resourceType !== profileRule.resourceType) {
      collector.add({
        pointer: "/resourceType",
        severity: "error",
        ruleId: "ukcore.resource_type_mismatch",
        message: `Profile '${input.profile}' requires resourceType '${profileRule.resourceType}', got '${sanitizePreview64(resourceType)}'.`,
      });
    }

    checksExecuted.push("ukcore.required_fields");
    for (const field of profileRule.requiredFields) {
      if (field === "resourceType") {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(resource, field) || !isNonEmptyFieldValue(resource[field])) {
        collector.add({
          pointer: appendPointerSegment("", field),
          severity: "error",
          ruleId: "ukcore.missing_required_field",
          message: `Profile '${input.profile}' requires non-empty field '${field}'.`,
        });
      }
    }

    const rawIdentifier = resource["identifier"];
    if (rawIdentifier !== undefined && !Array.isArray(rawIdentifier)) {
      collector.add({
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
            collector.add({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_nhs_number_checksum",
              message: `NHS Number '${formatUnknownValue(value)}' failed 10-digit Modulus-11 check digit validation.`,
            });
          }
        }
      }
      if (!foundNhsSystem) {
        collector.add({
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
          collector.add({
            pointer: "/gender",
            severity: "error",
            ruleId: "ukcore.invalid_administrative_gender",
            message: `Patient.gender must be one of [${profileRule.allowedGender.join(", ")}], got '${formatUnknownValue(gender)}'.`,
          });
        }
      }
    }

    if (input.profile === "UKCore-Patient" && resource["birthDate"] !== undefined) {
      checksExecuted.push("ukcore.patient.birth_date");
      const birthDate = resource["birthDate"];
      if (typeof birthDate !== "string" || !isValidFhirDate(birthDate)) {
        collector.add({
          pointer: "/birthDate",
          severity: "error",
          ruleId: "ukcore.invalid_birth_date",
          message: `Patient.birthDate '${formatUnknownValue(birthDate)}' must be a valid FHIR date (YYYY, YYYY-MM, or YYYY-MM-DD).`,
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
            collector.add({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_ods_code",
              message: `ODS organization code '${formatUnknownValue(value)}' must match ${rules.odsCodePattern}.`,
            });
          }
        }
      }
      if (!foundOdsSystem) {
        collector.add({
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
            collector.add({
              pointer: `/identifier/${i}/value`,
              severity: "error",
              ruleId: "ukcore.invalid_practitioner_identifier",
              message: `Practitioner identifier value '${formatUnknownValue(value)}' for system '${system}' is invalid.`,
            });
          }
        }
      }
      if (!foundAcceptedSystem) {
        collector.add({
          pointer: "/identifier",
          severity: "error",
          ruleId: "ukcore.missing_practitioner_identifier",
          message: `UKCore-Practitioner requires an SDS User ID ('${rules.sdsUserIdSystem}'), GMC ('${GMC_NUMBER_SYSTEM}'), or NMC ('${NMC_NUMBER_SYSTEM}') identifier.`,
        });
      }
    }

    checksExecuted.push("ukcore.coding_terminology");
    validateCodingsRecursive(resource, "", 0, rules, new WeakSet<object>(), collector);

    const issues = collector.finalize();
    const valid = issues.every((issue) => issue.severity !== "error");

    return ValidateFhirUkCoreOutputSchema.parse({
      valid,
      resourceType,
      profile: input.profile as FhirUkCoreProfile,
      deploymentTerritoryIso2,
      snomedMemberTerritoryVerified: true,
      issues,
      checksExecuted,
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256,
      complianceNotice: `${SNOMED_NON_CLINICAL_NOTICE} ${buildSnapshotAccuracyNotice(snapshotSha256, meta.builtAtUtc, "NHS FHIR UK Core rule pack")}`,
      attributionNotice: OGL_V3_ATTRIBUTIONS.nhsEngland,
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
    const odsRegex = compileSafeOdsRegex(rules.odsCodePattern);
    this.cachedSnapshotSha256 = snapshotSha256;
    this.cachedRules = rules;
    this.cachedOdsRegex = odsRegex;
    return { rules, odsRegex, snapshotSha256 };
  }
}
