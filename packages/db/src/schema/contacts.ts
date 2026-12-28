import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

/** Google CardDAV requires OAuth 2.0, so only Infomaniak is supported with an app password. */
export const cardProviders = ["infomaniak"] as const;
export type CardProvider = (typeof cardProviders)[number];

export const cardAccountStatuses = ["pending", "ok", "error", "auth_failed"] as const;
export type CardAccountStatus = (typeof cardAccountStatuses)[number];

/** One CardDAV account. The app password is AES-256-GCM ciphertext, never plaintext. */
export const cardAccounts = pgTable(
  "card_accounts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: cardProviders }).notNull(),
    /** CardDAV login. On Infomaniak this is the account initials and digits, not an email. */
    username: text("username").notNull(),
    /** `encryptSecret(password, key, "card_accounts:<id>:password")`. */
    passwordEncrypted: text("password_encrypted").notNull(),
    serverUrl: text("server_url").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status", { enum: cardAccountStatuses }).notNull().default("pending"),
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
  (table) => [index("card_accounts_userId_idx").on(table.userId)],
);

/**
 * One mirrored address book and its sync cursor. Written only when the name, token or
 * ctag moves, so an unchanged address book leaves this row alone.
 */
export const cardAddressBooks = pgTable(
  "card_address_books",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => cardAccounts.id, { onDelete: "cascade" }),
    href: text("href").notNull(),
    name: text("name").notNull(),
    /** CardDAV RFC 6578 sync token from the last REPORT. */
    syncToken: text("sync_token"),
    ctag: text("ctag"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [unique("card_address_books_account_href_uq").on(table.accountId, table.href)],
);

export type ContactEmail = { value: string; type?: string };
export type ContactPhone = { value: string; type?: string };

/**
 * A contact mirrored from a provider. The unique key includes the provider and account so
 * the same server href on two accounts stays two rows and upserts are idempotent.
 */
export const contacts = pgTable(
  "contacts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    provider: text("provider", { enum: cardProviders }).notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => cardAccounts.id, { onDelete: "cascade" }),
    addressBook: text("address_book").notNull(),
    /** CardDAV resource href. */
    externalId: text("external_id").notNull(),
    etag: text("etag"),
    uid: text("uid"),
    displayName: text("display_name"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    organization: text("organization"),
    emails: jsonb("emails").$type<ContactEmail[]>().notNull(),
    phones: jsonb("phones").$type<ContactPhone[]>().notNull(),
    notes: text("notes"),
    vcard: text("vcard").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("contacts_provider_account_external_uq").on(
      table.provider,
      table.accountId,
      table.externalId,
    ),
    index("contacts_account_addressBook_idx").on(table.accountId, table.addressBook),
  ],
);
