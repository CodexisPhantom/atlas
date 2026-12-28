import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { beforeAll, describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { randomBytes } from "node:crypto";

import { createCapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import type { Context } from "../context";
import { calendarRouter } from "../routers/calendar";
import { createTestDb } from "../test-db";
import { createCalendarAccount } from "./accounts";
import { groupByDay, periodRange } from "./day";
import { listCalendarEvents, parseCalendarEventRange } from "./events";

let db: Database;
let accountId: string;
let calendarId: string;
let otherAccountId: string;
let otherCalendarId: string;
const userId = "u1";
const otherUserId = "u2";
const key = new Uint8Array(randomBytes(32));

beforeAll(async () => {
  db = await createTestDb(userId);
  await db.insert(user).values({ id: otherUserId, name: "Bob", email: "u2@test.dev" });

  const account = await createCalendarAccount(db, key, {
    userId,
    provider: "infomaniak",
    email: "ada@ik.me",
    username: "AB12345",
    password: "password",
  });
  accountId = account.id;
  const [calendar] = await db
    .insert(calCalendars)
    .values({
      accountId,
      href: "https://sync.infomaniak.com/calendars/AB12345/primary/",
      name: "Personnel",
      color: "#2E7D32FF",
      supportedComponents: ["VEVENT"],
    })
    .returning();
  calendarId = calendar!.id;

  const other = await createCalendarAccount(db, key, {
    userId: otherUserId,
    provider: "infomaniak",
    email: "bob@ik.me",
    username: "CD67890",
    password: "password",
  });
  otherAccountId = other.id;
  const [otherCalendar] = await db
    .insert(calCalendars)
    .values({
      accountId: otherAccountId,
      href: "https://sync.infomaniak.com/calendars/CD67890/primary/",
      name: "Travail",
      color: "#1565C0FF",
      supportedComponents: ["VEVENT"],
    })
    .returning();
  otherCalendarId = otherCalendar!.id;
});

type EventInput = {
  summary: string;
  start: string;
  end: string;
  allDay?: boolean;
  recurring?: boolean;
  location?: string | null;
  status?: string | null;
  owner?: "u1" | "u2";
};

async function addEvent(input: EventInput): Promise<string> {
  const id = crypto.randomUUID();
  const ownerId = input.owner === "u2" ? otherUserId : userId;
  const ownerAccount = input.owner === "u2" ? otherAccountId : accountId;
  const ownerCalendar = input.owner === "u2" ? otherCalendarId : calendarId;
  await db.insert(calEvents).values({
    id,
    accountId: ownerAccount,
    calendarId: ownerCalendar,
    externalId: id,
    uid: id,
    resourceHref: `https://example.test/${ownerId}/${id}.ics`,
    summary: input.summary,
    location: input.location ?? null,
    status: input.status === undefined ? "CONFIRMED" : input.status,
    start: new Date(input.start),
    end: new Date(input.end),
    allDay: input.allDay ?? false,
    recurring: input.recurring ?? false,
  });
  return id;
}

describe("parseCalendarEventRange", () => {
  test("accepts date-only days and date-times with an offset", () => {
    expect(parseCalendarEventRange("2026-11-12", "2026-11-13")).toEqual({
      start: new Date("2026-11-12T00:00:00.000Z"),
      end: new Date("2026-11-13T00:00:00.000Z"),
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: "UTC",
    });
    expect(parseCalendarEventRange("2026-11-12T01:00:00+01:00", "2026-11-12T14:00:00Z")).toEqual({
      start: new Date("2026-11-12T00:00:00.000Z"),
      end: new Date("2026-11-12T14:00:00.000Z"),
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: "UTC",
    });
    expect(
      parseCalendarEventRange(
        "2026-11-12T00:00:00-05:00",
        "2026-11-13T00:00:00-05:00",
        "America/New_York",
      ),
    ).toEqual({
      start: new Date("2026-11-12T05:00:00.000Z"),
      end: new Date("2026-11-13T05:00:00.000Z"),
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: "America/New_York",
    });
  });

  test("interprets date-only bounds in the caller's time zone", () => {
    expect(parseCalendarEventRange("2026-11-12", "2026-11-13", "Europe/Zurich")).toEqual({
      start: new Date("2026-11-11T23:00:00.000Z"),
      end: new Date("2026-11-12T23:00:00.000Z"),
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: "Europe/Zurich",
    });
  });

  test("rejects malformed dates, rolled-over dates and empty periods", () => {
    expect(parseCalendarEventRange("Thursday", "2026-11-13")).toEqual({
      error: expect.stringContaining("start must be"),
    });
    expect(parseCalendarEventRange("2026-11-12", "Thursday")).toEqual({
      error: expect.stringContaining("end must be"),
    });
    expect(parseCalendarEventRange("2026-02-30", "2026-03-02")).toEqual({
      error: expect.stringContaining("start must be"),
    });
    expect(parseCalendarEventRange("2026-11-12T00:00:00Z", "2026-11-12")).toEqual({
      error: "end must be after start",
    });
    expect(parseCalendarEventRange(42, "2026-11-13")).toEqual({
      error: expect.stringContaining("start must be"),
    });
  });
});

describe("listCalendarEvents", () => {
  test("returns overlapping events of the caller with calendar details", async () => {
    const offsiteId = await addEvent({
      summary: "Offsite équipe",
      start: "2026-11-11T00:00:00Z",
      end: "2026-11-13T00:00:00Z",
      allDay: true,
      location: "Lausanne",
    });
    const lunchId = await addEvent({
      summary: "Déjeuner avec Marie",
      start: "2026-11-12T14:00:00Z",
      end: "2026-11-12T15:00:00Z",
      location: "Genève",
      status: "TENTATIVE",
    });
    await addEvent({
      summary: "Annulé",
      start: "2026-11-12T16:00:00Z",
      end: "2026-11-12T17:00:00Z",
      status: "cancelled",
    });
    await addEvent({
      summary: "Autre jour",
      start: "2026-11-14T09:00:00Z",
      end: "2026-11-14T10:00:00Z",
    });
    await addEvent({
      summary: "Chez Bob",
      start: "2026-11-12T09:00:00Z",
      end: "2026-11-12T10:00:00Z",
      owner: "u2",
    });

    const result = await listCalendarEvents(db, userId, {
      start: new Date("2026-11-12T00:00:00Z"),
      end: new Date("2026-11-13T00:00:00Z"),
    });
    expect(result.truncated).toBe(false);
    expect(result.events.map((event) => event.id)).toEqual([offsiteId, lunchId]);
    expect(result.events[0]).toMatchObject({
      start: "2026-11-11T00:00:00.000Z",
      end: "2026-11-13T00:00:00.000Z",
      allDay: true,
      recurring: false,
      status: "CONFIRMED",
      calendar: { id: calendarId, name: "Personnel", color: "#2E7D32FF" },
    });
    expect(result.events[1]).toMatchObject({
      summary: "Déjeuner avec Marie",
      start: "2026-11-12T14:00:00.000Z",
      end: "2026-11-12T15:00:00.000Z",
      allDay: false,
      location: "Genève",
      status: "TENTATIVE",
    });

    const other = await listCalendarEvents(db, otherUserId, {
      start: new Date("2026-11-12T00:00:00Z"),
      end: new Date("2026-11-13T00:00:00Z"),
    });
    expect(other.events.map((event) => event.summary)).toEqual(["Chez Bob"]);
  });

  test("uses a half-open range: ending at start and starting at end are excluded", async () => {
    const spanningId = await addEvent({
      summary: "En cours",
      start: "2026-12-09T23:00:00Z",
      end: "2026-12-10T01:00:00Z",
    });
    await addEvent({
      summary: "Fini avant",
      start: "2026-12-09T22:00:00Z",
      end: "2026-12-10T00:00:00Z",
    });
    await addEvent({
      summary: "Commence après",
      start: "2026-12-11T00:00:00Z",
      end: "2026-12-11T01:00:00Z",
    });

    const result = await listCalendarEvents(db, userId, {
      start: new Date("2026-12-10T00:00:00Z"),
      end: new Date("2026-12-11T00:00:00Z"),
    });
    expect(result.events.map((event) => event.id)).toEqual([spanningId]);
  });

  test("marks truncated when more events match than the limit", async () => {
    for (let i = 0; i < 3; i++) {
      await addEvent({
        summary: `Event ${i}`,
        start: `2027-01-10T0${i}:00:00Z`,
        end: `2027-01-10T0${i + 1}:00:00Z`,
      });
    }
    const range = {
      start: new Date("2027-01-10T00:00:00Z"),
      end: new Date("2027-01-11T00:00:00Z"),
    };
    const limited = await listCalendarEvents(db, userId, range, { limit: 2 });
    expect(limited.events).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const all = await listCalendarEvents(db, userId, range);
    expect(all.events).toHaveLength(3);
    expect(all.truncated).toBe(false);
  });

  test("keeps adjacent all-day events out of non-UTC day queries", async () => {
    const wednesday = await addEvent({
      summary: "Mercredi férié",
      start: "2028-03-08T00:00:00Z",
      end: "2028-03-09T00:00:00Z",
      allDay: true,
    });
    const thursday = await addEvent({
      summary: "Jeudi férié",
      start: "2028-03-09T00:00:00Z",
      end: "2028-03-10T00:00:00Z",
      allDay: true,
    });
    const friday = await addEvent({
      summary: "Vendredi férié",
      start: "2028-03-10T00:00:00Z",
      end: "2028-03-11T00:00:00Z",
      allDay: true,
    });
    for (const timeZone of ["Europe/Zurich", "America/New_York"]) {
      const range = parseCalendarEventRange("2028-03-09", "2028-03-10", timeZone);
      if ("error" in range) throw new Error(range.error);
      const result = await listCalendarEvents(db, userId, range);
      const ids = result.events.map((event) => event.id);
      expect(ids).toContain(thursday);
      expect(ids).not.toContain(wednesday);
      expect(ids).not.toContain(friday);
    }
  });

  test("matches timed events at local midnight boundaries in the caller's time zone", async () => {
    const earlyThursday = await addEvent({
      summary: "Tôt jeudi",
      start: "2028-04-12T22:30:00Z",
      end: "2028-04-12T23:00:00Z",
    });
    const lateThursday = await addEvent({
      summary: "Tard jeudi",
      start: "2028-04-13T21:30:00Z",
      end: "2028-04-13T22:00:00Z",
    });
    const earlyFriday = await addEvent({
      summary: "Tôt vendredi",
      start: "2028-04-13T22:30:00Z",
      end: "2028-04-13T23:00:00Z",
    });
    const range = parseCalendarEventRange("2028-04-13", "2028-04-14", "Europe/Zurich");
    if ("error" in range) throw new Error(range.error);
    const result = await listCalendarEvents(db, userId, range);
    const ids = result.events.map((event) => event.id);
    expect(ids).toContain(earlyThursday);
    expect(ids).toContain(lateThursday);
    expect(ids).not.toContain(earlyFriday);
  });

  test("includes zero-duration events at range start and returns null status and recurring occurrences", async () => {
    const atStart = await addEvent({
      summary: "Rappel au début",
      start: "2028-05-10T12:00:00Z",
      end: "2028-05-10T12:00:00Z",
      status: null,
      recurring: true,
    });
    const inside = await addEvent({
      summary: "Rappel au milieu",
      start: "2028-05-10T15:00:00Z",
      end: "2028-05-10T15:00:00Z",
      status: null,
    });
    const atEnd = await addEvent({
      summary: "Rappel à la fin",
      start: "2028-05-11T12:00:00Z",
      end: "2028-05-11T12:00:00Z",
    });
    const result = await listCalendarEvents(db, userId, {
      start: new Date("2028-05-10T12:00:00Z"),
      end: new Date("2028-05-11T12:00:00Z"),
      timeZone: "UTC",
    });
    const ids = result.events.map((event) => event.id);
    expect(ids).toContain(atStart);
    expect(ids).toContain(inside);
    expect(ids).not.toContain(atEnd);
    expect(result.events.find((event) => event.id === atStart)).toMatchObject({
      status: null,
      recurring: true,
      allDay: false,
    });
  });
});

describe("calendar parity across the router, chat tool and page grouping", () => {
  const key = new Uint8Array(randomBytes(32));

  function context() {
    return {
      session: { user: { id: userId } },
      db,
      encryptionKey: key,
      client: { ip: "127.0.0.1" },
    } as unknown as Context;
  }

  test("returns the same Thursday events for Zurich and New York in all three places", async () => {
    const earlyZurich = await addEvent({
      summary: "Petit-déjeuner Zurich",
      start: "2029-05-16T22:30:00Z",
      end: "2029-05-16T23:00:00Z",
    });
    const earlyNewYork = await addEvent({
      summary: "Breakfast New York",
      start: "2029-05-17T04:30:00Z",
      end: "2029-05-17T05:00:00Z",
    });
    const midday = await addEvent({
      summary: "Déjeuner",
      start: "2029-05-17T12:00:00Z",
      end: "2029-05-17T13:00:00Z",
    });
    const wednesdayAllDay = await addEvent({
      summary: "Mercredi",
      start: "2029-05-16T00:00:00Z",
      end: "2029-05-17T00:00:00Z",
      allDay: true,
    });
    const thursdayAllDay = await addEvent({
      summary: "Jeudi",
      start: "2029-05-17T00:00:00Z",
      end: "2029-05-18T00:00:00Z",
      allDay: true,
    });
    const fridayAllDay = await addEvent({
      summary: "Vendredi",
      start: "2029-05-18T00:00:00Z",
      end: "2029-05-19T00:00:00Z",
      allDay: true,
    });
    const expected = {
      "Europe/Zurich": [thursdayAllDay, earlyZurich, earlyNewYork, midday],
      "America/New_York": [thursdayAllDay, earlyNewYork, midday],
    };
    for (const [timeZone, expectedIds] of Object.entries(expected)) {
      const router = await call(
        calendarRouter.events,
        { start: "2029-05-17", end: "2029-05-18", timeZone },
        { context: context() },
      );
      const registry = createCapabilityRegistry({ db, encryptionKey: key });
      const tools = Object.fromEntries(
        createChatTools({ db, userId, sessionId: "parity", registry, timeZone }).map((tool) => [
          tool.definition.name,
          tool,
        ]),
      ) as Record<string, Tool>;
      const listed = (await tools.list_events!.run(
        { start: "2029-05-17", end: "2029-05-18" },
        { id: "parity", name: "list_events", arguments: {} },
      )) as { events: { id: string }[] };
      const routerIds = router.events.map((event) => event.id);
      const listedIds = listed.events.map((event) => event.id);
      expect(routerIds).toHaveLength(expectedIds.length);
      expect(new Set(routerIds)).toEqual(new Set(expectedIds));
      expect(new Set(listedIds)).toEqual(new Set(expectedIds));
      expect(listedIds).not.toContain(wednesdayAllDay);
      expect(listedIds).not.toContain(fridayAllDay);
      const groups = groupByDay(
        router.events,
        periodRange(new Date("2029-05-17T16:00:00Z"), "day", timeZone),
      );
      expect(groups.map((group) => group.key)).toEqual(["2029-05-17"]);
      expect(new Set(groups[0]!.events.map((event) => event.id))).toEqual(new Set(expectedIds));
    }
  });
});
