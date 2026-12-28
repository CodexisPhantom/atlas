import type { Database } from "@atlas/db";
import { calAccounts } from "@atlas/db/schema/calendar";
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
});
