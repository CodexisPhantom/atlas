import type { Database } from "@atlas/db";
import { cardAccounts, cardAddressBooks, cardProviders, contacts } from "@atlas/db/schema/contacts";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";

import { createTestDb } from "../test-db";
import { createCardAccount, setCardEnabled } from "./accounts";
import { openCardConnector, type CardConnectionConfig, type CardConnector } from "./connector";
import { cloneCardFixture, startFakeCardDav, type FakeCardDav, type FakeServer } from "./fixtures";
import { syncCardAccount, syncDueCardAccounts } from "./sync";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const password = "app-password-1234";
const username = "AB12345";

beforeAll(async () => {
  db = await createTestDb(userId);
});

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

async function setup(provider: (typeof cardProviders)[number] = "infomaniak") {
  const fixture = cloneCardFixture(provider);
  const server: FakeCardDav = startFakeCardDav(fixture, { user: username, pass: password });
  servers.push(server);
  const account = await createCardAccount(db, key, {
    userId,
    provider,
    username,
    password,
  });
  const open = (config: CardConnectionConfig) =>
    openCardConnector({
      ...config,
      serverUrl: `http://127.0.0.1:${server.port}/`,
    });
  const sync = () => syncCardAccount(db, key, account.id, userId, open);
  return { fixture, server, account, sync };
}

const contactsOf = (accountId: string) =>
  db.select().from(contacts).where(eq(contacts.accountId, accountId));
const booksOf = (accountId: string) =>
  db.select().from(cardAddressBooks).where(eq(cardAddressBooks.accountId, accountId));

const bookHref = "/addressbooks/AB12345/contacts/";
const adaHref = "/addressbooks/AB12345/contacts/ada-lovelace.vcf";
const graceHref = "/addressbooks/AB12345/contacts/grace-hopper.vcf";

const vcard = (lines: string[]) => `${lines.join("\r\n")}\r\n`;

for (const provider of cardProviders) {
  describe(`CardDAV mirror sync against ${provider} fixtures`, () => {
    test("first sync mirrors address books and contacts", async () => {
      const { account, sync } = await setup(provider);
      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 3,
        updated: 0,
        deleted: 0,
      });

      const rows = await contactsOf(account.id);
      expect(rows).toHaveLength(3);
      const ada = rows.find((row) => row.externalId === adaHref)!;
      expect(ada).toMatchObject({
        provider,
        accountId: account.id,
        addressBook: bookHref,
        etag: '"ada-1"',
        uid: "ada-lovelace",
        displayName: "Ada Lovelace",
        firstName: "Ada",
        lastName: "Lovelace",
        organization: "Analytical Engines",
        emails: [{ value: "ada@example.ch", type: "work" }],
        phones: [{ value: "+41 79 555 01 01", type: "cell" }],
        notes: "First programmer",
      });
      expect(ada.vcard).toContain("BEGIN:VCARD");

      const books = await booksOf(account.id);
      expect(books).toHaveLength(2);
      expect(books.find((book) => book.href === bookHref)).toMatchObject({
        name: "Contacts",
        syncToken: "http://sabre.io/ns/sync/1",
        ctag: "ctag-1",
      });
    });

    test("a second sync over unchanged data writes nothing", async () => {
      const { account, sync } = await setup(provider);
      await sync();
      const beforeContacts = (await contactsOf(account.id)).toSorted((a, b) =>
        a.id.localeCompare(b.id),
      );
      const beforeBooks = (await booksOf(account.id)).toSorted((a, b) => a.id.localeCompare(b.id));

      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 0,
        updated: 0,
        deleted: 0,
      });
      expect((await contactsOf(account.id)).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
        beforeContacts,
      );
      expect((await booksOf(account.id)).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
        beforeBooks,
      );
    });

    test("provider edits, additions and deletions reach the mirror", async () => {
      const { account, server, sync } = await setup(provider);
      await sync();

      server.updateContact(
        bookHref,
        adaHref,
        vcard([
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:ada-lovelace",
          "FN:Ada King",
          "N:King;Ada;;;",
          "EMAIL;TYPE=WORK:ada@example.ch",
          "ORG:Countess of Lovelace",
          "END:VCARD",
        ]),
      );
      server.addContact(
        bookHref,
        "/addressbooks/AB12345/contacts/marie.vcf",
        vcard([
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:marie",
          "FN:Marie Curie",
          "N:Curie;Marie;;;",
          "EMAIL;TYPE=WORK:marie@example.ch",
          "END:VCARD",
        ]),
      );
      server.removeContact(bookHref, graceHref);

      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 1,
        updated: 1,
        deleted: 1,
      });
      const rows = await contactsOf(account.id);
      const ada = rows.find((row) => row.externalId === adaHref)!;
      expect(ada).toMatchObject({ displayName: "Ada King", organization: "Countess of Lovelace" });
      expect(ada.etag).toBe('"etag-2"');
      expect(rows.some((row) => row.externalId === graceHref)).toBe(false);
      expect(rows.find((row) => row.uid === "marie")?.displayName).toBe("Marie Curie");

      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 0,
        updated: 0,
        deleted: 0,
      });
    });

    test("an invalidated sync token falls back to a full listing and drops missing rows", async () => {
      const { account, server, sync } = await setup(provider);
      await sync();
      await db
        .update(cardAddressBooks)
        .set({ syncToken: "http://sabre.io/ns/sync/999" })
        .where(eq(cardAddressBooks.accountId, account.id));
      server.removeContact(bookHref, graceHref);

      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 0,
        updated: 0,
        deleted: 1,
      });
      const rows = await contactsOf(account.id);
      expect(rows.some((row) => row.externalId === graceHref)).toBe(false);
      expect(rows).toHaveLength(2);
      const [book] = (await booksOf(account.id)).filter((row) => row.href === bookHref);
      expect(book!.syncToken).toBe("http://sabre.io/ns/sync/2");
    });
  });
}

