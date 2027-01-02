import { describe, expect, test } from "bun:test";

import { proposalsOf } from "./proposals";

const proposal = (id: string, status = "pending") => ({
  id,
  actionType: "create_event",
  summary: 'Create event "Point projet"',
  status,
});

describe("proposals shown under a chat reply", () => {
  test("includes proposals made by capability tools", () => {
    expect(proposalsOf([{ name: "propose_create_event", result: proposal("p1") }])).toEqual([
      proposal("p1"),
    ]);
  });

  test("shows an edited proposal once, with its latest state", () => {
    expect(
      proposalsOf([
        { name: "propose_create_event", result: proposal("p1") },
        { name: "edit_proposal", result: proposal("p1", "edited") },
      ]),
    ).toEqual([proposal("p1", "edited")]);
  });

  test("ignores reads, errors and other results", () => {
    expect(
      proposalsOf([
        { name: "get_proposal", result: proposal("p1") },
        { name: "list_proposals", result: { proposals: [proposal("p2")] } },
        { name: "propose_create_event", result: { error: "Event summary is required." } },
        { name: "list_events", result: { events: [], truncated: false } },
        { name: "find_free_slots", result: null },
      ]),
    ).toEqual([]);
  });
});
