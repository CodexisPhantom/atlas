import type { Database } from "@atlas/db";
import { cardAccounts, type CardProvider } from "@atlas/db/schema/contacts";
import { decryptSecret, encryptSecret } from "@atlas/db/secret";
import { and, eq, getColumns } from "drizzle-orm";

import {
  cardErrorMessage,
  cardPresets,
  isAuthError,
  openCardConnector,
  type CardConnectionConfig,
  type CardConnector,
} from "./connector";

const { passwordEncrypted: _, ...publicColumns } = getColumns(cardAccounts);

/** An account without its credential, not even the ciphertext. */
export type CardAccount = Omit<typeof cardAccounts.$inferSelect, "passwordEncrypted">;

export class CardAccountNotFoundError extends Error {
  constructor() {
    super("CardDAV account not found");
  }
}

export class CardAccountDisabledError extends Error {
  constructor() {
    super("CardDAV account is disabled");
  }
}

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/** 1, 2, 4, 8 ... minutes after consecutive failures, capped at one hour. */
export function backoffDelay(failureCount: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(failureCount - 1, 0), BACKOFF_MAX_MS);
}

const aad = (id: string) => `card_accounts:${id}:password`;

/** Infomaniak and Google display app passwords as four groups of four. */
export function normalizeAppPassword(password: string): string {
  const trimmed = password.trim();
  return /^(\S{4} ){3}\S{4}$/.test(trimmed) ? trimmed.replaceAll(" ", "") : password;
}

export function listCardAccounts(db: Database, userId: string): Promise<CardAccount[]> {
  return db
    .select(publicColumns)
    .from(cardAccounts)
    .where(eq(cardAccounts.userId, userId))
    .orderBy(cardAccounts.createdAt);
}

export async function createCardAccount(
  db: Database,
  key: Uint8Array,
  input: {
    userId: string;
    provider: CardProvider;
    username: string;
    password: string;
  },
): Promise<CardAccount> {
  const id = crypto.randomUUID();
  const preset = cardPresets[input.provider];
  const [account] = await db
    .insert(cardAccounts)
    .values({
      id,
      userId: input.userId,
      provider: input.provider,
      username: input.username.trim(),
      passwordEncrypted: encryptSecret(normalizeAppPassword(input.password), key, aad(id)),
      serverUrl: preset.serverUrl,
    })
    .returning(publicColumns);
  return account!;
}

async function update(
  db: Database,
  id: string,
  userId: string,
  values: Partial<typeof cardAccounts.$inferInsert>,
): Promise<CardAccount> {
  const [account] = await db
    .update(cardAccounts)
    .set(values)
    .where(and(eq(cardAccounts.id, id), eq(cardAccounts.userId, userId)))
    .returning(publicColumns);
  if (!account) throw new CardAccountNotFoundError();
  return account;
}

async function updateIfPasswordMatches(
  db: Database,
  id: string,
  userId: string,
  passwordEncrypted: string,
  values: Partial<typeof cardAccounts.$inferInsert>,
): Promise<CardAccount | null> {
  const [account] = await db
    .update(cardAccounts)
    .set(values)
    .where(
      and(
        eq(cardAccounts.id, id),
        eq(cardAccounts.userId, userId),
        eq(cardAccounts.passwordEncrypted, passwordEncrypted),
      ),
    )
    .returning(publicColumns);
  return account ?? null;
}

/** Re-auth: replaces the app password and clears the failure state. */
export function setCardPassword(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  password: string,
): Promise<CardAccount> {
  return update(db, id, userId, {
    passwordEncrypted: encryptSecret(normalizeAppPassword(password), key, aad(id)),
    status: "pending",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
  });
}

export function setCardEnabled(
  db: Database,
  id: string,
  userId: string,
  enabled: boolean,
): Promise<CardAccount> {
  return update(db, id, userId, { enabled });
}

export async function deleteCardAccount(db: Database, id: string, userId: string): Promise<void> {
  const deleted = await db
    .delete(cardAccounts)
    .where(and(eq(cardAccounts.id, id), eq(cardAccounts.userId, userId)))
    .returning({ id: cardAccounts.id });
  if (deleted.length === 0) throw new CardAccountNotFoundError();
}

type Open = (config: CardConnectionConfig) => Promise<CardConnector>;

/**
 * Opens a session, runs `work`, and records the outcome on the account: success resets the
 * backoff, a rejected login waits for re-auth, any other failure schedules the next retry.
 * The password is decrypted here and lives only in memory for the session.
 */
export async function withCardAccount<T>(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  work: (connector: CardConnector, account: CardAccount) => Promise<T>,
  open: Open = openCardConnector,
): Promise<{ account: CardAccount; result: T }> {
  const [row] = await db
    .select()
    .from(cardAccounts)
    .where(and(eq(cardAccounts.id, id), eq(cardAccounts.userId, userId)));
  if (!row) throw new CardAccountNotFoundError();
  if (!row.enabled) throw new CardAccountDisabledError();

  const { passwordEncrypted, ...account } = row;
  let result: T;
  try {
    const connector = await open({
      serverUrl: row.serverUrl,
      auth: { user: row.username, pass: decryptSecret(passwordEncrypted, key, aad(id)) },
    });
    try {
      result = await work(connector, account);
    } finally {
      await connector.close();
    }
  } catch (error) {
    const auth = isAuthError(error);
    const failureCount = row.failureCount + 1;
    await updateIfPasswordMatches(db, id, userId, passwordEncrypted, {
      status: auth ? "auth_failed" : "error",
      lastError: cardErrorMessage(error),
      failureCount,
      nextRetryAt: auth ? null : new Date(Date.now() + backoffDelay(failureCount)),
    });
    throw error;
  }

  const updated = await updateIfPasswordMatches(db, id, userId, passwordEncrypted, {
    status: "ok",
    lastError: null,
    failureCount: 0,
    nextRetryAt: null,
    lastSuccessAt: new Date(),
  });
  if (updated) return { account: updated, result };
  const [current] = await db
    .select(publicColumns)
    .from(cardAccounts)
    .where(and(eq(cardAccounts.id, id), eq(cardAccounts.userId, userId)));
  if (!current) throw new CardAccountNotFoundError();
  return { account: current, result };
}

/**
 * Logs in and lists address books. A failed login is recorded on the account and returned
 * rather than thrown, so the status page can show it.
 */
export async function checkCardAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open: Open = openCardConnector,
): Promise<{ account: CardAccount; addressBooks: string[] }> {
  try {
    const { account, result } = await withCardAccount(
      db,
      key,
      id,
      userId,
      async (connector) => (await connector.listAddressBooks()).map((book) => book.href),
      open,
    );
    return { account, addressBooks: result };
  } catch (error) {
    if (error instanceof CardAccountNotFoundError || error instanceof CardAccountDisabledError) {
      throw error;
    }
    const [account] = await db
      .select(publicColumns)
      .from(cardAccounts)
      .where(and(eq(cardAccounts.id, id), eq(cardAccounts.userId, userId)));
    if (!account) throw new CardAccountNotFoundError();
    return { account, addressBooks: [] };
  }
}
