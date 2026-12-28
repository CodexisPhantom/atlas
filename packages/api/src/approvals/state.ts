import type { ProposalStatus } from "@atlas/db/schema/proposals";

import { SafeToolError } from "../errors";

export type ProposalEvent = "approve" | "reject" | "edit" | "execute" | "fail";

const transitions: Record<ProposalStatus, Partial<Record<ProposalEvent, ProposalStatus>>> = {
  pending: { approve: "approved", reject: "rejected", edit: "edited" },
  edited: { approve: "approved", reject: "rejected", edit: "edited" },
  approved: { execute: "executed", fail: "failed" },
  rejected: {},
  executed: {},
  failed: {},
};

export class InvalidTransitionError extends SafeToolError {
  constructor(
    readonly from: ProposalStatus,
    readonly event: ProposalEvent,
  ) {
    super(`Cannot ${event} a proposal that is ${from}`);
  }
}

/** The proposal state machine from wiki Data-Model. Any other transition throws. */
export function transition(from: ProposalStatus, event: ProposalEvent): ProposalStatus {
  const to = transitions[from][event];
  if (!to) throw new InvalidTransitionError(from, event);
  return to;
}
