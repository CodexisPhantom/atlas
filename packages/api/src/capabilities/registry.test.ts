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
    name: "notes",
    tools: ({ db, userId }) => [
      {
        definition: {
          name: "write_note",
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
              actionType: "create_note",
              summary: `Note: ${String(args.title)}`,
              payload: { title: args.title, body: args.body },
              idempotencyKey: `notes:${call.id}`,
            },
            registry,
          );
          return { id: proposal.id, status: proposal.status, actionType: proposal.actionType };
        },
      },
    ],
    proposalTypes: [
      {
        actionType: "create_note",
        schema: noteSchema,
        preview: (payload) => `Note: ${String(payload.title)}`,
        async execute(payload, proposal) {
          const note = noteSchema.parse(payload);
          executed.push(proposal.id);
          return { title: note.title };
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
      expect(tools.map((tool) => tool.definition.name)).toContain("write_note");

      const turns: StreamEvent[][] = [
        [
          {
            type: "tool_call",
            call: {
              id: "call-1",
              name: "write_note",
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
      expect(toolEvent.result).toMatchObject({ status: "pending", actionType: "create_note" });
      const createdId = (toolEvent.result as { id: string }).id;
      expect(executed).toEqual([]);

      await decide(db, createdId, userId, { event: "approve" });
      const done = await executeProposal(db, createdId, registry.executors());
      expect(done).toMatchObject({ status: "executed", result: { title: "Groceries" } });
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
    expect(registry.preview("create_note", { title: "Groceries", body: "Milk" })).toBe(
      "Note: Groceries",
    );
    expect(registry.preview("missing_type", {})).toBeNull();
  });

  test("send_email is registered with a schema, preview and executor", () => {
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    expect(registry.proposalType("send_email")).toBeDefined();
    expect(registry.executors().send_email).toBeFunction();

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
            actionType: "create_note",
            schema: z.object({}),
            preview: () => "",
            execute: async () => null,
          },
        ],
      }),
    ).toThrow('Proposal type "create_note" is already registered');
  });
});
