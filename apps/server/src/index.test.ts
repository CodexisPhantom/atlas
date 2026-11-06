import { describe, expect, test } from "bun:test";

import app from "./index";

describe("health check", () => {
  test("GET / returns OK", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });
});
