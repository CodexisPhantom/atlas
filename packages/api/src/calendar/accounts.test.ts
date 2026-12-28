import type { Database } from "@atlas/db";
import { calAccounts } from "@atlas/db/schema/calendar";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import {
  CalendarAccountDisabledError,
  CalendarAccountNotFoundError,
  checkCalendarAccount,
  createCalendarAccount,
  listCalendarAccounts,
  setCalendarEnabled,
  setCalendarPassword,
  withCalendarAccount,
} from "./accounts";
import { CalDavHttpError, type CalDavConnectionConfig, type CalDavConnector } from "./connector";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const password = "app-password-plaintext";

beforeAll(async () => {
  db = await createTestDb(userId);
});

function fakeOpen(fail?: Error) {
  const opened: CalDavConnectionConfig[] = [];
  const open = async (config: CalDavConnectionConfig) => {
    opened.push(config);
    if (fail) throw fail;
    return {
      listCalendars: async () => [
        {
          href: "https://sync.infomaniak.com/calendars/AB12345/primary/",
          name: "Personnel",
          supportedComponents: ["VEVENT"],
        },
      ],
      close: async () => {},
    } as unknown as CalDavConnector;
  };
  return { open, opened };
}

const add = () =>
  createCalendarAccount(db, key, {
    userId,
    provider: "infomaniak",
    email: "ada@ik.me",
    username: "AB12345",
    password,
  });

describe("calendar accounts", () => {
  test("stores the app password as ciphertext and never returns it", async () => {
    const account = await add();
    expect(account).not.toHaveProperty("passwordEncrypted");
    expect(account).toMatchObject({
      serverUrl: "https://sync.infomaniak.com/",
      username: "AB12345",
      provider: "infomaniak",
    });
    expect((await listCalendarAccounts(db, userId)).every((a) => !("passwordEncrypted" in a))).toBe(
      true,
    );

    const [row] = await db.select().from(calAccounts).where(eq(calAccounts.id, account.id));
    expect(row!.passwordEncrypted).toStartWith("v1.");
    expect(row!.passwordEncrypted).not.toContain(password);
  });

  test("a session decrypts the password in memory and records success", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "ada@ik.me",
      username: "AB12345",
      password: "abcd efgh ijkl mnop",
    });
    const { open, opened } = fakeOpen();
    const { account: after, calendars } = await checkCalendarAccount(
      db,
      key,
      account.id,
      userId,
      open,
    );
    expect(opened[0]).toEqual({
      serverUrl: "https://sync.infomaniak.com/",
      auth: { username: "AB12345", password: "abcdefghijklmnop" },
    });
    expect(calendars.map((calendar) => calendar.name)).toEqual(["Personnel"]);
    expect(after).toMatchObject({ status: "ok", failureCount: 0, lastError: null });
    expect(after.lastSuccessAt).toBeInstanceOf(Date);
  });

  test("a network failure backs off exponentially", async () => {
    const account = await add();
    const { open } = fakeOpen(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));

    const before = Date.now();
    const first = await checkCalendarAccount(db, key, account.id, userId, open);
    expect(first.account).toMatchObject({ status: "error", failureCount: 1 });
    expect(first.account.lastError).toBe("connect ETIMEDOUT");
    const delay = first.account.nextRetryAt!.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(60_000 - 1000);
    expect(delay).toBeLessThan(60_000 + 5000);

    const second = await checkCalendarAccount(db, key, account.id, userId, open);
    expect(second.account.failureCount).toBe(2);
    expect(second.account.nextRetryAt!.getTime() - before).toBeGreaterThanOrEqual(120_000 - 1000);

    const ok = await checkCalendarAccount(db, key, account.id, userId, fakeOpen().open);
    expect(ok.account).toMatchObject({ status: "ok", failureCount: 0, nextRetryAt: null });
  });

  test("a rejected login waits for re-auth instead of retrying", async () => {
    const account = await add();
    const authError = new CalDavHttpError(401, "Unauthorized", "Invalid credentials");
    const failed = await checkCalendarAccount(
      db,
      key,
      account.id,
      userId,
      fakeOpen(authError).open,
    );
    expect(failed.account).toMatchObject({ status: "auth_failed", nextRetryAt: null });
    expect(failed.account.lastError).toContain("Invalid credentials");

    const reauthed = await setCalendarPassword(db, key, account.id, userId, "new-password");
    expect(reauthed).toMatchObject({ status: "pending", failureCount: 0, lastError: null });
    const { open, opened } = fakeOpen();
    await checkCalendarAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth.password).toBe("new-password");
  });

  test("a disabled account opens no session", async () => {
    const account = await add();
    await setCalendarEnabled(db, account.id, userId, false);
    const { open, opened } = fakeOpen();
    await expect(
      withCalendarAccount(db, key, account.id, userId, async () => 1, open),
    ).rejects.toThrow(CalendarAccountDisabledError);
    expect(opened).toHaveLength(0);
  });

  test("another user's account is not found", async () => {
    const account = await add();
    await expect(checkCalendarAccount(db, key, account.id, "u2", fakeOpen().open)).rejects.toThrow(
      CalendarAccountNotFoundError,
    );
    await expect(setCalendarEnabled(db, account.id, "u2", false)).rejects.toThrow(
      CalendarAccountNotFoundError,
    );
  });

  test("a ciphertext copied to another row does not decrypt", async () => {
    const a = await add();
    const b = await add();
    const [rowA] = await db.select().from(calAccounts).where(eq(calAccounts.id, a.id));
    await db
      .update(calAccounts)
      .set({ passwordEncrypted: rowA!.passwordEncrypted })
      .where(eq(calAccounts.id, b.id));
    const { account } = await checkCalendarAccount(db, key, b.id, userId, fakeOpen().open);
    expect(account.status).toBe("error");
    expect(account.lastError).toContain("authentication failed");
  });
});


describe("calendar account session races and password trimming", () => {
  test("trims leading and trailing whitespace from non-grouped app passwords", async () => {
    const account = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "trim@ik.me",
      username: "AB12345",
      password: "  plain-password  ",
    });
    const { open, opened } = fakeOpen();
    await checkCalendarAccount(db, key, account.id, userId, open);
    expect(opened[0]!.auth.password).toBe("plain-password");
  });

  test("an old in-flight failure does not overwrite a newer re-auth state", async () => {
    const account = await add();
    let signalStarted = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = async (_config: CalDavConnectionConfig): Promise<CalDavConnector> => {
      signalStarted();
      await gate;
      throw new CalDavHttpError(401, "Unauthorized", "Invalid credentials");
    };
    const pending = checkCalendarAccount(db, key, account.id, userId, open);
    await started;
    const reauthed = await setCalendarPassword(db, key, account.id, userId, "new-password-2");
    expect(reauthed).toMatchObject({ status: "pending", lastError: null, failureCount: 0 });

    release();
    const result = await pending;
    expect(result.account).toMatchObject({ status: "pending", lastError: null, failureCount: 0 });
    const [row] = await db.select().from(calAccounts).where(eq(calAccounts.id, account.id));
    expect(row!.status).toBe("pending");
    expect(row!.lastError).toBeNull();
    expect(row!.failureCount).toBe(0);
  });
});
