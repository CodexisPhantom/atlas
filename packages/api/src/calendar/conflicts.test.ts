import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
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
  status?: string | null;
  owner?: "u1" | "u2";
};

async function addEvent(input: EventInput): Promise<string> {
  const id = crypto.randomUUID();
  const ownerAccount = input.owner === "u2" ? otherAccountId : accountId;
  const ownerCalendar = input.owner === "u2" ? otherCalendarId : calendarId;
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
    recurring: false,
  });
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
      summary: "Annulé",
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
      summary: "Au début",
      start: "2030-03-10T12:00:00Z",
      end: "2030-03-10T12:00:00Z",
    });
    const inside = await addEvent({
      summary: "Au milieu",
      start: "2030-03-10T12:30:00Z",
      end: "2030-03-10T12:30:00Z",
    });
    await addEvent({
      summary: "À la fin",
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
});
