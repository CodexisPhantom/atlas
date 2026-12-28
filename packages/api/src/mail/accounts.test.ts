import type { Database } from "@atlas/db";
import { mailAccounts } from "@atlas/db/schema/mail";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import {
  backoffDelay,
  normalizeAppPassword,
  checkMailAccount,
  createMailAccount,
  listMailAccounts,
  MailAccountDisabledError,
  MailAccountNotFoundError,
  setMailEnabled,
  setMailPassword,
  withMailAccount,
} from "./accounts";
import type { MailConnectionConfig, MailConnector } from "./connector";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const password = "app-password-plaintext";

beforeAll(async () => {
  db = await createTestDb(userId);
});

/** Records the config it was opened with, then fails or lists one folder. */
function fakeOpen(fail?: Error) {
  const opened: MailConnectionConfig[] = [];
  const open = async (config: MailConnectionConfig) => {
    opened.push(config);
    if (fail) throw fail;
    return {
      listFolders: async () => [{ path: "INBOX", name: "INBOX", delimiter: "/" }],
      close: async () => {},
    } as unknown as MailConnector;
  };
  return { open, opened };
}

const add = () =>
  createMailAccount(db, key, { userId, provider: "gmail", email: "ada@gmail.com", password });

describe("mail accounts", () => {
  test("stores the password as ciphertext and never returns it", async () => {
    const account = await add();
    expect(account).not.toHaveProperty("passwordEncrypted");
    expect(account).toMatchObject({ imapHost: "imap.gmail.com", username: "ada@gmail.com" });
    expect((await listMailAccounts(db, userId)).every((a) => !("passwordEncrypted" in a))).toBe(
      true,
    );

    const [row] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, account.id));
    expect(row!.passwordEncrypted).toStartWith("v1.");
    expect(row!.passwordEncrypted).not.toContain(password);
  });

  test("a session decrypts the password in memory and records success", async () => {
    const account = await add();
    const { open, opened } = fakeOpen();
    const { account: after, folders } = await checkMailAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth).toEqual({ user: "ada@gmail.com", pass: password });
    expect(opened[0]!.imap).toEqual({ host: "imap.gmail.com", port: 993, tls: "implicit" });
    expect(folders).toEqual(["INBOX"]);
    expect(after).toMatchObject({ status: "ok", failureCount: 0, lastError: null });
    expect(after.lastSuccessAt).toBeInstanceOf(Date);
  });

  test("a network failure backs off exponentially", async () => {
    const account = await add();
    const { open } = fakeOpen(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));

    const before = Date.now();
    const first = await checkMailAccount(db, key, account.id, userId, open);
    expect(first.account).toMatchObject({ status: "error", failureCount: 1 });
    expect(first.account.lastError).toBe("connect ETIMEDOUT");
    const delay = first.account.nextRetryAt!.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(60_000 - 1000);
    expect(delay).toBeLessThan(60_000 + 5000);

    const second = await checkMailAccount(db, key, account.id, userId, open);
    expect(second.account.failureCount).toBe(2);
    expect(second.account.nextRetryAt!.getTime() - before).toBeGreaterThanOrEqual(120_000 - 1000);

    // A successful session clears the backoff.
    const ok = await checkMailAccount(db, key, account.id, userId, fakeOpen().open);
    expect(ok.account).toMatchObject({ status: "ok", failureCount: 0, nextRetryAt: null });
  });

  test("a rejected login waits for re-auth instead of retrying", async () => {
    const account = await add();
    const authError = Object.assign(new Error("Invalid credentials"), {
      authenticationFailed: true,
    });
    const failed = await checkMailAccount(db, key, account.id, userId, fakeOpen(authError).open);
    expect(failed.account).toMatchObject({ status: "auth_failed", nextRetryAt: null });

    const reauthed = await setMailPassword(db, key, account.id, userId, "new-password");
    expect(reauthed).toMatchObject({ status: "pending", failureCount: 0, lastError: null });
    const { open, opened } = fakeOpen();
    await checkMailAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth.pass).toBe("new-password");
  });

  test("a disabled account opens no session", async () => {
    const account = await add();
    await setMailEnabled(db, account.id, userId, false);
    const { open, opened } = fakeOpen();
    await expect(withMailAccount(db, key, account.id, userId, async () => 1, open)).rejects.toThrow(
      MailAccountDisabledError,
    );
    expect(opened).toHaveLength(0);
  });

  test("another user's account is not found", async () => {
    const account = await add();
    await expect(checkMailAccount(db, key, account.id, "u2", fakeOpen().open)).rejects.toThrow(
      MailAccountNotFoundError,
    );
    await expect(setMailEnabled(db, account.id, "u2", false)).rejects.toThrow(
      MailAccountNotFoundError,
    );
  });

  test("a ciphertext copied to another row does not decrypt", async () => {
    const a = await add();
    const b = await add();
    const [rowA] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, a.id));
    await db
      .update(mailAccounts)
      .set({ passwordEncrypted: rowA!.passwordEncrypted })
      .where(eq(mailAccounts.id, b.id));
    const { account } = await checkMailAccount(db, key, b.id, userId, fakeOpen().open);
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
      throw Object.assign(new Error("Invalid credentials"), { authenticationFailed: true });
    };
    const failed = checkMailAccount(db, key, account.id, userId, open);
    await opening;
    const reauthed = await setMailPassword(db, key, account.id, userId, "new-password");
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
    await checkMailAccount(db, key, account.id, userId, nextOpen);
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
