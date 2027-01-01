import type { Database } from "@atlas/db";
import { beforeAll, describe, expect, test } from "bun:test";

import { mockAudit } from "evlog";
import { z } from "zod";

import { decide } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createMailAccount } from "../mail/accounts";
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
  registry.register({
    name: "test_notes",
    proposalTypes: [
      {
        actionType: "fake_create_note",
        schema: z.object({ to: z.string() }),
        preview: () => "Note",
        async execute() {},
      },
    ],
  });
  const list = createChatTools({ db, userId, sessionId: "s1", registry });
  tools = Object.fromEntries(list.map((tool) => [tool.definition.name, tool]));
});

function run(name: string, args: Record<string, unknown>) {
  return tools[name]!.run(args, { id: `call-${++calls}`, name, arguments: args }) as Promise<any>;
}

const draft = {
  actionType: "fake_create_note",
  summary: "Call Marie",
  payload: { to: "m@x.y" },
};

describe("chat approval tools", () => {
  test("exposes the approval tools and the registered capabilities' tools", () => {
    expect(Object.keys(tools).sort()).toEqual([
      "check_conflicts",
      "complete_task",
      "create_proposal",
      "create_task",
      "draft_mail_reply",
      "edit_proposal",
      "find_contact",
      "find_free_slots",
      "get_proposal",
      "link_note",
      "list_events",
      "list_mail_threads",
      "list_proposals",
      "list_tasks",
      "prioritize_task",
      "propose_create_contact",
      "propose_create_event",
      "propose_delete_contact",
      "propose_edit_contact",
      "propose_note",
      "read_mail_thread",
      "search_mail",
      "search_notes",
      "set_task_due_date",
      "summarize_mail_thread",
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
      summary: "Call Marie",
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

describe("chat email proposals", () => {
  const mail = { to: ["m@x.com"], subject: "Friday", text: "See you then." };
  const email = (payload: Record<string, unknown>) =>
    run("create_proposal", { actionType: "send_email", summary: "Email Marie", payload });
  const connect = (address: string) =>
    createMailAccount(db, new Uint8Array(32), {
      userId,
      provider: "gmail",
      email: address,
      password: "pw",
    });

  // The tests share the database and add one account at a time.
  test("without a mail account nothing is proposed", async () => {
    expect(await email(mail)).toEqual({ error: expect.stringContaining("No mail account") });
  });

  test("the only account is used", async () => {
    const { id } = await connect("me@x.com");
    const created = await email({ ...mail, accountId: "made-up" });
    expect(created.payload).toMatchObject({
      accountId: id,
      subject: "Friday",
    });
    expect(created.payload).not.toHaveProperty("text");
    expect(created.payload.from).toMatch(/^<EMAIL_\d+>$/);
    expect(created.payload.to).toEqual([expect.stringMatching(/^<EMAIL_\d+>$/)]);
  });

  test("an invalid payload reports every field and proposes nothing", async () => {
    const before = (await run("list_proposals", {})).proposals.length;
    const { error } = await email({ to: ["bad@"], subject: "Friday", body: "See you then." });
    expect(error).toContain("to.0");
    expect(error).toContain("text");
    expect((await run("list_proposals", {})).proposals).toHaveLength(before);
  });

  test("a recipient name with no matching contact says so", async () => {
    const result = await email({
      to: ["Nobody Here"],
      subject: "Friday",
      text: "See you then.",
    });
    expect(result).toEqual({ error: expect.stringContaining('No contact matches "Nobody Here"') });
  });

  test("with several accounts the model has to name one", async () => {
    const second = await connect("work@x.com");
    const { error } = await email(mail);
    expect(error).toContain("me@x.com, work@x.com");
    expect((await email({ ...mail, from: "nobody@x.com" })).error).toContain("me@x.com");
    const created = await email({ ...mail, from: "Work@x.com" });
    expect(created.payload.accountId).toBe(second.id);
    expect(created.payload.from).toMatch(/^<EMAIL_\d+>$/);
  });

  test("an edit is checked the same way", async () => {
    const created = await email({ ...mail, from: "me@x.com" });
    const bad = await run("edit_proposal", { id: created.id, payload: mail });
    expect(bad.error).toContain("me@x.com, work@x.com");
    const edited = await run("edit_proposal", {
      id: created.id,
      payload: { ...mail, from: "work@x.com" },
    });
    expect(edited.payload.from).toMatch(/^<EMAIL_\d+>$/);
    expect(edited.payload.accountId).not.toBe(created.payload.accountId);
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
