import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { createTestDb } from "../test-db";
import { createCalendarAccount } from "./accounts";
import { findCalendarConflicts } from "./conflicts";
import { parseCalendarEventRange } from "./events";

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
  status?: string | null;
  transparent?: boolean;
  declinedByOwner?: boolean;
  owner?: "u1" | "u2";
  calendar?: "primary" | "other";
};

let secondCalendarId: string | null = null;

async function otherCalendarOfOwner(): Promise<string> {
  if (secondCalendarId) return secondCalendarId;
  const [calendar] = await db
    .insert(calCalendars)
    .values({
      accountId,
      href: "https://sync.infomaniak.com/calendars/AB12345/shared/",
      name: "Partagé",
      color: "#6A1B9AFF",
      supportedComponents: ["VEVENT"],
    })
    .returning();
  secondCalendarId = calendar!.id;
  return secondCalendarId;
}

async function addEvent(input: EventInput): Promise<string> {
  const id = crypto.randomUUID();
  const ownerAccount = input.owner === "u2" ? otherAccountId : accountId;
  const ownerCalendar =
    input.owner === "u2"
      ? otherCalendarId
      : input.calendar === "other"
        ? await otherCalendarOfOwner()
        : calendarId;
  await db.insert(calEvents).values({
    id,
    accountId: ownerAccount,
    calendarId: ownerCalendar,
    externalId: id,
    uid: id,
    resourceHref: `https://example.test/${id}.ics`,
    summary: input.summary,
    status: input.status === undefined ? "CONFIRMED" : input.status,
    start: new Date(input.start),
    end: new Date(input.end),
    allDay: input.allDay ?? false,
    transparent: input.transparent ?? false,
    recurring: input.recurring ?? false,
  });
  if (input.declinedByOwner) {
    await db.insert(calEventAttendees).values({
      eventId: id,
      email: "ADA@ik.me",
      name: "Ada",
      role: "REQ-PARTICIPANT",
      status: "DECLINED",
    });
  }
  return id;
}

