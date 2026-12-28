import type { Database } from "@atlas/db";
import { calAccounts, calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { beforeAll, describe, expect, test } from "bun:test";

import { createTestDb } from "../test-db";
import { ContactNotFoundError, getContact, listContacts } from "./directory";

let db: Database;
const userId = "ada";

async function addCardAccount(): Promise<string> {
  const [account] = await db
    .insert(cardAccounts)
    .values({
      userId,
      provider: "infomaniak",
      username: "AB12345",
      passwordEncrypted: "x",
      serverUrl: "https://sync.infomaniak.com/",
    })
    .returning({ id: cardAccounts.id });
  return account!.id;
}

async function addMailAccount(): Promise<string> {
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId,
      provider: "gmail",
      email: "me@example.ch",
      username: "me@example.ch",
      passwordEncrypted: "x",
      imapHost: "imap.example.ch",
      imapPort: 993,
      smtpHost: "smtp.example.ch",
      smtpPort: 465,
    })
    .returning({ id: mailAccounts.id });
  return account!.id;
}

async function addThread(
  accountId: string,
  externalId: string,
  subject: string,
  messages: {
    externalId: string;
    uid: number;
    from: { name?: string; address?: string }[];
    to?: { name?: string; address?: string }[];
    cc?: { name?: string; address?: string }[];
    date: Date;
    snippet?: string;
    flags?: string[];
  }[],
): Promise<string> {
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId,
      externalId,
      subject,
      lastMessageAt: messages.at(-1)!.date,
    })
    .returning({ id: mailThreads.id });
  await db.insert(mailMessages).values(
    messages.map((message) => ({
      accountId,
      threadId: thread!.id,
      externalId: message.externalId,
      folder: "INBOX",
      uid: message.uid,
      uidValidity: "1",
      subject,
      from: message.from,
      to: message.to ?? [],
      cc: message.cc ?? [],
      date: message.date,
      flags: message.flags ?? [],
      labels: [],
      attachments: [],
      snippet: message.snippet ?? null,
    })),
  );
  return thread!.id;
}

