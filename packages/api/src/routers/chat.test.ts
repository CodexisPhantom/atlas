import { describe, expect, test } from "bun:test";

import { systemPrompt, toHistory } from "./chat";

describe("chat prompt", () => {
  test("includes the current date so weekdays resolve", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    const prompt = systemPrompt(now);
    expect(prompt).toContain("2026-11-10T12:00:00.000Z");
    expect(prompt).toContain("weekdays");
    expect(toHistory([], now)[0]).toEqual({ role: "system", content: prompt });
  });
});
