import {
  boolean,
  foreignKey,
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

/**
 * Only Infomaniak: Google Calendar's CalDAV API requires OAuth 2.0 and rejects Basic
 * authentication with an app password (HTTP 401), per its current developer guide.
 */
export const calProviders = ["infomaniak"] as const;
export type CalProvider = (typeof calProviders)[number];

/** Same states as mail: `auth_failed` waits for a new app password, others retry with backoff. */
export const calAccountStatuses = ["pending", "ok", "error", "auth_failed"] as const;
export type CalAccountStatus = (typeof calAccountStatuses)[number];

/** One CalDAV account. The app password is AES-256-GCM ciphertext, never plaintext. */
export const calAccounts = pgTable(
  "cal_accounts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: calProviders }).notNull(),
    email: text("email").notNull(),
    /** CalDAV login name. Infomaniak uses the short account id, not the email address. */
    username: text("username").notNull(),
    /** `encryptSecret(password, key, "cal_accounts:<id>:password")`. */
    passwordEncrypted: text("password_encrypted").notNull(),
    /** CalDAV server root. Principal and calendar home are discovered from it. */
    serverUrl: text("server_url").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status", { enum: calAccountStatuses }).notNull().default("pending"),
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
  (table) => [index("cal_accounts_userId_idx").on(table.userId)],
);

/** One discovered calendar collection. The href is the collection URL used for REPORT and PUT. */
export const calCalendars = pgTable(
  "cal_calendars",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => calAccounts.id, { onDelete: "cascade" }),
    href: text("href").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    /** Provider colour as returned, e.g. `#2E7D32FF`. */
    color: text("color"),
    /** Calendar components such as `VEVENT`. Empty when the server does not advertise the set. */
    supportedComponents: text("supported_components").array().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("cal_calendars_account_href_uq").on(table.accountId, table.href),
    unique("cal_calendars_account_id_uq").on(table.accountId, table.id),
    index("cal_calendars_accountId_idx").on(table.accountId),
  ],
);

export type CalOrganizer = { email?: string; name?: string };

/**
 * One expanded event occurrence. Recurring series are stored per instance, keyed by
 * `externalId` (`uid` for a single event, `uid#recurrenceId` for a recurring instance).
 */
export const calEvents = pgTable(
  "cal_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => calAccounts.id, { onDelete: "cascade" }),
    calendarId: text("calendar_id").notNull(),
    externalId: text("external_id").notNull(),
    uid: text("uid").notNull(),
    /** Original occurrence start (ISO) for an expanded recurring instance. Null on a single event. */
    recurrenceId: text("recurrence_id"),
    /** Resource URL of the VEVENT that carried the event. */
    resourceHref: text("resource_href").notNull(),
    summary: text("summary"),
    description: text("description"),
    location: text("location"),
    status: text("status"),
    start: timestamp("start").notNull(),
    end: timestamp("end").notNull(),
    allDay: boolean("all_day").notNull().default(false),
    /** True when the event has TRANSP:TRANSPARENT (free), so it does not block a period. */
    transparent: boolean("transparent").notNull().default(false),
    /** True when the occurrence belongs to a recurring series. */
    recurring: boolean("recurring").notNull().default(false),
    organizer: jsonb("organizer").$type<CalOrganizer>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("cal_events_calendar_external_uq").on(table.calendarId, table.externalId),
    index("cal_events_account_start_idx").on(table.accountId, table.start),
    index("cal_events_calendar_start_idx").on(table.calendarId, table.start),
    index("cal_events_organizer_email_idx").on(sql`atlas_normalize_email(organizer ->> 'email')`),
    foreignKey({
      columns: [table.accountId, table.calendarId],
      foreignColumns: [calCalendars.accountId, calCalendars.id],
      name: "cal_events_account_calendar_fkey",
    }).onDelete("cascade"),
  ],
);

/** Attendees of one mirrored event occurrence. */
export const calEventAttendees = pgTable(
  "cal_event_attendees",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => calEvents.id, { onDelete: "cascade" }),
    email: text("email"),
    name: text("name"),
    role: text("role"),
    /** iCalendar PARTSTAT: NEEDS-ACTION, ACCEPTED, DECLINED, TENTATIVE. */
    status: text("status"),
  },
  (table) => [
    index("cal_event_attendees_eventId_idx").on(table.eventId),
    index("cal_event_attendees_email_idx").on(sql`atlas_normalize_email(email)`),
  ],
);

/**
 * Per-calendar sync bookkeeping. Written only when the calendar's event set changed or on
 * the first run, so an unchanged sync leaves the row alone.
 */
export const calSyncState = pgTable(
  "cal_sync_state",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => calAccounts.id, { onDelete: "cascade" }),
    calendarId: text("calendar_id").notNull(),
    lastRunAt: timestamp("last_run_at").notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("cal_sync_state_calendar_uq").on(table.calendarId),
    index("cal_sync_state_accountId_idx").on(table.accountId),
    foreignKey({
      columns: [table.accountId, table.calendarId],
      foreignColumns: [calCalendars.accountId, calCalendars.id],
      name: "cal_sync_state_account_calendar_fkey",
    }).onDelete("cascade"),
  ],
);
