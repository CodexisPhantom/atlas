import type { Database } from "@atlas/db";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";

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
