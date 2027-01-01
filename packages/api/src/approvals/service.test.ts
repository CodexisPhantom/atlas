import type { Database } from "@atlas/db";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mockAudit } from "evlog";
import { z } from "zod";

import { CapabilityRegistry } from "../capabilities/registry";
import { createTestDb } from "../test-db";
import {
  createProposal,
  decide,
  executeProposal,
  proposalBus,
  type Executor,
  type NewProposal,
} from "./service";
import { InvalidTransitionError } from "./state";

let db: Database;
const userId = "u1";
const registry = new CapabilityRegistry([
  {
    name: "test",
    proposalTypes: [
      {
        actionType: "send_email",
        schema: z.object({}).loose(),
        preview: () => "Email",
        execute: async () => null,
      },
      {
        actionType: "edit_contact",
        schema: z.object({}).loose(),
        preview: () => "Edit contact",
        execute: async () => null,
      },
      {
        actionType: "create_event",
        schema: z.object({}).loose(),
        preview: () => "Create event",
        execute: async () => null,
      },
    ],
  },
]);

beforeAll(async () => {
  db = await createTestDb(userId);
});

let keys = 0;
function proposal(overrides: Partial<NewProposal> = {}) {
  return createProposal(
    db,
    {
      userId,
      actor: "chat",
      actionType: "send_email",
      summary: "Email Marie",
      payload: { to: "marie@test.dev" },
      idempotencyKey: `key-${++keys}`,
      ...overrides,
    },
    registry,
  );
}

function countingExecutor(
  run: () => Promise<unknown> = async () => ({ sent: true }),
  auditResult?: (result: unknown) => unknown,
) {
  const calls: string[] = [];
  const executor: Executor = async (_payload, p) => {
    calls.push(p.id);
    return run();
  };
  if (auditResult) executor.auditResult = auditResult;
  return { calls, executors: { send_email: executor } };
}

describe("createProposal", () => {
  test("the same idempotency key returns the first proposal", async () => {
    const first = await proposal({ idempotencyKey: "dup" });
    const second = await proposal({ idempotencyKey: "dup", summary: "other" });
    expect(second.id).toBe(first.id);
    expect(second.summary).toBe("Email Marie");
  });

  test("publishes the new proposal on the bus", async () => {
    const seen: string[] = [];
    const stop = proposalBus.subscribe("changed", (p) => seen.push(p.id));
    const created = await proposal();
    stop();
    expect(seen).toEqual([created.id]);
  });
});

describe("decide", () => {
  test("edit then approve", async () => {
    const p = await proposal();
    const edited = await decide(db, p.id, userId, { event: "edit", payload: { to: "x@y.z" } });
    expect(edited).toMatchObject({ status: "edited", payload: { to: "x@y.z" } });
    expect((await decide(db, p.id, userId, { event: "approve" })).status).toBe("approved");
  });

  test("a terminal proposal throws", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "reject" });
    await expect(decide(db, p.id, userId, { event: "approve" })).rejects.toThrow(
      InvalidTransitionError,
    );
  });

  test("another user's proposal is not found", async () => {
    const p = await proposal();
    await expect(decide(db, p.id, "intruder", { event: "approve" })).rejects.toThrow(
      "Proposal not found",
    );
  });
});

describe("who may decide", () => {
  test("the AI may edit but not approve or reject", async () => {
    const p = await proposal();
    const edited = await decide(db, p.id, userId, { event: "edit", summary: "Better" }, "chat");
    expect(edited).toMatchObject({ status: "edited", summary: "Better", payload: p.payload });
    for (const event of ["approve", "reject"] as const) {
      await expect(decide(db, p.id, userId, { event }, "chat")).rejects.toThrow(
        "Only the user can approve or reject a proposal",
      );
      await expect(decide(db, p.id, userId, { event }, "agent")).rejects.toThrow();
    }
  });
});

