import type { Database } from "@atlas/db";
import { tasks } from "@atlas/db/schema/tasks";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import { decide, executeProposal, getProposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import type { Context } from "../context";
import { createTestDb } from "../test-db";
import { approvalsRouter } from "../routers/approvals";
import { tasksRouter } from "../routers/tasks";
import { createTasksCapability } from "./capability";

let db: Database;
let registry: CapabilityRegistry;
let tools: Record<string, Tool>;
const userId = "u1";
const key = new Uint8Array(32).fill(9);
// Monday 28 December 2026, 10:00 UTC.
const now = () => new Date("2026-12-28T10:00:00Z");
let calls = 0;

beforeAll(async () => {
  db = await createTestDb(userId);
  registry = createCapabilityRegistry({ db, encryptionKey: key, now });
  const list = createChatTools({ db, userId, sessionId: "s1", registry });
  tools = Object.fromEntries(list.map((tool) => [tool.definition.name, tool]));
});

function run(name: string, args: Record<string, unknown>, callId?: string) {
  const id = callId ?? `call-${++calls}`;
  return tools[name]!.run(args, { id, name, arguments: args }) as Promise<any>;
}

async function approve(id: string) {
  await decide(db, id, userId, { event: "approve" });
  return executeProposal(db, id, registry.executors());
}

const context = () =>
  ({
    session: { user: { id: userId } },
    db,
    encryptionKey: key,
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

describe("task capability", () => {
  test("registers the task tools and proposal types", () => {
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining([
        "list_tasks",
        "create_task",
        "prioritize_task",
        "set_task_due_date",
        "complete_task",
      ]),
    );
    for (const actionType of [
      "create_task",
      "prioritize_task",
      "set_task_due_date",
      "complete_task",
    ]) {
      expect(registry.proposalType(actionType)).toBeDefined();
      expect(registry.executors()[actionType]).toBeFunction();
    }
  });

  test("a reminder sentence becomes a proposal, then one task after approval", async () => {
    const before = await call(tasksRouter.list, undefined, { context: context() });
    const proposal = await run("create_task", {
      sentence: "remind me to call Paul Friday, high priority",
    });
    expect(proposal).toMatchObject({
      actionType: "create_task",
      status: "pending",
      actor: "chat",
      payload: { title: "Call Paul", priority: "high", dueDate: "2027-01-01" },
    });
    expect(registry.preview("create_task", proposal.payload)).toBe(
      "Title: Call Paul\nPriority: high\nDue date: 2027-01-01",
    );

    // Nothing is written before approval.
    expect((await call(tasksRouter.list, undefined, { context: context() })).length).toBe(
      before.length,
    );
    expect((await run("list_tasks", {})).tasks).toEqual([]);

    const done = await approve(proposal.id);
    expect(done).toMatchObject({
      status: "executed",
      result: {
        title: "Call Paul",
        priority: "high",
        dueDate: "2027-01-01",
        status: "open",
        source: "chat",
      },
    });

    const listed = await call(tasksRouter.list, undefined, { context: context() });
    expect(listed.map((task) => task.title)).toEqual(["Call Paul"]);
    expect(listed[0]).toMatchObject({
      priority: "high",
      dueDate: "2027-01-01",
      status: "open",
      source: "chat",
    });
    expect((await run("list_tasks", {})).tasks).toEqual([
      expect.objectContaining({ id: listed[0]!.id, title: "Call Paul", priority: "high" }),
    ]);
  });

  test("a replayed create call maps to the same proposal", async () => {
    const first = await run("create_task", { title: "Water plants" }, "replay-1");
    const second = await run("create_task", { title: "Water plants" }, "replay-1");
    expect(second.id).toBe(first.id);
  });

  test("reads explicit title, due and priority arguments", async () => {
    const proposal = await run("create_task", {
      title: "Prepare slides",
      priority: "low",
      due: "next Friday",
    });
    expect(proposal.payload).toEqual({
      title: "Prepare slides",
      priority: "low",
      dueDate: "2027-01-01",
    });
  });

  test("combines a sentence with explicit fields and keeps explicit titles intact", async () => {
    const combined = await run("create_task", {
      sentence: "call Paul Friday",
      priority: "high",
      due: "tomorrow",
    });
    expect(combined.payload).toEqual({
      title: "Call Paul",
      priority: "high",
      dueDate: "2026-12-29",
    });
    const explicitTitle = await run("create_task", {
      title: "Watch Friday movie",
      priority: "low",
      due: "tomorrow",
    });
    expect(explicitTitle.payload).toEqual({
      title: "Watch Friday movie",
      priority: "low",
      dueDate: "2026-12-29",
    });
    const emptyDue = await run("create_task", { sentence: "call Paul tomorrow", due: "" });
    expect(emptyDue.payload).toEqual({
      title: "Call Paul",
      priority: "medium",
      dueDate: "2026-12-29",
    });
    const blankDue = await run("create_task", { title: "Call Paul", due: "   " });
    expect(blankDue.payload).toEqual({
      title: "Call Paul",
      priority: "medium",
      dueDate: null,
    });
  });

  test("resolves relative dates in the chat client's time zone", async () => {
    const localRegistry = createCapabilityRegistry({
      db,
      encryptionKey: key,
      now: () => new Date("2026-12-28T23:30:00Z"),
    });
    const localTools = Object.fromEntries(
      createChatTools({
        db,
        userId,
        sessionId: "tz",
        registry: localRegistry,
        timeZone: "Europe/Zurich",
      }).map((tool) => [tool.definition.name, tool]),
    ) as Record<string, Tool>;
    const proposal = (await localTools.create_task!.run(
      { sentence: "remind me to call Paul today" },
      { id: "tz-1", name: "create_task", arguments: {} },
    )) as { payload: { dueDate: string } };
    expect(proposal.payload.dueDate).toBe("2026-12-29");
  });

  test("reads the clock once per create_task call", async () => {
    let clockCalls = 0;
    const localRegistry = createCapabilityRegistry({
      db,
      encryptionKey: key,
      now: () => {
        clockCalls++;
        return new Date("2026-12-28T10:00:00Z");
      },
    });
    const localTools = Object.fromEntries(
      createChatTools({ db, userId, sessionId: "clock", registry: localRegistry }).map((tool) => [
        tool.definition.name,
        tool,
      ]),
    ) as Record<string, Tool>;
    const proposal = (await localTools.create_task!.run(
      { sentence: "call Paul Friday", due: "tomorrow" },
      { id: "clock-1", name: "create_task", arguments: {} },
    )) as { payload: { dueDate: string } };
    expect(clockCalls).toBe(1);
    expect(proposal.payload.dueDate).toBe("2026-12-29");
  });

  test("rejects long titles, undocumented aliases and invalid input without proposing", async () => {
    const before = (await run("list_proposals", {})).proposals.length;
    const long = await run("create_task", { title: "x".repeat(501) });
    expect(long.error).toContain("Invalid task");
    expect((await run("create_task", { text: "Call Paul" })).error).toContain(
      "Provide a sentence or a title",
    );
    expect((await run("list_proposals", {})).proposals).toHaveLength(before);

    const created = await run("create_task", { title: "Alias check" });
    const executed = await approve(created.id);
    const taskId = (executed.result as { id: string }).id;
    expect((await run("prioritize_task", { id: taskId, priority: "high" })).error).toEqual(
      "Provide taskId, or the task title.",
    );
    expect((await run("set_task_due_date", { taskId, dueDate: "2026-12-30" })).error).toBe(
      "Provide due.",
    );
    expect((await run("complete_task", { id: taskId })).error).toEqual(
      "Provide taskId, or the task title.",
    );
  });

  test("reports unreadable due dates and invalid priorities without proposing", async () => {
    const before = (await run("list_proposals", {})).proposals.length;
    expect((await run("create_task", { title: "Call", due: "someday" })).error).toContain(
      "Could not read the due date",
    );
    expect((await run("create_task", { title: "Call", priority: "extreme" })).error).toContain(
      "priority must be one of",
    );
    expect((await run("create_task", {})).error).toContain("Provide a sentence or a title");
    expect((await run("list_proposals", {})).proposals).toHaveLength(before);
  });

  test("prioritizes, reschedules and completes a task through proposals", async () => {
    const created = await run("create_task", { title: "Send invoice", due: "2026-12-30" });
    const executed = await approve(created.id);
    const taskId = (executed.result as { id: string }).id;

    const priority = await run("prioritize_task", { taskId, priority: "high" });
    expect(priority).toMatchObject({
      actionType: "prioritize_task",
      status: "pending",
      payload: { taskId, priority: "high", title: "Send invoice" },
    });
    expect(registry.preview("prioritize_task", priority.payload)).toBe(
      'Set priority of "Send invoice" to high',
    );
    await approve(priority.id);
    let listed = await call(tasksRouter.list, undefined, { context: context() });
    expect(listed.find((task) => task.id === taskId)?.priority).toBe("high");

    const due = await run("set_task_due_date", { taskId, due: "tomorrow" });
    expect(due.payload).toEqual({
      taskId,
      title: "Send invoice",
      dueDate: "2026-12-29",
    });
    expect(registry.preview("set_task_due_date", due.payload)).toBe(
      'Set due date of "Send invoice" to 2026-12-29',
    );
    await approve(due.id);
    listed = await call(tasksRouter.list, undefined, { context: context() });
    expect(listed.find((task) => task.id === taskId)?.dueDate).toBe("2026-12-29");

    const cleared = await run("set_task_due_date", { taskId, due: "none" });
    expect(cleared.payload).toMatchObject({ dueDate: null });
    expect(registry.preview("set_task_due_date", cleared.payload)).toBe(
      'Clear due date of "Send invoice"',
    );
    await approve(cleared.id);

    // Resolve by title when the model does not have the id.
    const complete = await run("complete_task", { title: "Send invoice" });
    expect(complete).toMatchObject({
      actionType: "complete_task",
      status: "pending",
      payload: { taskId, title: "Send invoice" },
    });
    expect(registry.preview("complete_task", complete.payload)).toBe(
      'Complete task "Send invoice"',
    );
    const completed = await approve(complete.id);
    expect(completed).toMatchObject({
      status: "executed",
      result: { id: taskId, status: "completed" },
    });

    const open = await call(tasksRouter.list, undefined, { context: context() });
    expect(open.some((task) => task.id === taskId)).toBe(false);
    const all = await run("list_tasks", { status: "all" });
    expect(all.tasks.find((task: { id: string }) => task.id === taskId)).toMatchObject({
      status: "completed",
    });
    expect((await run("complete_task", { taskId })).error).toContain("already completed");
    expect((await run("complete_task", { taskId: "missing" })).error).toContain("not found");
  });

  test("sorts the list by due date, then priority, with undated tasks last", async () => {
    const entries = [
      { title: "Sort undated high", priority: "high", due: undefined },
      { title: "Sort later low", priority: "low", due: "2027-02-10" },
      { title: "Sort earlier low", priority: "low", due: "2027-02-01" },
      { title: "Sort earlier high", priority: "high", due: "2027-02-01" },
      { title: "Sort earlier medium", priority: "medium", due: "2027-02-01" },
    ];
    for (const entry of entries) {
      const proposal = await run("create_task", entry);
      await approve(proposal.id);
    }
    const listed = await call(tasksRouter.list, undefined, { context: context() });
    const sorted = listed.map((task) => task.title);
    expect(sorted.indexOf("Sort earlier high")).toBeLessThan(sorted.indexOf("Sort earlier medium"));
    expect(sorted.indexOf("Sort earlier medium")).toBeLessThan(sorted.indexOf("Sort earlier low"));
    expect(sorted.indexOf("Sort earlier low")).toBeLessThan(sorted.indexOf("Sort later low"));
    expect(sorted.indexOf("Sort later low")).toBeLessThan(sorted.indexOf("Sort undated high"));
  });

  test("the approvals router approves a task proposal and creates it", async () => {
    const proposal = await run("create_task", { title: "Router approved" });
    const stored = await getProposal(db, proposal.id, userId);
    const approved = await call(
      approvalsRouter.approve,
      { id: proposal.id, updatedAt: stored.updatedAt },
      { context: context(), path: ["approvals", "approve"] },
    );
    expect(approved).toMatchObject({
      status: "executed",
      preview: "Title: Router approved\nPriority: medium\nDue date: none",
    });
  });

  test("a foreign user's task cannot be proposed for change or completion", async () => {
    const created = await run("create_task", { title: "Private task" });
    const executed = await approve(created.id);
    const taskId = (executed.result as { id: string }).id;

    const otherRegistry = createCapabilityRegistry({ db, encryptionKey: key, now });
    const other = createTasksCapability({ db, registry: otherRegistry, now });
    const otherTools = Object.fromEntries(
      other.tools!({ db, userId: "u2", sessionId: "s2", registry: otherRegistry })!.map((tool) => [
        tool.definition.name,
        tool,
      ]),
    );
    const captured = mockAudit();
    try {
      const result = await otherTools.complete_task!.run(
        { taskId },
        { id: "foreign-1", name: "complete_task", arguments: { taskId } },
      );
      expect(result).toEqual({ error: expect.stringContaining("not found") });
      captured.assertAudit({
        action: "atlas.AUTH_DENIED",
        outcome: "denied",
        actor: { type: "agent", id: "chat" },
        target: { id: taskId, kind: "task" },
      });
    } finally {
      captured.restore();
    }
  });

  test("PROPOSAL_EXECUTED audits task metadata without the title", async () => {
    const captured = mockAudit();
    try {
      const proposal = await run("create_task", { title: "Call the secret clinic" });
      const executed = await approve(proposal.id);
      const result = executed.result as { id: string };
      const event = captured.assertAudit({
        action: "atlas.PROPOSAL_EXECUTED",
        outcome: "success",
      });
      const audited = event.changes as { after?: { result?: Record<string, unknown> } };
      expect(audited.after?.result).toEqual({
        id: result.id,
        priority: "medium",
        dueDate: null,
        status: "open",
        source: "chat",
      });
      expect(JSON.stringify(event)).not.toContain("secret clinic");
    } finally {
      captured.restore();
    }
  });

  test("stale proposals do not overwrite completion or mutate a completed task", async () => {
    const created = await run("create_task", {
      title: "Stale task",
      priority: "medium",
      due: "2026-12-30",
    });
    const executed = await approve(created.id);
    const taskId = (executed.result as { id: string }).id;
    const staleComplete = await run("complete_task", { taskId });
    const stalePriority = await run("prioritize_task", { taskId, priority: "high" });
    const staleDue = await run("set_task_due_date", { taskId, due: "2027-01-05" });

    const completed = await call(
      tasksRouter.complete,
      { id: taskId },
      { context: context(), path: ["tasks", "complete"] },
    );
    expect(completed.completedAt).not.toBeNull();
    const completedAt = completed.completedAt!.getTime();

    const done = await approve(staleComplete.id);
    expect(done).toMatchObject({ status: "executed", result: { id: taskId, status: "completed" } });
    const priority = await approve(stalePriority.id);
    expect(priority).toMatchObject({ status: "failed" });
    expect(priority.error).toContain("already completed");
    const due = await approve(staleDue.id);
    expect(due).toMatchObject({ status: "failed" });
    expect(due.error).toContain("already completed");

    const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(row).toMatchObject({ status: "completed", priority: "medium", dueDate: "2026-12-30" });
    expect(row!.completedAt!.getTime()).toBe(completedAt);
  });

  test("approving a proposal for a deleted task fails cleanly", async () => {
    const created = await run("create_task", { title: "Deleted task" });
    const executed = await approve(created.id);
    const taskId = (executed.result as { id: string }).id;
    const stale = await run("complete_task", { taskId });
    await db.delete(tasks).where(eq(tasks.id, taskId));
    const result = await approve(stale.id);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.error).toContain("Task not found");
  });
});
