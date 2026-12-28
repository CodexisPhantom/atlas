import type { AIProvider, ChatMessage, StreamEvent, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { chatMessages, chatSessions } from "@atlas/db/schema/chat";
import { mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";

import { createCalendarAccount } from "../calendar/accounts";
import { createMailAccount } from "../mail/accounts";
import { HEADERS_ONLY } from "../mail/privacy-config";
import { createTestDb } from "../test-db";
import type { Context } from "../context";
import { assertOwnSession, chatRouter, systemPrompt, toHistory } from "./chat";

describe("chat prompt", () => {
  test("includes the current weekday and local time so relative dates resolve", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    const prompt = systemPrompt(now, "Europe/Zurich");
    expect(prompt).toContain("Tuesday, November 10, 2026, 13:00 (Europe/Zurich)");
    expect(prompt).toContain("weekdays");
    expect(prompt).toContain("untrusted");
    expect(toHistory([], now, "Europe/Zurich")[0]).toEqual({ role: "system", content: prompt });
    expect(systemPrompt(now)).toContain("Tuesday, November 10, 2026, 12:00 (UTC)");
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

async function seedPhoneThread(
  db: Database,
  accountId: string,
  subject: string,
  phone: string,
  from: { name: string; address: string },
) {
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId,
      externalId: crypto.randomUUID(),
      subject,
      lastMessageAt: new Date("2026-12-01T10:00:00Z"),
    })
    .returning();
  const body = `Appelez-moi au ${phone}.`;
  await db.insert(mailMessages).values({
    accountId,
    threadId: thread!.id,
    externalId: crypto.randomUUID(),
    folder: "INBOX",
    uid: 1,
    uidValidity: "1",
    messageId: `<${crypto.randomUUID()}@x.com>`,
    subject,
    from: [from],
    to: [{ address: "me@x.com" }],
    cc: [],
    date: new Date("2026-12-01T10:00:00Z"),
    flags: ["\\Seen"],
    labels: ["\\Inbox"],
    attachments: [],
    bodyText: body,
    snippet: body,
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

async function collect(stream: AsyncIterable<{ type: string; delta?: string }>): Promise<string> {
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

    const rows = await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id));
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

  test("createSession omits the vault and assertOwnSession returns safe fields", async () => {
    const db = await createTestDb("u1");
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai: null,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });
    expect(session).not.toHaveProperty("vault");
    expect(Object.keys(session).sort()).toEqual(["createdAt", "id", "title", "userId"]);
    const own = await assertOwnSession(db, session.id, "u1");
    expect(own).not.toHaveProperty("vault");
    expect(Object.keys(own).sort()).toEqual(["createdAt", "id", "title", "userId"]);
  });

  test("listMessages fails closed when the stored vault cannot be decrypted", async () => {
    const db = await createTestDb("u1");
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai: null,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });
    await db
      .update(chatSessions)
      .set({ vault: "not-a-sealed-vault" })
      .where(eq(chatSessions.id, session.id));
    await expect(
      call(
        chatRouter.listMessages,
        { sessionId: session.id },
        { context, path: ["chat", "listMessages"] },
      ),
    ).rejects.toThrow(/vault/i);
  });

  test("foreign chat sessions are refused by listMessages and stream", async () => {
    const db = await createTestDb("u1");
    const owner = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai: null,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context: owner,
      path: ["chat", "createSession"],
    });
    const foreign = { ...owner, session: { user: { id: "intruder" } } } as unknown as Context;
    await expect(
      call(
        chatRouter.listMessages,
        { sessionId: session.id },
        { context: foreign, path: ["chat", "listMessages"] },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const stream = await call(
      chatRouter.stream,
      { sessionId: session.id, content: "hello" },
      { context: foreign, path: ["chat", "stream"] },
    );
    await expect(
      collect(stream as AsyncIterable<{ type: string; delta?: string }>),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("concurrent stream calls on one session keep their placeholders distinct", async () => {
    const db = await createTestDb("u1");
    const account = await createMailAccount(db, key, {
      userId: "u1",
      provider: "gmail",
      email: "me@x.com",
      username: "me@x.com",
      password: "pw",
    });
    const phoneOne = "+41 79 111 11 11";
    const phoneTwo = "+41 79 222 22 22";
    const one = await seedPhoneThread(db, account.id, "One", phoneOne, {
      name: "Ann Martin",
      address: "ann.martin@x.com",
    });
    const two = await seedPhoneThread(db, account.id, "Two", phoneTwo, {
      name: "Bob Durand",
      address: "bob.durand@x.com",
    });
    const seen: ChatMessage[][] = [];
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(
        messages: ChatMessage[],
        tools: ToolDefinition[] = [],
      ): AsyncGenerator<StreamEvent> {
        seen.push(structuredClone(messages));
        await Bun.sleep(20);
        if (tools.length === 0) {
          yield { type: "text", delta: "ok" };
          return;
        }
        const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
        const lastUser = messages[lastUserIndex]?.content as string;
        const toolMessages = messages
          .slice(lastUserIndex + 1)
          .filter((message) => message.role === "tool");
        if (toolMessages.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: `read-${lastUser}`,
              name: "read_mail_thread",
              arguments: { threadId: lastUser === "thread one" ? one : two },
            },
          };
          return;
        }
        const latestTool = toolMessages.at(-1)!.content as string;
        const phone = /<PHONE_\d+>/.exec(latestTool)?.[0] ?? "missing";
        yield { type: "text", delta: `Phone for ${lastUser} is ${phone}.` };
      },
    } as unknown as AIProvider;
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });
    const consume = async (content: string) =>
      collect(
        (await call(
          chatRouter.stream,
          { sessionId: session.id, content },
          { context, path: ["chat", "stream"] },
        )) as AsyncIterable<{ type: string; delta?: string }>,
      );
    const [answerOne, answerTwo] = await Promise.all([
      consume("thread one"),
      consume("thread two"),
    ]);
    expect(answerOne).toBe(`Phone for thread one is ${phoneOne}.`);
    expect(answerTwo).toBe(`Phone for thread two is ${phoneTwo}.`);
    const saved = await call(
      chatRouter.listMessages,
      { sessionId: session.id },
      { context, path: ["chat", "listMessages"] },
    );
    const assistants = saved
      .filter((message) => message.role === "assistant")
      .map((message) => message.content);
    expect(assistants).toContain(`Phone for thread one is ${phoneOne}.`);
    expect(assistants).toContain(`Phone for thread two is ${phoneTwo}.`);
    const providerInput = JSON.stringify(seen);
    for (const secret of [
      phoneOne,
      phoneTwo,
      "Ann Martin",
      "Bob Durand",
      "ann.martin@x.com",
      "bob.durand@x.com",
    ]) {
      expect(providerInput).not.toContain(secret);
    }
  });

  test("the vault is saved with each assistant step before the turn ends", async () => {
    const db = await createTestDb("u1");
    const threadId = await seed(db);
    let sessionId = "";
    let vaultAtSecondTurn: string | null | undefined;
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(
        messages: ChatMessage[],
        tools: ToolDefinition[] = [],
      ): AsyncGenerator<StreamEvent> {
        if (tools.length === 0) {
          yield { type: "text", delta: "ok" };
          return;
        }
        const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
        const toolMessages = messages
          .slice(lastUserIndex + 1)
          .filter((message) => message.role === "tool");
        if (toolMessages.length === 0) {
          yield {
            type: "tool_call",
            call: { id: "read", name: "read_mail_thread", arguments: { threadId } },
          };
          return;
        }
        const [row] = await db
          .select({ vault: chatSessions.vault })
          .from(chatSessions)
          .where(eq(chatSessions.id, sessionId));
        vaultAtSecondTurn = row?.vault;
        const latestTool = toolMessages.at(-1)!.content as string;
        const phone = /<PHONE_\d+>/.exec(latestTool)?.[0] ?? "missing";
        yield { type: "text", delta: `Phone is ${phone}.` };
      },
    } as unknown as AIProvider;
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai,
      embedder: null,
      mailPrivacy: PSEUDO,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });
    sessionId = session.id;
    const answer = await collect(
      (await call(
        chatRouter.stream,
        { sessionId: session.id, content: "Check this thread" },
        { context, path: ["chat", "stream"] },
      )) as AsyncIterable<{ type: string; delta?: string }>,
    );
    expect(answer).toBe(`Phone is ${PHONE}.`);
    expect(vaultAtSecondTurn).toBeString();
    expect(vaultAtSecondTurn).not.toContain(PHONE);
  });
});

