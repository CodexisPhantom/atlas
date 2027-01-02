import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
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
import { findFreeSlots } from "./free";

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

  tools = toolsFor("Europe/Zurich");
});

function toolsFor(
  timeZone: string,
  id = userId,
  // Fixed before every date searched here, because slot search skips the past.
  now = new Date("2026-01-01T00:00:00Z"),
): Record<string, Tool> {
  const registry = createCapabilityRegistry({ db, encryptionKey: key, vault, now: () => now });
  const list = createChatTools({
    db,
    userId: id,
    sessionId: "s1",
    registry,
    timeZone,
  });
  return Object.fromEntries(list.map((tool) => [tool.definition.name, tool]));
}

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

  test("masks location and calendar name with the chat vault", async () => {
    const [privateCalendar] = await db
      .insert(calCalendars)
      .values({
        accountId,
        href: "https://sync.infomaniak.com/calendars/AB12345/private/",
        name: "Cabinet +41 79 123 45 67",
        color: "#2E7D32FF",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const eventId = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: eventId,
      accountId,
      calendarId: privateCalendar!.id,
      externalId: eventId,
      uid: eventId,
      resourceHref: "https://example.test/private.ics",
      summary: "Revue",
      location: "Rue +41 79 123 45 67",
      status: "TENTATIVE",
      start: new Date("2030-06-11T09:00:00Z"),
      end: new Date("2030-06-11T10:00:00Z"),
      allDay: false,
      recurring: false,
    });
    const result = (await tools.check_conflicts!.run(
      { start: "2030-06-11T09:30:00Z", end: "2030-06-11T10:30:00Z" },
      { id: "call-conflict-mask-location", name: "check_conflicts", arguments: {} },
    )) as {
      conflicts: {
        location: string;
        status: string;
        calendar: { name: string; color: string | null };
      }[];
    };
    const serialized = JSON.stringify(result);
    expect(result.conflicts[0]!.location).toContain("<PHONE_");
    expect(result.conflicts[0]!.calendar.name).toContain("<PHONE_");
    expect(result.conflicts[0]!.status).toBe("TENTATIVE");
    expect(result.conflicts[0]!.calendar.color).toBe("#2E7D32FF");
    expect(serialized).not.toContain("+41 79 123 45 67");
    const restored = tools.check_conflicts!.restoreText!(serialized);
    expect(restored).toContain("Rue +41 79 123 45 67");
    expect(restored).toContain("Cabinet +41 79 123 45 67");
  });

  test("sanitizes status and calendar color from CalDAV", async () => {
    const [badCalendar] = await db
      .insert(calCalendars)
      .values({
        accountId,
        href: "https://sync.infomaniak.com/calendars/AB12345/bad-color/",
        name: "Bad color",
        color: "url(javascript:alert(1))",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const invalidStatusId = crypto.randomUUID();
    await db.insert(calEvents).values({
      id: invalidStatusId,
      accountId,
      calendarId: badCalendar!.id,
      externalId: invalidStatusId,
      uid: invalidStatusId,
      resourceHref: "https://example.test/bad-status.ics",
      summary: "Statut invalide",
      status: "INVENTED; <script>",
      start: new Date("2030-06-12T09:00:00Z"),
      end: new Date("2030-06-12T10:00:00Z"),
      allDay: false,
      recurring: false,
    });
    const result = (await tools.check_conflicts!.run(
      { start: "2030-06-12T09:30:00Z", end: "2030-06-12T10:30:00Z" },
      { id: "call-conflict-sanitize", name: "check_conflicts", arguments: {} },
    )) as {
      conflicts: { status: string | null; calendar: { color: string | null } }[];
    };
    expect(result.conflicts[0]!.status).toBeNull();
    expect(result.conflicts[0]!.calendar.color).toBeNull();
    expect(JSON.stringify(result)).not.toContain("<script>");
  });

  test("interprets date-only bounds in the caller's time zone", async () => {
    const early = crypto.randomUUID();
    const later = crypto.randomUUID();
    await db.insert(calEvents).values([
      {
        id: early,
        accountId,
        calendarId,
        externalId: early,
        uid: early,
        resourceHref: "https://example.test/early.ics",
        summary: "Early",
        status: "CONFIRMED",
        start: new Date("2031-05-15T01:00:00Z"),
        end: new Date("2031-05-15T02:00:00Z"),
        allDay: false,
        recurring: false,
      },
      {
        id: later,
        accountId,
        calendarId,
        externalId: later,
        uid: later,
        resourceHref: "https://example.test/later.ics",
        summary: "Later",
        status: "CONFIRMED",
        start: new Date("2031-05-15T05:00:00Z"),
        end: new Date("2031-05-15T06:00:00Z"),
        allDay: false,
        recurring: false,
      },
    ]);

    const zurich = (await tools.check_conflicts!.run(
      { start: "2031-05-15", end: "2031-05-16" },
      { id: "call-conflict-zurich", name: "check_conflicts", arguments: {} },
    )) as { conflicts: { id: string }[] };
    expect(zurich.conflicts.map((event) => event.id).sort()).toEqual([early, later].sort());

    const newYorkTools = toolsFor("America/New_York");
    const newYork = (await newYorkTools.check_conflicts!.run(
      { start: "2031-05-15", end: "2031-05-16" },
      { id: "call-conflict-ny", name: "check_conflicts", arguments: {} },
    )) as { conflicts: { id: string }[] };
    expect(newYork.conflicts.map((event) => event.id)).toEqual([later]);
  });

  test("keeps another user's events out of the conflict list", async () => {
    await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
    const otherAccount = await createCalendarAccount(db, key, {
      userId: "u2",
      provider: "infomaniak",
      email: "bob@ik.me",
      username: "CD67890",
      password: "password",
    });
    const [otherCalendar] = await db
      .insert(calCalendars)
      .values({
        accountId: otherAccount.id,
        href: "https://sync.infomaniak.com/calendars/CD67890/primary/",
        name: "Travail",
        color: "#1565C0FF",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const foreign = crypto.randomUUID();
    const own = crypto.randomUUID();
    await db.insert(calEvents).values([
      {
        id: foreign,
        accountId: otherAccount.id,
        calendarId: otherCalendar!.id,
        externalId: foreign,
        uid: foreign,
        resourceHref: "https://example.test/foreign.ics",
        summary: "Chez Bob",
        status: "CONFIRMED",
        start: new Date("2031-07-10T09:00:00Z"),
        end: new Date("2031-07-10T10:00:00Z"),
        allDay: false,
        recurring: false,
      },
      {
        id: own,
        accountId,
        calendarId,
        externalId: own,
        uid: own,
        resourceHref: "https://example.test/own.ics",
        summary: "Chez Ada",
        status: "CONFIRMED",
        start: new Date("2031-07-10T09:00:00Z"),
        end: new Date("2031-07-10T10:00:00Z"),
        allDay: false,
        recurring: false,
      },
    ]);

    const ownResult = (await tools.check_conflicts!.run(
      { start: "2031-07-10T09:30:00Z", end: "2031-07-10T10:30:00Z" },
      { id: "call-conflict-isolation", name: "check_conflicts", arguments: {} },
    )) as { conflicts: { id: string }[] };
    expect(ownResult.conflicts.map((event) => event.id)).toEqual([own]);

    const otherResult = (await toolsFor("Europe/Zurich", "u2").check_conflicts!.run(
      { start: "2031-07-10T09:30:00Z", end: "2031-07-10T10:30:00Z" },
      { id: "call-conflict-other-isolation", name: "check_conflicts", arguments: {} },
    )) as { conflicts: { id: string }[] };
    expect(otherResult.conflicts.map((event) => event.id)).toEqual([foreign]);
  });

  test("sets truncated when more conflicts overlap than the tool returns", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => {
      const id = crypto.randomUUID();
      const start = new Date("2031-08-10T09:00:00Z");
      return {
        id,
        accountId,
        calendarId,
        externalId: id,
        uid: id,
        resourceHref: `https://example.test/truncated-${index}.ics`,
        summary: `Conflit ${index}`,
        status: "CONFIRMED",
        start,
        end: new Date(start.getTime() + 60_000),
        allDay: false,
        recurring: false,
      };
    });
    await db.insert(calEvents).values(rows);
    const result = (await tools.check_conflicts!.run(
      { start: "2031-08-10T08:30:00Z", end: "2031-08-10T10:30:00Z" },
      { id: "call-conflict-truncated", name: "check_conflicts", arguments: {} },
    )) as { conflicts: unknown[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.conflicts).toHaveLength(100);
  });

  test("states the mirror window and warns for periods outside it", async () => {
    expect(tools.check_conflicts!.definition.description).toContain("30 days before now");
    expect(tools.check_conflicts!.definition.description).toContain("365 days after now");
    expect(tools.check_conflicts!.definition.description).toContain("warning");

    const outside = (await tools.check_conflicts!.run(
      { start: "2099-01-10T09:00:00Z", end: "2099-01-10T10:00:00Z" },
      { id: "call-conflict-warning", name: "check_conflicts", arguments: {} },
    )) as { conflicts: unknown[]; warning?: string };
    expect(outside.warning).toContain("outside the mirrored window");

    const now = Date.now();
    const inside = (await tools.check_conflicts!.run(
      {
        start: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
        end: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
      },
      { id: "call-conflict-inside", name: "check_conflicts", arguments: {} },
    )) as { conflicts: unknown[]; warning?: string };
    expect(inside.warning).toBeUndefined();
  });

  test("finds free slots around busy events, all-day blocks and weekends", async () => {
    const busyId = crypto.randomUUID();
    const transparentId = crypto.randomUUID();
    const offsiteId = crypto.randomUUID();
    await db.insert(calEvents).values([
      {
        id: busyId,
        accountId,
        calendarId,
        externalId: busyId,
        uid: busyId,
        resourceHref: "https://example.test/free-busy.ics",
        summary: "Busy",
        status: "CONFIRMED",
        start: new Date("2032-03-01T10:00:00Z"),
        end: new Date("2032-03-01T11:00:00Z"),
        allDay: false,
        recurring: false,
      },
      {
        id: transparentId,
        accountId,
        calendarId,
        externalId: transparentId,
        uid: transparentId,
        resourceHref: "https://example.test/free-transparent.ics",
        summary: "Free",
        status: "CONFIRMED",
        start: new Date("2032-03-01T09:00:00Z"),
        end: new Date("2032-03-01T09:30:00Z"),
        allDay: false,
        transparent: true,
        recurring: false,
      },
      {
        id: offsiteId,
        accountId,
        calendarId,
        externalId: offsiteId,
        uid: offsiteId,
        resourceHref: "https://example.test/free-offsite.ics",
        summary: "Offsite",
        status: "CONFIRMED",
        start: new Date("2032-03-03T00:00:00Z"),
        end: new Date("2032-03-04T00:00:00Z"),
        allDay: true,
        recurring: false,
      },
    ]);
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const utc = toolsFor("UTC");
      const result = (await utc.find_free_slots!.run(
        {
          start: "2032-03-01",
          end: "2032-03-07",
          durationMinutes: 45,
          dayStart: "09:00",
          dayEnd: "12:00",
        },
        { id: "call-free", name: "find_free_slots", arguments: {} },
      )) as {
        slots: { start: string; end: string }[];
        truncated: boolean;
        warning?: string;
      };
      expect(result.truncated).toBe(false);
      expect(result.slots).toEqual([
        { start: "2032-03-01T09:00:00.000Z", end: "2032-03-01T09:45:00.000Z" },
        { start: "2032-03-01T11:00:00.000Z", end: "2032-03-01T11:45:00.000Z" },
        { start: "2032-03-02T09:00:00.000Z", end: "2032-03-02T09:45:00.000Z" },
        { start: "2032-03-04T09:00:00.000Z", end: "2032-03-04T09:45:00.000Z" },
        { start: "2032-03-05T09:00:00.000Z", end: "2032-03-05T09:45:00.000Z" },
      ]);
      expect(result.warning).toContain("outside the mirrored window");
      expect(fetchSpy).not.toHaveBeenCalled();

      const limited = (await utc.find_free_slots!.run(
        { start: "2032-03-01", end: "2032-03-03", durationMinutes: 45, limit: 1 },
        { id: "call-free-limited", name: "find_free_slots", arguments: {} },
      )) as { slots: unknown[]; truncated: boolean };
      expect(limited.truncated).toBe(true);
      expect(limited.slots).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("interprets free slot day windows in the caller time zone and validates options", async () => {
    const zurich = toolsFor("Europe/Zurich");
    const result = (await zurich.find_free_slots!.run(
      {
        start: "2032-04-05",
        end: "2032-04-06",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      { id: "call-free-tz", name: "find_free_slots", arguments: {} },
    )) as { slots: { start: string; end: string }[] };
    expect(result.slots).toEqual([
      { start: "2032-04-05T07:00:00.000Z", end: "2032-04-05T07:30:00.000Z" },
    ]);
    expect(
      await zurich.find_free_slots!.run(
        { start: "2032-04-05", end: "2032-04-06", durationMinutes: 0 },
        { id: "call-free-bad-duration", name: "find_free_slots", arguments: {} },
      ),
    ).toEqual({ error: expect.stringContaining("durationMinutes") });
    expect(
      await zurich.find_free_slots!.run(
        {
          start: "2032-04-05",
          end: "2032-04-06",
          durationMinutes: 30,
          dayStart: "18:00",
          dayEnd: "09:00",
        },
        { id: "call-free-bad-window", name: "find_free_slots", arguments: {} },
      ),
    ).toEqual({ error: expect.stringContaining("dayEnd must be after dayStart") });
  });

  test("runs check_conflicts through the chat tool loop", async () => {
    let turn = 0;
    const seen: string[] = [];
    const events: ChatEvent[] = [];
    for await (const event of runToolLoop({
      history: [{ role: "user", content: "Am I free at 14:30?" }],
      streamChat: async function* (messages) {
        seen.push(JSON.stringify(messages));
        if (turn++ === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "call-conflict-loop",
              name: "check_conflicts",
              arguments: { start: "2026-11-12T14:30:00Z", end: "2026-11-12T15:30:00Z" },
            },
          } satisfies StreamEvent;
          return;
        }
        const tool = messages.find((message) => message.role === "tool");
        const result = JSON.parse(typeof tool?.content === "string" ? tool.content : "{}") as {
          conflicts?: { summary: string }[];
        };
        const summaries = (result.conflicts ?? []).map((item) => item.summary).join(", ");
        yield { type: "text", delta: `Conflicts: ${summaries}.` } satisfies StreamEvent;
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
      conflicts: [{ summary: "Déjeuner avec Marie" }],
      truncated: false,
    });
    expect(events.at(-1)).toEqual({ type: "text", delta: "Conflicts: Déjeuner avec Marie." });
    expect(seen).toHaveLength(2);
  });
});

describe("calendar free slot edge cases", () => {
  const utc = () => toolsFor("UTC");
  const freeCall = (id: string) => ({ id, name: "find_free_slots", arguments: {} });

  async function insertEvent(values: {
    id?: string;
    calendarId?: string;
    accountId?: string;
    summary?: string;
    start: string;
    end: string;
    allDay?: boolean;
    status?: string;
    transparent?: boolean;
  }) {
    const id = values.id ?? crypto.randomUUID();
    await db.insert(calEvents).values({
      id,
      accountId: values.accountId ?? accountId,
      calendarId: values.calendarId ?? calendarId,
      externalId: id,
      uid: id,
      resourceHref: `https://example.test/${id}.ics`,
      summary: values.summary ?? "Event",
      status: values.status ?? "CONFIRMED",
      start: new Date(values.start),
      end: new Date(values.end),
      allDay: values.allDay ?? false,
      transparent: values.transparent ?? false,
      recurring: false,
    });
    return id;
  }

  test("never offers a slot that already started", async () => {
    const find = toolsFor("UTC", userId, new Date("2032-06-07T10:07:00Z")).find_free_slots!;
    const search = async (start: string, end: string) =>
      (await find.run({ start, end, durationMinutes: 30 }, freeCall("call-free-past"))) as {
        slots: { start: string; end: string }[];
      };

    expect((await search("2032-06-07", "2032-06-09")).slots).toEqual([
      { start: "2032-06-07T10:15:00.000Z", end: "2032-06-07T10:45:00.000Z" },
      { start: "2032-06-08T09:00:00.000Z", end: "2032-06-08T09:30:00.000Z" },
    ]);
    expect((await search("2032-06-01", "2032-06-05")).slots).toEqual([]);
  });

  test("includes weekends only when asked", async () => {
    const weekdays = (await utc().find_free_slots!.run(
      {
        start: "2034-05-06",
        end: "2034-05-09",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      freeCall("call-weekdays"),
    )) as { slots: { start: string }[] };
    expect(weekdays.slots.map((slot) => slot.start)).toEqual(["2034-05-08T09:00:00.000Z"]);

    const all = (await utc().find_free_slots!.run(
      {
        start: "2034-05-06",
        end: "2034-05-09",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
        includeWeekends: true,
      },
      freeCall("call-weekends"),
    )) as { slots: { start: string }[] };
    expect(all.slots.map((slot) => slot.start)).toEqual([
      "2034-05-06T09:00:00.000Z",
      "2034-05-07T09:00:00.000Z",
      "2034-05-08T09:00:00.000Z",
    ]);
  });

  test("cancelled and declined events do not block slots", async () => {
    await insertEvent({
      start: "2034-06-01T08:00:00Z",
      end: "2034-06-01T11:00:00Z",
      status: "CANCELLED",
    });
    const declinedId = await insertEvent({
      start: "2034-06-01T08:00:00Z",
      end: "2034-06-01T11:00:00Z",
    });
    await db.insert(calEventAttendees).values({
      eventId: declinedId,
      email: "ada@ik.me",
      name: "Ada",
      role: "REQ-PARTICIPANT",
      status: "DECLINED",
    });
    const result = (await utc().find_free_slots!.run(
      {
        start: "2034-06-01",
        end: "2034-06-02",
        durationMinutes: 60,
        dayStart: "09:00",
        dayEnd: "11:00",
      },
      freeCall("call-nonblocking"),
    )) as { slots: { start: string; end: string }[] };
    expect(result.slots).toEqual([
      { start: "2034-06-01T09:00:00.000Z", end: "2034-06-01T10:00:00.000Z" },
    ]);
  });

  test("a multi-day all-day event blocks every date it covers", async () => {
    await insertEvent({
      start: "2034-06-05T00:00:00Z",
      end: "2034-06-07T00:00:00Z",
      allDay: true,
      summary: "Multi-day offsite",
    });
    const result = (await utc().find_free_slots!.run(
      {
        start: "2034-06-05",
        end: "2034-06-08",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      freeCall("call-multiday"),
    )) as { slots: { start: string }[] };
    expect(result.slots.map((slot) => slot.start)).toEqual(["2034-06-07T09:00:00.000Z"]);
  });

  test("overlapping busy events block their union and zero-duration events block their minute", async () => {
    await insertEvent({ start: "2034-06-12T10:00:00Z", end: "2034-06-12T11:00:00Z" });
    await insertEvent({ start: "2034-06-12T10:30:00Z", end: "2034-06-12T11:30:00Z" });
    const overlap = (await utc().find_free_slots!.run(
      {
        start: "2034-06-12",
        end: "2034-06-13",
        durationMinutes: 60,
        dayStart: "09:00",
        dayEnd: "12:00",
      },
      freeCall("call-overlap"),
    )) as { slots: { start: string; end: string }[] };
    expect(overlap.slots).toEqual([
      { start: "2034-06-12T09:00:00.000Z", end: "2034-06-12T10:00:00.000Z" },
    ]);

    await insertEvent({ start: "2034-06-13T10:00:00Z", end: "2034-06-13T10:00:00Z" });
    const zero = (await utc().find_free_slots!.run(
      {
        start: "2034-06-13",
        end: "2034-06-14",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "11:00",
      },
      freeCall("call-zero"),
    )) as { slots: { start: string; end: string }[] };
    expect(zero.slots).toEqual([
      { start: "2034-06-13T09:00:00.000Z", end: "2034-06-13T09:30:00.000Z" },
      { start: "2034-06-13T10:01:00.000Z", end: "2034-06-13T10:31:00.000Z" },
    ]);
  });

  test("uses the DST gap and fold policy for day windows", async () => {
    const newYork = (await toolsFor("America/New_York").find_free_slots!.run(
      {
        start: "2026-11-01",
        end: "2026-11-02",
        durationMinutes: 30,
        dayStart: "01:00",
        dayEnd: "02:00",
        includeWeekends: true,
      },
      freeCall("call-dst-fold"),
    )) as { slots: { start: string }[] };
    expect(newYork.slots[0]?.start).toBe("2026-11-01T05:00:00.000Z");

    const zurich = (await toolsFor("Europe/Zurich").find_free_slots!.run(
      {
        start: "2026-03-29",
        end: "2026-03-30",
        durationMinutes: 30,
        dayStart: "02:30",
        dayEnd: "04:00",
        includeWeekends: true,
      },
      freeCall("call-dst-gap"),
    )) as { slots: { start: string; end: string }[] };
    expect(zurich.slots).toEqual([
      { start: "2026-03-29T01:30:00.000Z", end: "2026-03-29T02:00:00.000Z" },
    ]);

    const havana = (await toolsFor("America/Havana").find_free_slots!.run(
      {
        start: "2026-03-08",
        end: "2026-03-09",
        durationMinutes: 30,
        dayStart: "00:30",
        dayEnd: "02:00",
        includeWeekends: true,
      },
      freeCall("call-dst-midnight"),
    )) as { slots: { start: string }[] };
    expect(havana.slots[0]?.start).toBe("2026-03-08T05:30:00.000Z");
  });

  test("rejects booleans, null, floats, strings and NaN for duration and limit", async () => {
    const base = { start: "2034-05-08", end: "2034-05-09", durationMinutes: 30 };
    const cases: Record<string, unknown>[] = [
      { durationMinutes: true },
      { durationMinutes: null },
      { durationMinutes: 30.5 },
      { durationMinutes: Number.NaN },
      { durationMinutes: "30" },
      { limit: true },
      { limit: null },
      { limit: 1.5 },
      { limit: 0 },
      { limit: 51 },
      { limit: Number.NaN },
    ];
    for (const [index, overrides] of cases.entries()) {
      const result = await utc().find_free_slots!.run(
        { ...base, ...overrides },
        freeCall(`call-invalid-${index}`),
      );
      expect(result).toEqual({ error: expect.stringContaining("Invalid slot search") });
    }
  });

  test("reports empty and oversized ranges without building millions of keys", async () => {
    const empty = await utc().find_free_slots!.run(
      { start: "2034-05-08", end: "2034-05-08", durationMinutes: 30 },
      freeCall("call-empty"),
    );
    expect(empty).toEqual({ error: expect.stringContaining("end must be after start") });

    const huge = await utc().find_free_slots!.run(
      { start: "2020-01-01", end: "2999-12-31", durationMinutes: 30 },
      freeCall("call-huge"),
    );
    expect(huge).toEqual({ error: expect.stringContaining("at most 366 days") });
  });

  test("keeps date keys consistent with the requested time zone", async () => {
    const result = await findFreeSlots(
      db,
      userId,
      {
        start: new Date("2026-11-12T23:30:00Z"),
        end: new Date("2026-11-13T23:30:00Z"),
        startDate: "2026-11-12",
        endDate: "2026-11-13",
        timeZone: "UTC",
      },
      { durationMinutes: 30, dayStart: "08:00", dayEnd: "09:00", timeZone: "Europe/Zurich" },
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.slots).toEqual([
      { start: "2026-11-13T07:00:00.000Z", end: "2026-11-13T07:30:00.000Z" },
    ]);
  });

  test("warns when more events overlap than one query returns", async () => {
    const rows = Array.from({ length: 501 }, (_, index) => {
      const id = crypto.randomUUID();
      return {
        id,
        accountId,
        calendarId,
        externalId: id,
        uid: id,
        resourceHref: `https://example.test/free-many-${index}.ics`,
        summary: `Busy ${index}`,
        status: "CONFIRMED",
        start: new Date("2034-07-03T09:00:00Z"),
        end: new Date("2034-07-03T09:01:00Z"),
        allDay: false,
        recurring: false,
      };
    });
    await db.insert(calEvents).values(rows);
    const result = (await utc().find_free_slots!.run(
      {
        start: "2034-07-03",
        end: "2034-07-04",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      freeCall("call-many-events"),
    )) as { slots: unknown[]; warning?: string };
    expect(result.warning).toContain("More events overlap");
  });

  test("keeps another user's events out of free slot results", async () => {
    const otherUser = "u-free-other";
    await db.insert(user).values({ id: otherUser, name: "Other", email: "other@test.dev" });
    const otherAccount = await createCalendarAccount(db, key, {
      userId: otherUser,
      provider: "infomaniak",
      email: "other@ik.me",
      username: "EF34567",
      password: "password",
    });
    const [otherCalendar] = await db
      .insert(calCalendars)
      .values({
        accountId: otherAccount.id,
        href: "https://sync.infomaniak.com/calendars/EF34567/primary/",
        name: "Other",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    await insertEvent({
      accountId: otherAccount.id,
      calendarId: otherCalendar!.id,
      start: "2034-08-01T09:00:00Z",
      end: "2034-08-01T10:00:00Z",
    });
    const own = (await utc().find_free_slots!.run(
      {
        start: "2034-08-01",
        end: "2034-08-02",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      freeCall("call-isolation-own"),
    )) as { slots: { start: string }[] };
    expect(own.slots[0]?.start).toBe("2034-08-01T09:00:00.000Z");

    const other = (await toolsFor("UTC", otherUser).find_free_slots!.run(
      {
        start: "2034-08-01",
        end: "2034-08-02",
        durationMinutes: 30,
        dayStart: "09:00",
        dayEnd: "10:00",
      },
      freeCall("call-isolation-other"),
    )) as { slots: unknown[] };
    expect(other.slots).toEqual([]);
  });
});
