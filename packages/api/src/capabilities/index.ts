import type { Database } from "@atlas/db";

import { createCalendarCapability } from "../calendar/capability";
import { createMailCapability } from "../mail/capability";
import { CapabilityRegistry } from "./registry";

export { CapabilityRegistry } from "./registry";
export type { Capability, ProposalType, Tool, ToolContext } from "./types";

export type CapabilityOptions = {
  db: Database;
  encryptionKey: Uint8Array;
};

/** Capabilities shipped with Atlas. Add a capability here and nothing in chat changes. */
export function createCapabilityRegistry({ db, encryptionKey }: CapabilityOptions) {
  return new CapabilityRegistry([
    createMailCapability({ db, encryptionKey }),
    createCalendarCapability(),
  ]);
}
