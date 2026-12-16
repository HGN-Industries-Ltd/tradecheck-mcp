import Ajv2020Import, {
  type Ajv2020 as Ajv2020Instance,
  type ErrorObject,
  type Options as AjvOptions,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import addFormatsImport, { type FormatsPlugin } from "ajv-formats";
import { OGL_V3_ATTRIBUTIONS, buildSnapshotAccuracyNotice } from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import {
  MAX_POINTER_LENGTH,
  MAX_TRAVERSAL_DEPTH,
  MAX_VALIDATION_ISSUES,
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

interface BoundedIssueCollector {
  add(issue: ValidationIssue): void;
  isTruncated(): boolean;
  finalize(): ValidationIssue[];
}

function createIssueCollector(): BoundedIssueCollector {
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
        ruleId: "openapi31.issues_truncated",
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
  depth: number,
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
      ruleId: "openapi31.max_traversal_depth_exceeded",
      message: `Document nesting exceeded maximum traversal depth of ${MAX_TRAVERSAL_DEPTH}.`,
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
      collectLocalRefIssues(
        root,
        node[i],
        appendPointerSegment(pointer, String(i)),
        depth + 1,
        visited,
        collector
      );
    }
    return;
  }

  const record = node as Record<string, unknown>;
  const refValue = record["$ref"];
  if (typeof refValue === "string" && refValue.startsWith("#")) {
    if (!resolveLocalJsonPointer(root, refValue)) {
      collector.add({
        pointer: appendPointerSegment(pointer, "$ref"),
        severity: "error",
        ruleId: "openapi31.unresolved_local_ref",
        message: `Unresolved local $ref pointer '${refValue}'.`,
      });
    }
  }

  for (const [key, child] of Object.entries(record)) {
    if (collector.isTruncated()) {
      return;
    }
    if (key === "$ref") {
      continue;
    }
    collectLocalRefIssues(
      root,
      child,
      appendPointerSegment(pointer, key),
      depth + 1,
      visited,
      collector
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
      const itemPointer = appendPointerSegment(`/${rootKey}`, itemKey);
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (isPlainRecord(op)) {
          entries.push({
            pointer: appendPointerSegment(itemPointer, method),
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
  collector: BoundedIssueCollector
): void {
  if (!Array.isArray(securityList)) {
    return;
  }
  for (let i = 0; i < securityList.length; i += 1) {
    const requirement = securityList[i];
    if (!isPlainRecord(requirement)) {
      continue;
    }
    const reqPointer = appendPointerSegment(pointer, String(i));
    for (const schemeName of Object.keys(requirement)) {
      if (!declaredSchemes.has(schemeName)) {
        collector.add({
          pointer: appendPointerSegment(reqPointer, schemeName),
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
    const meta = this.store.getMetadata();
    const { validateSchema, snapshotSha256 } = this.getCompiledValidator();
    const document = input.document;
    const collector = createIssueCollector();

    const schemaOk = validateSchema(document);
    if (!schemaOk && validateSchema.errors) {
      for (const err of validateSchema.errors) {
        collector.add({
          pointer: err.instancePath === "" ? "/" : err.instancePath,
          severity: "error",
          ruleId: `openapi31.schema.${err.keyword}`,
          message: formatAjvError(err),
        });
        if (collector.isTruncated()) {
          break;
        }
      }
    }

    collectLocalRefIssues(document, document, "", 0, new WeakSet<object>(), collector);

    const operations = collectOperations(document);
    const seenOperationIds = new Map<string, string>();

    for (const { pointer, operation } of operations) {
      const operationId = operation["operationId"];
      if (typeof operationId === "string" && operationId.length > 0) {
        const opIdPointer = appendPointerSegment(pointer, "operationId");
        const firstPointer = seenOperationIds.get(operationId);
        if (firstPointer !== undefined) {
          collector.add({
            pointer: opIdPointer,
            severity: "error",
            ruleId: "openapi31.duplicate_operation_id",
            message: `Duplicate operationId '${operationId}' (first declared at '${firstPointer}').`,
          });
        } else {
          seenOperationIds.set(operationId, opIdPointer);
        }
      }

      const responses = operation["responses"];
      if (isPlainRecord(responses)) {
        const statusCodes = Object.keys(responses);
        const responsesPointer = appendPointerSegment(pointer, "responses");
        const has2xx = statusCodes.some((code) => TWO_XX_RESPONSE_RE.test(code));
        if (!has2xx) {
          collector.add({
            pointer: responsesPointer,
            severity: "error",
            ruleId: "openapi31.missing_2xx_response",
            message: "Operation must define at least one 2xx success response.",
          });
        }

        const hasErrorResponse = statusCodes.some((code) =>
          ERROR_OR_DEFAULT_RESPONSE_RE.test(code)
        );
        if (!hasErrorResponse) {
          collector.add({
            pointer: responsesPointer,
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

    checkSecurityRequirements(document["security"], "/security", declaredSchemes, collector);
    for (const { pointer, operation } of operations) {
      checkSecurityRequirements(
        operation["security"],
        appendPointerSegment(pointer, "security"),
        declaredSchemes,
        collector
      );
    }

    if (input.strictSecurity) {
      if (declaredSchemes.size === 0) {
        collector.add({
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
          collector.add({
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
              collector.add({
                pointer: appendPointerSegment(pointer, "security"),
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

    const issues = collector.finalize();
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
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256,
      complianceNotice: buildSnapshotAccuracyNotice(snapshotSha256, meta.builtAtUtc, "OpenAPI 3.1.0 validation rule pack"),
      attributionNotice: OGL_V3_ATTRIBUTIONS.openapi,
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
