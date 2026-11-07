import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, test } from "bun:test";

import { createAuditSink } from "./audit";

const dir = mkdtempSync(join(tmpdir(), "atlas-audit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const event = (id: string, audit = true) => ({
  event: {
    timestamp: new Date().toISOString(),
    level: "info" as const,
    service: "test",
    environment: "test",
    ...(audit && {
      audit: {
        action: "atlas.PROPOSAL_APPROVED",
        actor: { type: "user" as const, id: "u1" },
        target: { type: "proposal", id },
        outcome: "success" as const,
        version: 1,
      },
    }),
  },
});

function journal() {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".jsonl"))
    .flatMap((file) => readFileSync(join(dir, file), "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line).audit);
}

describe("audit sink", () => {
  test("writes only audit events, hash-chained across restarts", async () => {
    const first = createAuditSink(dir);
    await first(event("p1"));
    await first(event("ignored", false));
    await first(event("p2"));

    // A new sink (process restart) continues from the persisted head.
    await createAuditSink(dir)(event("p3"));

    const entries = journal();
    expect(entries.map((a) => a.target.id)).toEqual(["p1", "p2", "p3"]);
    expect(entries[0].prevHash).toBeUndefined();
    expect(entries[1].prevHash).toBe(entries[0].hash);
    expect(entries[2].prevHash).toBe(entries[1].hash);
    expect(readFileSync(join(dir, "head"), "utf8")).toBe(entries[2].hash);
  });
});
