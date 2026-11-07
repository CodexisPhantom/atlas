import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

export const proposalStatuses = [
  "pending",
  "edited",
  "approved",
  "rejected",
  "executed",
  "failed",
] as const;

export type ProposalStatus = (typeof proposalStatuses)[number];

/** The approval queue. Nothing outgoing happens until a proposal is approved. */
export const proposals = pgTable(
  "proposals",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Creating twice with the same key returns the first proposal. */
    idempotencyKey: text("idempotency_key").notNull().unique(),
    actionType: text("action_type").notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status", { enum: proposalStatuses }).notNull().default("pending"),
    /** Who proposed it: `chat`, `agent` or `user`. */
    actor: text("actor", { enum: ["chat", "agent", "user"] }).notNull(),
    /** Set once by the execution claim, so a retry cannot run the action twice. */
    executionStartedAt: timestamp("execution_started_at"),
    result: jsonb("result").$type<unknown>(),
    error: text("error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("proposals_userId_status_idx").on(table.userId, table.status)],
);