describe("executeProposal", () => {
  test("a retry cannot execute twice", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor();

    const done = await executeProposal(db, p.id, executors);
    const retry = await executeProposal(db, p.id, executors);

    expect(calls).toEqual([p.id]);
    expect(done).toMatchObject({ status: "executed", result: { sent: true } });
    expect(retry.status).toBe("executed");
  });

  test("concurrent calls execute once", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor();
    await Promise.all([1, 2, 3].map(() => executeProposal(db, p.id, executors)));
    expect(calls).toHaveLength(1);
  });

  test("a throwing executor marks the proposal failed, and it is not retried", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor(async () => {
      throw new Error("SMTP down");
    });
    expect(await executeProposal(db, p.id, executors)).toMatchObject({
      status: "failed",
      error: "SMTP down",
    });
    await executeProposal(db, p.id, executors);
    expect(calls).toHaveLength(1);
  });

  test("a pending proposal is never executed", async () => {
    const p = await proposal();
    const { calls, executors } = countingExecutor();
    expect((await executeProposal(db, p.id, executors)).status).toBe("pending");
    expect(calls).toHaveLength(0);
  });

  test("without an executor the proposal stays approved", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    expect((await executeProposal(db, p.id, {})).status).toBe("approved");
  });
});

describe("audit trail", () => {
  let captured: ReturnType<typeof mockAudit>;
  beforeEach(() => {
    captured = mockAudit();
  });
  afterEach(() => captured.restore());

  test("each step records the actor, the proposal and the outcome", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "edit", summary: "Tuned" }, "chat");
    await decide(db, p.id, userId, { event: "approve" });
    await executeProposal(db, p.id, countingExecutor().executors);

    const target = { type: "proposal", id: p.id };
    const agent = { type: "agent" as const, id: "chat" };
    const owner = { type: "user" as const, id: userId };
    captured.assertAudit({
      action: "atlas.PROPOSAL_CREATED",
      outcome: "success",
      actor: agent,
      target,
    });
    captured.assertAudit({
      action: "atlas.PROPOSAL_EDITED",
      outcome: "success",
      actor: agent,
      target,
    });
    captured.assertAudit({
      action: "atlas.PROPOSAL_APPROVED",
      outcome: "success",
      actor: owner,
      target,
    });
    captured.assertAudit({ action: "atlas.PROPOSAL_EXECUTED", outcome: "success", target });
  });

  test("a failed execution is recorded as a failure with its reason", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    await executeProposal(
      db,
      p.id,
      countingExecutor(async () => {
        throw new Error("SMTP down");
      }).executors,
    );
    expect(
      captured.assertAudit({ action: "atlas.PROPOSAL_FAILED", outcome: "failure" }).reason,
    ).toBe("SMTP down");
  });

  test("the AI approving or rejecting is denied and audited", async () => {
    const p = await proposal();
    for (const [event, action] of [
      ["approve", "atlas.PROPOSAL_APPROVED"],
      ["reject", "atlas.PROPOSAL_REJECTED"],
    ] as const) {
      await expect(decide(db, p.id, userId, { event }, "chat")).rejects.toThrow();
      captured.assertAudit({ action, outcome: "denied", actor: { type: "agent", id: "chat" } });
    }
  });

  test("a foreign proposal is denied and audited", async () => {
    const p = await proposal();
    await expect(decide(db, p.id, "intruder", { event: "approve" })).rejects.toThrow();
    captured.assertAudit({
      action: "atlas.AUTH_DENIED",
      outcome: "denied",
      actor: { id: "intruder" },
      target: { id: p.id, kind: "proposal" },
    });
  });

  test("an invalid transition is recorded as a failure", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "reject" });
    await expect(decide(db, p.id, userId, { event: "approve" })).rejects.toThrow();
    captured.assertAudit({ action: "atlas.PROPOSAL_APPROVED", outcome: "failure" });
  });

  test("credentials in an edited payload are redacted from the diff", async () => {
    const p = await proposal({ payload: { to: "m@x.y", password: "old-secret" } });
    await decide(db, p.id, userId, {
      event: "edit",
      payload: { to: "m@x.y", password: "new-secret" },
    });
    const edited = captured.assertAudit({ action: "atlas.PROPOSAL_EDITED" });
    expect(JSON.stringify(edited.changes)).not.toContain("secret");
    expect(JSON.stringify(edited.changes)).toContain("[REDACTED]");
  });

  test("contact summaries and before/after snapshots are redacted on edit", async () => {
    const before = {
      displayName: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      organization: "Analytical Engines",
      emails: [{ value: "ada@example.ch", type: "work" }],
      phones: [{ value: "+41 79 555 01 01", type: "cell" }],
      notes: "First programmer",
    };
    const p = await proposal({
      actionType: "edit_contact",
      summary: 'Edit contact "Ada Lovelace"',
      payload: { cardId: "card-1", before, after: { ...before, organization: "Countess" } },
    });
    await decide(db, p.id, userId, {
      event: "edit",
      summary: 'Edit contact "Grace Hopper"',
      payload: {
        cardId: "card-1",
        before,
        after: { ...before, organization: "Rear Admiral" },
      },
    });
    const edited = captured.assertAudit({ action: "atlas.PROPOSAL_EDITED" });
    const serialized = JSON.stringify(edited.changes);
    for (const secret of [
      "Ada Lovelace",
      "Grace Hopper",
      "Analytical Engines",
      "ada@example.ch",
      "+41 79 555 01 01",
      "First programmer",
      "Rear Admiral",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("[REDACTED]");
  });

  test("create_event summaries and fields are redacted on edit", async () => {
    const before = {
      accountId: "acc-1",
      calendarId: "cal-1",
      summary: "Private board meeting",
      description: "Discuss the acquisition",
      location: "Zurich office",
      attendees: [{ email: "ada@example.ch", name: "Ada Lovelace" }],
    };
    const p = await proposal({
      actionType: "create_event",
      summary: 'Create event "Private board meeting"',
      payload: before,
    });
    await decide(db, p.id, userId, {
      event: "edit",
      summary: 'Create event "New private meeting"',
      payload: {
        ...before,
        summary: "New private meeting",
        description: "Wrap up the layoffs",
        location: "Geneva office",
        attendees: [{ email: "grace@example.ch", name: "Grace Hopper" }],
      },
    });
    const edited = captured.assertAudit({ action: "atlas.PROPOSAL_EDITED" });
    const serialized = JSON.stringify(edited.changes);
    for (const secret of [
      "Private board meeting",
      "New private meeting",
      "Discuss the acquisition",
      "Wrap up the layoffs",
      "Zurich office",
      "Geneva office",
      "ada@example.ch",
      "grace@example.ch",
      "Ada Lovelace",
      "Grace Hopper",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("[REDACTED]");
  });

  test("an execution result is not audited unless the executor declares it", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    await executeProposal(
      db,
      p.id,
      countingExecutor(async () => ({
        accepted: ["marie@test.dev"],
        text: "private body",
      })).executors,
    );
    const executed = captured.assertAudit({
      action: "atlas.PROPOSAL_EXECUTED",
      outcome: "success",
    });
    expect(executed.changes).toBeUndefined();
    const serialized = JSON.stringify(executed);
    expect(serialized).not.toContain("marie@test.dev");
    expect(serialized).not.toContain("private body");
  });

  test("auditResult projects the result and redacts content fields", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    await executeProposal(
      db,
      p.id,
      countingExecutor(
        async () => ({
          title: "Groceries",
          text: "private body",
          html: "<p>private</p>",
          body: "private body",
        }),
        (result) => result,
      ).executors,
    );
    const executed = captured.assertAudit({
      action: "atlas.PROPOSAL_EXECUTED",
      outcome: "success",
    });
    expect(executed.changes).toMatchObject({
      after: {
        result: {
          title: "Groceries",
          text: "[REDACTED]",
          html: "[REDACTED]",
          body: "[REDACTED]",
        },
      },
    });
    expect(JSON.stringify(executed.changes)).not.toContain("private");
  });
});
