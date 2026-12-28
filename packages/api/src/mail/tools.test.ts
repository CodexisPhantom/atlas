import type { AIProvider, ChatMessage, StreamEvent, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { mailMessages, mailThreads, type MailParty } from "@atlas/db/schema/mail";
import { Vault } from "@atlas/privacy";
import { describe, expect, test } from "bun:test";

import { decide, executeProposal, listProposals } from "../approvals/service";
import { CapabilityRegistry } from "../capabilities/registry";
import type { Tool } from "../capabilities/types";
import { createChatTools } from "../chat/tools";
import { runToolLoop, type ChatEvent } from "../chat/loop";
import { createTestDb } from "../test-db";
import { createMailAccount } from "./accounts";
import { createMailCapability } from "./capability";
import type { MailConnectionConfig, MailConnector } from "./connector";
import { HEADERS_ONLY } from "./privacy-config";

const key = new Uint8Array(32).fill(11);
const PSEUDO = { ...HEADERS_ONLY, content: "pseudonymized" as const };
const PHONE = "+41 79 123 45 67";
const IBAN = "CH93 0076 2011 6238 5295 7";
const BODY = `Bonjour,\nAppelez-moi au ${PHONE}. Mon IBAN est ${IBAN}.\nCordialement,\nMarie Dupont`;

type SeedOptions = {
  subject: string;
  body: string;
  date: Date;
  from?: MailParty[];
  messageId?: string;
  inReplyTo?: string;
  attachments?: { partId: string; filename?: string; contentType: string }[];
};

async function seedThread(db: Database, accountId: string, opts: SeedOptions) {
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId,
      externalId: crypto.randomUUID(),
      subject: opts.subject,
      lastMessageAt: opts.date,
    })
    .returning();
  const [message] = await db
    .insert(mailMessages)
    .values({
      accountId,
      threadId: thread!.id,
      externalId: crypto.randomUUID(),
      folder: "INBOX",
      uid: 1,
      uidValidity: "1",
      messageId: opts.messageId,
      inReplyTo: opts.inReplyTo,
      subject: opts.subject,
      from: opts.from ?? [{ name: "Marie Dupont", address: "marie.dupont@x.com" }],
      to: [{ address: "me@x.com" }],
      cc: [],
      date: opts.date,
      flags: ["\\Seen"],
      labels: ["\\Inbox"],
      attachments: opts.attachments ?? [],
      bodyText: opts.body,
      snippet: opts.body.slice(0, 200),
    })
    .returning();
  return { threadId: thread!.id, messageId: message!.id };
}

async function seedAccount(db: Database) {
  return createMailAccount(db, key, {
    userId: "u1",
    provider: "gmail",
    email: "me@x.com",
    username: "me@x.com",
    password: "pw",
  });
}

function placeholder(text: string, type: string) {
  return new RegExp(`<${type}_\\d+>`).exec(text)?.[0];
}

/** Fake provider for the chat loop and the summarize/draft internal calls. */
function fakeProvider(threadId: string) {
  const seen: ChatMessage[][] = [];
  const prompts: { kind: string; text: string }[] = [];
  let chatTurn = 0;
  const ai = {
    config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
    async *streamChat(
      messages: ChatMessage[],
      tools: ToolDefinition[] = [],
    ): AsyncGenerator<StreamEvent> {
      seen.push(structuredClone(messages));
      const allText = messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      const userText = messages
        .filter((message) => message.role === "user")
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      if (tools.length === 0) {
        const system = typeof messages[0]?.content === "string" ? messages[0].content : "";
        if (system.includes("You summarize")) {
          prompts.push({ kind: "summarize", text: userText });
          const phone = placeholder(userText, "PHONE") ?? "phone";
          const iban = placeholder(userText, "IBAN") ?? "iban";
          yield { type: "text", delta: `Appelez ${phone} et vérifiez ${iban}.` };
          return;
        }
        if (system.includes("You draft a reply")) {
          prompts.push({ kind: "draft", text: userText });
          const phone = placeholder(userText, "PHONE") ?? "phone";
          yield { type: "text", delta: `Je vais vous appeler au ${phone}.` };
          return;
        }
        yield { type: "text", delta: "ok" };
        return;
      }
      const turn = chatTurn++;
      if (turn === 0) {
        yield {
          type: "tool_call",
          call: {
            id: "call-list",
            name: "list_mail_threads",
            arguments: { participant: "Marie", limit: 5 },
          },
        };
      } else if (turn === 1) {
        yield {
          type: "tool_call",
          call: {
            id: "call-summary",
            name: "summarize_mail_thread",
            arguments: { threadId },
          },
        };
      } else if (turn === 2) {
        yield {
          type: "tool_call",
          call: {
            id: "call-draft",
            name: "draft_mail_reply",
            arguments: { threadId, tone: "friendly", length: "short" },
          },
        };
      } else {
        const phone = placeholder(allText, "PHONE") ?? "missing-phone";
        const iban = placeholder(allText, "IBAN") ?? "missing-iban";
        yield {
          type: "text",
          delta: `Résumé : appelez ${phone} et vérifiez ${iban}.`,
        };
      }
    },
  } as unknown as AIProvider;
  return { ai, seen, prompts };
}

