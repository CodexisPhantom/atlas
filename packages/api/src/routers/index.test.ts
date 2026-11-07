import { describe, expect, test } from "bun:test";
import { call, isProcedure, type AnyProcedure } from "@orpc/server";
import { mockAudit } from "evlog";

import type { Context } from "../context";
import { appRouter } from "./index";

/** Every procedure in the router, with its dotted path. */
function procedures(router: object, prefix: string[] = []): [string, AnyProcedure][] {
  return Object.entries(router).flatMap(([key, value]) =>
    isProcedure(value)
      ? [[[...prefix, key].join("."), value] as [string, AnyProcedure]]
      : procedures(value as object, [...prefix, key]),
  );
}

const anonymous = {
  session: null,
  client: { ip: "203.0.113.7", userAgent: "curl/8" },
} as unknown as Context;

describe("every privileged procedure denies and audits an anonymous call", () => {
  const all = procedures(appRouter).filter(([path]) => path !== "healthCheck");

  test("the router has privileged procedures", () => {
    expect(all.length).toBeGreaterThan(8);
  });

  for (const [path, procedure] of all) {
    test(path, async () => {
      const captured = mockAudit();
      try {
        await expect(
          call(procedure, undefined, { context: anonymous, path: path.split(".") }),
        ).rejects.toMatchObject({
          code: "UNAUTHORIZED",
        });
        captured.assertAudit({
          action: "atlas.AUTH_DENIED",
          outcome: "denied",
          target: { id: path, kind: "procedure", ip: "203.0.113.7" },
        });
      } finally {
        captured.restore();
      }
    });
  }
});
