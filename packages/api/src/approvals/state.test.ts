import { proposalStatuses, type ProposalStatus } from "@atlas/db/schema/proposals";
import { describe, expect, test } from "bun:test";

import { InvalidTransitionError, transition, type ProposalEvent } from "./state";

const events: ProposalEvent[] = ["approve", "reject", "edit", "execute", "fail"];

const allowed: Record<string, ProposalStatus> = {
  "pending approve": "approved",
  "pending reject": "rejected",
  "pending edit": "edited",
  "edited approve": "approved",
  "edited reject": "rejected",
  "edited edit": "edited",
  "approved execute": "executed",
  "approved fail": "failed",
};

describe("proposal transitions", () => {
  for (const from of proposalStatuses) {
    for (const event of events) {
      const to = allowed[`${from} ${event}`];
      if (to) {
        test(`${from} --${event}--> ${to}`, () => {
          expect(transition(from, event)).toBe(to);
        });
      } else {
        test(`${from} --${event}--> throws`, () => {
          expect(() => transition(from, event)).toThrow(InvalidTransitionError);
        });
      }
    }
  }

  test("terminal states accept no event", () => {
    for (const from of ["rejected", "executed", "failed"] as const) {
      for (const event of events) expect(() => transition(from, event)).toThrow();
    }
  });
});
