import type { Database } from "@atlas/db";
import { cardAccounts, cardAddressBooks, cardProviders, contacts } from "@atlas/db/schema/contacts";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";

import { createTestDb } from "../test-db";
import { createCardAccount, setCardEnabled } from "./accounts";
import {
  CardDavError,
  openCardConnector,
  type CardConnectionConfig,
  type CardConnector,
} from "./connector";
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
const teamHref = "/addressbooks/AB12345/team/";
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

    test("a truncated full listing keeps contacts from every page", async () => {
      const { account, server, sync } = await setup(provider);
      await sync();
      await db
        .update(cardAddressBooks)
        .set({ syncToken: "http://sabre.io/ns/sync/999" })
        .where(
          and(eq(cardAddressBooks.accountId, account.id), eq(cardAddressBooks.href, bookHref)),
        );
      const xmlHeaders = { "Content-Type": "application/xml; charset=utf-8" };
      const ms = (body: string) =>
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`;
      server.intercept = ({ req, url, body }) => {
        if (req.method !== "REPORT" || url.pathname !== bookHref) return undefined;
        if (body.includes("http://sabre.io/ns/sync/999")) {
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>`,
            { status: 403, headers: xmlHeaders },
          );
        }
        if (body.includes("http://sabre.io/ns/sync/page-1")) {
          return new Response(
            ms(
              `<d:response><d:href>${graceHref}</d:href><d:propstat><d:prop><d:getetag>"grace-1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:sync-token>final-token</d:sync-token>`,
            ),
            { status: 207, headers: xmlHeaders },
          );
        }
        return new Response(
          ms(
            `<d:response><d:href>${bookHref}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status><d:error><d:number-of-matches-within-limits/></d:error></d:response><d:response><d:href>${adaHref}</d:href><d:propstat><d:prop><d:getetag>"ada-1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:sync-token>http://sabre.io/ns/sync/page-1</d:sync-token>`,
          ),
          { status: 207, headers: xmlHeaders },
        );
      };

      expect(await sync()).toEqual({
        addressBooks: 2,
        inserted: 0,
        updated: 0,
        deleted: 0,
      });
      const rows = await contactsOf(account.id);
      expect(rows.map((row) => row.externalId).sort()).toEqual([adaHref, graceHref, "/addressbooks/AB12345/team/linus.vcf"].sort());
      const [book] = (await booksOf(account.id)).filter((row) => row.href === bookHref);
      expect(book!.syncToken).toBe("final-token");
    });

    test("a removed address book drops its mirror row and contacts", async () => {
      const { account, server, sync } = await setup(provider);
      await sync();
      expect((await contactsOf(account.id)).some((row) => row.addressBook === teamHref)).toBe(
        true,
      );
      server.removeAddressBook(teamHref);

      expect(await sync()).toEqual({
        addressBooks: 1,
        inserted: 0,
        updated: 0,
        deleted: 1,
      });
      expect((await booksOf(account.id)).map((row) => row.href)).toEqual([bookHref]);
      expect((await contactsOf(account.id)).some((row) => row.addressBook === teamHref)).toBe(
        false,
      );
    });

    test("overlapping syncs for one account run one after the other", async () => {
      const { account, server, sync } = await setup(provider);
      let releaseReport!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseReport = resolve;
      });
      let held = false;
      server.intercept = async ({ req }) => {
        if (req.method === "REPORT" && !held) {
          held = true;
          await gate;
        }
        return undefined;
      };
      const first = sync();
      for (let i = 0; i < 100 && !server.requests.some((req) => req.method === "REPORT"); i++) {
        await Bun.sleep(1);
      }
      expect(server.requests.some((req) => req.method === "REPORT")).toBe(true);
      const second = sync();
      await Bun.sleep(20);
      expect(server.requests.filter((req) => req.method === "REPORT")).toHaveLength(1);
      releaseReport();
      const [firstStats, secondStats] = await Promise.all([first, second]);
      expect(firstStats.inserted).toBe(3);
      expect(secondStats).toEqual({
        addressBooks: 2,
        inserted: 0,
        updated: 0,
        deleted: 0,
      });
      expect((await contactsOf(account.id)).length).toBe(3);
    });

    test("a stale reset rolls back instead of overwriting a newer token or contact", async () => {
      const { account, server, sync } = await setup(provider);
      await sync();
      await db
        .update(cardAddressBooks)
        .set({ syncToken: "http://sabre.io/ns/sync/999" })
        .where(
          and(eq(cardAddressBooks.accountId, account.id), eq(cardAddressBooks.href, bookHref)),
        );
      let interfered = false;
      server.intercept = async ({ req }) => {
        if (req.method === "REPORT" && !interfered) {
          interfered = true;
          await db
            .update(cardAddressBooks)
            .set({ syncToken: "newer-token" })
            .where(
              and(eq(cardAddressBooks.accountId, account.id), eq(cardAddressBooks.href, bookHref)),
            );
          await db.insert(contacts).values({
            provider,
            accountId: account.id,
            addressBook: bookHref,
            externalId: "/addressbooks/AB12345/contacts/newer.vcf",
            etag: '"newer-1"',
            uid: "newer",
            displayName: "Newer Contact",
            emails: [],
            phones: [],
            vcard: vcard(["BEGIN:VCARD", "VERSION:3.0", "UID:newer", "FN:Newer Contact", "END:VCARD"]),
          });
        }
        return undefined;
      };

      const error = await sync().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CardDavError);
      expect((error as CardDavError).message).toContain("changed during sync");
      const [book] = (await booksOf(account.id)).filter((row) => row.href === bookHref);
      expect(book!.syncToken).toBe("newer-token");
      expect(
        (await contactsOf(account.id)).some((row) => row.displayName === "Newer Contact"),
      ).toBe(true);
    });

    test("a first sync does not collide with a book row inserted while it was fetching", async () => {
      const { account, server, sync } = await setup(provider);
      let interfered = false;
      server.intercept = async ({ req }) => {
        if (req.method === "REPORT" && !interfered) {
          interfered = true;
          await db.insert(cardAddressBooks).values({
            accountId: account.id,
            href: bookHref,
            name: "Contacts",
            syncToken: "newer-token",
            ctag: "ctag-1",
          });
        }
        return undefined;
      };
      const error = await sync().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CardDavError);
      expect((error as CardDavError).message).toContain("changed during sync");
      const books = await booksOf(account.id);
      expect(books).toHaveLength(1);
      expect(books[0]?.syncToken).toBe("newer-token");
      expect(await contactsOf(account.id)).toHaveLength(0);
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
