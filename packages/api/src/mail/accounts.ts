import type { Database } from "@atlas/db";
import { mailAccounts, type MailProvider } from "@atlas/db/schema/mail";
import { decryptSecret, encryptSecret } from "@atlas/db/secret";
import { and, eq, getColumns } from "drizzle-orm";

import { backoffDelay, normalizeAppPassword } from "../connector-utils";

import {
  isAuthError,
  mailErrorMessage,
  mailPresets,
  openMailConnector,
  type MailConnectionConfig,
  type MailConnector,
} from "./connector";

const { passwordEncrypted: _, ...publicColumns } = getColumns(mailAccounts);

/** An account without its credential, not even the ciphertext. */
export type MailAccount = Omit<typeof mailAccounts.$inferSelect, "passwordEncrypted">;

export class MailAccountNotFoundError extends Error {
  constructor() {
    super("Mail account not found");
  }
}

export class MailAccountDisabledError extends Error {
  constructor() {
    super("Mail account is disabled");
  }
}

export { backoffDelay, normalizeAppPassword };

const aad = (id: string) => `mail_accounts:${id}:password`;

export function listMailAccounts(db: Database, userId: string): Promise<MailAccount[]> {
  return db
    .select(publicColumns)
    .from(mailAccounts)
    .where(eq(mailAccounts.userId, userId))
    .orderBy(mailAccounts.createdAt);
}

export async function createMailAccount(
  db: Database,
  key: Uint8Array,
  input: {
    userId: string;
    provider: MailProvider;
    email: string;
    username?: string;
    password: string;
  },
): Promise<MailAccount> {
  const id = crypto.randomUUID();
  const preset = mailPresets[input.provider];
  const [account] = await db
    .insert(mailAccounts)
    .values({
      id,
      userId: input.userId,
      provider: input.provider,
      email: input.email,
      username: input.username || input.email,
      passwordEncrypted: encryptSecret(normalizeAppPassword(input.password), key, aad(id)),
      imapHost: preset.imap.host,
      imapPort: preset.imap.port,
      smtpHost: preset.smtp.host,
      smtpPort: preset.smtp.port,
    })
    .returning(publicColumns);
  return account!;
}

async function update(
  db: Database,
  id: string,
  userId: string,
  values: Partial<typeof mailAccounts.$inferInsert>,
): Promise<MailAccount> {
  const [account] = await db
    .update(mailAccounts)
    .set(values)
    .where(and(eq(mailAccounts.id, id), eq(mailAccounts.userId, userId)))
    .returning(publicColumns);
  if (!account) throw new MailAccountNotFoundError();
  return account;
}

async function updateIfPasswordMatches(
  db: Database,
  id: string,
  userId: string,
  passwordEncrypted: string,
  values: Partial<typeof mailAccounts.$inferInsert>,
): Promise<MailAccount | null> {
  const [account] = await db
    .update(mailAccounts)
    .set(values)
    .where(
      and(
        eq(mailAccounts.id, id),
        eq(mailAccounts.userId, userId),
        eq(mailAccounts.passwordEncrypted, passwordEncrypted),
      ),
    )
    .returning(publicColumns);
  return account ?? null;
}

/** Re-auth: replaces the app password and clears the failure state. */
export function setMailPassword(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  password: string,
): Promise<MailAccount> {
  return update(db, id, userId, {
    passwordEncrypted: encryptSecret(normalizeAppPassword(password), key, aad(id)),
    status: "pending",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
  });
}

export function setMailEnabled(
  db: Database,
  id: string,
  userId: string,
  enabled: boolean,
): Promise<MailAccount> {
  return update(db, id, userId, { enabled });
}

export async function deleteMailAccount(db: Database, id: string, userId: string): Promise<void> {
  const deleted = await db
    .delete(mailAccounts)
    .where(and(eq(mailAccounts.id, id), eq(mailAccounts.userId, userId)))
    .returning({ id: mailAccounts.id });
  if (deleted.length === 0) throw new MailAccountNotFoundError();
}

type Open = (config: MailConnectionConfig) => Promise<MailConnector>;

/**
 * Opens a session, runs `work`, and records the outcome on the account: success resets the
 * backoff, a rejected login waits for re-auth, any other failure schedules the next retry.
 * The password is decrypted here and only lives in memory for the session.
 */
export async function withMailAccount<T>(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  work: (connector: MailConnector) => Promise<T>,
  open: Open = openMailConnector,
): Promise<{ account: MailAccount; result: T }> {
  const [row] = await db
    .select()
    .from(mailAccounts)
    .where(and(eq(mailAccounts.id, id), eq(mailAccounts.userId, userId)));
  if (!row) throw new MailAccountNotFoundError();
  if (!row.enabled) throw new MailAccountDisabledError();

  let result: T;
  try {
    const connector = await open({
      imap: { host: row.imapHost, port: row.imapPort, tls: "implicit" },
      smtp: { host: row.smtpHost, port: row.smtpPort, tls: "implicit" },
      auth: { user: row.username, pass: decryptSecret(row.passwordEncrypted, key, aad(id)) },
    });
    try {
      result = await work(connector);
    } finally {
      await connector.close();
    }
  } catch (error) {
    const auth = isAuthError(error);
    const failureCount = row.failureCount + 1;
    await updateIfPasswordMatches(db, id, userId, row.passwordEncrypted, {
      status: auth ? "auth_failed" : "error",
      lastError: mailErrorMessage(error),
      failureCount,
      nextRetryAt: auth ? null : new Date(Date.now() + backoffDelay(failureCount)),
    });
    throw error;
  }

  const account = await updateIfPasswordMatches(db, id, userId, row.passwordEncrypted, {
    status: "ok",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
    lastSuccessAt: new Date(),
  });
  if (account) return { account, result };
  const [current] = await db
    .select(publicColumns)
    .from(mailAccounts)
    .where(and(eq(mailAccounts.id, id), eq(mailAccounts.userId, userId)));
  if (!current) throw new MailAccountNotFoundError();
  return { account: current, result };
}

/**
 * Logs in and lists folders. A failed login is recorded on the account and returned rather
 * than thrown, so the status page can show it.
 */
export async function checkMailAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open: Open = openMailConnector,
): Promise<{ account: MailAccount; folders: string[] }> {
  try {
    const { account, result } = await withMailAccount(
      db,
      key,
      id,
      userId,
      async (connector) => (await connector.listFolders()).map((f) => f.path),
      open,
    );
    return { account, folders: result };
  } catch (error) {
    if (error instanceof MailAccountNotFoundError || error instanceof MailAccountDisabledError) {
      throw error;
    }
    const [account] = await db
      .select(publicColumns)
      .from(mailAccounts)
      .where(and(eq(mailAccounts.id, id), eq(mailAccounts.userId, userId)));
    if (!account) throw new MailAccountNotFoundError();
    return { account, folders: [] };
  }
}
