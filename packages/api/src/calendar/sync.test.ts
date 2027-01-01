import type { Database } from "@atlas/db";
import {
  calAccounts,
  calCalendars,
  calEventAttendees,
  calEvents,
  calSyncState,
} from "@atlas/db/schema/calendar";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";

import { createTestDb } from "../test-db";
import { createCalendarAccount, setCalendarEnabled } from "./accounts";
import { CalDavHttpError, openCalDavConnector, type CalDavConnectionConfig } from "./connector";
import {
  caldavCredentials,
  cloneCalDavFixture,
  startFakeCalDav,
  type FakeCalDav,
} from "./fixtures";
import {
  CalendarNotFoundError,
  createCalendarEvent,
  syncCalendarAccount,
  syncDueCalendarAccounts,
} from "./sync";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const now = new Date("2026-11-10T12:00:00Z");

beforeAll(async () => {
  db = await createTestDb(userId);
});

let servers: FakeCalDav[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

async function setup() {
  const fixture = cloneCalDavFixture("infomaniak");
  const server = startFakeCalDav(fixture, caldavCredentials);
  servers.push(server);
  const email = `${crypto.randomUUID()}@example.com`;
  const account = await createCalendarAccount(db, key, {
    userId,
    provider: "infomaniak",
    email,
    username: caldavCredentials.username,
    password: caldavCredentials.password,
  });
  const open = (config: CalDavConnectionConfig) =>
    openCalDavConnector({ ...config, serverUrl: server.url, allowInsecureHttp: true });
  const sync = (at = now) => syncCalendarAccount(db, key, account.id, userId, open, { now: at });
  return { fixture, server, account, open, sync };
}

const calendarsOf = (accountId: string) =>
  db.select().from(calCalendars).where(eq(calCalendars.accountId, accountId));
const eventsOf = (accountId: string) =>
  db.select().from(calEvents).where(eq(calEvents.accountId, accountId));
const stateOf = (accountId: string) =>
  db.select().from(calSyncState).where(eq(calSyncState.accountId, accountId));
async function attendeesOf(accountId: string) {
  const ids = (await eventsOf(accountId)).map((event) => event.id);
  return ids.length === 0
    ? []
    : db.select().from(calEventAttendees).where(inArray(calEventAttendees.eventId, ids));
}

const sortedById = <T extends { id: string }>(rows: T[]) =>
  rows.toSorted((a, b) => a.id.localeCompare(b.id));

const primaryEvent = (fixture: ReturnType<typeof cloneCalDavFixture>, path: string) => {
  const calendar = fixture.calendars.find((entry) => entry.href.endsWith("/primary/"))!;
  const event = calendar.events.find((entry) => entry.path === path)!;
  return { calendar, event };
};

describe("calendar mirror sync against hand-written Infomaniak fixtures", () => {
  test("first sync mirrors calendars, expanded occurrences and attendees", async () => {
    const { fixture, account, sync } = await setup();
    const stats = await sync();
    expect(stats).toEqual({ calendars: 2, inserted: 6, updated: 0, deleted: 0 });

    const calendars = await calendarsOf(account.id);
    expect(calendars.map((calendar) => calendar.name).sort()).toEqual(["Personnel", "Équipe"]);
    const primary = calendars.find((calendar) => calendar.href.endsWith("/primary/"))!;
    expect(primary).toMatchObject({
      description: "Calendrier principal",
      color: "#2E7D32FF",
      supportedComponents: ["VEVENT"],
    });

    const events = await eventsOf(account.id);
    const lunch = events.find((event) => event.uid === "dejeuner-marie@example.ch")!;
    expect(lunch).toMatchObject({
      calendarId: primary.id,
      externalId: "dejeuner-marie@example.ch",
      recurrenceId: null,
      summary: "Déjeuner avec Marie",
      description: "Discuter du projet Atlas",
      location: "Genève",
      status: "CONFIRMED",
      allDay: false,
      transparent: false,
      recurring: false,
      organizer: { email: "marie@example.ch", name: "Marie Dupont" },
    });
    expect(lunch.start).toEqual(new Date("2026-11-12T14:00:00Z"));
    expect(lunch.end).toEqual(new Date("2026-11-12T15:00:00Z"));
    expect(lunch.resourceHref).toContain("/calendars/AB12345/primary/dejeuner-marie.ics");

    const weekly = events
      .filter((event) => event.uid === "weekly-sync@example.ch")
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    expect(weekly.map((event) => event.recurrenceId)).toEqual([
      "2026-11-02T09:00:00.000Z",
      "2026-11-09T09:00:00.000Z",
      "2026-11-23T09:00:00.000Z",
    ]);
    expect(weekly.map((event) => event.externalId)).toEqual([
      "weekly-sync@example.ch#2026-11-02T09:00:00.000Z",
      "weekly-sync@example.ch#2026-11-09T09:00:00.000Z",
      "weekly-sync@example.ch#2026-11-23T09:00:00.000Z",
    ]);
    expect(weekly.every((event) => event.recurring)).toBe(true);
    expect(weekly[1]).toMatchObject({
      summary: "Weekly sync (moved)",
      location: "Room B",
      start: new Date("2026-11-09T10:30:00Z"),
      end: new Date("2026-11-09T11:30:00Z"),
    });

    const offsite = events.find((event) => event.uid === "offsite@example.ch")!;
    expect(offsite).toMatchObject({ allDay: true, recurring: false });
    expect(offsite.start).toEqual(new Date("2026-11-11T00:00:00Z"));
    expect(offsite.end).toEqual(new Date("2026-11-13T00:00:00Z"));
    expect(events.some((event) => event.uid === "old-event@example.ch")).toBe(false);
    const standup = events.find((event) => event.uid === "team-standup@example.ch")!;
    expect(standup.transparent).toBe(true);

    const attendees = await attendeesOf(account.id);
    const lunchAttendees = attendees.filter((attendee) => attendee.eventId === lunch.id);
    expect(
      lunchAttendees.map(({ email, name, role, status }) => ({ email, name, role, status })),
    ).toEqual([
      {
        email: "ada@example.ch",
        name: "Ada Lovelace",
        role: "REQ-PARTICIPANT",
        status: "ACCEPTED",
      },
      {
        email: "marie@example.ch",
        name: "Marie Dupont",
        role: "REQ-PARTICIPANT",
        status: "TENTATIVE",
      },
    ]);
    for (const occurrence of weekly) {
      expect(attendees.filter((attendee) => attendee.eventId === occurrence.id)).toHaveLength(1);
    }
    expect(attendees.filter((attendee) => attendee.eventId === offsite.id)).toHaveLength(0);
    expect(await stateOf(account.id)).toHaveLength(2);
    expect(fixture.calendars).toHaveLength(2);
  });

  test("a second sync over unchanged data writes nothing", async () => {
    const { account, sync } = await setup();
    await sync();
    const before = {
      calendars: await calendarsOf(account.id),
      events: await eventsOf(account.id),
      attendees: await attendeesOf(account.id),
      state: await stateOf(account.id),
    };

    expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 0 });
    expect(sortedById(await calendarsOf(account.id))).toEqual(sortedById(before.calendars));
    expect(sortedById(await eventsOf(account.id))).toEqual(sortedById(before.events));
    expect(sortedById(await attendeesOf(account.id))).toEqual(sortedById(before.attendees));
    expect(sortedById(await stateOf(account.id))).toEqual(sortedById(before.state));
  });

  test("updates changed occurrences, inserts new ones and removes gone ones", async () => {
    const { fixture, account, sync } = await setup();
    await sync();

    const { event: lunch } = primaryEvent(fixture, "dejeuner-marie.ics");
    lunch.ics = lunch.ics
      .replace("Déjeuner avec Marie", "Déjeuner déplacé")
      .replace("PARTSTAT=ACCEPTED", "PARTSTAT=DECLINED");
    const { calendar: primary } = primaryEvent(fixture, "dejeuner-marie.ics");
    primary.events.push({
      path: "nouveau.ics",
      etag: "etag-new-2",
      ics: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Infomaniak//Calendar//EN",
        "BEGIN:VEVENT",
        "UID:nouveau@example.ch",
        "DTSTAMP:20261110T090000Z",
        "DTSTART:20261118T110000Z",
        "DTEND:20261118T120000Z",
        "SUMMARY:Nouveau rendez-vous",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    });
    const team = fixture.calendars.find((calendar) => calendar.href.endsWith("/team/"))!;
    team.events.splice(0, 1);

    // Only the changed occurrence, the new event and the removed one count as writes.
    expect(await sync()).toEqual({ calendars: 2, inserted: 1, updated: 1, deleted: 1 });

    const events = await eventsOf(account.id);
    expect(events).toHaveLength(6);
    const updated = events.find((event) => event.uid === "dejeuner-marie@example.ch")!;
    expect(updated.summary).toBe("Déjeuner déplacé");
    const attendees = await attendeesOf(account.id);
    const ada = attendees.find(
      (attendee) => attendee.eventId === updated.id && attendee.email === "ada@example.ch",
    )!;
    expect(ada.status).toBe("DECLINED");
    expect(events.some((event) => event.uid === "team-standup@example.ch")).toBe(false);
    expect(events.some((event) => event.uid === "nouveau@example.ch")).toBe(true);

    expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 0 });
  });

  test("creates an event remotely and reconciles it once in the mirror", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;

    const created = await createCalendarEvent(
      db,
      key,
      account.id,
      userId,
      primary.id,
      {
        uid: "cree-par-atlas@example.ch",
        summary: "Réunion créée",
        start: "2026-11-19T09:00:00Z",
        end: "2026-11-19T09:45:00Z",
        attendees: [{ email: "marie@example.ch", name: "Marie" }],
      },
      open,
    );
    expect(created.uid).toBe("cree-par-atlas@example.ch");
    expect(created.event.summary).toBe("Réunion créée");
    expect(server.created).toHaveLength(1);
    expect(server.created[0]!.ics).toContain("UID:cree-par-atlas@example.ch");

    const events = await eventsOf(account.id);
    expect(events).toHaveLength(7);
    const mirrored = events.find((event) => event.uid === "cree-par-atlas@example.ch")!;
    expect(mirrored).toMatchObject({
      calendarId: primary.id,
      externalId: "cree-par-atlas@example.ch",
      summary: "Réunion créée",
      start: new Date("2026-11-19T09:00:00Z"),
      end: new Date("2026-11-19T09:45:00Z"),
    });
    const attendees = await attendeesOf(account.id);
    expect(attendees.filter((attendee) => attendee.eventId === mirrored.id)).toHaveLength(1);

    // The fake server now returns the PUT resource; a sync sees an unchanged mirror.
    expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 0 });

    await expect(
      createCalendarEvent(
        db,
        key,
        account.id,
        userId,
        "missing",
        {
          summary: "x",
          start: "2026-11-19T09:00:00Z",
          end: "2026-11-19T10:00:00Z",
        },
        open,
      ),
    ).rejects.toThrow(CalendarNotFoundError);
  });
});

