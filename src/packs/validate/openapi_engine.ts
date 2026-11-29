import Ajv2020Import, {
  type Ajv2020 as Ajv2020Instance,
  type ErrorObject,
  type Options as AjvOptions,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import addFormatsImport, { type FormatsPlugin } from "ajv-formats";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import {
  ValidateOpenApiOutputSchema,
  type ValidateOpenApiInput,
  type ValidateOpenApiOutput,
  type ValidationIssue,
} from "./schemas.js";

type Ajv2020Constructor = new (opts?: AjvOptions) => Ajv2020Instance;

const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
] as const;

const TWO_XX_RESPONSE_RE = /^2[0-9X]{2}$/;
const ERROR_OR_DEFAULT_RESPONSE_RE = /^([45][0-9X]{2}|default)$/;
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;
const MALFORMED_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;

function resolveCjsDefault<T>(imported: unknown, label: string): T {
  if (typeof imported === "function") {
    return imported as T;
  }
  if (typeof imported === "object" && imported !== null && "default" in imported) {
    const nested = (imported as { default: unknown }).default;
    if (typeof nested === "function") {
      return nested as T;
    }
  }
  throw new Error(`Failed to resolve ESM/CJS default export for ${label}.`);
}

const Ajv2020Ctor = resolveCjsDefault<Ajv2020Constructor>(Ajv2020Import, "ajv/dist/2020.js");
const applyAjvFormats = resolveCjsDefault<FormatsPlugin>(addFormatsImport, "ajv-formats");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function decodePercentEncodedUtf8(segment: string): string {
  const chunks: Buffer[] = [];
  let lastIndex = 0;
  const hexRe = /%([0-9A-Fa-f]{2})/g;
  let match: RegExpExecArray | null;
  while ((match = hexRe.exec(segment)) !== null) {
    if (match.index > lastIndex) {
      chunks.push(Buffer.from(segment.slice(lastIndex, match.index), "utf8"));
    }
    chunks.push(Buffer.from([Number.parseInt(match[1] ?? "00", 16)]));
    lastIndex = match.index + 3;
  }
  if (lastIndex < segment.length) {
    chunks.push(Buffer.from(segment.slice(lastIndex), "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function decodePointerSegment(rawSegment: string): string | null {
  if (MALFORMED_PERCENT_RE.test(rawSegment)) {
    return null;
  }
  const percentDecoded = rawSegment.includes("%")
    ? decodePercentEncodedUtf8(rawSegment)
    : rawSegment;
  return percentDecoded.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveLocalJsonPointer(document: Record<string, unknown>, ref: string): boolean {
  if (ref === "#") {
    return true;
  }
  if (!ref.startsWith("#/")) {
    return false;
  }
  const rawSegments = ref.slice(2).split("/");
  let current: unknown = document;

  for (const rawSegment of rawSegments) {
    const decoded = decodePointerSegment(rawSegment);
    if (decoded === null) {
      return false;
    }
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(decoded)) {
        return false;
      }
      const index = Number(decoded);
      if (index >= current.length) {
        return false;
      }
      current = current[index];
    } else if (isPlainRecord(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, decoded)) {
        return false;
      }
      current = current[decoded];
    } else {
      return false;
    }
  }

  return true;
}

function formatAjvError(err: ErrorObject): string {
  const base = err.message ?? "Schema constraint violation";
  const params = err.params as Record<string, unknown>;
  if (err.keyword === "additionalProperties" && typeof params["additionalProperty"] === "string") {
    return `${base} ('${params["additionalProperty"]}')`;
  }
  if (err.keyword === "enum" && Array.isArray(params["allowedValues"])) {
    return `${base}: ${(params["allowedValues"] as unknown[]).map(String).join(", ")}`;
  }
  return base;
}

function collectLocalRefIssues(
  root: Record<string, unknown>,
  node: unknown,
  pointer: string,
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
      collectLocalRefIssues(root, node[i], `${pointer}/${i}`, visited, issues);
    }
    return;
  }

  const record = node as Record<string, unknown>;
  const refValue = record["$ref"];
  if (typeof refValue === "string" && refValue.startsWith("#")) {
    if (!resolveLocalJsonPointer(root, refValue)) {
      issues.push({
        pointer: `${pointer}/$ref`,
        severity: "error",
        ruleId: "openapi31.unresolved_local_ref",
        message: `Unresolved local $ref pointer '${refValue}'.`,
      });
    }
  }

  for (const [key, child] of Object.entries(record)) {
    if (key === "$ref") {
      continue;
    }
    collectLocalRefIssues(
      root,
      child,
      `${pointer}/${escapePointerSegment(key)}`,
      visited,
      issues
    );
  }
}

