import type { Database } from "@atlas/db";
import { beforeAll, describe, expect, test } from "bun:test";

import { mockAudit } from "evlog";

import { decide } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { assertOwnSession } from "../routers/chat";
import { createTestDb } from "../test-db";
import { createChatTools, type Tool } from "./tools";

let db: Database;
let registry: CapabilityRegistry;
let tools: Record<string, Tool>;
const userId = "u1";
let calls = 0;

beforeAll(async () => {
  db = await createTestDb(userId);
  registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
  const list = createChatTools({ db, userId, sessionId: "s1", registry });
  tools = Object.fromEntries(list.map((tool) => [tool.definition.name, tool]));
});

function run(name: string, args: Record<string, unknown>) {
  return tools[name]!.run(args, { id: `call-${++calls}`, name, arguments: args }) as Promise<any>;
}

const draft = { actionType: "send_email", summary: "Email Marie", payload: { to: "m@x.y" } };

describe("chat approval tools", () => {
  test("the model can only create, list, read and edit", () => {
    expect(Object.keys(tools).sort()).toEqual([
      "create_proposal",
      "edit_proposal",
      "get_proposal",
      "list_proposals",
    ]);
  });

  test("create, then read it back and list it", async () => {
    const created = await run("create_proposal", draft);
    expect(created).toMatchObject({ ...draft, status: "pending", actor: "chat" });
    expect(created).not.toHaveProperty("preview");
    expect(await run("get_proposal", { id: created.id })).toMatchObject({ id: created.id });
    const { proposals } = await run("list_proposals", { status: "pending" });
    expect(proposals.map((p: { id: string }) => p.id)).toContain(created.id);
  });

  test("a replayed tool call returns the same proposal", async () => {
    const call = { id: "same", name: "create_proposal", arguments: draft };
    const first = (await tools.create_proposal!.run(draft, call)) as { id: string };
    const second = (await tools.create_proposal!.run(draft, call)) as { id: string };
    expect(second.id).toBe(first.id);
  });

  test("edit changes a pending proposal and marks it edited", async () => {
    const created = await run("create_proposal", draft);
    const edited = await run("edit_proposal", { id: created.id, payload: { to: "new@x.y" } });
    expect(edited).toMatchObject({
      status: "edited",
      summary: "Email Marie",
      payload: { to: "new@x.y" },
    });
  });

  test("an approved proposal cannot be edited", async () => {
    const created = await run("create_proposal", draft);
    await decide(db, created.id, userId, { event: "approve" });
    await expect(run("edit_proposal", { id: created.id, summary: "x" })).rejects.toThrow(
      "Cannot edit a proposal that is approved",
    );
  });

  test("another user's proposal is not readable", async () => {
    const other = createChatTools({ db, userId: "intruder", sessionId: "s2", registry });
    const created = await run("create_proposal", draft);
    const get = other.find((tool) => tool.definition.name === "get_proposal")!;
    await expect(
      get.run({ id: created.id }, { id: "c", name: "get_proposal", arguments: {} }),
    ).rejects.toThrow("Proposal not found");
  });
});

describe("chat session ownership", () => {
  test("a foreign chat session is denied and audited", async () => {
    const captured = mockAudit();
    try {
      await expect(assertOwnSession(db, "someone-elses", userId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      captured.assertAudit({
        action: "atlas.AUTH_DENIED",
        outcome: "denied",
        target: { id: "someone-elses", kind: "chat_session" },
      });
    } finally {
      captured.restore();
    }
  });
});

describe("AI reads of a foreign proposal", () => {
  test("are denied and audited with the agent as actor", async () => {
    const captured = mockAudit();
    try {
      await expect(run("get_proposal", { id: "missing" })).rejects.toThrow("Proposal not found");
      captured.assertAudit({
        action: "atlas.AUTH_DENIED",
        outcome: "denied",
        actor: { type: "agent", id: "chat" },
      });
    } finally {
      captured.restore();
    }
  });
});