test("the same external id on two accounts stays two rows", async () => {
  const first = await setup();
  const second = await setup();
  await first.sync();
  await second.sync();
  const rows = await db
    .select({ id: contacts.id, accountId: contacts.accountId })
    .from(contacts)
    .where(
      and(
        eq(contacts.externalId, adaHref),
        inArray(contacts.accountId, [first.account.id, second.account.id]),
      ),
    );
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.accountId))).toEqual(
    new Set([first.account.id, second.account.id]),
  );
});

describe("scheduled CardDAV sync", () => {
  test("skips disabled, auth_failed and not-yet-due accounts, and survives a failure", async () => {
    const db = await createTestDb(userId);
    const now = new Date("2026-11-09T12:00:00Z");
    const add = (name: string) =>
      createCardAccount(db, key, {
        userId,
        provider: "infomaniak",
        username: `${name}-${crypto.randomUUID()}`,
        password,
      });
    const [fresh, retryDue, retryLater, disabled, authFailed, broken] = await Promise.all(
      ["fresh", "due", "later", "off", "auth", "broken"].map(add),
    );
    const set = (id: string, values: Partial<typeof cardAccounts.$inferInsert>) =>
      db.update(cardAccounts).set(values).where(eq(cardAccounts.id, id));
    await set(retryDue!.id, { status: "error", nextRetryAt: new Date("2026-11-09T11:59:00Z") });
    await set(retryLater!.id, { status: "error", nextRetryAt: new Date("2026-11-09T12:01:00Z") });
    await setCardEnabled(db, disabled!.id, userId, false);
    await set(authFailed!.id, { status: "auth_failed" });

    const opened: string[] = [];
    const open = async (config: CardConnectionConfig) => {
      opened.push(config.auth.user);
      if (config.auth.user === broken!.username) throw new Error("connect ETIMEDOUT");
      return {
        listAddressBooks: async () => [],
        close: async () => {},
      } as unknown as CardConnector;
    };

    const results = await syncDueCardAccounts(db, key, now, open);
    expect(opened.toSorted()).toEqual(
      [fresh!.username, retryDue!.username, broken!.username].toSorted(),
    );
    expect(results).toHaveLength(3);
    expect(results.find((result) => result.accountId === broken!.id)).toEqual({
      accountId: broken!.id,
      error: "connect ETIMEDOUT",
    });
    expect(results.find((result) => result.accountId === fresh!.id)).toEqual({
      accountId: fresh!.id,
      stats: { addressBooks: 0, inserted: 0, updated: 0, deleted: 0 },
    });
  });
});
