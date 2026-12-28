import type { Database } from "@atlas/db";
import { tasks, type TaskPriority, type TaskSource, type TaskStatus } from "@atlas/db/schema/tasks";
import { and, desc, eq, sql } from "drizzle-orm";

export type Task = typeof tasks.$inferSelect;
export type TaskStatusFilter = TaskStatus | "all";

export class TaskNotFoundError extends Error {
  constructor() {
    super("Task not found");
  }
}

export class TaskCompletedError extends Error {
  constructor(title: string) {
    super(`Task "${title}" is already completed.`);
  }
}

export type NewTask = {
  userId: string;
  title: string;
  priority?: TaskPriority;
  dueDate?: string | null;
  source?: TaskSource;
};

/**
 * Open tasks ordered by due date (undated last), then priority, then creation time.
 * Completed tasks are ordered by completion time, newest first.
 */
export function listTasks(db: Database, userId: string, status: TaskStatusFilter = "open") {
  const order =
    status === "completed"
      ? [sql`${tasks.completedAt} desc nulls last`, desc(tasks.createdAt)]
      : [
          sql`${tasks.dueDate} asc nulls last`,
          sql`case ${tasks.priority} when 'high' then 0 when 'medium' then 1 else 2 end`,
          desc(tasks.createdAt),
        ];
  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.userId, userId), status === "all" ? undefined : eq(tasks.status, status)))
    .orderBy(...order);
}

export async function createTask(db: Database, input: NewTask): Promise<Task> {
  const [created] = await db
    .insert(tasks)
    .values({
      userId: input.userId,
      title: input.title,
      priority: input.priority ?? "medium",
      dueDate: input.dueDate ?? null,
      source: input.source ?? "manual",
    })
    .returning();
  return created!;
}

export async function setTaskStatus(
  db: Database,
  id: string,
  userId: string,
  status: TaskStatus,
): Promise<Task> {
  if (status === "completed") {
    const [updated] = await db
      .update(tasks)
      .set({ status, completedAt: new Date() })
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId), eq(tasks.status, "open")))
      .returning();
    if (updated) return updated;
    const [existing] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId)));
    if (!existing) throw new TaskNotFoundError();
    return existing;
  }
  const [updated] = await db
    .update(tasks)
    .set({ status, completedAt: null })
    .where(and(eq(tasks.id, id), eq(tasks.userId, userId)))
    .returning();
  if (!updated) throw new TaskNotFoundError();
  return updated;
}

export async function setTaskPriority(
  db: Database,
  id: string,
  userId: string,
  priority: TaskPriority,
): Promise<Task> {
  const [updated] = await db
    .update(tasks)
    .set({ priority })
    .where(and(eq(tasks.id, id), eq(tasks.userId, userId), eq(tasks.status, "open")))
    .returning();
  if (!updated) {
    const [existing] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId)));
    if (!existing) throw new TaskNotFoundError();
    throw new TaskCompletedError(existing.title);
  }
  return updated;
}

export async function setTaskDueDate(
  db: Database,
  id: string,
  userId: string,
  dueDate: string | null,
): Promise<Task> {
  const [updated] = await db
    .update(tasks)
    .set({ dueDate })
    .where(and(eq(tasks.id, id), eq(tasks.userId, userId), eq(tasks.status, "open")))
    .returning();
  if (!updated) {
    const [existing] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId)));
    if (!existing) throw new TaskNotFoundError();
    throw new TaskCompletedError(existing.title);
  }
  return updated;
}
