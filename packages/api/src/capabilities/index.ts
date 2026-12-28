import type { Database } from "@atlas/db";

import { createCalendarCapability } from "../calendar/capability";
import { createMailCapability } from "../mail/capability";
import { createNotesCapability } from "../notes/capability";
import { createTasksCapability } from "../tasks/capability";
import { CapabilityRegistry } from "./registry";

export { CapabilityRegistry } from "./registry";
export type { Capability, ProposalType, Tool, ToolContext } from "./types";

export type CapabilityOptions = {
  db: Database;
  encryptionKey: Uint8Array;
  /** Test seam for relative dates read by task tools. */
  now?: () => Date;
};

/** Capabilities shipped with Atlas. Add a capability here and nothing in chat changes. */
export function createCapabilityRegistry({ db, encryptionKey, now }: CapabilityOptions) {
  const registry = new CapabilityRegistry();
  registry.register(createMailCapability({ db, encryptionKey }));
  registry.register(createCalendarCapability());
  registry.register(createNotesCapability({ db }));
  registry.register(createTasksCapability({ db, registry, now }));
  return registry;
}
