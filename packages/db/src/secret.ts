import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const ENCRYPTION_KEY_BYTES = 32;

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Parses a base64 ENCRYPTION_KEY. Throws if missing, non-base64, or not exactly 32 bytes. */
export function parseEncryptionKey(value: string | undefined): Uint8Array {
  if (value === undefined || value === "") {
    throw new Error("ENCRYPTION_KEY is required");
  }
  // Canonical base64 for 32 bytes: 44 chars ending with "=" (43 data chars + pad),
  // openssl rand -base64 32 always produces this form.
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value) && !/^[A-Za-z0-9+/]{44}$/.test(value)) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(value, "base64");
  } catch {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  if (bytes.length !== ENCRYPTION_KEY_BYTES) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  // Reject non-canonical encodings: decoding then re-encoding must round-trip.
  if (bytes.toString("base64") !== value) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return new Uint8Array(bytes);
}

function assertKeyLength(key: Uint8Array): void {
  if (key.length !== ENCRYPTION_KEY_BYTES) {
    throw new Error("encryption key must be 32 bytes");
  }
}

function toB64url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromB64url(part: string): Buffer {
  if (part === "" || !/^[A-Za-z0-9_-]+$/.test(part)) {
    throw new Error("decryptSecret: malformed ciphertext");
  }
  try {
    return Buffer.from(part, "base64url");
  } catch {
    throw new Error("decryptSecret: malformed ciphertext");
  }
}

/** AES-256-GCM. Returns "v1.<iv b64url>.<tag b64url>.<ciphertext b64url>". */
export function encryptSecret(plaintext: string, key: Uint8Array): string {
  assertKeyLength(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (tag.length !== TAG_BYTES) {
    throw new Error("encryption failed");
  }
  return `${VERSION}.${toB64url(iv)}.${toB64url(tag)}.${toB64url(ciphertext)}`;
}

/** Throws a generic error on malformed input, wrong version, or failed authentication. */
export function decryptSecret(payload: string, key: Uint8Array): string {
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
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("decryptSecret:")) {
      throw err;
    }
    throw new Error("decryptSecret: authentication failed");
  }
}
