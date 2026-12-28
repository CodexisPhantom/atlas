import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

export const aiFeatures = ["chat", "triage", "draft"] as const;
export type AIFeature = (typeof aiFeatures)[number];

/** One model call. Token counts are 0 when the provider reported none. Never holds text. */
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    feature: text("feature", { enum: aiFeatures }).notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("ai_usage_userId_createdAt_idx").on(table.userId, table.createdAt)],
);