describe("scheduled calendar sync", () => {
  test("skips disabled, auth_failed and not-yet-due accounts, and survives a failure", async () => {
    const db = await createTestDb(userId);
    const at = new Date("2026-11-10T12:00:00Z");
    const fixture = cloneCalDavFixture("infomaniak");
    const server = startFakeCalDav(fixture, caldavCredentials);
    servers.push(server);

    const add = (username: string) =>
      createCalendarAccount(db, key, {
        userId,
        provider: "infomaniak",
        email: `${username}@example.com`,
        username,
        password: caldavCredentials.password,
      });
    const accounts = await Promise.all(["fresh", "due", "later", "off", "auth", "broken"].map(add));
    const [fresh, retryDue, retryLater, disabled, authFailed, broken] = accounts as [
      (typeof accounts)[0],
      (typeof accounts)[0],
      (typeof accounts)[0],
      (typeof accounts)[0],
      (typeof accounts)[0],
      (typeof accounts)[0],
    ];
    const set = (id: string, values: Partial<typeof calAccounts.$inferInsert>) =>
      db.update(calAccounts).set(values).where(eq(calAccounts.id, id));
    await set(retryDue.id, { status: "error", nextRetryAt: new Date("2026-11-10T11:59:00Z") });
    await set(retryLater.id, { status: "error", nextRetryAt: new Date("2026-11-10T12:01:00Z") });
    await setCalendarEnabled(db, disabled.id, userId, false);
    await set(authFailed.id, { status: "auth_failed" });

    const opened: string[] = [];
    const open = async (config: CalDavConnectionConfig) => {
      opened.push(config.auth.username);
      if (config.auth.username === "broken") throw new Error("connect ETIMEDOUT");
      return openCalDavConnector({
        ...config,
        serverUrl: server.url,
        auth: caldavCredentials,
        allowInsecureHttp: true,
      });
    };

    const results = await syncDueCalendarAccounts(db, key, at, open);
    expect(opened.toSorted()).toEqual(["broken", "due", "fresh"]);
    expect(results).toHaveLength(3);
    expect(results.find((result) => result.accountId === broken.id)).toEqual({
      accountId: broken.id,
      error: "connect ETIMEDOUT",
    });
    expect(results.find((result) => result.accountId === fresh.id)).toEqual({
      accountId: fresh.id,
      stats: { calendars: 2, inserted: 6, updated: 0, deleted: 0 },
    });
    expect(results.find((result) => result.accountId === retryDue.id)).toEqual({
      accountId: retryDue.id,
      stats: { calendars: 2, inserted: 6, updated: 0, deleted: 0 },
    });
  });
});