interface OperationEntry {
  readonly pointer: string;
  readonly operation: Record<string, unknown>;
}

function collectOperations(document: Record<string, unknown>): OperationEntry[] {
  const entries: OperationEntry[] = [];
  for (const rootKey of ["paths", "webhooks"] as const) {
    const container = document[rootKey];
    if (!isPlainRecord(container)) {
      continue;
    }
    for (const [itemKey, pathItem] of Object.entries(container)) {
      if (!isPlainRecord(pathItem)) {
        continue;
      }
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (isPlainRecord(op)) {
          entries.push({
            pointer: `/${rootKey}/${escapePointerSegment(itemKey)}/${method}`,
            operation: op,
          });
        }
      }
    }
  }
  return entries;
}

function checkSecurityRequirements(
  securityList: unknown,
  pointer: string,
  declaredSchemes: ReadonlySet<string>,
  issues: ValidationIssue[]
): void {
  if (!Array.isArray(securityList)) {
    return;
  }
  for (let i = 0; i < securityList.length; i += 1) {
    const requirement = securityList[i];
    if (!isPlainRecord(requirement)) {
      continue;
    }
    for (const schemeName of Object.keys(requirement)) {
      if (!declaredSchemes.has(schemeName)) {
        issues.push({
          pointer: `${pointer}/${i}/${escapePointerSegment(schemeName)}`,
          severity: "error",
          ruleId: "openapi31.unknown_security_scheme",
          message: `Security requirement references undeclared securityScheme '${schemeName}'.`,
        });
      }
    }
  }
}

export class OpenApi31ValidatorEngine {
  private readonly store: ReadOnlySnapshotStore;
  private cachedSnapshotSha256: string | null = null;
  private cachedValidator: ValidateFunction | null = null;

  constructor(store: ReadOnlySnapshotStore) {
    this.store = store;
  }

