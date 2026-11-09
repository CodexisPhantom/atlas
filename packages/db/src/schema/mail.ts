import { boolean, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

export const mailProviders = ["gmail", "infomaniak"] as const;
export type MailProvider = (typeof mailProviders)[number];

/**
 * `ok` after a good session, `error` while retrying with backoff, `auth_failed` until the
 * user re-enters the app password. Disabled accounts keep their last status.
 */
export const mailAccountStatuses = ["pending", "ok", "error", "auth_failed"] as const;
export type MailAccountStatus = (typeof mailAccountStatuses)[number];

/** One IMAP/SMTP account. The app password is AES-256-GCM ciphertext, never plaintext. */
export const mailAccounts = pgTable(
  "mail_accounts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: mailProviders }).notNull(),
    email: text("email").notNull(),
    /** Login name. Usually the email address. */
    username: text("username").notNull(),
    /** `encryptSecret(password, key, "mail_accounts:<id>:password")`. */
    passwordEncrypted: text("password_encrypted").notNull(),
    imapHost: text("imap_host").notNull(),
    imapPort: integer("imap_port").notNull(),
    smtpHost: text("smtp_host").notNull(),
    smtpPort: integer("smtp_port").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status", { enum: mailAccountStatuses }).notNull().default("pending"),
    lastError: text("last_error"),
    /** Consecutive failures. Drives the backoff and resets on success. */
    failureCount: integer("failure_count").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at"),
    lastSuccessAt: timestamp("last_success_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("mail_accounts_userId_idx").on(table.userId)],
);
