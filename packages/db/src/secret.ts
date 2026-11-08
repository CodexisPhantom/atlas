import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const ENCRYPTION_KEY_BYTES = 32;

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Parses a base64 ENCRYPTION_KEY. Throws if missing, non-canonical base64, or not exactly 32 bytes. */
export function parseEncryptionKey(value: string | undefined): Uint8Array {
  if (value === undefined || value === "") {
    throw new Error("ENCRYPTION_KEY is required");
  }
  // Buffer.from silently skips invalid characters, so require a canonical round-trip.
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== ENCRYPTION_KEY_BYTES || bytes.toString("base64") !== value) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return new Uint8Array(bytes);
}

function assertKeyLength(key: Uint8Array): void {
  if (key.length !== ENCRYPTION_KEY_BYTES) {
    throw new Error("encryption key must be 32 bytes");
  }
}

function fromB64url(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) {
    throw new Error("decryptSecret: malformed ciphertext");
  }
  return Buffer.from(part, "base64url");
}

/**
 * AES-256-GCM. Returns "v1.<iv b64url>.<tag b64url>.<ciphertext b64url>".
 * `aad` binds the ciphertext to its context (e.g. "mail_accounts:<id>:password");
 * decryption must pass the same value, so a ciphertext copied to another row fails.
 */
export function encryptSecret(plaintext: string, key: Uint8Array, aad = ""): string {
  assertKeyLength(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString("base64url"));
  return `${VERSION}.${parts.join(".")}`;
}

/** Throws a generic error on malformed input, wrong version, wrong key/aad, or tampering. */
export function decryptSecret(payload: string, key: Uint8Array, aad = ""): string {
  assertKeyLength(key);
  const parts = payload.split(".");
  if (parts.length !== 4) {
    throw new Error("decryptSecret: malformed ciphertext");
  }
  const [version, ivPart, tagPart, ctPart] = parts as [string, string, string, string];
  if (version !== VERSION) {
    throw new Error("decryptSecret: unsupported ciphertext version");
  }
  const iv = fromB64url(ivPart);
  const tag = fromB64url(tagPart);
  const ciphertext = ctPart === "" ? Buffer.alloc(0) : fromB64url(ctPart);
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("decryptSecret: malformed ciphertext");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("decryptSecret: authentication failed");
  }
}
