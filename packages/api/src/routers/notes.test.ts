import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";

import type { Context } from "../context";
import { createNote } from "../notes/service";
import { createTestDb } from "../test-db";
import { notesRouter } from "./notes";

let db: Database;
beforeAll(async () => {
  db = await createTestDb("u1");
  await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
});

const contextFor = (id: string) =>
  ({
    session: { user: { id } },
    db,
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

describe("notes router", () => {
  test("search and list only return the caller's notes", async () => {
    const mine = await createNote(db, "u1", { content: "Renew the passport in March" });
    await createNote(db, "u2", { content: "Renew the passport too" });

    const hits = await call(
      notesRouter.search,
      { query: "passport", limit: 10 },
      { context: contextFor("u1") },
    );
    expect(hits.map((note) => note.id)).toEqual([mine.id]);
    expect(hits[0]!.highlight).toContain("«passport»");

    const listed = await call(notesRouter.list, { limit: 10 }, { context: contextFor("u2") });
    expect(listed.map((note) => note.content)).toEqual(["Renew the passport too"]);
  });

  test("rejects empty filters and filters by message, event and contact", async () => {
    const [cardAccount] = await db
      .insert(cardAccounts)
      .values({
        userId: "u1",
        provider: "infomaniak",
        username: "AB12345",
        passwordEncrypted: "x",
        serverUrl: "https://sync.infomaniak.com/",
      })
      .returning();
    const [contact] = await db
      .insert(contacts)
      .values({
        provider: "infomaniak",
        accountId: cardAccount!.id,
        addressBook: "/books/filter/",
        externalId: "/books/filter/ada.vcf",
        displayName: "Filter Contact",
        emails: [],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      })
      .returning();
    const [mailAccount] = await db
      .insert(mailAccounts)
      .values({
        userId: "u1",
        provider: "gmail",
        email: "filter@x.com",
        username: "filter@x.com",
        passwordEncrypted: "x",
        imapHost: "h",
        imapPort: 1,
        smtpHost: "h",
        smtpPort: 1,
      })
      .returning();
    const [thread] = await db
      .insert(mailThreads)
      .values({
        accountId: mailAccount!.id,
        externalId: "filter-thread",
        subject: "Filter",
        lastMessageAt: new Date("2026-11-10T10:00:00Z"),
      })
      .returning();
    const [message] = await db
      .insert(mailMessages)
      .values({
        accountId: mailAccount!.id,
        threadId: thread!.id,
        externalId: "filter-message",
        folder: "INBOX",
        uid: 1,
        uidValidity: "1",
        subject: "Filter",
        from: [{ address: "ann@x.com" }],
        to: [],
        cc: [],
        date: new Date("2026-11-10T10:00:00Z"),
        flags: [],
        labels: [],
        attachments: [],
      })
      .returning();
    const [calAccount] = await db
      .insert(calAccounts)
      .values({
        userId: "u1",
        provider: "infomaniak",
        email: "filter@ik.me",
        username: "AB12345",
        passwordEncrypted: "x",
        serverUrl: "https://sync.infomaniak.com/",
      })
      .returning();
    const [calendar] = await db
      .insert(calCalendars)
      .values({
        accountId: calAccount!.id,
        href: "/calendars/filter/",
        name: "Filter",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const [event] = await db
      .insert(calEvents)
      .values({
        accountId: calAccount!.id,
        calendarId: calendar!.id,
        externalId: "filter-event",
        uid: "filter-event",
        resourceHref: "/calendars/filter/event.ics",
        summary: "Filter",
        start: new Date("2026-11-10T10:00:00Z"),
        end: new Date("2026-11-10T11:00:00Z"),
      })
      .returning();

    const byMessage = await createNote(db, "u1", {
      content: "By message",
      messageId: message!.id,
    });
    const byEvent = await createNote(db, "u1", { content: "By event", eventId: event!.id });
    const byContact = await createNote(db, "u1", {
      content: "By contact",
      contactId: contact!.id,
    });

    expect(
      (
        await call(
          notesRouter.list,
          { messageId: message!.id },
          { context: contextFor("u1") },
        )
      ).map((note) => note.id),
    ).toEqual([byMessage.id]);
    expect(
      (await call(notesRouter.list, { eventId: event!.id }, { context: contextFor("u1") })).map(
        (note) => note.id,
      ),
    ).toEqual([byEvent.id]);
    expect(
      (
        await call(
          notesRouter.list,
          { contactId: contact!.id },
          { context: contextFor("u1") },
        )
      ).map((note) => note.id),
    ).toEqual([byContact.id]);
    expect(
      await call(notesRouter.list, { messageId: "missing" }, { context: contextFor("u1") }),
    ).toEqual([]);

    for (const input of [{ eventId: "" }, { messageId: "   " }, { contactId: "" }]) {
      const error = await call(notesRouter.list, input, { context: contextFor("u1") }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});
