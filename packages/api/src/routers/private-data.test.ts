import { ORPCError, call } from "@orpc/server";
import { describe, expect, test } from "bun:test";

import { appRouter } from "./index";

const options = { context: { session: null, db: {} as never } };

describe("auth guard", () => {
  test("privateData rejects unauthenticated callers", async () => {
    try {
      await call(appRouter.privateData, {}, options);
      throw new Error("expected UNAUTHORIZED");
    } catch (err) {
      expect(err).toBeInstanceOf(ORPCError);
      expect((err as { code: string }).code).toBe("UNAUTHORIZED");
    }
  });

  test("healthCheck stays public", async () => {
    await expect(call(appRouter.healthCheck, {}, options)).resolves.toBe("OK");
  });
});
