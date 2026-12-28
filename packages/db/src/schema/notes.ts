import { customType, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { sql } from "drizzle-orm";

import { user } from "./auth";
import { calEvents } from "./calendar";
import { contacts } from "./contacts";
import { mailMessages } from "./mail";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/**
 * A user's own note. Each link is optional: a message, an event or a contact. Deleting the
 * linked row keeps the note and clears the link.
 */
export const notes = pgTable(
  "notes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    messageId: text("message_id").references(() => mailMessages.id, { onDelete: "set null" }),
    eventId: text("event_id").references(() => calEvents.id, { onDelete: "set null" }),
    contactId: text("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    /** Full-text index over the note content. `simple` config: notes mix languages. */
    search: tsvector("search").generatedAlwaysAs(
      sql`to_tsvector('simple', coalesce(content, ''))`,
    ),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("notes_userId_idx").on(table.userId),
    index("notes_messageId_idx").on(table.messageId),
    index("notes_eventId_idx").on(table.eventId),
    index("notes_contactId_idx").on(table.contactId),
    index("notes_search_idx").using("gin", table.search),
  ],
);