const call = (name: string, args: Record<string, unknown>) => ({
  id: `id-${name}`,
  name,
  arguments: args,
});

describe("mail chat tools", () => {
  test("summarize the last thread with Marie and draft one pending proposal without sending", async () => {
    const db = await createTestDb("u1");
    const account = await seedAccount(db);
    await seedThread(db, account.id, {
      subject: "Old note",
      body: "Rien à faire.",
      date: new Date("2026-11-01T10:00:00Z"),
    });
    const latest = await seedThread(db, account.id, {
      subject: "Invoice",
      body: BODY,
      date: new Date("2026-12-01T10:00:00Z"),
      messageId: "<m1@x.com>",
      inReplyTo: "<m0@x.com>",
    });
    const fake = fakeProvider(latest.threadId);
    const opens: MailConnectionConfig[] = [];
    const sends: { mail: { to: string[]; text: string }; options: unknown }[] = [];
    const open = async (config: MailConnectionConfig) => {
      opens.push(config);
      return {
        close: async () => {},
        send: async (mail: { to: string[]; text: string }, options: unknown) => {
          sends.push({ mail, options });
          return {
            messageId: "<sent@x.com>",
            accepted: mail.to,
            rejected: [],
            savedToSent: false,
          };
        },
      } as unknown as MailConnector;
    };
    const registry = new CapabilityRegistry([
      createMailCapability({
        db,
        encryptionKey: key,
        open,
        ai: fake.ai,
        embedder: null,
        mailPrivacy: PSEUDO,
        vault: new Vault(),
      }),
    ]);
    const tools = createChatTools({ db, userId: "u1", sessionId: "s1", registry });
    const events: ChatEvent[] = [];
    const saved: { content: string; raw?: string }[] = [];
    for await (const event of runToolLoop({
      history: [{ role: "user", content: "summarize the last thread with Marie and draft a reply" }],
      streamChat: (messages, definitions) => fake.ai.streamChat(messages, definitions, "s1"),
      tools,
      saveAssistant: async (content, _results, rawContent) => {
        saved.push({ content, raw: rawContent });
      },
    })) {
      events.push(event);
    }

    const answer = events
      .filter((event): event is Extract<ChatEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(answer).toBe(`Résumé : appelez ${PHONE} et vérifiez ${IBAN}.`);
    expect(answer).not.toContain("<PHONE_");
    expect(answer).not.toContain("<IBAN_");
    expect(saved.at(-1)?.content).toBe(answer);

    const toolEvents = events.filter(
      (event): event is Extract<ChatEvent, { type: "tool_call" }> => event.type === "tool_call",
    );
    const listed = toolEvents.find((event) => event.call.name === "list_mail_threads")?.result as {
      threads: { id: string }[];
    };
    expect(listed.threads[0]!.id).toBe(latest.threadId);
    const maskedToolResults = JSON.stringify(toolEvents.map((event) => event.result));
    for (const secret of [PHONE, IBAN, "Marie Dupont", "marie.dupont@x.com"]) {
      expect(maskedToolResults).not.toContain(secret);
    }

    const providerInput = JSON.stringify(fake.seen);
    for (const secret of [PHONE, IBAN, "Marie Dupont", "marie.dupont@x.com"]) {
      expect(providerInput).not.toContain(secret);
    }
    expect(providerInput).toContain("<PHONE_");
    expect(providerInput).toContain("<IBAN_");
    const summaryPrompt = fake.prompts.find((prompt) => prompt.kind === "summarize");
    expect(summaryPrompt?.text).toContain("<PHONE_");
    expect(fake.prompts.find((prompt) => prompt.kind === "draft")?.text).toContain("<PHONE_");

    const proposals = await listProposals(db, "u1");
    expect(proposals).toHaveLength(1);
    const proposal = proposals[0]!;
    expect(proposal).toMatchObject({
      actionType: "send_email",
      status: "pending",
      actor: "chat",
      summary: "Reply to Marie Dupont: Re: Invoice",
    });
    expect(proposal.payload).toEqual({
      accountId: account.id,
      threadId: latest.threadId,
      from: "me@x.com",
      to: ["marie.dupont@x.com"],
      cc: [],
      subject: "Re: Invoice",
      text: `Je vais vous appeler au ${PHONE}.`,
      inReplyTo: "<m1@x.com>",
      references: ["<m0@x.com>", "<m1@x.com>"],
    });

    expect(opens).toHaveLength(0);
    expect(sends).toHaveLength(0);
    const notApproved = await executeProposal(db, proposal.id, registry.executors());
    expect(notApproved.status).toBe("pending");
    expect(sends).toHaveLength(0);

    await decide(db, proposal.id, "u1", { event: "approve" });
    const done = await executeProposal(db, proposal.id, registry.executors());
    expect(done.status).toBe("executed");
    expect(opens).toHaveLength(1);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.mail.to).toEqual(["marie.dupont@x.com"]);
    expect(sends[0]!.mail.text).toBe(`Je vais vous appeler au ${PHONE}.`);

    const chatTools = createChatTools({ db, userId: "u1", sessionId: "s2", registry });
    const get = chatTools.find((tool) => tool.definition.name === "get_proposal")!;
    const view = await get.run({ id: proposal.id }, call("get_proposal", { id: proposal.id }));
    const viewText = JSON.stringify(view);
    for (const secret of [PHONE, IBAN, "Marie Dupont", "marie.dupont@x.com"]) {
      expect(viewText).not.toContain(secret);
    }
    const stored = (await listProposals(db, "u1"))[0]!;
    expect(stored.payload).toMatchObject({
      text: `Je vais vous appeler au ${PHONE}.`,
      to: ["marie.dupont@x.com"],
    });
  });

  test("search and read mask snippets, highlights and bodies in pseudonymized mode", async () => {
    const db = await createTestDb("u1");
    const account = await seedAccount(db);
    const seeded = await seedThread(db, account.id, {
      subject: "Invoice",
      body: BODY,
      date: new Date("2026-12-01T10:00:00Z"),
    });
    const registry = new CapabilityRegistry([
      createMailCapability({
        db,
        encryptionKey: key,
        ai: null,
        embedder: null,
        mailPrivacy: PSEUDO,
        vault: new Vault(),
      }),
    ]);
    const tools = Object.fromEntries(
      createChatTools({ db, userId: "u1", sessionId: "s-search", registry }).map((tool) => [
        tool.definition.name,
        tool,
      ]),
    ) as Record<string, Tool>;

    const searched = await tools.search_mail!.run(
      { query: "Appelez" },
      call("search_mail", { query: "Appelez" }),
    );
    const searchText = JSON.stringify(searched);
    expect(searchText).toContain("<PHONE_");
    expect(searchText).not.toContain(PHONE);
    expect(searchText).not.toContain(IBAN);
    expect(searchText).not.toContain("Marie Dupont");
    expect(searchText).not.toContain("marie.dupont@x.com");

    const read = await tools.read_mail_thread!.run(
      { threadId: seeded.threadId },
      call("read_mail_thread", { threadId: seeded.threadId }),
    );
    const readText = JSON.stringify(read);
    expect(readText).toContain("<PHONE_");
    expect(readText).toContain("<IBAN_");
    expect(readText).not.toContain(PHONE);
    expect(readText).not.toContain(IBAN);
    expect(readText).not.toContain("Marie Dupont");
    expect(readText).not.toContain("marie.dupont@x.com");
  });

  test("direct draft masks the sender name in the returned proposal view", async () => {
    const db = await createTestDb("u1");
    const account = await seedAccount(db);
    const seeded = await seedThread(db, account.id, {
      subject: "Invoice",
      body: "Hello",
      date: new Date("2026-12-01T10:00:00Z"),
      from: [{ name: "Ann Martin", address: "ann@x.com" }],
    });
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text", delta: "Will do." };
      },
    } as unknown as AIProvider;
    const registry = new CapabilityRegistry([
      createMailCapability({
        db,
        encryptionKey: key,
        ai,
        embedder: null,
        mailPrivacy: PSEUDO,
        vault: new Vault(),
      }),
    ]);
    const tool = createChatTools({ db, userId: "u1", sessionId: "s-direct", registry }).find(
      (candidate) => candidate.definition.name === "draft_mail_reply",
    )!;
    const view = await tool.run(
      { threadId: seeded.threadId },
      call("draft_mail_reply", { threadId: seeded.threadId }),
    );
    expect(JSON.stringify(view)).not.toContain("Ann Martin");
    expect(view).toMatchObject({ actionType: "send_email", status: "pending" });
    const proposal = (await listProposals(db, "u1"))[0]!;
    expect(proposal.summary).toBe("Reply to Ann Martin: Re: Invoice");
  });

  test("headers mode never exposes bodies, snippets, highlights or attachment names", async () => {
    const db = await createTestDb("u1");
    const account = await seedAccount(db);
    const seeded = await seedThread(db, account.id, {
      subject: "Secret subject",
      body: `Appelez ${PHONE}. secretword`,
      date: new Date("2026-12-01T10:00:00Z"),
      attachments: [{ partId: "2", filename: "contract-secret.pdf", contentType: "application/pdf" }],
    });
    const prompts: string[] = [];
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
        prompts.push(messages.map((message) => message.content).join("\n"));
        yield { type: "text", delta: "Summary from headers." };
      },
    } as unknown as AIProvider;
    const registry = new CapabilityRegistry([
      createMailCapability({
        db,
        encryptionKey: key,
        ai,
        embedder: null,
        mailPrivacy: HEADERS_ONLY,
        vault: new Vault(),
      }),
    ]);
    const tools = Object.fromEntries(
      createChatTools({ db, userId: "u1", sessionId: "s-headers", registry }).map((tool) => [
        tool.definition.name,
        tool,
      ]),
    ) as Record<string, Tool>;

    const listed = (await tools.list_mail_threads!.run(
      { limit: 5 },
      call("list_mail_threads", { limit: 5 }),
    )) as { threads: { id: string; subject: string }[] };
    expect(listed.threads[0]!.id).toBe(seeded.threadId);
    expect(listed.threads[0]!.subject).toBe("Secret subject");
    expect(JSON.stringify(listed)).not.toContain(PHONE);
    expect(JSON.stringify(listed)).not.toContain("secretword");
    expect(JSON.stringify(listed)).not.toContain("contract-secret.pdf");

    const read = await tools.read_mail_thread!.run(
      { threadId: seeded.threadId },
      call("read_mail_thread", { threadId: seeded.threadId }),
    );
    expect(JSON.stringify(read)).not.toContain("secretword");
    expect(JSON.stringify(read)).not.toContain(PHONE);
    expect(JSON.stringify(read)).not.toContain("contract-secret.pdf");
    expect((read as { messages: Record<string, unknown>[] }).messages[0]).not.toHaveProperty("body");
    expect((read as { messages: Record<string, unknown>[] }).messages[0]).not.toHaveProperty(
      "attachments",
    );

    const searched = await tools.search_mail!.run(
      { query: "secretword" },
      call("search_mail", { query: "secretword" }),
    );
    expect(JSON.stringify(searched)).not.toContain("secretword");
    expect(JSON.stringify(searched)).not.toContain(PHONE);

    const summary = await tools.summarize_mail_thread!.run(
      { threadId: seeded.threadId },
      call("summarize_mail_thread", { threadId: seeded.threadId }),
    );
    expect(summary).toMatchObject({ summary: "Summary from headers." });
    expect(prompts[0]).toContain("Subject: Secret subject");
    expect(prompts[0]).not.toContain("secretword");
    expect(prompts[0]).not.toContain(PHONE);
  });

  test("summarize refuses a summary with an unknown placeholder and proposes nothing", async () => {
    const db = await createTestDb("u1");
    const account = await seedAccount(db);
    const seeded = await seedThread(db, account.id, {
      subject: "Invoice",
      body: BODY,
      date: new Date("2026-12-01T10:00:00Z"),
    });
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text", delta: "Call <PHONE_99> now." };
      },
    } as unknown as AIProvider;
    const registry = new CapabilityRegistry([
      createMailCapability({
        db,
        encryptionKey: key,
        ai,
        embedder: null,
        mailPrivacy: PSEUDO,
        vault: new Vault(),
      }),
    ]);
    const tool = createChatTools({ db, userId: "u1", sessionId: "s3", registry }).find(
      (candidate) => candidate.definition.name === "summarize_mail_thread",
    )!;
    const result = await tool.run(
      { threadId: seeded.threadId },
      call("summarize_mail_thread", { threadId: seeded.threadId }),
    );
    expect(result).toEqual({ error: expect.stringContaining("placeholder") });
    expect(await listProposals(db, "u1")).toEqual([]);
  });
});
