import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const CLAIM_TOKEN_VERSION = "v1";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function deriveClaimKey(secret: string | Buffer): Buffer {
  if (typeof secret === "string" && secret.trim().length === 0) {
    throw new Error("Claim token encryption secret must not be empty.");
  }
  if (Buffer.isBuffer(secret) && secret.byteLength === 0) {
    throw new Error("Claim token encryption secret buffer must not be empty.");
  }
  return createHash("sha256").update("paidmcp:claim_token:v1:").update(secret).digest();
}

export function encryptClaimToken(
  plaintextApiKey: string,
  sessionId: string,
  secret: string | Buffer
): string {
  if (!sessionId) {
    throw new Error("sessionId is required as AES-256-GCM AAD.");
  }
  const key = deriveClaimKey(secret);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(sessionId, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintextApiKey, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    CLAIM_TOKEN_VERSION,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptClaimToken(
  payload: string,
  sessionId: string,
  secret: string | Buffer
): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== CLAIM_TOKEN_VERSION) {
    throw new Error("Invalid encrypted claim token payload format.");
  }
  const [, ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new Error("Incomplete encrypted claim token payload.");
  }
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(tagB64, "base64url");
  const ciphertext = Buffer.from(ctB64, "base64url");
  if (iv.byteLength !== IV_BYTES || authTag.byteLength !== AUTH_TAG_BYTES) {
    throw new Error("Invalid IV or authentication tag length in claim token.");
  }
  const key = deriveClaimKey(secret);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(sessionId, "utf8"));
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}
