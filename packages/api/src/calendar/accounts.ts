import type { Database } from "@atlas/db";
import { calAccounts, type CalProvider } from "@atlas/db/schema/calendar";
import { decryptSecret, encryptSecret } from "@atlas/db/secret";
import { and, eq, getColumns } from "drizzle-orm";

import { backoffDelay, normalizeAppPassword } from "../connector-utils";
import {
  calPresets,
  calendarErrorMessage,
  isCalDavAuthError,
  openCalDavConnector,
  type CalDavCalendar,
  type CalDavConnectionConfig,
  type CalDavConnector,
} from "./connector";

const { passwordEncrypted: _, ...publicColumns } = getColumns(calAccounts);

/** An account as surfaces see it: no credential, not even ciphertext. */
export type CalendarAccount = Omit<typeof calAccounts.$inferSelect, "passwordEncrypted">;

export class CalendarAccountNotFoundError extends Error {
  constructor() {
    super("Calendar account not found");
  }
}

export class CalendarAccountDisabledError extends Error {
  constructor() {
    super("Calendar account is disabled");
  }
}

const aad = (id: string) => `cal_accounts:${id}:password`;

export function listCalendarAccounts(db: Database, userId: string): Promise<CalendarAccount[]> {
  return db
    .select(publicColumns)
    .from(calAccounts)
    .where(eq(calAccounts.userId, userId))
    .orderBy(calAccounts.createdAt);
}

export async function createCalendarAccount(
  db: Database,
  key: Uint8Array,
  input: {
    userId: string;
    provider: CalProvider;
    email: string;
    username: string;
    password: string;
  },
): Promise<CalendarAccount> {
  const id = crypto.randomUUID();
  const username = input.username.trim();
  if (!username) throw new Error("CalDAV username is required");
  const [account] = await db
    .insert(calAccounts)
    .values({
      id,
      userId: input.userId,
      provider: input.provider,
      email: input.email,
      username,
      passwordEncrypted: encryptSecret(normalizeAppPassword(input.password), key, aad(id)),
      serverUrl: calPresets[input.provider].serverUrl,
    })
    .returning(publicColumns);
  return account!;
}

async function update(
  db: Database,
  id: string,
  userId: string,
  values: Partial<typeof calAccounts.$inferInsert>,
): Promise<CalendarAccount> {
  const [account] = await db
    .update(calAccounts)
    .set(values)
    .where(and(eq(calAccounts.id, id), eq(calAccounts.userId, userId)))
    .returning(publicColumns);
  if (!account) throw new CalendarAccountNotFoundError();
  return account;
}

/** Updates the session outcome only while the password of that session is still current. */
async function updateSessionOutcome(
  db: Database,
  id: string,
  userId: string,
  passwordEncrypted: string,
  values: Partial<typeof calAccounts.$inferInsert>,
): Promise<CalendarAccount | undefined> {
  const [account] = await db
    .update(calAccounts)
    .set(values)
    .where(
      and(
        eq(calAccounts.id, id),
        eq(calAccounts.userId, userId),
        eq(calAccounts.passwordEncrypted, passwordEncrypted),
      ),
    )
    .returning(publicColumns);
  return account;
}

/** Re-auth: replaces the app password and clears the failure state. */
export function setCalendarPassword(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  password: string,
): Promise<CalendarAccount> {
  return update(db, id, userId, {
    passwordEncrypted: encryptSecret(normalizeAppPassword(password), key, aad(id)),
    status: "pending",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
  });
}

export function setCalendarEnabled(
  db: Database,
  id: string,
  userId: string,
  enabled: boolean,
): Promise<CalendarAccount> {
  return update(db, id, userId, { enabled });
}

export async function deleteCalendarAccount(
  db: Database,
  id: string,
  userId: string,
): Promise<void> {
  const deleted = await db
    .delete(calAccounts)
    .where(and(eq(calAccounts.id, id), eq(calAccounts.userId, userId)))
    .returning({ id: calAccounts.id });
  if (deleted.length === 0) throw new CalendarAccountNotFoundError();
}

type Open = (config: CalDavConnectionConfig) => Promise<CalDavConnector>;

/**
 * Opens a session, runs `work`, and records the outcome on the account: success resets the
 * backoff, a rejected login waits for re-auth, any other failure schedules the next retry.
 * The app password is decrypted here and only lives in memory for the session.
 */
export async function withCalendarAccount<T>(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  work: (connector: CalDavConnector) => Promise<T>,
  open: Open = openCalDavConnector,
): Promise<{ account: CalendarAccount; result: T }> {
  const [row] = await db
    .select()
    .from(calAccounts)
    .where(and(eq(calAccounts.id, id), eq(calAccounts.userId, userId)));
  if (!row) throw new CalendarAccountNotFoundError();
  if (!row.enabled) throw new CalendarAccountDisabledError();

  let result: T;
  try {
    const connector = await open({
      serverUrl: row.serverUrl,
      auth: {
        username: row.username,
        password: decryptSecret(row.passwordEncrypted, key, aad(id)),
      },
    });
    try {
      result = await work(connector);
    } finally {
      await connector.close();
    }
  } catch (error) {
    const auth = isCalDavAuthError(error);
    const failureCount = row.failureCount + 1;
    await updateSessionOutcome(db, id, userId, row.passwordEncrypted, {
      status: auth ? "auth_failed" : "error",
      lastError: calendarErrorMessage(error),
      failureCount,
      nextRetryAt: auth ? null : new Date(Date.now() + backoffDelay(failureCount)),
    });
    throw error;
  }

  const updated = await updateSessionOutcome(db, id, userId, row.passwordEncrypted, {
    status: "ok",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
    lastSuccessAt: new Date(),
  });
  const account =
    updated ??
    (
      await db
        .select(publicColumns)
        .from(calAccounts)
        .where(and(eq(calAccounts.id, id), eq(calAccounts.userId, userId)))
    )[0];
  if (!account) throw new CalendarAccountNotFoundError();
  return { account, result };
}

/**
 * Logs in and lists calendars. A failed login is recorded on the account and returned
 * rather than thrown, so the status page can show it.
 */
export async function checkCalendarAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open: Open = openCalDavConnector,
): Promise<{ account: CalendarAccount; calendars: CalDavCalendar[] }> {
  try {
    const { account, result } = await withCalendarAccount(
      db,
      key,
      id,
      userId,
      (connector) => connector.listCalendars(),
      open,
    );
    return { account, calendars: result };
  } catch (error) {
    if (
      error instanceof CalendarAccountNotFoundError ||
      error instanceof CalendarAccountDisabledError
    ) {
      throw error;
    }
    const [account] = await db
      .select(publicColumns)
      .from(calAccounts)
      .where(and(eq(calAccounts.id, id), eq(calAccounts.userId, userId)));
    if (!account) throw new CalendarAccountNotFoundError();
    return { account, calendars: [] };
  }
}
