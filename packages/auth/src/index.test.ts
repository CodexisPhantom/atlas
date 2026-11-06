import { describe, expect, test } from "bun:test";

import type { Database } from "@atlas/db";

import { assertSingleUser } from "./index";

const dbWith = (row: unknown) =>
  ({ query: { user: { findFirst: async () => row } } }) as unknown as Database;

describe("single-user guard", () => {
  test("first sign-up allowed", async () => {
    await expect(assertSingleUser(dbWith(undefined))).resolves.toBeUndefined();
  });
  test("second sign-up refused with FORBIDDEN", async () => {
    await expect(assertSingleUser(dbWith({ id: "u1" }))).rejects.toMatchObject({
      status: "FORBIDDEN",
    });
  });
});
