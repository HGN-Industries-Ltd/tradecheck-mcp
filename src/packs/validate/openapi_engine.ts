import { isIP } from "node:net";
import Ajv2020Import, {
  type Ajv2020 as Ajv2020Instance,
  type ErrorObject,
  type Options as AjvOptions,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import ajvRe2Import from "ajv/dist/runtime/re2.js";
import addFormatsImport, { type FormatsPlugin } from "ajv-formats";
import { isBlockedIpAddress } from "../../auth/mcp_oauth.js";
import { OGL_V3_ATTRIBUTIONS, buildSnapshotAccuracyNotice } from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import { sanitizePreview64 } from "../../tools/error_sanitizer.js";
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
type RegExpEngine = NonNullable<NonNullable<AjvOptions["code"]>["regExp"]>;

const MAX_REF_HOPS = 16;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BLOCKED_INTERNAL_HOSTNAMES = new Set(["localhost", "metadata.google.internal"]);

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
const ajvRe2Engine = resolveCjsDefault<RegExpEngine>(ajvRe2Import, "ajv/dist/runtime/re2.js");

function isSsrfBlockedUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("/")) {
    return false;
  }
  if (trimmed.startsWith("//")) {
    return true;
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return false;
  }
  const normalizedForParse = trimmed.replace(/\{[^}]+\}/g, "placeholder");
  if (!URL.canParse(normalizedForParse)) {
    return true;
  }
  const parsed = new URL(normalizedForParse);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }
  const hostname = parsed.hostname.toLowerCase();
  const bareHost =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (
    !hostname ||
    BLOCKED_INTERNAL_HOSTNAMES.has(bareHost) ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost.endsWith(".internal") ||
    bareHost.endsWith(".arpa") ||
    (isIP(bareHost) !== 0 && isBlockedIpAddress(bareHost))
  ) {
    return true;
  }
  return false;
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

function resolveLocalJsonPointerTarget(
  document: Record<string, unknown>,
  ref: string
): { readonly found: true; readonly target: unknown } | { readonly found: false } {
  if (ref === "#") {
    return { found: true, target: document };
  }
  if (!ref.startsWith("#/")) {
    return { found: false };
  }
  const rawSegments = ref.slice(2).split("/");
  let current: unknown = document;

  for (const rawSegment of rawSegments) {
    const decoded = decodePointerSegment(rawSegment);
    if (decoded === null || FORBIDDEN_OBJECT_KEYS.has(decoded)) {
      return { found: false };
    }
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(decoded)) {
        return { found: false };
      }
      const index = Number(decoded);
      if (index >= current.length) {
        return { found: false };
      }
      current = current[index];
    } else if (isPlainRecord(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, decoded)) {
        return { found: false };
      }
      current = current[decoded];
    } else {
      return { found: false };
    }
  }

  return { found: true, target: current };
}

function validateRefChain(
  document: Record<string, unknown>,
  initialRef: string
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly ruleId:
        | "openapi31.unresolved_local_ref"
        | "openapi31.circular_ref"
        | "openapi31.ref_hop_limit_exceeded"
        | "openapi31.external_ref_blocked";
      readonly message: string;
    } {
  let currentRef = initialRef;
  const seen = new Set<string>([initialRef]);
  for (let hop = 0; hop <= MAX_REF_HOPS; hop += 1) {
    if (!currentRef.startsWith("#")) {
      return {
        ok: false,
        ruleId: "openapi31.external_ref_blocked",
        message: `External or non-local $ref '${sanitizePreview64(currentRef)}' is forbidden.`,
      };
    }
    const resolved = resolveLocalJsonPointerTarget(document, currentRef);
    if (!resolved.found) {
      return {
        ok: false,
        ruleId: "openapi31.unresolved_local_ref",
        message: `Unresolved local $ref pointer '${sanitizePreview64(currentRef)}'.`,
      };
    }
    if (
      isPlainRecord(resolved.target) &&
      Object.prototype.hasOwnProperty.call(resolved.target, "$ref") &&
      typeof resolved.target["$ref"] === "string"
    ) {
      const nextRef = resolved.target["$ref"];
      if (!nextRef.startsWith("#")) {
        return {
          ok: false,
          ruleId: "openapi31.external_ref_blocked",
          message: `External or non-local $ref '${sanitizePreview64(nextRef)}' is forbidden.`,
        };
      }
      if (seen.has(nextRef)) {
        return {
          ok: false,
          ruleId: "openapi31.circular_ref",
          message: `Circular local $ref chain detected at '${sanitizePreview64(nextRef)}'.`,
        };
      }
      if (hop + 1 >= MAX_REF_HOPS) {
        return {
          ok: false,
          ruleId: "openapi31.ref_hop_limit_exceeded",
          message: `Local $ref chain exceeded maximum hop limit (${MAX_REF_HOPS}).`,
        };
      }
      seen.add(nextRef);
      currentRef = nextRef;
      continue;
    }
    return { ok: true };
  }
  return {
    ok: false,
    ruleId: "openapi31.ref_hop_limit_exceeded",
    message: `Local $ref chain exceeded maximum hop limit (${MAX_REF_HOPS}).`,
  };
}

function formatAjvError(err: ErrorObject): string {
  const base = err.message ?? "Schema constraint violation";
  const params = err.params as Record<string, unknown>;
  if (err.keyword === "additionalProperties" && typeof params["additionalProperty"] === "string") {
    return `${base} ('${sanitizePreview64(params["additionalProperty"])}')`;
  }
  if (err.keyword === "enum" && Array.isArray(params["allowedValues"])) {
    const safeValues = (params["allowedValues"] as unknown[]).map((v) => sanitizePreview64(v)).join(", ");
    return `${base}: ${safeValues}`;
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
  if (Object.prototype.hasOwnProperty.call(record, "$ref")) {
    const refValue = record["$ref"];
    if (typeof refValue === "string") {
      const refResult = validateRefChain(root, refValue);
      if (!refResult.ok) {
        collector.add({
          pointer: appendPointerSegment(pointer, "$ref"),
          severity: "error",
          ruleId: refResult.ruleId,
          message: refResult.message,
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
        ruleId: "openapi31.forbidden_key",
        message: `Forbidden prototype pollution key '${sanitizePreview64(key)}' is not allowed.`,
      });
      continue;
    }
    if (key === "$ref") {
      continue;
    }
    const child = record[key];
    if (key === "url" && typeof child === "string" && isSsrfBlockedUrl(child)) {
      collector.add({
        pointer: appendPointerSegment(pointer, key),
        severity: "error",
        ruleId: "openapi31.ssrf_url_blocked",
        message: `Server or callback URL '${sanitizePreview64(child)}' targets a forbidden scheme or private/internal host.`,
      });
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
          message: `Security requirement references undeclared securityScheme '${sanitizePreview64(schemeName)}'.`,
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
            message: `Duplicate operationId '${sanitizePreview64(operationId)}' (first declared at '${sanitizePreview64(firstPointer)}').`,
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
    const ajv = new Ajv2020Ctor({
      allErrors: true,
      strict: false,
      $data: false,
      code: { regExp: ajvRe2Engine },
    });
    applyAjvFormats(ajv as unknown as Parameters<FormatsPlugin>[0]);
    const validateSchema = ajv.compile(rulePack.schema);
    this.cachedSnapshotSha256 = snapshotSha256;
    this.cachedValidator = validateSchema;
    return { validateSchema, snapshotSha256 };
  }
}