function range(start: string, end: string, timeZone?: string) {
  const parsed = parseCalendarEventRange(start, end, timeZone);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

describe("findCalendarConflicts", () => {
  test("returns the caller's overlapping events and leaves out cancelled, adjacent and foreign ones", async () => {
    const allDay = await addEvent({
      summary: "Offsite",
      start: "2030-01-10T00:00:00Z",
      end: "2030-01-11T00:00:00Z",
      allDay: true,
    });
    await addEvent({
      summary: "Before",
      start: "2030-01-10T12:00:00Z",
      end: "2030-01-10T13:00:00Z",
    });
    const overlap = await addEvent({
      summary: "Chevauchement",
      start: "2030-01-10T14:30:00Z",
      end: "2030-01-10T15:30:00Z",
    });
    await addEvent({
      summary: "After",
      start: "2030-01-10T15:00:00Z",
      end: "2030-01-10T16:00:00Z",
    });
    await addEvent({
      summary: "AnnulÃ©",
      start: "2030-01-10T14:00:00Z",
      end: "2030-01-10T15:00:00Z",
      status: "cancelled",
    });
    await addEvent({
      summary: "Chez Bob",
      start: "2030-01-10T14:00:00Z",
      end: "2030-01-10T15:00:00Z",
      owner: "u2",
    });
    await addEvent({
      summary: "Lendemain",
      start: "2030-01-11T00:00:00Z",
      end: "2030-01-12T00:00:00Z",
      allDay: true,
    });

    const result = await findCalendarConflicts(
      db,
      userId,
      range("2030-01-10T13:00:00Z", "2030-01-10T15:00:00Z"),
    );
    expect(result.truncated).toBe(false);
    expect(result.conflicts.map((event) => event.id)).toEqual([allDay, overlap]);
    expect(result.conflicts[0]).toMatchObject({
      summary: "Offsite",
      allDay: true,
      calendar: { id: calendarId, name: "Personnel", color: "#2E7D32FF" },
    });
    expect(result.conflicts[0]).not.toHaveProperty("notes");
  });

  test("matches all-day events against local dates in the caller's time zone", async () => {
    const allDayTwelfth = await addEvent({
      summary: "Douze",
      start: "2030-02-12T00:00:00Z",
      end: "2030-02-13T00:00:00Z",
      allDay: true,
    });
    const allDayThirteenth = await addEvent({
      summary: "Treize",
      start: "2030-02-13T00:00:00Z",
      end: "2030-02-14T00:00:00Z",
      allDay: true,
    });
    const start = "2030-02-12T23:30:00Z";
    const end = "2030-02-13T00:00:00Z";

    const utc = await findCalendarConflicts(db, userId, range(start, end, "UTC"));
    expect(utc.conflicts.map((event) => event.id)).toEqual([allDayTwelfth]);

    const zurich = await findCalendarConflicts(db, userId, range(start, end, "Europe/Zurich"));
    expect(zurich.conflicts.map((event) => event.id)).toEqual([allDayThirteenth]);
  });

  test("matches zero-duration reminders at the start and inside the period only", async () => {
    const atStart = await addEvent({
      summary: "Au dÃ©but",
      start: "2030-03-10T12:00:00Z",
      end: "2030-03-10T12:00:00Z",
    });
    const inside = await addEvent({
      summary: "Au milieu",
      start: "2030-03-10T12:30:00Z",
      end: "2030-03-10T12:30:00Z",
    });
    await addEvent({
      summary: "Ã€ la fin",
      start: "2030-03-10T13:00:00Z",
      end: "2030-03-10T13:00:00Z",
    });

    const result = await findCalendarConflicts(
      db,
      userId,
      range("2030-03-10T12:00:00Z", "2030-03-10T13:00:00Z"),
    );
    expect(result.conflicts.map((event) => event.id)).toEqual([atStart, inside]);
  });

  test("truncates when more events overlap than the limit", async () => {
    for (let index = 0; index < 3; index++) {
      const hour = String(9 + index).padStart(2, "0");
      await addEvent({
        summary: `Conflit ${index}`,
        start: `2030-04-10T${hour}:00:00Z`,
        end: `2030-04-10T${hour}:30:00Z`,
      });
    }
    const limited = await findCalendarConflicts(
      db,
      userId,
      range("2030-04-10T08:00:00Z", "2030-04-10T13:00:00Z"),
      { limit: 2 },
    );
    expect(limited.conflicts).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const all = await findCalendarConflicts(
      db,
      userId,
      range("2030-04-10T08:00:00Z", "2030-04-10T13:00:00Z"),
    );
    expect(all.conflicts).toHaveLength(3);
    expect(all.truncated).toBe(false);
  });

  test("includes recurring occurrences, cross-calendar events, tentative and null statuses", async () => {
    const first = await addEvent({
      summary: "Réunion récurrente",
      start: "2030-05-10T09:00:00Z",
      end: "2030-05-10T10:00:00Z",
      recurring: true,
    });
    const second = await addEvent({
      summary: "Réunion récurrente",
      start: "2030-05-17T09:00:00Z",
      end: "2030-05-17T10:00:00Z",
      recurring: true,
    });
    const tentative = await addEvent({
      summary: "Peut-être",
      start: "2030-05-10T09:30:00Z",
      end: "2030-05-10T10:30:00Z",
      status: "TENTATIVE",
      calendar: "other",
    });
    const noStatus = await addEvent({
      summary: "Sans statut",
      start: "2030-05-17T09:30:00Z",
      end: "2030-05-17T10:30:00Z",
      status: null,
    });

    const firstWeek = await findCalendarConflicts(
      db,
      userId,
      range("2030-05-10T09:15:00Z", "2030-05-10T09:45:00Z"),
    );
    expect(firstWeek.conflicts.map((event) => event.id)).toEqual([first, tentative]);
    expect(firstWeek.conflicts[0]).toMatchObject({ recurring: true });
    expect(firstWeek.conflicts[1]).toMatchObject({
      status: "TENTATIVE",
      calendar: { name: "Partagé", color: "#6A1B9AFF" },
    });

    const secondWeek = await findCalendarConflicts(
      db,
      userId,
      range("2030-05-17T09:15:00Z", "2030-05-17T09:45:00Z"),
    );
    expect(secondWeek.conflicts.map((event) => event.id)).toEqual([second, noStatus]);
    expect(secondWeek.conflicts[1]!.status).toBeNull();
  });

  test("handles multi-day all-day events and zero-duration all-day events", async () => {
    const trip = await addEvent({
      summary: "Voyage",
      start: "2030-06-10T00:00:00Z",
      end: "2030-06-13T00:00:00Z",
      allDay: true,
    });
    const single = await addEvent({
      summary: "Journée",
      start: "2030-06-11T00:00:00Z",
      end: "2030-06-12T00:00:00Z",
      allDay: true,
    });
    const zeroAllDay = await addEvent({
      summary: "Rappel journée",
      start: "2030-06-12T00:00:00Z",
      end: "2030-06-12T00:00:00Z",
      allDay: true,
    });
    const lastDay = await findCalendarConflicts(
      db,
      userId,
      range("2030-06-12T12:00:00Z", "2030-06-12T13:00:00Z"),
    );
    expect(lastDay.conflicts.map((event) => event.id)).toEqual([trip, zeroAllDay]);
    expect(lastDay.conflicts.some((event) => event.id === single)).toBe(false);
  });

  test("excludes events the account owner declined and transparent events", async () => {
    const accepted = await addEvent({
      summary: "Accepté",
      start: "2030-07-10T09:00:00Z",
      end: "2030-07-10T10:00:00Z",
    });
    await addEvent({
      summary: "Refusé",
      start: "2030-07-10T09:00:00Z",
      end: "2030-07-10T10:00:00Z",
      declinedByOwner: true,
    });
    await addEvent({
      summary: "Libre",
      start: "2030-07-10T09:00:00Z",
      end: "2030-07-10T10:00:00Z",
      transparent: true,
    });

    const result = await findCalendarConflicts(
      db,
      userId,
      range("2030-07-10T08:30:00Z", "2030-07-10T10:30:00Z"),
    );
    expect(result.conflicts.map((event) => event.id)).toEqual([accepted]);
  });

  test("clamps the limit to at least one and at most the default maximum", async () => {
    const rows = Array.from({ length: 501 }, (_, index) => {
      const id = crypto.randomUUID();
      const start = new Date("2030-08-10T09:00:00Z");
      return {
        id,
        accountId,
        calendarId,
        externalId: id,
        uid: id,
        resourceHref: `https://example.test/${id}.ics`,
        summary: `Clamp ${index}`,
        status: "CONFIRMED",
        start,
        end: new Date(start.getTime() + 60_000),
        allDay: false,
        transparent: false,
        recurring: false,
      };
    });
    await db.insert(calEvents).values(rows);
    const query = range("2030-08-10T08:00:00Z", "2030-08-10T10:00:00Z");

    const zero = await findCalendarConflicts(db, userId, query, { limit: 0 });
    expect(zero.conflicts).toHaveLength(1);
    expect(zero.truncated).toBe(true);

    const negative = await findCalendarConflicts(db, userId, query, { limit: -5 });
    expect(negative.conflicts).toHaveLength(1);
    expect(negative.truncated).toBe(true);

    const huge = await findCalendarConflicts(db, userId, query, { limit: 10_000 });
    expect(huge.conflicts).toHaveLength(500);
    expect(huge.truncated).toBe(true);
  });
});
