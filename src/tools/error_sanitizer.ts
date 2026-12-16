import { createHash } from "node:crypto";

const MAX_PREVIEW_CHARS = 64;

export function sanitizePreview64(raw: unknown): string {
  const str =
    typeof raw === "string"
      ? raw
      : raw === null
        ? "null"
        : raw === undefined
          ? ""
          : typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint"
            ? String(raw)
            : typeof raw === "symbol"
              ? raw.description ?? "symbol"
              : Array.isArray(raw)
                ? "[array]"
                : "[object]";

  const asciiPrintable = str
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (asciiPrintable.length <= MAX_PREVIEW_CHARS) {
    return asciiPrintable;
  }
  return `${asciiPrintable.slice(0, MAX_PREVIEW_CHARS - 3)}...`;
}

export function formatSafeValidationError(
  code: string,
  pointer: string,
  preview?: unknown
): string {
  const safeCode = sanitizePreview64(code) || "validation_error";
  const safePointer = sanitizePreview64(pointer) || "/";
  if (preview === undefined) {
    return `${safeCode} at ${safePointer}`;
  }
  const safePreview = sanitizePreview64(preview);
  return safePreview.length > 0
    ? `${safeCode} at ${safePointer}: '${safePreview}'`
    : `${safeCode} at ${safePointer}`;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
