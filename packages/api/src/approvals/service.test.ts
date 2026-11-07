import type { Database } from "@atlas/db";
import { relations } from "@atlas/db/relations";
import { user } from "@atlas/db/schema/auth";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

import {
  createProposal,
  decide,
  executeProposal,
  proposalBus,
  type Executor,
  type NewProposal,
} from "./service";
import { InvalidTransitionError } from "./state";

// In-memory Postgres running the committed migrations, so the SQL under test is the real one.
let db: Database;
const userId = "u1";

beforeAll(async () => {
  const pg = drizzle({ client: new PGlite(), relations });
  await migrate(pg, { migrationsFolder: `${import.meta.dir}/../../../db/src/migrations` });
  await pg.insert(user).values({ id: userId, name: "Ada", email: "ada@test.dev" });
  db = pg as unknown as Database;
});

let keys = 0;
function proposal(overrides: Partial<NewProposal> = {}) {
  return createProposal(db, {
    userId,
    actor: "chat",
    actionType: "send_email",
    summary: "Email Marie",
    payload: { to: "marie@test.dev" },
    idempotencyKey: `key-${++keys}`,
    ...overrides,
  });
}

function countingExecutor(run: () => Promise<unknown> = async () => ({ sent: true })) {
  const calls: string[] = [];
  const executor: Executor = async (_payload, p) => {
    calls.push(p.id);
    return run();
  };
  return { calls, executors: { send_email: executor } };
}

describe("createProposal", () => {
  test("the same idempotency key returns the first proposal", async () => {
    const first = await proposal({ idempotencyKey: "dup" });
    const second = await proposal({ idempotencyKey: "dup", summary: "other" });
    expect(second.id).toBe(first.id);
    expect(second.summary).toBe("Email Marie");
  });

  test("publishes the new proposal on the bus", async () => {
    const seen: string[] = [];
    const stop = proposalBus.subscribe("changed", (p) => seen.push(p.id));
    const created = await proposal();
    stop();
    expect(seen).toEqual([created.id]);
  });
});

describe("decide", () => {
  test("edit then approve", async () => {
    const p = await proposal();
    const edited = await decide(db, p.id, userId, { event: "edit", payload: { to: "x@y.z" } });
    expect(edited).toMatchObject({ status: "edited", payload: { to: "x@y.z" } });
    expect((await decide(db, p.id, userId, { event: "approve" })).status).toBe("approved");
  });

  test("a terminal proposal throws", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "reject" });
    await expect(decide(db, p.id, userId, { event: "approve" })).rejects.toThrow(
      InvalidTransitionError,
    );
  });

  test("another user's proposal is not found", async () => {
    const p = await proposal();
    await expect(decide(db, p.id, "intruder", { event: "approve" })).rejects.toThrow(
      "Proposal not found",
    );
  });
});

describe("executeProposal", () => {
  test("a retry cannot execute twice", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor();

    const done = await executeProposal(db, p.id, executors);
    const retry = await executeProposal(db, p.id, executors);

    expect(calls).toEqual([p.id]);
    expect(done).toMatchObject({ status: "executed", result: { sent: true } });
    expect(retry.status).toBe("executed");
  });

  test("concurrent calls execute once", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor();
    await Promise.all([1, 2, 3].map(() => executeProposal(db, p.id, executors)));
    expect(calls).toHaveLength(1);
  });

  test("a throwing executor marks the proposal failed, and it is not retried", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    const { calls, executors } = countingExecutor(async () => {
      throw new Error("SMTP down");
    });
    expect(await executeProposal(db, p.id, executors)).toMatchObject({
      status: "failed",
      error: "SMTP down",
    });
    await executeProposal(db, p.id, executors);
    expect(calls).toHaveLength(1);
  });

  test("a pending proposal is never executed", async () => {
    const p = await proposal();
    const { calls, executors } = countingExecutor();
    expect((await executeProposal(db, p.id, executors)).status).toBe("pending");
    expect(calls).toHaveLength(0);
  });

  test("without an executor the proposal stays approved", async () => {
    const p = await proposal();
    await decide(db, p.id, userId, { event: "approve" });
    expect((await executeProposal(db, p.id, {})).status).toBe("approved");
  });
});
