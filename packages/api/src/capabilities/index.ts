import type { AIProvider, Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import type { Vault } from "@atlas/privacy";

import { createMailCapability } from "../mail/capability";
import type { MailPrivacyConfig } from "../mail/privacy-config";
import { CapabilityRegistry } from "./registry";

export { CapabilityRegistry } from "./registry";
export type { Capability, ProposalType, Tool, ToolContext } from "./types";

export type CapabilityOptions = {
  db: Database;
  encryptionKey: Uint8Array;
  ai?: AIProvider | null;
  embedder?: Embedder | null;
  mailPrivacy?: MailPrivacyConfig;
  vault?: Vault;
};

/** Capabilities shipped with Atlas. Add a capability here and nothing in chat changes. */
export function createCapabilityRegistry(options: CapabilityOptions) {
  return new CapabilityRegistry([createMailCapability(options)]);
}
