import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title"),
    /** AES-GCM sealed pseudonymization vault for mail values shown in this session. */
    vault: text("vault"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("chat_sessions_userId_idx").on(table.userId)],
);

/** User and assistant turns. Identity ids keep insertion order. Tool results live in chat_tool_calls. */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("chat_messages_sessionId_idx").on(table.sessionId)],
);

/** Every tool call the model made, with its arguments and result, for history and audit. */
export const chatToolCalls = pgTable(
  "chat_tool_calls",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    messageId: integer("message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    name: text("name").notNull(),
    arguments: jsonb("arguments").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<unknown>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("chat_tool_calls_messageId_idx").on(table.messageId)],
);
