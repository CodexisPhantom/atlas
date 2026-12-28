import { call } from "@orpc/server";
import { describe, expect, test } from "bun:test";

import type { Context } from "../context";
import { contactsRouter } from "./contacts";

const context = {
  session: { user: { id: "u1" } },
  client: { ip: "203.0.113.7" },
} as unknown as Context;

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
});