beforeAll(async () => {
  db = await createTestDb(userId);
  const cardAccountId = await addCardAccount();
  const mailAccountId = await addMailAccount();

  await db.insert(contacts).values([
    {
      provider: "infomaniak",
      accountId: cardAccountId,
      addressBook: "/books/1/",
      externalId: "/books/1/ada.vcf",
      uid: "ada",
      displayName: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      organization: "Analytical Engines",
      emails: [
        { value: "ada@example.ch", type: "work" },
        { value: "ada.king@example.ch", type: "home" },
      ],
      phones: [{ value: "+41 79 555 01 01", type: "cell" }],
      notes: "First programmer",
      vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
    },
    {
      provider: "infomaniak",
      accountId: cardAccountId,
      addressBook: "/books/1/",
      externalId: "/books/1/marie.vcf",
      uid: "marie",
      displayName: "Marie Curie",
      firstName: "Marie",
      lastName: "Curie",
      organization: "Radium Lab",
      emails: [{ value: "marie@example.ch", type: "work" }],
      phones: [],
      notes: null,
      vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
    },
  ]);

  const workThread = await addThread(mailAccountId, "t-work", "Engines", [
    {
      externalId: "m1",
      uid: 1,
      from: [{ name: "Ada Lovelace", address: "ada@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-10-01T09:00:00Z"),
      snippet: "The engine notes are ready.",
    },
    {
      externalId: "m2",
      uid: 2,
      from: [{ name: "Ada King", address: "ada.king@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-10-05T15:00:00Z"),
      flags: ["\\Seen"],
      snippet: "A follow-up from the other address.",
    },
  ]);
  expect(workThread).toBeTruthy();
  await addThread(mailAccountId, "t-marie", "Radium", [
    {
      externalId: "m3",
      uid: 3,
      from: [{ name: "Marie Curie", address: "marie@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-09-12T08:00:00Z"),
    },
  ]);
  await addThread(mailAccountId, "t-cc", "Copy", [
    {
      externalId: "m6",
      uid: 6,
      from: [{ name: "Me", address: "me@example.ch" }],
      to: [{ name: "Marie Curie", address: "marie@example.ch" }],
      cc: [{ name: "Ada King", address: "ada.king@example.ch" }],
      date: new Date("2026-10-10T12:00:00Z"),
      snippet: "Keeping Ada in the loop.",
    },
  ]);
  await addThread(mailAccountId, "t-other", "Hello", [
    {
      externalId: "m4",
      uid: 4,
      from: [{ name: "Ada Lovelace", address: "ada.other@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-11-02T10:00:00Z"),
      snippet: "Writing from another address.",
    },
    {
      externalId: "m5",
      uid: 5,
      from: [{ name: "Me", address: "me@example.ch" }],
      to: [{ name: "Ada Lovelace", address: "ada.other@example.ch" }],
      date: new Date("2026-11-03T10:00:00Z"),
      snippet: "Reply to Ada.",
    },
  ]);

  const [calAccount] = await db
    .insert(calAccounts)
    .values({
      userId,
      provider: "infomaniak",
      email: "me@example.ch",
      username: "AB12345",
      passwordEncrypted: "x",
      serverUrl: "https://sync.infomaniak.com/",
    })
    .returning({ id: calAccounts.id });
  const [calendar] = await db
    .insert(calCalendars)
    .values({
      accountId: calAccount!.id,
      href: "/calendars/AB12345/main/",
      name: "Family",
      supportedComponents: ["VEVENT"],
    })
    .returning({ id: calCalendars.id });
  const [organizerEvent] = await db
    .insert(calEvents)
    .values({
      accountId: calAccount!.id,
      calendarId: calendar!.id,
      externalId: "evt-1",
      uid: "evt-1",
      resourceHref: "/calendars/AB12345/main/evt-1.ics",
      summary: "Engine demo",
      location: "Zurich",
      start: new Date("2026-12-01T10:00:00Z"),
      end: new Date("2026-12-01T11:00:00Z"),
      organizer: { email: "ADA@example.ch", name: "Ada Lovelace" },
    })
    .returning({ id: calEvents.id });
  const [attendeeEvent] = await db
    .insert(calEvents)
    .values({
      accountId: calAccount!.id,
      calendarId: calendar!.id,
      externalId: "evt-2",
      uid: "evt-2",
      resourceHref: "/calendars/AB12345/main/evt-2.ics",
      summary: "Planning",
      start: new Date("2026-12-05T10:00:00Z"),
      end: new Date("2026-12-05T11:00:00Z"),
    })
    .returning({ id: calEvents.id });
  expect(organizerEvent).toBeTruthy();
  await db.insert(calEventAttendees).values({
    eventId: attendeeEvent!.id,
    email: "ada.king@example.ch",
    name: "Ada King",
    role: "REQ-PARTICIPANT",
    status: "ACCEPTED",
  });
  await db.insert(calEvents).values({
    accountId: calAccount!.id,
    calendarId: calendar!.id,
    externalId: "evt-3",
    uid: "evt-3",
    resourceHref: "/calendars/AB12345/main/evt-3.ics",
    summary: "Unrelated",
    start: new Date("2026-12-06T10:00:00Z"),
    end: new Date("2026-12-06T11:00:00Z"),
  });
});

describe("contact directory", () => {
  test("lists one entry for a person known from the address book and mail", async () => {
    const page = await listContacts(db, userId, { limit: 50 });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.displayName).toSorted()).toEqual([
      "Ada Lovelace",
      "Ada Lovelace",
      "Marie Curie",
    ]);

    const adas = page.items.filter((item) => item.displayName === "Ada Lovelace");
    const merged = adas.find((item) => item.fromAddressBook)!;
    const mailOnly = adas.find((item) => !item.fromAddressBook)!;
    expect(merged).toMatchObject({
      emails: ["ada.king@example.ch", "ada@example.ch"],
      organization: "Analytical Engines",
      fromAddressBook: true,
      fromMail: true,
      lastInteractionAt: new Date("2026-10-10T12:00:00Z"),
    });
    expect(mailOnly).toMatchObject({
      emails: ["ada.other@example.ch"],
      fromAddressBook: false,
      fromMail: true,
      lastInteractionAt: new Date("2026-11-03T10:00:00Z"),
    });
    expect(mailOnly.possibleMatches).toEqual([
      { id: merged.id, displayName: "Ada Lovelace", email: "ada.king@example.ch" },
    ]);
    expect(merged.possibleMatches).toEqual([
      { id: mailOnly.id, displayName: "Ada Lovelace", email: "ada.other@example.ch" },
    ]);
    expect(page.items.some((item) => item.emails.includes("me@example.ch"))).toBe(false);
  });

  test("searches names, organizations and addresses and paginates", async () => {
    const byOrg = await listContacts(db, userId, { query: "analytical", limit: 10 });
    expect(byOrg.items).toHaveLength(1);
    expect(byOrg.items[0]!.emails).toContain("ada@example.ch");

    const byEmail = await listContacts(db, userId, { query: "marie@example.ch", limit: 10 });
    expect(byEmail.items.map((item) => item.displayName)).toEqual(["Marie Curie"]);

    const first = await listContacts(db, userId, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe(2);
    const second = await listContacts(db, userId, { limit: 2, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();

    const none = await listContacts(db, userId, { query: "hopper", limit: 10 });
    expect(none).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  test("a contact page shows details, threads, events and last interaction", async () => {
    const page = await listContacts(db, userId, { query: "ada@example.ch", limit: 10 });
    const id = page.items[0]!.id;
    const detail = await getContact(db, userId, id);
    expect(detail).toMatchObject({
      id,
      displayName: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      organization: "Analytical Engines",
      notes: "First programmer",
      emails: ["ada.king@example.ch", "ada@example.ch"],
      phones: [{ value: "+41 79 555 01 01", type: "cell" }],
      fromAddressBook: true,
      fromMail: true,
      lastInteractionAt: new Date("2026-10-10T12:00:00Z"),
    });
    expect(detail.threads.map((thread) => thread.subject)).toEqual(["Copy", "Engines"]);
    expect(detail.threads.find((thread) => thread.subject === "Engines")).toMatchObject({
      messageCount: 2,
      unread: true,
    });
    expect(detail.events.map((event) => event.summary)).toEqual(["Engine demo", "Planning"]);
    expect(detail.events[0]).toMatchObject({ calendarName: "Family", location: "Zurich" });
    expect(detail.possibleMatches).toHaveLength(1);
  });

  test("a mail-only contact shows its own threads", async () => {
    const page = await listContacts(db, userId, { query: "ada.other", limit: 10 });
    const detail = await getContact(db, userId, page.items[0]!.id);
    expect(detail).toMatchObject({
      displayName: "Ada Lovelace",
      fromAddressBook: false,
      fromMail: true,
      organization: null,
      lastInteractionAt: new Date("2026-11-03T10:00:00Z"),
    });
    expect(detail.threads.map((thread) => thread.subject)).toEqual(["Hello"]);
    expect(detail.events).toEqual([]);
  });

  test("unknown contacts and other users are not found", async () => {
    await expect(getContact(db, userId, "mail-missing")).rejects.toBeInstanceOf(
      ContactNotFoundError,
    );
    expect((await listContacts(db, "someone-else", { limit: 10 })).items).toEqual([]);
    const page = await listContacts(db, userId, { limit: 1 });
    await expect(getContact(db, "someone-else", page.items[0]!.id)).rejects.toBeInstanceOf(
      ContactNotFoundError,
    );
  });
});
