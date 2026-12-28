import type { Database } from "@atlas/db";
import { tasks } from "@atlas/db/schema/tasks";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import type { Context } from "../context";
import { createTestDb } from "../test-db";
import { tasksRouter } from "./tasks";

let db: Database;
const userId = "u1";
const key = new Uint8Array(32).fill(4);

beforeAll(async () => {
  db = await createTestDb(userId);
});

const contextFor = (id = userId) =>
  ({
    session: { user: { id } },
    db,
    encryptionKey: key,
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

describe("tasks router", () => {
  test("creates, lists, completes and reopens tasks for the caller", async () => {
    const created = await call(
      tasksRouter.create,
      { title: "Call Paul", priority: "high", dueDate: "2027-01-01" },
      { context: contextFor(), path: ["tasks", "create"] },
    );
    expect(created).toMatchObject({
      title: "Call Paul",
      priority: "high",
      dueDate: "2027-01-01",
      status: "open",
      source: "manual",
    });

    const listed = await call(tasksRouter.list, undefined, {
      context: contextFor(),
      path: ["tasks", "list"],
    });
    expect(listed.map((task) => task.id)).toContain(created.id);

    const completed = await call(
      tasksRouter.complete,
      { id: created.id },
      { context: contextFor(), path: ["tasks", "complete"] },
    );
    expect(completed).toMatchObject({ id: created.id, status: "completed" });
    expect(completed.completedAt).not.toBeNull();

    const open = await call(tasksRouter.list, undefined, {
      context: contextFor(),
      path: ["tasks", "list"],
    });
    expect(open.some((task) => task.id === created.id)).toBe(false);
    const all = await call(
      tasksRouter.list,
      { status: "all" },
      { context: contextFor(), path: ["tasks", "list"] },
    );
    expect(all.some((task) => task.id === created.id)).toBe(true);

    const reopened = await call(
      tasksRouter.reopen,
      { id: created.id },
      { context: contextFor(), path: ["tasks", "reopen"] },
    );
    expect(reopened).toMatchObject({ id: created.id, status: "open", completedAt: null });
  });

  test("rejects invalid task payloads and foreign task ids", async () => {
    await expect(
      call(
        tasksRouter.create,
        { title: "   ", priority: "medium", dueDate: null },
        { context: contextFor(), path: ["tasks", "create"] },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      call(
        tasksRouter.create,
        { title: "Bad date", priority: "medium", dueDate: "2026-02-30" },
        { context: contextFor(), path: ["tasks", "create"] },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const created = await call(
      tasksRouter.create,
      { title: "Owned", priority: "medium", dueDate: null },
      { context: contextFor(), path: ["tasks", "create"] },
    );
    await expect(
      call(
        tasksRouter.complete,
        { id: created.id },
        { context: contextFor("u2"), path: ["tasks", "complete"] },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(
        tasksRouter.reopen,
        { id: "missing" },
        { context: contextFor(), path: ["tasks", "reopen"] },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("foreign task access is denied and audited", async () => {
    const created = await call(
      tasksRouter.create,
      { title: "Private", priority: "medium", dueDate: null },
      { context: contextFor(), path: ["tasks", "create"] },
    );
    const captured = mockAudit();
    try {
      await expect(
        call(
          tasksRouter.complete,
          { id: created.id },
          { context: contextFor("u2"), path: ["tasks", "complete"] },
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      captured.assertAudit({
        action: "atlas.AUTH_DENIED",
        outcome: "denied",
        actor: { type: "user", id: "u2" },
        target: { id: created.id, kind: "task" },
      });
    } finally {
      captured.restore();
    }
  });

  test("lists completed tasks newest completion first", async () => {
    const first = await call(
      tasksRouter.create,
      { title: "Done first", priority: "medium", dueDate: null },
      { context: contextFor(), path: ["tasks", "create"] },
    );
    const second = await call(
      tasksRouter.create,
      { title: "Done second", priority: "high", dueDate: "2027-01-01" },
      { context: contextFor(), path: ["tasks", "create"] },
    );
    await call(
      tasksRouter.complete,
      { id: first.id },
      { context: contextFor(), path: ["tasks", "complete"] },
    );
    await call(
      tasksRouter.complete,
      { id: second.id },
      { context: contextFor(), path: ["tasks", "complete"] },
    );
    await db
      .update(tasks)
      .set({ completedAt: new Date("2026-12-01T10:00:00Z") })
      .where(eq(tasks.id, first.id));
    await db
      .update(tasks)
      .set({ completedAt: new Date("2026-12-02T10:00:00Z") })
      .where(eq(tasks.id, second.id));
    const completed = await call(
      tasksRouter.list,
      { status: "completed" },
      { context: contextFor(), path: ["tasks", "list"] },
    );
    const ids = completed.map((task) => task.id);
    expect(ids).toContain(first.id);
    expect(ids).toContain(second.id);
    expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));
  });
});
