import { parseEncryptionKey } from "@atlas/db/secret";

import { ENV } from "./env.server";

export function encryptionKey(): Uint8Array {
  return parseEncryptionKey(ENV.ENCRYPTION_KEY);
}

export function assertEncryptionKey(): void {
  encryptionKey();
}
