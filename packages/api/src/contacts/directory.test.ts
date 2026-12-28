import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import {
  CONTACT_THREAD_LIMIT,
  ContactNotFoundError,
  getContact,
  listContacts,
} from "./directory";

let db: Database;
const userId = "ada";

async function addCardAccount(owner = userId): Promise<string> {
  const [account] = await db
    .insert(cardAccounts)
    .values({
      userId: owner,
      provider: "infomaniak",
      username: "AB12345",
      passwordEncrypted: "x",
      serverUrl: "https://sync.infomaniak.com/",
    })
    .returning({ id: cardAccounts.id });
  return account!.id;
}

async function addMailAccount(owner = userId, email = "me@example.ch"): Promise<string> {
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId: owner,
      provider: "gmail",
      email,
      username: email,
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
    folder?: string;
    labels?: string[];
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
      folder: message.folder ?? "INBOX",
      uid: message.uid,
      uidValidity: "1",
      subject,
      from: message.from,
      to: message.to ?? [],
      cc: message.cc ?? [],
      date: message.date,
      flags: message.flags ?? [],
      labels: message.labels ?? [],
      attachments: [],
      snippet: message.snippet ?? null,
    })),
  );
  return thread!.id;
}

beforeAll(async () => {
  db = await createTestDb(userId);
  await db.insert(user).values({ id: "bob", name: "Bob", email: "bob@test.dev" });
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
      phones: [
        { value: "+41 79 555 01 01", type: "cell" },
        { value: "+41 79 555 01 01", type: "work" },
      ],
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
      from: [{ name: "Ada Lovelace", address: "mailto:ada@example.ch" }],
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
  await addThread(mailAccountId, "t-trash-folder", "Trash thread", [
    {
      externalId: "m-trash",
      uid: 7,
      from: [{ name: "Ada Lovelace", address: "ada@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-12-20T10:00:00Z"),
      folder: "Trash",
    },
  ]);
  await addThread(mailAccountId, "t-trash-label", "Trash label", [
    {
      externalId: "m-trash-label",
      uid: 8,
      from: [{ name: "Ada Lovelace", address: "ada@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-12-22T10:00:00Z"),
      folder: "[Gmail]/All Mail",
      labels: ["\\Trash"],
    },
  ]);
  await addThread(mailAccountId, "t-spam-label", "Spam label", [
    {
      externalId: "m-spam-label",
      uid: 9,
      from: [{ name: "Junk Sender", address: "junk@example.ch" }],
      to: [{ name: "Me", address: "me@example.ch" }],
      date: new Date("2026-12-21T10:00:00Z"),
      folder: "[Gmail]/All Mail",
      labels: ["\\Spam"],
    },
  ]);
  await addThread(mailAccountId, "t-draft", "Draft thread", [
    {
      externalId: "m-draft",
      uid: 10,
      from: [{ name: "Me", address: "me@example.ch" }],
      to: [{ name: "Ada Lovelace", address: "ada@example.ch" }],
      date: new Date("2026-12-23T10:00:00Z"),
      folder: "Drafts",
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
      status: "TENTATIVE",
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
  await db.insert(calEvents).values({
    accountId: calAccount!.id,
    calendarId: calendar!.id,
    externalId: "evt-cancelled",
    uid: "evt-cancelled",
    resourceHref: "/calendars/AB12345/main/evt-cancelled.ics",
    summary: "Cancelled",
    status: "CANCELLED",
    organizer: { email: "ada@example.ch", name: "Ada Lovelace" },
    start: new Date("2026-12-10T10:00:00Z"),
    end: new Date("2026-12-10T11:00:00Z"),
  });

  const bobCardAccountId = await addCardAccount("bob");
  await db.insert(contacts).values({
    provider: "infomaniak",
    accountId: bobCardAccountId,
    addressBook: "/books/bob/",
    externalId: "/books/bob/ada.vcf",
    uid: "bob-ada",
    displayName: "Bob Secret",
    emails: [{ value: "ada@example.ch", type: "work" }],
    phones: [],
    vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
  });
  const bobMailAccountId = await addMailAccount("bob", "bob@example.ch");
  await addThread(bobMailAccountId, "t-bob", "Bob private", [
    {
      externalId: "m-bob",
      uid: 1,
      from: [{ name: "Ada Lovelace", address: "ada@example.ch" }],
      to: [{ name: "Bob", address: "bob@example.ch" }],
      date: new Date("2026-12-15T10:00:00Z"),
    },
  ]);
  const [bobCalAccount] = await db
    .insert(calAccounts)
    .values({
      userId: "bob",
      provider: "infomaniak",
      email: "bob@example.ch",
      username: "CD67890",
      passwordEncrypted: "x",
      serverUrl: "https://sync.infomaniak.com/",
    })
    .returning({ id: calAccounts.id });
  const [bobCalendar] = await db
    .insert(calCalendars)
    .values({
      accountId: bobCalAccount!.id,
      href: "/calendars/CD67890/main/",
      name: "Bob",
      supportedComponents: ["VEVENT"],
    })
    .returning({ id: calCalendars.id });
  await db.insert(calEvents).values({
    accountId: bobCalAccount!.id,
    calendarId: bobCalendar!.id,
    externalId: "evt-bob",
    uid: "evt-bob",
    resourceHref: "/calendars/CD67890/main/evt-bob.ics",
    summary: "Bob event",
    organizer: { email: "ada@example.ch", name: "Ada Lovelace" },
    start: new Date("2026-12-18T10:00:00Z"),
    end: new Date("2026-12-18T11:00:00Z"),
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
    expect(mailOnly.possibleMatchCount).toBe(1);
    expect(merged.possibleMatches).toEqual([
      { id: mailOnly.id, displayName: "Ada Lovelace", email: "ada.other@example.ch" },
    ]);
    expect(merged.possibleMatchCount).toBe(1);
    expect(page.items.some((item) => item.emails.includes("me@example.ch"))).toBe(false);
    expect(page.items.some((item) => item.displayName === "Junk Sender")).toBe(false);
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
      phones: [
        { value: "+41 79 555 01 01", type: "cell" },
        { value: "+41 79 555 01 01", type: "work" },
      ],
      fromAddressBook: true,
      fromMail: true,
      lastInteractionAt: new Date("2026-12-05T10:00:00Z"),
    });
    expect(detail.cardIds).toHaveLength(1);
    expect(detail.hasMoreThreads).toBe(false);
    expect(detail.linkedNotes).toEqual([]);
    expect(detail.threads.map((thread) => thread.subject)).toEqual(["Copy", "Engines"]);
    expect(detail.threads.find((thread) => thread.subject === "Engines")).toMatchObject({
      messageCount: 2,
      unread: true,
    });
    expect(detail.events.map((event) => event.summary)).toEqual([
      "Engine demo",
      "Planning",
      "Cancelled",
    ]);
    expect(detail.events[0]).toMatchObject({ calendarName: "Family", location: "Zurich" });
    expect(detail.events[1]).toMatchObject({ status: "TENTATIVE" });
    expect(detail.events[2]).toMatchObject({ status: "CANCELLED" });
    expect(detail.possibleMatches).toHaveLength(1);
    expect(detail.possibleMatchCount).toBe(1);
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
    expect(detail.cardIds).toEqual([]);
    expect(detail.linkedNotes).toEqual([]);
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

  test("normalized participants are stored on each mail message", async () => {
    const [row] = await db
      .select({
        participants: mailMessages.participants,
        participantNames: mailMessages.participantNames,
      })
      .from(mailMessages)
      .where(eq(mailMessages.externalId, "m1"));
    expect(row!.participants).toEqual(["ada@example.ch", "me@example.ch"]);
    expect(row!.participantNames).toEqual({
      "ada@example.ch": "Ada Lovelace",
      "me@example.ch": "Me",
    });
  });

  test("another user's cards, mail and events never leak into a contact", async () => {
    const page = await listContacts(db, userId, { query: "ada@example.ch", limit: 10 });
    const merged = page.items.find((item) => item.fromAddressBook)!;
    const detail = await getContact(db, userId, merged.id);
    expect(detail.displayName).toBe("Ada Lovelace");
    expect(detail.cardIds).toHaveLength(1);
    expect(detail.threads.map((thread) => thread.subject)).not.toContain("Bob private");
    expect(detail.events.map((event) => event.summary)).not.toContain("Bob event");

    const bobPage = await listContacts(db, "bob", { limit: 10 });
    expect(bobPage.items.map((item) => item.displayName)).toEqual(["Bob Secret"]);
    const bobDetail = await getContact(db, "bob", bobPage.items[0]!.id);
    expect(bobDetail).toMatchObject({ displayName: "Bob Secret", fromAddressBook: true, fromMail: true });
    expect(bobDetail.threads.map((thread) => thread.subject)).toEqual(["Bob private"]);
    expect(bobDetail.events.map((event) => event.summary)).toEqual(["Bob event"]);
  });

  test("a card that lists an own address stays visible without matching own mail or events", async () => {
    const local = await createTestDb("u1");
    const [cardAccount] = await local
      .insert(cardAccounts)
      .values({
        userId: "u1",
        provider: "infomaniak",
        username: "AB12345",
        passwordEncrypted: "x",
        serverUrl: "https://sync.infomaniak.com/",
      })
      .returning({ id: cardAccounts.id });
    const [mailAccount] = await local
      .insert(mailAccounts)
      .values({
        userId: "u1",
        provider: "gmail",
        email: "u1@test.dev",
        username: "u1@test.dev",
        passwordEncrypted: "x",
        imapHost: "imap.example.ch",
        imapPort: 993,
        smtpHost: "smtp.example.ch",
        smtpPort: 465,
      })
      .returning({ id: mailAccounts.id });
    const [meCard, aliceCard] = await local
      .insert(contacts)
      .values([
        {
          provider: "infomaniak",
          accountId: cardAccount!.id,
          addressBook: "/books/1/",
          externalId: "/books/1/me.vcf",
          displayName: "Me",
          emails: [{ value: "u1@test.dev", type: "home" }],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
        },
        {
          provider: "infomaniak",
          accountId: cardAccount!.id,
          addressBook: "/books/1/",
          externalId: "/books/1/alice.vcf",
          displayName: "Alice",
          emails: [
            { value: "U1@TEST.DEV", type: "work" },
            { value: "alice@example.ch", type: "home" },
          ],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
        },
      ])
      .returning({ id: contacts.id, displayName: contacts.displayName });
    const meId = meCard!.id;
    const aliceId = aliceCard!.id;

    const [aliceThread, selfThread] = await local
      .insert(mailThreads)
      .values([
        {
          accountId: mailAccount!.id,
          externalId: "t-alice",
          subject: "Hi from Alice",
          lastMessageAt: new Date("2026-11-20T10:00:00Z"),
        },
        {
          accountId: mailAccount!.id,
          externalId: "t-self",
          subject: "Self mail",
          lastMessageAt: new Date("2026-11-25T10:00:00Z"),
        },
      ])
      .returning({ id: mailThreads.id });
    await local.insert(mailMessages).values([
      {
        accountId: mailAccount!.id,
        threadId: aliceThread!.id,
        externalId: "m-alice",
        folder: "INBOX",
        uid: 1,
        uidValidity: "1",
        subject: "Hi from Alice",
        from: [{ name: "Alice", address: "alice@example.ch" }],
        to: [{ address: "u1@test.dev" }],
        cc: [],
        date: new Date("2026-11-20T10:00:00Z"),
        flags: [],
        labels: [],
        attachments: [],
      },
      {
        accountId: mailAccount!.id,
        threadId: selfThread!.id,
        externalId: "m-self",
        folder: "INBOX",
        uid: 2,
        uidValidity: "1",
        subject: "Self mail",
        from: [{ address: "u1@test.dev" }],
        to: [{ address: "u1@test.dev" }],
        cc: [],
        date: new Date("2026-11-25T10:00:00Z"),
        flags: [],
        labels: [],
        attachments: [],
      },
    ]);

    const [calAccount] = await local
      .insert(calAccounts)
      .values({
        userId: "u1",
        provider: "infomaniak",
        email: "u1@test.dev",
        username: "AB12345",
        passwordEncrypted: "x",
        serverUrl: "https://sync.infomaniak.com/",
      })
      .returning({ id: calAccounts.id });
    const [calendar] = await local
      .insert(calCalendars)
      .values({
        accountId: calAccount!.id,
        href: "/calendars/AB12345/main/",
        name: "Main",
        supportedComponents: ["VEVENT"],
      })
      .returning({ id: calCalendars.id });
    await local.insert(calEvents).values([
      {
        accountId: calAccount!.id,
        calendarId: calendar!.id,
        externalId: "evt-own",
        uid: "evt-own",
        resourceHref: "/calendars/AB12345/main/evt-own.ics",
        summary: "Own event",
        organizer: { email: "u1@test.dev" },
        start: new Date("2026-12-01T10:00:00Z"),
        end: new Date("2026-12-01T11:00:00Z"),
      },
      {
        accountId: calAccount!.id,
        calendarId: calendar!.id,
        externalId: "evt-alice",
        uid: "evt-alice",
        resourceHref: "/calendars/AB12345/main/evt-alice.ics",
        summary: "Alice event",
        organizer: { email: "alice@example.ch" },
        start: new Date("2026-12-02T10:00:00Z"),
        end: new Date("2026-12-02T11:00:00Z"),
      },
    ]);

    const page = await listContacts(local, "u1", { limit: 10 });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.displayName).sort()).toEqual(["Alice", "Me"]);
    const me = page.items.find((item) => item.displayName === "Me")!;
    const alice = page.items.find((item) => item.displayName === "Alice")!;
    expect(me).toMatchObject({
      fromAddressBook: true,
      fromMail: false,
      lastInteractionAt: null,
      emails: ["u1@test.dev"],
    });
    expect(alice).toMatchObject({
      fromAddressBook: true,
      fromMail: true,
      emails: ["alice@example.ch", "u1@test.dev"],
    });

    const meDetail = await getContact(local, "u1", `card-${meId}`);
    expect(meDetail.threads).toEqual([]);
    expect(meDetail.events).toEqual([]);
    const aliceDetail = await getContact(local, "u1", `card-${aliceId}`);
    expect(aliceDetail.threads.map((thread) => thread.subject)).toEqual(["Hi from Alice"]);
    expect(aliceDetail.events.map((event) => event.summary)).toEqual(["Alice event"]);
  });

  test("reports hasMoreThreads when a contact has more than the thread limit", async () => {
    const local = await createTestDb("u1");
    const [mailAccount] = await local
      .insert(mailAccounts)
      .values({
        userId: "u1",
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
    const threads = Array.from({ length: CONTACT_THREAD_LIMIT + 1 }, (_, index) => ({
      id: crypto.randomUUID(),
      accountId: mailAccount!.id,
      externalId: `t-${index}`,
      subject: `Thread ${index}`,
      lastMessageAt: new Date(Date.UTC(2026, 9, 1, 0, index)),
    }));
    await local.insert(mailThreads).values(threads);
    await local.insert(mailMessages).values(
      threads.map((thread, index) => ({
        accountId: mailAccount!.id,
        threadId: thread.id,
        externalId: `m-${index}`,
        folder: "INBOX",
        uid: index + 1,
        uidValidity: "1",
        subject: thread.subject,
        from: [{ address: "many@example.ch" }],
        to: [{ address: "me@example.ch" }],
        cc: [],
        date: thread.lastMessageAt,
        flags: [],
        labels: [],
        attachments: [],
      })),
    );
    const page = await listContacts(local, "u1", { query: "many@example.ch", limit: 10 });
    expect(page.items).toHaveLength(1);
    const detail = await getContact(local, "u1", page.items[0]!.id);
    expect(detail.threads).toHaveLength(CONTACT_THREAD_LIMIT);
    expect(detail.hasMoreThreads).toBe(true);
  });
});
