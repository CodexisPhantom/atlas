import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { decryptSecret, encryptSecret, parseEncryptionKey } from "./secret";

function testKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

describe("secret", () => {
  test("round-trips empty string and unicode", () => {
    const key = testKey();
    for (const plaintext of ["", "héllo wörld 🔐 日本語"]) {
      expect(decryptSecret(encryptSecret(plaintext, key), key)).toBe(plaintext);
    }
  });

  test("same plaintext encrypts differently, both decrypt", () => {
    const key = testKey();
    const a = encryptSecret("same", key);
    const b = encryptSecret("same", key);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, key)).toBe("same");
    expect(decryptSecret(b, key)).toBe("same");
  });

  test("tampered ciphertext byte and tampered tag throw", () => {
    const key = testKey();
    const payload = encryptSecret("tamper me", key);
    const [v, iv, tag, ct] = payload.split(".") as [string, string, string, string];
    const ctBuf = Buffer.from(ct, "base64url");
    ctBuf.set([(ctBuf[0] ?? 0) ^ 0x01], 0);
    const tamperedCt = `${v}.${iv}.${tag}.${ctBuf.toString("base64url")}`;
    expect(() => decryptSecret(tamperedCt, key)).toThrow();
    const tagBuf = Buffer.from(tag, "base64url");
    tagBuf.set([(tagBuf[0] ?? 0) ^ 0x01], 0);
    const tamperedTag = `${v}.${iv}.${tagBuf.toString("base64url")}.${ct}`;
    expect(() => decryptSecret(tamperedTag, key)).toThrow();
  });

  test("wrong key throws", () => {
    const payload = encryptSecret("secret", testKey());
    expect(() => decryptSecret(payload, testKey())).toThrow();
  });

  test("malformed payloads throw", () => {
    const key = testKey();
    expect(() => decryptSecret("only.two", key)).toThrow();
    expect(() => decryptSecret("a.b.c.d.e", key)).toThrow();
    expect(() => decryptSecret("v1.!!!.!!!.!!!", key)).toThrow();
    expect(() => decryptSecret("v2.eA.eA.eA", key)).toThrow();
  });

  test("ciphertext does not contain plaintext", () => {
    const key = testKey();
    const plaintext = "super-secret-plaintext-value";
    expect(encryptSecret(plaintext, key)).not.toContain(plaintext);
  });

  test("parseEncryptionKey validates input", () => {
    expect(() => parseEncryptionKey(undefined)).toThrow("ENCRYPTION_KEY is required");
    expect(() => parseEncryptionKey("")).toThrow("ENCRYPTION_KEY is required");
    expect(() => parseEncryptionKey("not-base64!!!")).toThrow(
      "ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
    expect(() => parseEncryptionKey(b64(randomBytes(16)))).toThrow(
      "ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
    expect(() => parseEncryptionKey(b64(randomBytes(33)))).toThrow(
      "ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
    const valid = b64(randomBytes(32));
    expect(parseEncryptionKey(valid)).toHaveLength(32);
  });

  test("wrong-length key throws on encrypt/decrypt", () => {
    expect(() => encryptSecret("x", new Uint8Array(16))).toThrow("encryption key must be 32 bytes");
    expect(() => decryptSecret("v1.eA.eA.eA", new Uint8Array(16))).toThrow(
      "encryption key must be 32 bytes",
    );
  });

  test("wrong-length iv or tag throws", () => {
    const key = testKey();
    const [v, iv, tag, ct] = encryptSecret("x", key).split(".") as [string, string, string, string];
    const short = (part: string) => Buffer.from(part, "base64url").subarray(1).toString("base64url");
    expect(() => decryptSecret(`${v}.${short(iv)}.${tag}.${ct}`, key)).toThrow("malformed");
    expect(() => decryptSecret(`${v}.${iv}.${short(tag)}.${ct}`, key)).toThrow("malformed");
  });

  test("aad binds ciphertext to its context", () => {
    const key = testKey();
    const payload = encryptSecret("pw", key, "mail_accounts:1:password");
    expect(decryptSecret(payload, key, "mail_accounts:1:password")).toBe("pw");
    expect(() => decryptSecret(payload, key, "mail_accounts:2:password")).toThrow();
    expect(() => decryptSecret(payload, key)).toThrow();
  });
});
