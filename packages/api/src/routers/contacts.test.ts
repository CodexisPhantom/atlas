import type { Database } from "@atlas/db";
import { cardAddressBooks, contacts } from "@atlas/db/schema/contacts";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import { createCardAccount } from "../contacts/accounts";
import type { Context } from "../context";
import { createTestDb } from "../test-db";
import { contactsRouter } from "./contacts";

let db: Database;
beforeAll(async () => {
  db = await createTestDb("u1");
});

const contextFor = (id = "u1") =>
  ({
    session: { user: { id } },
    db,
    client: { ip: "203.0.113.7" },
  }) as unknown as Context;

let context: Context;
beforeAll(() => {
  context = contextFor();
});

describe("contacts router input validation", () => {
  test("rejects a username containing a colon", async () => {
    const error = await call(
      contactsRouter.addAccount,
      { provider: "infomaniak", username: "AB:12345", password: "app-password" },
      { context, path: ["contacts", "addAccount"] },
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("rejects a whitespace-only password on add and password changes", async () => {
    const addError = await call(
      contactsRouter.addAccount,
      { provider: "infomaniak", username: "AB12345", password: "   " },
      { context, path: ["contacts", "addAccount"] },
    ).catch((e: unknown) => e);
    expect(addError).toMatchObject({ code: "BAD_REQUEST" });

    const changeError = await call(
      contactsRouter.setPassword,
      { id: "account-1", password: "\t " },
      { context, path: ["contacts", "setPassword"] },
    ).catch((e: unknown) => e);
    expect(changeError).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("validates list and get inputs", async () => {
    for (const input of [
      { limit: 0 },
      { limit: 101 },
      { limit: 10, cursor: -1 },
      { query: "x".repeat(201), limit: 10 },
    ]) {
      const error = await call(contactsRouter.list, input, {
        context,
        path: ["contacts", "list"],
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "BAD_REQUEST" });
    }
    for (const id of ["", "   "]) {
      const error = await call(contactsRouter.get, { id }, {
        context,
        path: ["contacts", "get"],
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("maps a missing contact to NOT_FOUND and lists the caller's directory", async () => {
    await expect(
      call(contactsRouter.get, { id: "missing" }, { context, path: ["contacts", "get"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await call(contactsRouter.list, { limit: 10 }, { context, path: ["contacts", "list"] }),
    ).toEqual({ items: [], nextCursor: null, total: 0 });
  });
});

describe("contact management proposals", () => {
  const key = new Uint8Array(32).fill(5);

  async function setup() {
    const local = await createTestDb("u1");
    const account = await createCardAccount(local, key, {
      userId: "u1",
      provider: "infomaniak",
      username: "AB12345",
      password: "app-password",
    });
    const [card] = await local
      .insert(contacts)
      .values({
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/ada.vcf",
        displayName: "Ada Lovelace",
        firstName: "Ada",
        lastName: "Lovelace",
        organization: "Analytical Engines",
        emails: [{ value: "ada@example.ch", type: "work" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      })
      .returning();
    const localContext = {
      session: { user: { id: "u1" } },
      db: local,
      encryptionKey: key,
      client: { ip: "127.0.0.1" },
    } as unknown as Context;
    return { local, localContext, account, card: card! };
  }

  test("create, edit and delete each file a pending proposal without writing yet", async () => {
    const { local, localContext, card } = await setup();

    const created = await call(
      contactsRouter.create,
      { displayName: "Marie Dupont", emails: ["marie@example.com"] },
      { context: localContext, path: ["contacts", "create"] },
    );
    expect(created).toMatchObject({
      actionType: "create_contact",
      actor: "user",
      status: "pending",
      payload: { before: null, after: { displayName: "Marie Dupont" } },
    });
    expect(created.preview).toContain("New contact");
    expect((await local.select().from(contacts)).length).toBe(1);

    const edited = await call(
      contactsRouter.edit,
      {
        id: `card-${card.id}`,
        contact: { organization: "Countess of Lovelace", notes: "" },
      },
      { context: localContext, path: ["contacts", "edit"] },
    );
    expect(edited).toMatchObject({
      actionType: "edit_contact",
      actor: "user",
      status: "pending",
      payload: {
        cardId: card.id,
        before: { organization: "Analytical Engines", notes: null },
        after: { organization: "Countess of Lovelace", notes: null },
      },
    });
    expect(edited.preview).toContain("Before: Analytical Engines");
    expect(edited.preview).toContain("After: Countess of Lovelace");

    const deleted = await call(
      contactsRouter.delete,
      { id: card.id },
      { context: localContext, path: ["contacts", "delete"] },
    );
    expect(deleted).toMatchObject({
      actionType: "delete_contact",
      actor: "user",
      status: "pending",
      payload: { cardId: card.id, after: null },
    });
    expect(deleted.preview).toContain("Delete contact");

    const [stillThere] = await local.select().from(contacts).where(eq(contacts.id, card.id));
    expect(stillThere).toMatchObject({ organization: "Analytical Engines" });
  });

  test("validates input and refuses contacts that have no address book card", async () => {
    const { localContext } = await setup();
    const invalid = await call(
      contactsRouter.create,
      { displayName: "Marie", emails: ["not-an-email"] },
      { context: localContext, path: ["contacts", "create"] },
    ).catch((error: unknown) => error);
    expect(invalid).toMatchObject({ code: "BAD_REQUEST" });

    const missing = await call(
      contactsRouter.delete,
      { id: "card-missing" },
      { context: localContext, path: ["contacts", "delete"] },
    ).catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: "NOT_FOUND" });

    const mailOnly = await call(
      contactsRouter.edit,
      { id: "mail-abc", contact: { organization: "Nope" } },
      { context: localContext, path: ["contacts", "edit"] },
    ).catch((error: unknown) => error);
    expect(mailOnly).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("another user cannot propose a change to a foreign contact", async () => {
    const { localContext, card } = await setup();
    const foreign = {
      ...localContext,
      session: { user: { id: "u2" } },
    } as unknown as Context;
    const attempts = [
      () =>
        call(
          contactsRouter.delete,
          { id: card.id },
          { context: foreign, path: ["contacts", "delete"] },
        ),
      () =>
        call(
          contactsRouter.edit,
          { id: card.id, contact: { organization: "Stolen" } },
          { context: foreign, path: ["contacts", "edit"] },
        ),
    ];
    for (const attempt of attempts) {
      const captured = mockAudit();
      try {
        const result = await attempt().catch((error: unknown) => error);
        expect(result).toMatchObject({ code: "NOT_FOUND" });
        captured.assertAudit({
          action: "atlas.AUTH_DENIED",
          outcome: "denied",
          actor: { type: "user", id: "u2" },
          target: { id: card.id, kind: "contact" },
        });
      } finally {
        captured.restore();
      }
    }
  });

  test("validates the address book against the account's synced books", async () => {
    const { local, localContext, account } = await setup();
    const missing = await call(
      contactsRouter.create,
      {
        displayName: "Marie Dupont",
        emails: ["marie@example.com"],
        accountId: account.id,
        addressBook: "/books/missing/",
      },
      { context: localContext, path: ["contacts", "create"] },
    ).catch((error: unknown) => error);
    expect(missing).toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Address book not found"),
    });

    await local.insert(cardAddressBooks).values({
      accountId: account.id,
      href: "/books/1/",
      name: "Contacts",
      syncToken: "token-1",
    });
    const created = await call(
      contactsRouter.create,
      {
        displayName: "Marie Dupont",
        emails: ["marie@example.com"],
        accountId: account.id,
        addressBook: "/books/1/",
      },
      { context: localContext, path: ["contacts", "create"] },
    );
    expect(created).toMatchObject({ payload: { addressBook: "/books/1/" } });
  });

  test("rejects invalid email and phone types and keeps distinct types for the same value", async () => {
    const { localContext } = await setup();
    const invalid = await call(
      contactsRouter.create,
      {
        displayName: "Bad Type",
        emails: [{ value: "bad@example.com", type: "work phone" }],
      },
      { context: localContext, path: ["contacts", "create"] },
    ).catch((error: unknown) => error);
    expect(invalid).toMatchObject({ code: "BAD_REQUEST" });
    const created = await call(
      contactsRouter.create,
      {
        displayName: "Typed Person",
        emails: [
          { value: "typed@example.com", type: "work" },
          { value: "typed@example.com", type: "home" },
        ],
        phones: [
          { value: "+41 79 555 01 01", type: "cell" },
          { value: "+41 79 555 01 01", type: "work" },
        ],
      },
      { context: localContext, path: ["contacts", "create"] },
    );
    expect(created.payload).toMatchObject({
      after: {
        emails: [
          { value: "typed@example.com", type: "work" },
          { value: "typed@example.com", type: "home" },
        ],
        phones: [
          { value: "+41 79 555 01 01", type: "cell" },
          { value: "+41 79 555 01 01", type: "work" },
        ],
      },
    });
  });
});
