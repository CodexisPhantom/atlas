import type { Database } from "@atlas/db";
import { cardAccounts } from "@atlas/db/schema/contacts";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import {
  backoffDelay,
  CardAccountDisabledError,
  CardAccountNotFoundError,
  checkCardAccount,
  createCardAccount,
  listCardAccounts,
  normalizeAppPassword,
  setCardEnabled,
  setCardPassword,
  withCardAccount,
} from "./accounts";
import { CardDavAuthError, type CardConnectionConfig, type CardConnector } from "./connector";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const password = "app-password-plaintext";

beforeAll(async () => {
  db = await createTestDb(userId);
});

function fakeOpen(fail?: Error) {
  const opened: CardConnectionConfig[] = [];
  const open = async (config: CardConnectionConfig) => {
    opened.push(config);
    if (fail) throw fail;
    return {
      listAddressBooks: async () => [{ href: "/addressbooks/AB12345/contacts/", name: "Contacts" }],
      close: async () => {},
    } as unknown as CardConnector;
  };
  return { open, opened };
}

const add = () =>
  createCardAccount(db, key, {
    userId,
    provider: "infomaniak",
    username: "AB12345",
    password,
  });

describe("CardDAV accounts", () => {
  test("stores the password as ciphertext and never returns it", async () => {
    const account = await add();
    expect(account).not.toHaveProperty("passwordEncrypted");
    expect(account).toMatchObject({
      provider: "infomaniak",
      username: "AB12345",
      serverUrl: "https://sync.infomaniak.com/",
    });
    expect((await listCardAccounts(db, userId)).every((a) => !("passwordEncrypted" in a))).toBe(
      true,
    );

    const [row] = await db.select().from(cardAccounts).where(eq(cardAccounts.id, account.id));
    expect(row!.passwordEncrypted).toStartWith("v1.");
    expect(row!.passwordEncrypted).not.toContain(password);
  });

  test("a session decrypts the password in memory and records success", async () => {
    const account = await add();
    const { open, opened } = fakeOpen();
    const { account: after, addressBooks } = await checkCardAccount(
      db,
      key,
      account.id,
      userId,
      open,
    );
    expect(opened[0]!.auth).toEqual({ user: "AB12345", pass: password });
    expect(opened[0]!.serverUrl).toBe("https://sync.infomaniak.com/");
    expect(addressBooks).toEqual(["/addressbooks/AB12345/contacts/"]);
    expect(after).toMatchObject({ status: "ok", failureCount: 0, lastError: null });
    expect(after.lastSuccessAt).toBeInstanceOf(Date);
  });

  test("a grouped app password loses its display spaces", async () => {
    const account = await createCardAccount(db, key, {
      userId,
      provider: "infomaniak",
      username: "AB12345",
      password: " abcd efgh ijkl mnop ",
    });
    const { open, opened } = fakeOpen();
    await checkCardAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth.pass).toBe("abcdefghijklmnop");
  });

  test("a network failure backs off exponentially", async () => {
    const account = await add();
    const { open } = fakeOpen(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));

    const before = Date.now();
    const first = await checkCardAccount(db, key, account.id, userId, open);
    expect(first.account).toMatchObject({ status: "error", failureCount: 1 });
    expect(first.account.lastError).toBe("connect ETIMEDOUT");
    const delay = first.account.nextRetryAt!.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(60_000 - 1000);
    expect(delay).toBeLessThan(60_000 + 5000);

    const second = await checkCardAccount(db, key, account.id, userId, open);
    expect(second.account.failureCount).toBe(2);
    expect(second.account.nextRetryAt!.getTime() - before).toBeGreaterThanOrEqual(120_000 - 1000);

    const ok = await checkCardAccount(db, key, account.id, userId, fakeOpen().open);
    expect(ok.account).toMatchObject({ status: "ok", failureCount: 0, nextRetryAt: null });
  });

  test("a rejected login waits for re-auth instead of retrying", async () => {
    const account = await add();
    const failed = await checkCardAccount(
      db,
      key,
      account.id,
      userId,
      fakeOpen(new CardDavAuthError()).open,
    );
    expect(failed.account).toMatchObject({ status: "auth_failed", nextRetryAt: null });

    const reauthed = await setCardPassword(db, key, account.id, userId, "new-password");
    expect(reauthed).toMatchObject({ status: "pending", failureCount: 0, lastError: null });
    const { open, opened } = fakeOpen();
    await checkCardAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth.pass).toBe("new-password");
  });

  test("a disabled account opens no session", async () => {
    const account = await add();
    await setCardEnabled(db, account.id, userId, false);
    const { open, opened } = fakeOpen();
    await expect(withCardAccount(db, key, account.id, userId, async () => 1, open)).rejects.toThrow(
      CardAccountDisabledError,
    );
    expect(opened).toHaveLength(0);
  });

  test("another user's account is not found", async () => {
    const account = await add();
    await expect(checkCardAccount(db, key, account.id, "u2", fakeOpen().open)).rejects.toThrow(
      CardAccountNotFoundError,
    );
    await expect(setCardEnabled(db, account.id, "u2", false)).rejects.toThrow(
      CardAccountNotFoundError,
    );
  });

  test("a ciphertext copied to another row does not decrypt", async () => {
    const a = await add();
    const b = await add();
    const [rowA] = await db.select().from(cardAccounts).where(eq(cardAccounts.id, a.id));
    await db
      .update(cardAccounts)
      .set({ passwordEncrypted: rowA!.passwordEncrypted })
      .where(eq(cardAccounts.id, b.id));
    const { account } = await checkCardAccount(db, key, b.id, userId, fakeOpen().open);
    expect(account.status).toBe("error");
    expect(account.lastError).toContain("authentication failed");
  });

  test("a stale failed session does not clobber a password changed meanwhile", async () => {
    const account = await add();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opening = new Promise<void>((resolve) => {
      started = resolve;
    });
    const open = async () => {
      started();
      await gate;
      throw new CardDavAuthError();
    };
    const failed = checkCardAccount(db, key, account.id, userId, open);
    await opening;
    const reauthed = await setCardPassword(db, key, account.id, userId, "new-password");
    expect(reauthed).toMatchObject({ status: "pending", failureCount: 0, lastError: null });
    release();
    const result = await failed;
    expect(result.account).toMatchObject({
      status: "pending",
      lastError: null,
      failureCount: 0,
      nextRetryAt: null,
    });
    const { open: nextOpen, opened } = fakeOpen();
    await checkCardAccount(db, key, account.id, userId, nextOpen);
    expect(opened[0]!.auth.pass).toBe("new-password");
  });
});

test("backoff doubles from one minute and caps at one hour", () => {
  expect([1, 2, 3, 4].map(backoffDelay)).toEqual([60_000, 120_000, 240_000, 480_000]);
  expect(backoffDelay(20)).toBe(3_600_000);
});

test("a grouped app password loses its display spaces, other passwords stay as typed", () => {
  expect(normalizeAppPassword("abcd efgh ijkl mnop")).toBe("abcdefghijklmnop");
  expect(normalizeAppPassword(" abcd efgh ijkl mnop ")).toBe("abcdefghijklmnop");
  expect(normalizeAppPassword("correct horse battery staple")).toBe("correct horse battery staple");
  expect(normalizeAppPassword("abcdefghijklmnop")).toBe("abcdefghijklmnop");
});