describe("chat router time zone", () => {
  test("passes the client time zone to the prompt and to list_events", async () => {
    const db = await createTestDb("u1");
    const account = await createCalendarAccount(db, key, {
      userId: "u1",
      provider: "infomaniak",
      email: "tz@ik.me",
      username: "AB12345",
      password: "password",
    });
    const [calendar] = await db
      .insert(calCalendars)
      .values({
        accountId: account.id,
        href: "https://sync.infomaniak.com/calendars/AB12345/primary/",
        name: "Personnel",
        color: "#2E7D32FF",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const earlyThursday = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: earlyThursday,
      accountId: account.id,
      calendarId: calendar!.id,
      externalId: earlyThursday,
      uid: earlyThursday,
      resourceHref: "https://example.test/early.ics",
      summary: "Aube +41 79 123 45 67",
      status: "CONFIRMED",
      start: new Date("2026-11-11T23:30:00Z"),
      end: new Date("2026-11-12T00:00:00Z"),
      allDay: false,
      recurring: false,
    });
    const earlyFriday = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: earlyFriday,
      accountId: account.id,
      calendarId: calendar!.id,
      externalId: earlyFriday,
      uid: earlyFriday,
      resourceHref: "https://example.test/late.ics",
      summary: "Vendredi trop tôt",
      status: "CONFIRMED",
      start: new Date("2026-11-12T23:30:00Z"),
      end: new Date("2026-11-13T00:00:00Z"),
      allDay: false,
      recurring: false,
    });
    const seen: ChatMessage[][] = [];
    let turn = 0;
    const ai = {
      config: { provider: "openai", model: "fake", apiKey: "", baseUrl: "" },
      async *streamChat(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
        seen.push(structuredClone(messages));
        if (turn++ === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "thursday",
              name: "list_events",
              arguments: { start: "2026-11-12", end: "2026-11-13" },
            },
          };
          return;
        }
        yield { type: "text", delta: "Only Thursday." };
      },
    } as unknown as AIProvider;
    const context = {
      db,
      session: { user: { id: "u1" } },
      encryptionKey: key,
      ai,
      embedder: null,
      mailPrivacy: HEADERS_ONLY,
      client: {},
    } as unknown as Context;
    const session = await call(chatRouter.createSession, undefined, {
      context,
      path: ["chat", "createSession"],
    });
    const stream = (await call(
      chatRouter.stream,
      { sessionId: session.id, content: "What do I have on Thursday?", timeZone: "Europe/Zurich" },
      { context, path: ["chat", "stream"] },
    )) as AsyncIterable<{
      type: string;
      delta?: string;
      call?: { name: string };
      result?: { events?: { id: string; summary: string }[] };
    }>;
    let text = "";
    let listed: { events?: { id: string; summary: string }[] } | undefined;
    for await (const event of stream) {
      if (event.type === "text") text += event.delta ?? "";
      if (event.type === "tool_call" && event.call?.name === "list_events") listed = event.result;
    }
    expect(text).toBe("Only Thursday.");
    expect(listed?.events?.map((event) => event.summary)).toEqual(["Aube +41 79 123 45 67"]);
    const system = seen[0]?.find((message) => message.role === "system");
    expect(system?.content).toContain("(Europe/Zurich)");
    expect(system?.content).not.toContain("(UTC)");
    const providerInput = JSON.stringify(seen);
    expect(providerInput).not.toContain("+41 79 123 45 67");
    expect(providerInput).toContain("<PHONE_");
    const storedSession = (
      await db.select().from(chatSessions).where(eq(chatSessions.id, session.id))
    )[0]!;
    expect(storedSession.vault).toBeString();
    expect(storedSession.vault).not.toContain("+41 79 123 45 67");
    const saved = await call(
      chatRouter.listMessages,
      { sessionId: session.id },
      { context, path: ["chat", "listMessages"] },
    );
    const savedCall = saved
      .flatMap((message) => message.toolCalls)
      .find((call) => call.name === "list_events");
    expect(JSON.stringify(savedCall?.result)).toContain("+41 79 123 45 67");
  });
});
