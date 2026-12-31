import type { Database } from "@atlas/db";
import { calAccounts, calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { beforeAll, describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

import { createCalendarAccount } from "../calendar/accounts";
import type { Context } from "../context";
import { createTestDb } from "../test-db";
import { calendarRouter } from "./calendar";

let db: Database;
const key = new Uint8Array(randomBytes(32));
const userId = "u1";

beforeAll(async () => {
  db = await createTestDb(userId);
});

const contextFor = (id: string) =>
  ({
    session: { user: { id } },
    db,
    encryptionKey: key,
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

describe("calendar router", () => {
  test("lists only the calling user's accounts", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "router@ik.me",
      username: "AB12345",
      password: "password",
    });
    const own = await call(calendarRouter.accounts, undefined, {
      context: contextFor(userId),
    });
    expect(own.map((row) => row.id)).toContain(account.id);
    expect(own.every((row) => !("passwordEncrypted" in row))).toBe(true);

    const other = await call(calendarRouter.accounts, undefined, {
      context: contextFor("u2"),
    });
    expect(other.some((row) => row.id === account.id)).toBe(false);
  });

  test("rejects cross-user writes and unknown accounts with NOT_FOUND", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "owner@ik.me",
      username: "AB12345",
      password: "password",
    });
    await expect(
      call(
        calendarRouter.setEnabled,
        { id: account.id, enabled: false },
        { context: contextFor("u2") },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(
        calendarRouter.setPassword,
        { id: account.id, password: "new-password" },
        { context: contextFor("u2") },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(calendarRouter.removeAccount, { id: account.id }, { context: contextFor("u2") }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(calendarRouter.check, { id: "missing" }, { context: contextFor(userId) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(calendarRouter.sync, { id: "missing" }, { context: contextFor(userId) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("rejects whitespace-only app passwords before touching the database", async () => {
    const before = await db.select().from(calAccounts).where(eq(calAccounts.email, "blank@ik.me"));
    expect(before).toHaveLength(0);
    await expect(
      call(
        calendarRouter.addAccount,
        {
          provider: "infomaniak",
          email: "blank@ik.me",
          username: "AB12345",
          password: "   ",
        },
        { context: contextFor(userId) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "blank@ik.me",
      username: "AB12345",
      password: "password",
    });
    await expect(
      call(
        calendarRouter.setPassword,
        { id: account.id, password: "  \t " },
        { context: contextFor(userId) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("lists only the calling user's mirrored events and validates the period", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "events@ik.me",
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
      status: "CONFIRMED",
      start: new Date("2026-11-12T14:00:00Z"),
      end: new Date("2026-11-12T15:00:00Z"),
      allDay: false,
      recurring: false,
    });

    const own = await call(
      calendarRouter.events,
      { start: "2026-11-12", end: "2026-11-13" },
      { context: contextFor(userId) },
    );
    expect(own.events).toHaveLength(1);
    expect(own.events[0]).toMatchObject({
      id: eventId,
      summary: "Déjeuner avec Marie",
      start: "2026-11-12T14:00:00.000Z",
      calendar: { name: "Personnel", color: "#2E7D32FF" },
    });
    expect(own.truncated).toBe(false);

    const other = await call(
      calendarRouter.events,
      { start: "2026-11-12", end: "2026-11-13" },
      { context: contextFor("u2") },
    );
    expect(other.events.some((event) => event.id === eventId)).toBe(false);

    await expect(
      call(
        calendarRouter.events,
        { start: "2026-11-13", end: "2026-11-12" },
        { context: contextFor(userId) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("reports conflicts for the calling user and validates the period", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "conflicts@ik.me",
      username: "AB12345",
      password: "password",
    });
    const [calendar] = await db
      .insert(calCalendars)
      .values({
        accountId: account.id,
        href: "https://sync.infomaniak.com/calendars/AB12345/conflicts/",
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
      resourceHref: "https://example.test/conflict.ics",
      summary: "Revue",
      status: "CONFIRMED",
      start: new Date("2031-01-10T09:00:00Z"),
      end: new Date("2031-01-10T10:00:00Z"),
      allDay: false,
      recurring: false,
    });

    const own = await call(
      calendarRouter.conflicts,
      { start: "2031-01-10T09:30:00Z", end: "2031-01-10T10:30:00Z" },
      { context: contextFor(userId) },
    );
    expect(own.truncated).toBe(false);
    expect(own.conflicts).toMatchObject([
      { id: eventId, summary: "Revue", calendar: { name: "Personnel" } },
    ]);

    const clear = await call(
      calendarRouter.conflicts,
      { start: "2031-01-10T10:00:00Z", end: "2031-01-10T11:00:00Z" },
      { context: contextFor(userId) },
    );
    expect(clear.conflicts).toEqual([]);

    const other = await call(
      calendarRouter.conflicts,
      { start: "2031-01-10T09:30:00Z", end: "2031-01-10T10:30:00Z" },
      { context: contextFor("u2") },
    );
    expect(other.conflicts.some((event) => event.id === eventId)).toBe(false);

    await expect(
      call(
        calendarRouter.conflicts,
        { start: "2031-01-11", end: "2031-01-10" },
        { context: contextFor(userId) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("enables and removes an owned account", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "toggle@ik.me",
      username: "AB12345",
      password: "password",
    });
    const disabled = await call(
      calendarRouter.setEnabled,
      { id: account.id, enabled: false },
      { context: contextFor(userId) },
    );
    expect(disabled.enabled).toBe(false);
    await call(calendarRouter.removeAccount, { id: account.id }, { context: contextFor(userId) });
    const rows = await db.select().from(calAccounts).where(eq(calAccounts.id, account.id));
    expect(rows).toHaveLength(0);
  });

  test("interprets conflict periods in the requested time zone", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "zones@ik.me",
      username: "AB12345",
      password: "password",
    });
    const [calendar] = await db
      .insert(calCalendars)
      .values({
        accountId: account.id,
        href: "https://sync.infomaniak.com/calendars/AB12345/zones/",
        name: "Zones",
        color: "#2E7D32FF",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const earlyZurich = crypto.randomUUID();
    const earlyNewYork = crypto.randomUUID();
    const midday = crypto.randomUUID();
    await db.insert(calEvents).values([
      {
        id: earlyZurich,
        accountId: account.id,
        calendarId: calendar!.id,
        externalId: earlyZurich,
        uid: earlyZurich,
        resourceHref: "https://example.test/early-zurich.ics",
        summary: "Tôt Zurich",
        status: "CONFIRMED",
        start: new Date("2032-02-10T23:30:00Z"),
        end: new Date("2032-02-10T23:45:00Z"),
        allDay: false,
        recurring: false,
      },
      {
        id: earlyNewYork,
        accountId: account.id,
        calendarId: calendar!.id,
        externalId: earlyNewYork,
        uid: earlyNewYork,
        resourceHref: "https://example.test/early-ny.ics",
        summary: "Tôt New York",
        status: "CONFIRMED",
        start: new Date("2032-02-11T04:30:00Z"),
        end: new Date("2032-02-11T04:45:00Z"),
        allDay: false,
        recurring: false,
      },
      {
        id: midday,
        accountId: account.id,
        calendarId: calendar!.id,
        externalId: midday,
        uid: midday,
        resourceHref: "https://example.test/midday.ics",
        summary: "Midi",
        status: "CONFIRMED",
        start: new Date("2032-02-11T06:00:00Z"),
        end: new Date("2032-02-11T06:30:00Z"),
        allDay: false,
        recurring: false,
      },
    ]);

    const utc = await call(
      calendarRouter.conflicts,
      { start: "2032-02-11", end: "2032-02-12", timeZone: "UTC" },
      { context: contextFor(userId) },
    );
    expect(utc.conflicts.map((event) => event.id)).toEqual([earlyNewYork, midday]);

    const zurich = await call(
      calendarRouter.conflicts,
      { start: "2032-02-11", end: "2032-02-12", timeZone: "Europe/Zurich" },
      { context: contextFor(userId) },
    );
    expect(zurich.conflicts.map((event) => event.id)).toEqual([earlyZurich, earlyNewYork, midday]);

    const newYork = await call(
      calendarRouter.conflicts,
      { start: "2032-02-11", end: "2032-02-12", timeZone: "America/New_York" },
      { context: contextFor(userId) },
    );
    expect(newYork.conflicts.map((event) => event.id)).toEqual([midday]);
  });
});
