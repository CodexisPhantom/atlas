import type { AIProvider, ChatMessage, StreamEvent, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { chatMessages, chatSessions } from "@atlas/db/schema/chat";
import { mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";

import { createMailAccount } from "../mail/accounts";
import { HEADERS_ONLY } from "../mail/privacy-config";
import { createTestDb } from "../test-db";
import type { Context } from "../context";
import { chatRouter, systemPrompt, toHistory } from "./chat";

describe("chat prompt", () => {
  test("includes the current date so weekdays resolve", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    const prompt = systemPrompt(now);
    expect(prompt).toContain("2026-11-10T12:00:00.000Z");
    expect(prompt).toContain("weekdays");
    expect(toHistory([], now)[0]).toEqual({ role: "system", content: prompt });
  });
});

const key = new Uint8Array(32).fill(13);
const PSEUDO = { ...HEADERS_ONLY, content: "pseudonymized" as const };
const PHONE = "+41 79 123 45 67";
const IBAN = "CH93 0076 2011 6238 5295 7";
const BODY = `Appelez-moi au ${PHONE}. Mon IBAN est ${IBAN}.`;

async function seed(db: Database) {
  const account = await createMailAccount(db, key, {
    userId: "u1",
    provider: "gmail",
    email: "me@x.com",
    username: "me@x.com",
    password: "pw",
  });
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId: account.id,
      externalId: "t",
      subject: "Invoice",
      lastMessageAt: new Date("2026-12-01T10:00:00Z"),
    })
    .returning();
  await db.insert(mailMessages).values({
    accountId: account.id,
    threadId: thread!.id,
    externalId: "m",
    folder: "INBOX",
    uid: 1,
    uidValidity: "1",
    messageId: "<m1@x.com>",
    subject: "Invoice",
    from: [{ name: "Marie Dupont", address: "marie.dupont@x.com" }],
    to: [{ address: "me@x.com" }],
    cc: [],
    date: new Date("2026-12-01T10:00:00Z"),
    flags: ["\\Seen"],
    labels: ["\\Inbox"],
    attachments: [],
    bodyText: BODY,
    snippet: BODY,
  });
  return thread!.id;
}

function fakeProvider(threadId: string) {
  const seen: ChatMessage[][] = [];
  let turn = 0;
  const ai = {
    config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
    async *streamChat(
      messages: ChatMessage[],
      tools: ToolDefinition[] = [],
    ): AsyncGenerator<StreamEvent> {
      seen.push(structuredClone(messages));
      if (tools.length === 0) {
        yield { type: "text", delta: "ok" };
        return;
      }
      const visible = messages
        .filter((message) => message.role !== "system")
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      const current = turn++;
      if (current === 0) {
        yield {
          type: "tool_call",
          call: { id: "read", name: "read_mail_thread", arguments: { threadId } },
        };
        return;
      }
      if (current === 1) {
        const phone = /<PHONE_\d+>/.exec(visible)?.[0] ?? "missing-phone";
        yield { type: "text", delta: `Phone is ${phone}.` };
        return;
      }
      const iban = /<IBAN_\d+>/.exec(visible)?.[0] ?? "missing-iban";
      yield { type: "text", delta: `IBAN is ${iban}.` };
    },
  } as unknown as AIProvider;
  return { ai, seen };
}

async function collect(
  stream: AsyncIterable<{ type: string; delta?: string }>,
): Promise<string> {
  let text = "";
  for await (const event of stream) {
    if (event.type === "text") text += event.delta ?? "";
  }
  return text;
}

describe("chat router privacy", () => {
  test("restores answers for the user, keeps stored history masked, and restores on reload", async () => {
    const db = await createTestDb("u1");
    const threadId = await seed(db);
    const fake = fakeProvider(threadId);
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai: fake.ai,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;

    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });

    const first = (await call(
      chatRouter.stream,
      { sessionId: session.id, content: "Check this thread" },
      { context, path: ["chat", "stream"] },
    )) as AsyncIterable<{ type: string; delta?: string }>;
    expect(await collect(first)).toBe(`Phone is ${PHONE}.`);

    const rows = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.sessionId, session.id));
    const assistants = rows.filter((row) => row.role === "assistant");
    expect(assistants.map((row) => row.content).join("")).toBe("Phone is <PHONE_1>.");
    expect(assistants.every((row) => !row.content.includes(PHONE))).toBe(true);

    const storedSession = (
      await db.select().from(chatSessions).where(eq(chatSessions.id, session.id))
    )[0]!;
    expect(storedSession.vault).toBeString();
    expect(storedSession.vault).not.toContain(PHONE);
    expect(storedSession.vault).not.toContain(IBAN);

    const saved = await call(
      chatRouter.listMessages,
      { sessionId: session.id },
      { context, path: ["chat", "listMessages"] },
    );
    const restoredAssistants = saved.filter((message) => message.role === "assistant");
    expect(restoredAssistants.map((message) => message.content).join("")).toBe(
      `Phone is ${PHONE}.`,
    );
    const restoredCalls = restoredAssistants.flatMap((message) => message.toolCalls);
    expect(JSON.stringify(restoredCalls)).toContain(PHONE);
    expect(JSON.stringify(restoredCalls)).toContain(IBAN);

    const providerBeforeSecond = JSON.stringify(fake.seen.at(-1));
    for (const secret of [PHONE, IBAN, "Marie Dupont", "marie.dupont@x.com"]) {
      expect(providerBeforeSecond).not.toContain(secret);
    }

    const second = (await call(
      chatRouter.stream,
      { sessionId: session.id, content: "And the IBAN?" },
      { context, path: ["chat", "stream"] },
    )) as AsyncIterable<{ type: string; delta?: string }>;
    expect(await collect(second)).toBe(`IBAN is ${IBAN}.`);

    const providerOnSecond = JSON.stringify(fake.seen.at(-1));
    for (const secret of [PHONE, IBAN, "Marie Dupont", "marie.dupont@x.com"]) {
      expect(providerOnSecond).not.toContain(secret);
    }
    expect(providerOnSecond).toContain("<PHONE_");
    expect(providerOnSecond).toContain("<IBAN_");
  });
});
