import { decryptSecret, encryptSecret } from "@atlas/db/secret";
import { restore, Vault } from "@atlas/privacy";

const aad = (sessionId: string) => `chat_sessions:${sessionId}:vault`;

export class ChatVaultError extends Error {
  constructor() {
    super("Chat session vault could not be read");
  }
}

/** Opens the sealed session vault. A non-empty vault that cannot be read fails closed. */
export function openChatVault(sessionId: string, sealed: string | null, key: Uint8Array): Vault {
  if (!sealed) return new Vault();
  try {
    return Vault.fromJSON(JSON.parse(decryptSecret(sealed, key, aad(sessionId))));
  } catch {
    throw new ChatVaultError();
  }
}

export function sealChatVault(sessionId: string, vault: Vault, key: Uint8Array): string {
  return encryptSecret(JSON.stringify(vault.toJSON()), key, aad(sessionId));
}

export const restoreText = (text: string, vault: Vault) => restore(text, vault).text;

export function restoreValue(value: unknown, vault: Vault): unknown {
  if (value instanceof Date) return value;
  if (typeof value === "string") return restoreText(value, vault);
  if (Array.isArray(value)) return value.map((item) => restoreValue(item, vault));
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, restoreValue(item, vault)]),
    );
  }
  return value;
}