  validate(input: ValidateOpenApiInput): ValidateOpenApiOutput {
    const { validateSchema, snapshotSha256 } = this.getCompiledValidator();
    const document = input.document;
    const issues: ValidationIssue[] = [];

    const schemaOk = validateSchema(document);
    if (!schemaOk && validateSchema.errors) {
      for (const err of validateSchema.errors) {
        issues.push({
          pointer: err.instancePath === "" ? "/" : err.instancePath,
          severity: "error",
          ruleId: `openapi31.schema.${err.keyword}`,
          message: formatAjvError(err),
        });
      }
    }

    collectLocalRefIssues(document, document, "", new WeakSet<object>(), issues);

    const operations = collectOperations(document);
    const seenOperationIds = new Map<string, string>();

    for (const { pointer, operation } of operations) {
      const operationId = operation["operationId"];
      if (typeof operationId === "string" && operationId.length > 0) {
        const firstPointer = seenOperationIds.get(operationId);
        if (firstPointer !== undefined) {
          issues.push({
            pointer: `${pointer}/operationId`,
            severity: "error",
            ruleId: "openapi31.duplicate_operation_id",
            message: `Duplicate operationId '${operationId}' (first declared at '${firstPointer}').`,
          });
        } else {
          seenOperationIds.set(operationId, `${pointer}/operationId`);
        }
      }

      const responses = operation["responses"];
      if (isPlainRecord(responses)) {
        const statusCodes = Object.keys(responses);
        const has2xx = statusCodes.some((code) => TWO_XX_RESPONSE_RE.test(code));
        if (!has2xx) {
          issues.push({
            pointer: `${pointer}/responses`,
            severity: "error",
            ruleId: "openapi31.missing_2xx_response",
            message: "Operation must define at least one 2xx success response.",
          });
        }

        const hasErrorResponse = statusCodes.some((code) =>
          ERROR_OR_DEFAULT_RESPONSE_RE.test(code)
        );
        if (!hasErrorResponse) {
          issues.push({
            pointer: `${pointer}/responses`,
            severity: "warning",
            ruleId: "openapi31.missing_error_response",
            message: "Operation should define at least one 4xx, 5xx, or default error response.",
          });
        }
      }
    }

    const components = isPlainRecord(document["components"]) ? document["components"] : null;
    const securitySchemes =
      components !== null && isPlainRecord(components["securitySchemes"])
        ? components["securitySchemes"]
        : null;
    const declaredSchemes = new Set<string>(
      securitySchemes !== null ? Object.keys(securitySchemes) : []
    );

    checkSecurityRequirements(document["security"], "/security", declaredSchemes, issues);
    for (const { pointer, operation } of operations) {
      checkSecurityRequirements(
        operation["security"],
        `${pointer}/security`,
        declaredSchemes,
        issues
      );
    }

    if (input.strictSecurity) {
      if (declaredSchemes.size === 0) {
        issues.push({
          pointer: "/components/securitySchemes",
          severity: "error",
          ruleId: "openapi31.missing_security_schemes",
          message:
            "strictSecurity requires at least one security scheme in components.securitySchemes.",
        });
      }

      const hasGlobalSecurity =
        Array.isArray(document["security"]) && document["security"].length > 0;

      if (!hasGlobalSecurity) {
        if (operations.length === 0) {
          issues.push({
            pointer: "/security",
            severity: "error",
            ruleId: "openapi31.missing_global_security",
            message: "strictSecurity requires top-level security when no operations are declared.",
          });
        } else {
          for (const { pointer, operation } of operations) {
            const hasOpSecurity =
              Array.isArray(operation["security"]) && operation["security"].length > 0;
            if (!hasOpSecurity) {
              issues.push({
                pointer: `${pointer}/security`,
                severity: "error",
                ruleId: "openapi31.missing_operation_security",
                message:
                  "strictSecurity requires global security or operation-level security on every operation.",
              });
            }
          }
        }
      }
    }

    let errorCount = 0;
    let warningCount = 0;
    for (const issue of issues) {
      if (issue.severity === "error") {
        errorCount += 1;
      } else {
        warningCount += 1;
      }
    }

    const openApiVersion = typeof document["openapi"] === "string" ? document["openapi"] : null;

    return ValidateOpenApiOutputSchema.parse({
      valid: errorCount === 0,
      openApiVersion,
      errorCount,
      warningCount,
      issues,
      snapshotSha256,
    });
  }

  private getCompiledValidator(): { validateSchema: ValidateFunction; snapshotSha256: string } {
    const snapshotSha256 = this.store.getMetadata().sqliteSha256;
    if (this.cachedValidator !== null && this.cachedSnapshotSha256 === snapshotSha256) {
      return { validateSchema: this.cachedValidator, snapshotSha256 };
    }
    const rulePack = this.store.getValidationRulePack("openapi_31");
    const ajv = new Ajv2020Ctor({ allErrors: true, strict: false });
    applyAjvFormats(ajv as unknown as Parameters<FormatsPlugin>[0]);
    const validateSchema = ajv.compile(rulePack.schema);
    this.cachedSnapshotSha256 = snapshotSha256;
    this.cachedValidator = validateSchema;
    return { validateSchema, snapshotSha256 };
  }
}