describe("calendar sync concurrency and safeguards", () => {
  test("concurrent syncs of the same account serialize and stay idempotent", async () => {
    const { account, sync } = await setup();
    const results = await Promise.all([sync(), sync()]);
    const inserted = results.reduce((total, stats) => total + stats.inserted, 0);
    expect(inserted).toBe(6);
    expect(results.every((stats) => stats.calendars === 2)).toBe(true);
    expect(await eventsOf(account.id)).toHaveLength(6);
  });

  test("duplicate UIDs across two resources are mirrored once without aborting", async () => {
    const { fixture, account, sync } = await setup();
    const primary = fixture.calendars.find((calendar) => calendar.href.endsWith("/primary/"))!;
    const make = (path: string, summary: string) => ({
      path,
      etag: path,
      ics: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Test//EN",
        "BEGIN:VEVENT",
        "UID:duplicate@example.ch",
        "DTSTAMP:20261101T080000Z",
        "DTSTART:20261112T150000Z",
        "DTEND:20261112T160000Z",
        `SUMMARY:${summary}`,
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    });
    primary.events = [make("dup-a.ics", "First"), make("dup-b.ics", "Second")];
    const stats = await sync();
    expect(stats).toEqual({ calendars: 2, inserted: 2, updated: 0, deleted: 0 });
    const duplicates = (await eventsOf(account.id)).filter(
      (event) => event.uid === "duplicate@example.ch",
    );
    expect(duplicates).toHaveLength(1);
  });

  test("a failed resource parse keeps mirrored rows from being deleted", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fixture, account, sync } = await setup();
      await sync();
      const { calendar: primary, event: lunch } = primaryEvent(fixture, "dejeuner-marie.ics");
      const originalIcs = lunch.ics;
      lunch.ics = "not a calendar\r\n";
      const offsiteIndex = primary.events.findIndex((event) => event.path === "offsite.ics");
      primary.events.splice(offsiteIndex, 1);

      expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 0 });
      expect(await eventsOf(account.id)).toHaveLength(6);
      expect((await eventsOf(account.id)).some((event) => event.uid === "offsite@example.ch")).toBe(
        true,
      );

      lunch.ics = originalIcs;
      expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 1 });
      expect((await eventsOf(account.id)).some((event) => event.uid === "offsite@example.ch")).toBe(
        false,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("events created outside the sync window are not deleted by the next sync", async () => {
    const { account, open, sync } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    for (const [uid, start, end] of [
      ["future@example.ch", "2028-01-10T09:00:00Z", "2028-01-10T10:00:00Z"],
      ["past@example.ch", "2025-01-10T09:00:00Z", "2025-01-10T10:00:00Z"],
    ] as const) {
      await createCalendarEvent(
        db,
        key,
        account.id,
        userId,
        primary.id,
        { uid, summary: uid, start, end },
        open,
      );
    }
    expect(await sync()).toEqual({ calendars: 2, inserted: 0, updated: 0, deleted: 0 });
    const uids = (await eventsOf(account.id)).map((event) => event.uid);
    expect(uids).toContain("future@example.ch");
    expect(uids).toContain("past@example.ch");
  });

  test("another user cannot create an event on someone else's calendar", async () => {
    const { account, open, sync } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    await expect(
      createCalendarEvent(
        db,
        key,
        account.id,
        "u2",
        primary.id,
        {
          summary: "Intrude",
          start: "2026-11-19T09:00:00Z",
          end: "2026-11-19T10:00:00Z",
        },
        open,
      ),
    ).rejects.toThrow(CalendarNotFoundError);
  });

  test("an empty calendar listing does not wipe the mirrored calendars or events", async () => {
    const { fixture, account, sync } = await setup();
    await sync();
    fixture.calendars.splice(0);
    await expect(sync()).rejects.toThrow(/no calendars/);
    expect(await calendarsOf(account.id)).toHaveLength(2);
    expect(await eventsOf(account.id)).toHaveLength(6);
  });

  test("VEVENT component names match case-insensitively", async () => {
    const { fixture, sync } = await setup();
    const primary = fixture.calendars.find((calendar) => calendar.href.endsWith("/primary/"))!;
    primary.supportedComponents = ["vevent"];
    expect(await sync()).toEqual({ calendars: 2, inserted: 6, updated: 0, deleted: 0 });
  });

  test("a 412 on create fetches the existing event by UID and reconciles it", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    const input = {
      uid: "reconcile-412@example.ch",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
    };
    const first = await createCalendarEvent(
      db,
      key,
      account.id,
      userId,
      primary.id,
      { ...input, summary: "First" },
      open,
    );
    const second = await createCalendarEvent(
      db,
      key,
      account.id,
      userId,
      primary.id,
      { ...input, summary: "Second" },
      open,
    );
    expect(second.uid).toBe(first.uid);
    expect(second.event.summary).toBe("First");
    expect(server.created).toHaveLength(1);
    expect(
      server.requests.some(
        (request) =>
          request.method === "REPORT" && request.body?.includes("reconcile-412@example.ch"),
      ),
    ).toBe(true);
    const rows = (await eventsOf(account.id)).filter(
      (event) => event.uid === "reconcile-412@example.ch",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe("First");
  });

  test("an uncertain post-PUT timeout or 5xx reconciles the existing event", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    const flakyOpen = async (config: CalDavConnectionConfig) => {
      const connector = await open(config);
      return {
        listCalendars: () => connector.listCalendars(),
        fetchEvents: (href: string, range: { start: Date; end: Date }) =>
          connector.fetchEvents(href, range),
        fetchEventByUid: (href: string, uid: string) => connector.fetchEventByUid(href, uid),
        createEvent: async (href: string, event: Parameters<typeof connector.createEvent>[1]) => {
          await connector.createEvent(href, event);
          throw new CalDavHttpError(504, "Gateway Timeout");
        },
        close: () => connector.close(),
      };
    };
    const created = await createCalendarEvent(
      db,
      key,
      account.id,
      userId,
      primary.id,
      {
        uid: "uncertain-post-put@example.ch",
        summary: "Uncertain",
        start: "2026-11-19T09:00:00Z",
        end: "2026-11-19T09:45:00Z",
      },
      flakyOpen,
    );
    expect(created.event.summary).toBe("Uncertain");
    expect(server.created).toHaveLength(1);
    expect(
      (await eventsOf(account.id)).filter((event) => event.uid === "uncertain-post-put@example.ch"),
    ).toHaveLength(1);
  });

  test("a failed PUT that never stored an event still reports failure", async () => {
    const { account, open, sync } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    const failingOpen = async (config: CalDavConnectionConfig) => {
      const connector = await open(config);
      return {
        listCalendars: () => connector.listCalendars(),
        fetchEvents: (href: string, range: { start: Date; end: Date }) =>
          connector.fetchEvents(href, range),
        fetchEventByUid: (href: string, uid: string) => connector.fetchEventByUid(href, uid),
        createEvent: async () => {
          throw new CalDavHttpError(503, "Service Unavailable");
        },
        close: () => connector.close(),
      };
    };
    await expect(
      createCalendarEvent(
        db,
        key,
        account.id,
        userId,
        primary.id,
        {
          uid: "never-stored@example.ch",
          summary: "Never stored",
          start: "2026-11-19T09:00:00Z",
          end: "2026-11-19T09:45:00Z",
        },
        failingOpen,
      ),
    ).rejects.toThrow(/503/);
    expect(
      (await eventsOf(account.id)).some((event) => event.uid === "never-stored@example.ch"),
    ).toBe(false);
  });

  test("a mirror write failure after PUT reconciles and retries the write", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    let failures = 1;
    type TransactionCallback = Parameters<typeof db.transaction>[0];
    const flakyDb = new Proxy(db, {
      get(target, property) {
        if (property === "transaction") {
          return async (callback: TransactionCallback) => {
            if (failures > 0) {
              failures--;
              throw new Error("mirror write failed");
            }
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Database;
    const created = await createCalendarEvent(
      flakyDb,
      key,
      account.id,
      userId,
      primary.id,
      {
        uid: "mirror-retry@example.ch",
        summary: "Mirror retry",
        start: "2026-11-19T09:00:00Z",
        end: "2026-11-19T09:45:00Z",
      },
      open,
    );
    expect(created.uid).toBe("mirror-retry@example.ch");
    expect(server.created).toHaveLength(1);
    expect(
      (await eventsOf(account.id)).filter((event) => event.uid === "mirror-retry@example.ch"),
    ).toHaveLength(1);
  });

  test("concurrent creates with the same UID serialize into one mirrored event", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const primary = (await calendarsOf(account.id)).find((calendar) =>
      calendar.href.endsWith("/primary/"),
    )!;
    const input = {
      uid: "concurrent-create@example.ch",
      summary: "Concurrent",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
    };
    const results = await Promise.all([
      createCalendarEvent(db, key, account.id, userId, primary.id, input, open),
      createCalendarEvent(db, key, account.id, userId, primary.id, input, open),
    ]);
    expect(results.map((created) => created.uid)).toEqual([
      "concurrent-create@example.ch",
      "concurrent-create@example.ch",
    ]);
    expect(server.created).toHaveLength(1);
    expect(
      (await eventsOf(account.id)).filter((event) => event.uid === "concurrent-create@example.ch"),
    ).toHaveLength(1);
  });

  test("refuses to create an event on a VTODO-only calendar", async () => {
    const { account, open, sync, server } = await setup();
    await sync();
    const [vtodo] = await db
      .insert(calCalendars)
      .values({
        accountId: account.id,
        href: "https://sync.infomaniak.com/calendars/AB12345/tasks/",
        name: "Tasks",
        supportedComponents: ["VTODO"],
      })
      .returning();
    await expect(
      createCalendarEvent(
        db,
        key,
        account.id,
        userId,
        vtodo!.id,
        {
          uid: "task@example.ch",
          summary: "Task",
          start: "2026-11-19T09:00:00Z",
          end: "2026-11-19T09:45:00Z",
        },
        open,
      ),
    ).rejects.toThrow(/does not support events/);
    expect(server.requests.some((request) => request.method === "PUT")).toBe(false);
  });
});
