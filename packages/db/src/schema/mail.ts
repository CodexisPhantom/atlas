import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { sql } from "drizzle-orm";

import { user } from "./auth";
import { tsvector } from "./columns";

/** pgvector column without a fixed dimension, so the embedding model can change. Sent as `[1,2,3]`. */
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (value) => `[${value.join(",")}]`,
  fromDriver: (value) => JSON.parse(value) as number[],
});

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

/**
 * Where the last sync of one folder stopped. Written only when the cursor moves, so an
 * unchanged folder leaves this row alone.
 */
export const syncState = pgTable(
  "sync_state",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => mailAccounts.id, { onDelete: "cascade" }),
    folder: text("folder").notNull(),
    uidValidity: text("uid_validity").notNull(),
    lastUid: integer("last_uid").notNull(),
    /** Text: a CONDSTORE modseq is 64-bit. */
    highestModseq: text("highest_modseq"),
    lastRunAt: timestamp("last_run_at").notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [unique("sync_state_account_folder_uq").on(table.accountId, table.folder)],
);

export const triageCategories = ["actionable", "fyi", "newsletter", "noise"] as const;
export type TriageCategory = (typeof triageCategories)[number];

/** A conversation as mirrored from the provider. Triage columns stay null until the model ran. */
export const mailThreads = pgTable(
  "mail_threads",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => mailAccounts.id, { onDelete: "cascade" }),
    /** Provider thread id, else the root Message-ID. */
    externalId: text("external_id").notNull(),
    subject: text("subject"),
    lastMessageAt: timestamp("last_message_at"),
    triageCategory: text("triage_category", { enum: triageCategories }),
    /** Priority 0-100. Higher is more urgent. */
    triageScore: integer("triage_score"),
    summary: text("summary"),
    triagedAt: timestamp("triaged_at"),
    /** Pseudonymization vault (placeholder <-> real value), AES-GCM sealed. Never sent to a model. */
    vault: text("vault"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("mail_threads_account_external_uq").on(table.accountId, table.externalId),
    index("mail_threads_account_lastMessageAt_idx").on(table.accountId, table.lastMessageAt),
  ],
);

export type MailParty = { name?: string; address?: string };
export type MailAttachment = {
  partId: string;
  filename?: string;
  contentType: string;
  size?: number;
};

/** One message's headers, flags, labels and attachment metadata, plus its plain-text body once backfilled. */
export const mailMessages = pgTable(
  "mail_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => mailAccounts.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => mailThreads.id, { onDelete: "cascade" }),
    /** Provider email id, else `folder:uidValidity:uid`. */
    externalId: text("external_id").notNull(),
    folder: text("folder").notNull(),
    uid: integer("uid").notNull(),
    uidValidity: text("uid_validity").notNull(),
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    subject: text("subject"),
    from: jsonb("from").$type<MailParty[]>().notNull(),
    to: jsonb("to").$type<MailParty[]>().notNull(),
    cc: jsonb("cc").$type<MailParty[]>().notNull(),
    date: timestamp("date"),
    flags: text("flags").array().notNull(),
    labels: text("labels").array().notNull(),
    size: integer("size"),
    attachments: jsonb("attachments").$type<MailAttachment[]>().notNull(),
    /** Plain text, capped. Null until backfilled; "" when the body is gone or empty. */
    bodyText: text("body_text"),
    /** First ~200 characters of `bodyText`, whitespace collapsed. */
    snippet: text("snippet"),
    /** Normalized participant addresses from From, To and Cc, sorted and deduplicated. */
    participants: text("participants")
      .array()
      .generatedAlwaysAs(
        sql`atlas_mail_participants(coalesce("from", '[]'::jsonb) || coalesce("to", '[]'::jsonb) || coalesce("cc", '[]'::jsonb))`,
      ),
    /** Latest display name per normalized participant address on this message. */
    participantNames: jsonb("participant_names").generatedAlwaysAs(
      sql`atlas_mail_participant_names(coalesce("from", '[]'::jsonb) || coalesce("to", '[]'::jsonb) || coalesce("cc", '[]'::jsonb))`,
    ),
    /** Full-text index of subject (weight A) and body (B). `simple` config: mail mixes languages. */
    search: tsvector("search").generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce(subject, '')), 'A') || setweight(to_tsvector('simple', coalesce(body_text, '')), 'B')`,
    ),
    /** Null until embedded. Scanned exactly by cosine distance, no ANN index: a mailbox is small. */
    embedding: vector("embedding"),
    /** Model that produced `embedding`. Vectors of different models are never compared. */
    embeddingModel: text("embedding_model"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("mail_messages_account_external_uq").on(table.accountId, table.externalId),
    index("mail_messages_threadId_idx").on(table.threadId),
    index("mail_messages_account_folder_idx").on(table.accountId, table.folder),
    index("mail_messages_participants_idx").using("gin", table.participants),
    index("mail_messages_search_idx").using("gin", table.search),
  ],
);
