import type { Database } from "@atlas/db";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
import type { StreamEvent } from "@atlas/ai";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { createCapabilityRegistry } from "../capabilities";
import { runToolLoop, type ChatEvent } from "../chat/loop";
import { createChatTools, type Tool } from "../chat/tools";
import { createTestDb } from "../test-db";
import { createCalendarAccount } from "./accounts";

let db: Database;
let tools: Record<string, Tool>;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));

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

  const registry = createCapabilityRegistry({ db, encryptionKey: key });
  const list = createChatTools({ db, userId, sessionId: "s1", registry });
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
      const turns: StreamEvent[][] = [
        [
          {
            type: "tool_call",
            call: {
              id: "call-thursday",
              name: "list_events",
              arguments: { start: "2026-11-12", end: "2026-11-13" },
            },
          },
        ],
        [{ type: "text", delta: "You have lunch with Marie at 14:00." }],
      ];
      const events: ChatEvent[] = [];
      for await (const event of runToolLoop({
        history: [{ role: "user", content: "What do I have on Thursday?" }],
        streamChat: async function* () {
          yield* turns.shift() ?? [];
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
        delta: "You have lunch with Marie at 14:00.",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
