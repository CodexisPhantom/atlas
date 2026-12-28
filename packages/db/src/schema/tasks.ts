import { date, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

export const taskPriorities = ["low", "medium", "high"] as const;
export type TaskPriority = (typeof taskPriorities)[number];

export const taskStatuses = ["open", "completed"] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export const taskSources = ["manual", "extracted", "chat"] as const;
export type TaskSource = (typeof taskSources)[number];

/** A task the user manages from the list or through chat proposals. */
export const tasks = pgTable(
  "tasks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    priority: text("priority", { enum: taskPriorities }).notNull().default("medium"),
    /** Calendar date as `YYYY-MM-DD`; null when the task has no deadline. */
    dueDate: date("due_date", { mode: "string" }),
    status: text("status", { enum: taskStatuses }).notNull().default("open"),
    source: text("source", { enum: taskSources }).notNull().default("manual"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("tasks_userId_status_idx").on(table.userId, table.status),
    index("tasks_userId_dueDate_idx").on(table.userId, table.dueDate),
  ],
);
