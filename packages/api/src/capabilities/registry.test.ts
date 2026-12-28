import type { StreamEvent } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { beforeAll, describe, expect, test } from "bun:test";
import { mockAudit } from "evlog";
import { z } from "zod";

import {
  createProposal,
  decide,
  executeProposal,
  UnknownProposalTypeError,
} from "../approvals/service";
import { runToolLoop, type ChatEvent } from "../chat/loop";
import { createChatTools } from "../chat/tools";
import { createTestDb } from "../test-db";
import { createCapabilityRegistry, type CapabilityRegistry } from "./index";
import type { Capability } from "./types";

let db: Database;
const userId = "u1";
const key = new Uint8Array(32).fill(3);

beforeAll(async () => {
  db = await createTestDb(userId);
});

function fakeCapability(registry: CapabilityRegistry, executed: string[]): Capability {
  const noteSchema = z.object({ title: z.string().min(1), body: z.string().min(1) });
  return {
    name: "demo",
    tools: ({ db, userId }) => [
      {
        definition: {
          name: "write_demo",
          description: "Propose a note for the user to approve.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: { type: "string" },
            },
            required: ["title", "body"],
          },
        },
        async run(args, call) {
          const proposal = await createProposal(
            db,
            {
              userId,
              actor: "chat",
              actionType: "create_demo",
              summary: `Note: ${String(args.title)}`,
              payload: { title: args.title, body: args.body },
              idempotencyKey: `demo:${call.id}`,
            },
            registry,
          );
          return { id: proposal.id, status: proposal.status, actionType: proposal.actionType };
        },
      },
    ],
    proposalTypes: [
      {
        actionType: "create_demo",
        schema: noteSchema,
        preview: (payload) => `Note: ${String(payload.title)}`,
        async execute(payload, proposal) {
          const note = noteSchema.parse(payload);
          executed.push(proposal.id);
          return { title: note.title, body: note.body };
        },
        auditResult(result) {
          const { title } = result as { title: string };
          return { title };
        },
      },
    ],
  };
}

