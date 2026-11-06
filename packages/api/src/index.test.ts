import { describe, expect, test } from "bun:test";
import { call } from "@orpc/server";

import type { Context } from "./context";
import { protectedProcedure } from "./index";

const proc = protectedProcedure.handler(() => "ok");

describe("protectedProcedure", () => {
  test("rejects unauthenticated request", async () => {
    const context = { session: null } as unknown as Context;
    await expect(call(proc, undefined, { context })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
  test("allows authenticated request", async () => {
    const context = { session: { user: { id: "u1" } } } as unknown as Context;
    expect(await call(proc, undefined, { context })).toBe("ok");
  });
});
