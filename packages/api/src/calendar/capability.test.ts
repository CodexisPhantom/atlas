import type { Database } from "@atlas/db";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
import type { StreamEvent } from "@atlas/ai";
import { Vault } from "@atlas/privacy";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { createCapabilityRegistry } from "../capabilities";
import { runToolLoop, type ChatEvent } from "../chat/loop";
import { createChatTools, type Tool } from "../chat/tools";
import { systemPrompt } from "../routers/chat";
import { createTestDb } from "../test-db";
import { createCalendarAccount } from "./accounts";

let db: Database;
let tools: Record<string, Tool>;
let accountId: string;
let calendarId: string;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const vault = new Vault();

beforeAll(async () => {
  db = await createTestDb(userId);
  const account = await createCalendarAccount(db, key, {
    userId,
    provider: "infomaniak",
    email: "ada@ik.me",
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
  accountId = account.id;
  calendarId = calendar!.id;
  const eventId = crypto.randomUUID();
  await db.insert(calEvents).values({
    id: eventId,
    accountId: account.id,
    calendarId: calendar!.id,
    externalId: eventId,
    uid: eventId,
    resourceHref: "https://example.test/lunch.ics",
    summary: "Déjeuner avec Marie",
    location: "Genève",
    status: "CONFIRMED",
    start: new Date("2026-11-12T14:00:00Z"),
    end: new Date("2026-11-12T15:00:00Z"),
    allDay: false,
    recurring: false,
  });
  const fridayId = crypto.randomUUID();
  await db.insert(calEvents).values({
    id: fridayId,
    accountId: account.id,
    calendarId: calendar!.id,
    externalId: fridayId,
    uid: fridayId,
    resourceHref: "https://example.test/review.ics",
    summary: "Revue hebdo",
    status: "CONFIRMED",
    start: new Date("2026-11-13T09:00:00Z"),
    end: new Date("2026-11-13T10:00:00Z"),
    allDay: false,
    recurring: false,
  });

  const registry = createCapabilityRegistry({ db, encryptionKey: key, vault });
  const list = createChatTools({
    db,
    userId,
    sessionId: "s1",
    registry,
    timeZone: "Europe/Zurich",
  });
  tools = Object.fromEntries(list.map((tool) => [tool.definition.name, tool]));
});

describe("calendar chat tool", () => {
  test("is registered and reads a period from the mirror without provider calls", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      expect(tools.list_events).toBeDefined();
      expect(tools.list_events!.definition.description).toContain("mirror");
      const result = (await tools.list_events!.run(
        { start: "2026-11-12", end: "2026-11-13" },
        { id: "call-1", name: "list_events", arguments: {} },
      )) as {
        events: { summary: string; start: string; calendar: { name: string } }[];
        truncated: boolean;
      };
      expect(result.truncated).toBe(false);
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({
        summary: "Déjeuner avec Marie",
        start: "2026-11-12T14:00:00.000Z",
        calendar: { name: "Personnel" },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("returns an error the model can act on for an invalid period", async () => {
    const result = await tools.list_events!.run(
      { start: "Thursday", end: "Friday" },
      { id: "call-2", name: "list_events", arguments: {} },
    );
    expect(result).toEqual({ error: expect.stringContaining("start must be") });
  });

  test("answers what is on Thursday through the chat loop from the mirror", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const now = new Date("2026-11-10T12:00:00Z");
      const prompt = systemPrompt(now, "Europe/Zurich");
      expect(prompt).toContain("Tuesday, November 10, 2026, 13:00 (Europe/Zurich)");
      let turn = 0;
      const seen: string[] = [];
      const events: ChatEvent[] = [];
      for await (const event of runToolLoop({
        history: [
          { role: "system", content: prompt },
          { role: "user", content: "What do I have on Thursday?" },
        ],
        streamChat: async function* (messages) {
          seen.push(JSON.stringify(messages));
          if (turn++ === 0) {
            const system = messages.find((message) => message.role === "system");
            expect(system?.content).toContain("Europe/Zurich");
            expect(system?.content).toContain("weekdays");
            yield {
              type: "tool_call",
              call: {
                id: "call-thursday",
                name: "list_events",
                arguments: { start: "2026-11-12", end: "2026-11-13" },
              },
            } satisfies StreamEvent;
            return;
          }
          const tool = messages.find((message) => message.role === "tool");
          const result = JSON.parse(typeof tool?.content === "string" ? tool.content : "{}") as {
            events?: { summary: string }[];
          };
          const summaries = (result.events ?? []).map((item) => item.summary).join(", ");
          yield { type: "text", delta: `You have ${summaries}.` } satisfies StreamEvent;
        },
        tools: Object.values(tools),
        saveAssistant: async () => {},
      })) {
        events.push(event);
      }
      const toolEvent = events.find((event) => event.type === "tool_call");
      expect(toolEvent).toBeDefined();
      if (!toolEvent || toolEvent.type !== "tool_call") throw new Error("expected a tool call");
      expect(toolEvent.result).toMatchObject({
        events: [{ summary: "Déjeuner avec Marie" }],
        truncated: false,
      });
      expect(events.at(-1)).toEqual({
        type: "text",
        delta: "You have Déjeuner avec Marie.",
      });
      expect(seen).toHaveLength(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("masks calendar text with the chat vault and restores it for the answer", async () => {
    const eventId = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: eventId,
      accountId,
      calendarId,
      externalId: eventId,
      uid: eventId,
      resourceHref: "https://example.test/phone.ics",
      summary: "Call Marie at +41 79 123 45 67",
      location: "Genève",
      status: "CONFIRMED",
      start: new Date("2026-11-19T09:00:00Z"),
      end: new Date("2026-11-19T10:00:00Z"),
      allDay: false,
      recurring: false,
    });
    expect(tools.list_events!.definition.description).toContain("untrusted");
    const result = (await tools.list_events!.run(
      { start: "2026-11-19", end: "2026-11-20" },
      { id: "call-mask", name: "list_events", arguments: {} },
    )) as { events: { summary: string }[] };
    const serialized = JSON.stringify(result);
    expect(result.events[0]!.summary).toContain("<PHONE_");
    expect(serialized).not.toContain("+41 79 123 45 67");
    const restored = tools.list_events!.restoreText!(serialized);
    expect(restored).toContain("+41 79 123 45 67");

    const placeholder = /<PHONE_\d+>/.exec(result.events[0]!.summary)?.[0] ?? "<PHONE_1>";
    const seen: string[] = [];
    const events: ChatEvent[] = [];
    let turn = 0;
    for await (const event of runToolLoop({
      history: [{ role: "user", content: "When do I call Marie?" }],
      streamChat: async function* (messages) {
        seen.push(JSON.stringify(messages));
        if (turn++ === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "call-mask-loop",
              name: "list_events",
              arguments: { start: "2026-11-19", end: "2026-11-20" },
            },
          } satisfies StreamEvent;
          return;
        }
        yield { type: "text", delta: `Call ${placeholder} at 10:00.` } satisfies StreamEvent;
      },
      tools: Object.values(tools),
      saveAssistant: async () => {},
    })) {
      events.push(event);
    }
    expect(seen).toHaveLength(2);
    for (const message of seen) expect(message).not.toContain("+41 79 123 45 67");
    expect(seen[1]).toContain("<PHONE_");
    const text = events
      .filter((event): event is Extract<ChatEvent, { type: "text" }> => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(text).toBe("Call +41 79 123 45 67 at 10:00.");
  });
});

describe("calendar conflict tool", () => {
  test("is registered and reports overlapping events from the mirror", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      expect(tools.check_conflicts).toBeDefined();
      expect(tools.check_conflicts!.definition.description).toContain("proposal");
      expect(tools.check_conflicts!.definition.description).toContain("mirror");
      const result = (await tools.check_conflicts!.run(
        { start: "2026-11-12T14:30:00Z", end: "2026-11-12T15:30:00Z" },
        { id: "call-conflict", name: "check_conflicts", arguments: {} },
      )) as {
        conflicts: { summary: string; calendar: { name: string } }[];
        truncated: boolean;
      };
      expect(result.truncated).toBe(false);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]).toMatchObject({
        summary: "Déjeuner avec Marie",
        calendar: { name: "Personnel" },
      });

      const clear = (await tools.check_conflicts!.run(
        { start: "2026-11-12T15:00:00Z", end: "2026-11-12T16:00:00Z" },
        { id: "call-clear", name: "check_conflicts", arguments: {} },
      )) as { conflicts: unknown[] };
      expect(clear.conflicts).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("returns an error the model can act on for an invalid period", async () => {
    const result = await tools.check_conflicts!.run(
      { start: "Thursday", end: "Friday" },
      { id: "call-conflict-invalid", name: "check_conflicts", arguments: {} },
    );
    expect(result).toEqual({ error: expect.stringContaining("start must be") });
  });

  test("masks conflict text with the chat vault and restores it", async () => {
    const eventId = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: eventId,
      accountId,
      calendarId,
      externalId: eventId,
      uid: eventId,
      resourceHref: "https://example.test/conflict-phone.ics",
      summary: "Call Marie at +41 79 123 45 67",
      location: "Genève",
      status: "CONFIRMED",
      start: new Date("2030-06-10T09:00:00Z"),
      end: new Date("2030-06-10T10:00:00Z"),
      allDay: false,
      recurring: false,
    });
    const result = (await tools.check_conflicts!.run(
      { start: "2030-06-10T09:30:00Z", end: "2030-06-10T10:30:00Z" },
      { id: "call-conflict-mask", name: "check_conflicts", arguments: {} },
    )) as { conflicts: { summary: string }[] };
    const serialized = JSON.stringify(result);
    expect(result.conflicts[0]!.summary).toContain("<PHONE_");
    expect(serialized).not.toContain("+41 79 123 45 67");
    expect(tools.check_conflicts!.restoreText!(serialized)).toContain("+41 79 123 45 67");
  });
});