describe("capability registry", () => {
  test("a fake capability adds a tool, proposal type, executor and audit trail", async () => {
    const captured = mockAudit();
    try {
      const registry = createCapabilityRegistry({ db, encryptionKey: key });
      const executed: string[] = [];
      registry.register(fakeCapability(registry, executed));
      const tools = createChatTools({ db, userId, sessionId: "s1", registry });
      expect(tools.map((tool) => tool.definition.name)).toContain("write_demo");

      const turns: StreamEvent[][] = [
        [
          {
            type: "tool_call",
            call: {
              id: "call-1",
              name: "write_demo",
              arguments: { title: "Groceries", body: "Milk" },
            },
          },
        ],
        [{ type: "text", delta: "Proposed a note." }],
      ];
      const events: ChatEvent[] = [];
      for await (const event of runToolLoop({
        history: [{ role: "user", content: "Remember the groceries" }],
        streamChat: async function* () {
          yield* turns.shift() ?? [];
        },
        tools,
        saveAssistant: async () => {},
      })) {
        events.push(event);
      }

      const toolEvent = events.find((event) => event.type === "tool_call");
      expect(toolEvent).toBeDefined();
      if (!toolEvent || toolEvent.type !== "tool_call") throw new Error("expected a tool call");
      expect(toolEvent.result).toMatchObject({ status: "pending", actionType: "create_demo" });
      const createdId = (toolEvent.result as { id: string }).id;
      expect(executed).toEqual([]);

      await decide(db, createdId, userId, { event: "approve" });
      const done = await executeProposal(db, createdId, registry.executors());
      expect(done).toMatchObject({
        status: "executed",
        result: { title: "Groceries", body: "Milk" },
      });
      expect(executed).toEqual([createdId]);

      const executedAudit = captured.assertAudit({
        action: "atlas.PROPOSAL_EXECUTED",
        outcome: "success",
        target: { type: "proposal", id: createdId },
      });
      expect(executedAudit.changes?.after).toEqual({ result: { title: "Groceries" } });
    } finally {
      captured.restore();
    }
  });

  test("unknown proposal types are refused at creation", async () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    registry.register(fakeCapability(registry, []));

    await expect(
      createProposal(
        db,
        {
          userId,
          actor: "chat",
          actionType: "missing_type",
          summary: "Missing",
          payload: {},
          idempotencyKey: "missing-1",
        },
        registry,
      ),
    ).rejects.toBeInstanceOf(UnknownProposalTypeError);

    const tools = createChatTools({ db, userId, sessionId: "s2", registry });
    const create = tools.find((tool) => tool.definition.name === "create_proposal")!;
    const result = await create.run(
      { actionType: "missing_type", summary: "Missing", payload: {} },
      { id: "call-2", name: "create_proposal", arguments: {} },
    );
    expect(result).toEqual({ error: 'Unknown proposal type "missing_type"' });
    expect(registry.preview("create_demo", { title: "Groceries", body: "Milk" })).toBe(
      "Note: Groceries",
    );
    expect(registry.preview("missing_type", {})).toBeNull();
  });

  test("preview receives the raw payload without stripping extra fields", () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    registry.register({
      name: "extra",
      proposalTypes: [
        {
          actionType: "extra_type",
          schema: z.object({ title: z.string() }),
          preview: (payload) => `${String(payload.title)}:${String(payload.extra)}`,
          execute: async () => null,
        },
      ],
    });
    expect(registry.preview("extra_type", { title: "A", extra: "B" })).toBe("A:B");
  });

  test("duplicate tool names and core tool names are rejected", () => {
    const duplicate = createCapabilityRegistry({ db, encryptionKey: key });
    duplicate.register({
      name: "dupes",
      tools: () => [
        { definition: { name: "same", description: "", parameters: {} }, run: async () => null },
        { definition: { name: "same", description: "", parameters: {} }, run: async () => null },
      ],
    });
    expect(() => createChatTools({ db, userId, sessionId: "s3", registry: duplicate })).toThrow(
      'Tool "same" is already registered',
    );

    const collision = createCapabilityRegistry({ db, encryptionKey: key });
    collision.register({
      name: "collision",
      tools: () => [
        {
          definition: { name: "create_proposal", description: "", parameters: {} },
          run: async () => null,
        },
      ],
    });
    expect(() => createChatTools({ db, userId, sessionId: "s4", registry: collision })).toThrow(
      'Tool "create_proposal" is already registered',
    );
  });

  test("send_email is registered with a schema, preview and executor", () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    expect(registry.proposalType("send_email")).toBeDefined();
    const executors = registry.executors();
    expect(executors.send_email).toBeFunction();
    expect(executors.send_email?.auditResult).toBeFunction();
    expect(Object.getPrototypeOf(executors)).toBeNull();

    const preview = registry.preview("send_email", {
      accountId: "acc1",
      to: ["ann@x.com"],
      cc: ["bob@x.com"],
      subject: "Re: Invoice",
      text: "Hello Ann",
    });
    expect(preview).toContain("To: ann@x.com");
    expect(preview).toContain("Cc: bob@x.com");
    expect(preview).toContain("Subject: Re: Invoice");
    expect(preview).toContain("Hello Ann");
    expect(registry.preview("send_email", { to: "m@x.y" })).toContain("To: m@x.y");

    expect(() => registry.register({ name: "mail" })).toThrow(
      'Capability "mail" is already registered',
    );
    registry.register(fakeCapability(registry, []));
    expect(() =>
      registry.register({
        name: "other",
        proposalTypes: [
          {
            actionType: "create_demo",
            schema: z.object({}),
            preview: () => "",
            execute: async () => null,
          },
        ],
      }),
    ).toThrow('Proposal type "create_demo" is already registered');
  });

  test("send_email preview truncates text, falls back to body and skips empty lines", () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    const preview = registry.preview("send_email", { subject: "Notes", body: "Fallback body" });
    expect(preview).toContain("Subject: Notes");
    expect(preview).toContain("Fallback body");

    const truncated = registry.preview("send_email", { text: "x".repeat(300) });
    expect(truncated).toBe(`${"x".repeat(280)}...`);
    expect(truncated).not.toContain("x".repeat(281));

    expect(registry.preview("send_email", { to: "", cc: "", subject: "", text: "" })).toBe(
      "Send email",
    );
    expect(registry.preview("send_email", { to: ["", null], subject: "Hi" })).toBe("Subject: Hi");
  });

  test("the create_proposal tool documents registered payload schemas", () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    const tools = createChatTools({ db, userId, sessionId: "s5", registry });
    const create = tools.find((tool) => tool.definition.name === "create_proposal")!;
    expect(create.definition.description).toContain("send_email");
    expect(create.definition.description).toContain("accountId");
    expect(create.definition.description).toContain("create_note");
    expect(create.definition.description).toContain("link_note");
  });
});
