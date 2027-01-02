import type { AIProvider, Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import type { Vault } from "@atlas/privacy";

import { createCalendarCapability } from "../calendar/capability";
import type { CalDavConnectionConfig, CalDavConnector } from "../calendar/connector";
import { createContactsCapability } from "../contacts/capability";
import type { CardConnectionConfig, CardConnector } from "../contacts/connector";
import { createMailCapability } from "../mail/capability";
import type { MailPrivacyConfig } from "../mail/privacy-config";
import { createNotesCapability } from "../notes/capability";
import { createTasksCapability } from "../tasks/capability";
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
  /** Test seam for relative dates read by task and calendar tools. */
  now?: () => Date;
  /** Test seam for CardDAV writes executed from the contacts capability. */
  cardOpen?: (config: CardConnectionConfig) => Promise<CardConnector>;
  /** Test seam for CalDAV writes executed from the calendar capability. */
  calOpen?: (config: CalDavConnectionConfig) => Promise<CalDavConnector>;
};

/** Capabilities shipped with Atlas. Add a capability here and nothing in chat changes. */
export function createCapabilityRegistry(options: CapabilityOptions) {
  const registry = new CapabilityRegistry();
  registry.register(createMailCapability(options));
  registry.register(
    createCalendarCapability({
      db: options.db,
      encryptionKey: options.encryptionKey,
      open: options.calOpen,
      now: options.now,
      mailPrivacy: options.mailPrivacy,
      vault: options.vault,
    }),
  );
  registry.register(createNotesCapability({ db: options.db }));
  registry.register(createTasksCapability({ db: options.db, registry, now: options.now }));
  registry.register(
    createContactsCapability({
      db: options.db,
      encryptionKey: options.encryptionKey,
      open: options.cardOpen,
      mailPrivacy: options.mailPrivacy,
      vault: options.vault,
    }),
  );
  return registry;
}
