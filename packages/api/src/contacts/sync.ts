import type { Database } from "@atlas/db";
import { cardAccounts, cardAddressBooks, contacts } from "@atlas/db/schema/contacts";
import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { type CardAccount, withCardAccount } from "./accounts";
import {
  cardErrorMessage,
  CardDavError,
  type AddressBook,
  type CardConnectionConfig,
  type CardConnector,
  type ContactCard,
} from "./connector";

type Open = (config: CardConnectionConfig) => Promise<CardConnector>;

export type CardSyncStats = {
  addressBooks: number;
  inserted: number;
  updated: number;
  deleted: number;
};

export type DueCardSyncResult =
  | { accountId: string; stats: CardSyncStats }
  | { accountId: string; error: string };

const excluded = (column: PgColumn) => sql`excluded.${sql.identifier(column.name)}`;

function updateIfDistinct(columns: Record<string, PgColumn>) {
  return {
    set: Object.fromEntries(Object.entries(columns).map(([key, c]) => [key, excluded(c)])),
    setWhere: or(...Object.values(columns).map((c) => sql`${c} is distinct from ${excluded(c)}`)),
  };
}

const contactColumns = {
  addressBook: contacts.addressBook,
  etag: contacts.etag,
  uid: contacts.uid,
  displayName: contacts.displayName,
  firstName: contacts.firstName,
  lastName: contacts.lastName,
  organization: contacts.organization,
  emails: contacts.emails,
  phones: contacts.phones,
  notes: contacts.notes,
  vcard: contacts.vcard,
};

/**
 * Upserts one contact. Returns its id and whether it was inserted, updated or unchanged.
 * The id is returned even when no column differed, so callers can link to the row.
 */
export async function upsertMirrorContact(
  db: Database,
  account: CardAccount,
  addressBook: string,
  contact: ContactCard,
): Promise<{ id: string; status: "inserted" | "updated" | "unchanged" } | null> {
  const rows = await db
    .insert(contacts)
    .values({
      provider: account.provider,
      accountId: account.id,
      addressBook,
      externalId: contact.href,
      etag: contact.etag ?? null,
      uid: contact.uid ?? null,
      displayName: contact.displayName ?? null,
      firstName: contact.firstName ?? null,
      lastName: contact.lastName ?? null,
      organization: contact.organization ?? null,
      emails: contact.emails,
      phones: contact.phones,
      notes: contact.notes ?? null,
      vcard: contact.vcard,
    })
    .onConflictDoUpdate({
      target: [contacts.provider, contacts.accountId, contacts.externalId],
      ...updateIfDistinct(contactColumns),
    })
    .returning({ id: contacts.id, inserted: sql<boolean>`(xmax = 0)` });
  if (rows[0]) {
    return { id: rows[0].id, status: rows[0].inserted ? "inserted" : "updated" };
  }
  const [existing] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.provider, account.provider),
        eq(contacts.accountId, account.id),
        eq(contacts.externalId, contact.href),
      ),
    );
  return existing ? { id: existing.id, status: "unchanged" } : null;
}

export async function removeMirrorContact(
  db: Database,
  account: CardAccount,
  externalId: string,
): Promise<boolean> {
  const rows = await db
    .delete(contacts)
    .where(
      and(
        eq(contacts.provider, account.provider),
        eq(contacts.accountId, account.id),
        eq(contacts.externalId, externalId),
      ),
    )
    .returning({ id: contacts.id });
  return rows.length > 0;
}

async function deleteMissing(
  db: Database,
  account: CardAccount,
  addressBook: string,
  live: Set<string>,
): Promise<number> {
  const rows = await db
    .select({ id: contacts.id, externalId: contacts.externalId })
    .from(contacts)
    .where(and(eq(contacts.accountId, account.id), eq(contacts.addressBook, addressBook)));
  const gone = rows.filter((row) => !live.has(row.externalId));
  if (gone.length === 0) return 0;
  await db.delete(contacts).where(
    inArray(
      contacts.id,
      gone.map((row) => row.id),
    ),
  );
  return gone.length;
}

async function saveAddressBook(
  db: Database,
  accountId: string,
  book: AddressBook,
  syncToken: string,
  expectedToken: string | null,
): Promise<void> {
  const values = { name: book.name, syncToken, ctag: book.ctag ?? null };
  const [existing] = await db
    .select({
      id: cardAddressBooks.id,
      name: cardAddressBooks.name,
      syncToken: cardAddressBooks.syncToken,
      ctag: cardAddressBooks.ctag,
    })
    .from(cardAddressBooks)
    .where(and(eq(cardAddressBooks.accountId, accountId), eq(cardAddressBooks.href, book.href)))
    .for("update");
  if (!existing) {
    if (expectedToken !== null) {
      throw new CardDavError("CardDAV address book changed during sync");
    }
    const inserted = await db
      .insert(cardAddressBooks)
      .values({ accountId, href: book.href, ...values })
      .onConflictDoNothing({
        target: [cardAddressBooks.accountId, cardAddressBooks.href],
      })
      .returning({ id: cardAddressBooks.id });
    if (inserted.length > 0) return;
    const [race] = await db
      .select({
        name: cardAddressBooks.name,
        syncToken: cardAddressBooks.syncToken,
        ctag: cardAddressBooks.ctag,
      })
      .from(cardAddressBooks)
      .where(and(eq(cardAddressBooks.accountId, accountId), eq(cardAddressBooks.href, book.href)));
    if (
      race &&
      race.name === values.name &&
      race.syncToken === values.syncToken &&
      race.ctag === values.ctag
    ) {
      return;
    }
    throw new CardDavError("CardDAV address book changed during sync");
  }
  if ((existing.syncToken ?? null) !== expectedToken) {
    throw new CardDavError("CardDAV address book changed during sync");
  }
  if (
    existing.name === values.name &&
    existing.syncToken === values.syncToken &&
    existing.ctag === values.ctag
  ) {
    return;
  }
  const tokenGuard =
    existing.syncToken === null
      ? isNull(cardAddressBooks.syncToken)
      : eq(cardAddressBooks.syncToken, existing.syncToken);
  const updated = await db
    .update(cardAddressBooks)
    .set(values)
    .where(and(eq(cardAddressBooks.id, existing.id), tokenGuard))
    .returning({ id: cardAddressBooks.id });
  if (updated.length === 0) {
    throw new CardDavError("CardDAV address book changed during sync");
  }
}

const activeAccountSyncs = new Map<string, Promise<void>>();

export async function withAccountSyncLock<T>(
  accountId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = activeAccountSyncs.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  activeAccountSyncs.set(accountId, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (activeAccountSyncs.get(accountId) === tail) {
      activeAccountSyncs.delete(accountId);
    }
  }
}

async function syncAddressBook(
  db: Database,
  connector: CardConnector,
  account: CardAccount,
  book: AddressBook,
  stats: CardSyncStats,
): Promise<void> {
  const [state] = await db
    .select({ syncToken: cardAddressBooks.syncToken })
    .from(cardAddressBooks)
    .where(and(eq(cardAddressBooks.accountId, account.id), eq(cardAddressBooks.href, book.href)));
  const expectedToken = state?.syncToken ?? null;
  const changes = await connector.fetchChanges(book.href, expectedToken);

  await db.transaction(async (tx) => {
    const live = new Set<string>();
    for (const change of changes.changes) {
      if (change.type === "delete") {
        if (await removeMirrorContact(tx, account, change.href)) stats.deleted++;
        continue;
      }
      live.add(change.contact.href);
      const result = await upsertMirrorContact(tx, account, book.href, change.contact);
      if (result && result.status !== "unchanged") stats[result.status]++;
    }
    if (changes.reset) {
      stats.deleted += await deleteMissing(tx, account, book.href, live);
    }
    await saveAddressBook(tx, account.id, book, changes.syncToken, expectedToken);
  });
  stats.addressBooks++;
}

/**
 * Mirrors one account's address books into Postgres. Contacts upsert on
 * (provider, account, external id) and only write when a value differs. The address book
 * row moves only when its name, token or ctag changes, so a second sync over unchanged data
 * writes nothing.
 */
export async function syncCardAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open?: Open,
): Promise<CardSyncStats> {
  return withAccountSyncLock(id, async () => {
    const { result } = await withCardAccount(
      db,
      key,
      id,
      userId,
      async (connector, account) => {
        const stats: CardSyncStats = { addressBooks: 0, inserted: 0, updated: 0, deleted: 0 };
        const books = await connector.listAddressBooks();
        const live = new Set(books.map((book) => book.href));
        await db.transaction(async (tx) => {
          const existing = await tx
            .select({ href: cardAddressBooks.href })
            .from(cardAddressBooks)
            .where(eq(cardAddressBooks.accountId, account.id));
          const removed = existing
            .map((row) => row.href)
            .filter((href) => !live.has(href));
          if (removed.length === 0) return;
          const deleted = await tx
            .delete(contacts)
            .where(
              and(eq(contacts.accountId, account.id), inArray(contacts.addressBook, removed)),
            )
            .returning({ id: contacts.id });
          await tx
            .delete(cardAddressBooks)
            .where(
              and(eq(cardAddressBooks.accountId, account.id), inArray(cardAddressBooks.href, removed)),
            );
          stats.deleted += deleted.length;
        });
        for (const book of books) {
          await syncAddressBook(db, connector, account, book, stats);
        }
        return stats;
      },
      open,
    );
    return result;
  });
}

/**
 * The scheduler tick: syncs every enabled account that is not waiting for a new password
 * and whose backoff has elapsed. One failure does not stop the rest.
 */
export async function syncDueCardAccounts(
  db: Database,
  key: Uint8Array,
  now: Date = new Date(),
  open?: Open,
): Promise<DueCardSyncResult[]> {
  const due = await db
    .select({ id: cardAccounts.id, userId: cardAccounts.userId })
    .from(cardAccounts)
    .where(
      and(
        eq(cardAccounts.enabled, true),
        ne(cardAccounts.status, "auth_failed"),
        or(isNull(cardAccounts.nextRetryAt), lte(cardAccounts.nextRetryAt, now)),
      ),
    );
  const results: DueCardSyncResult[] = [];
  for (const account of due) {
    try {
      results.push({
        accountId: account.id,
        stats: await syncCardAccount(db, key, account.id, account.userId, open),
      });
    } catch (error) {
      results.push({ accountId: account.id, error: cardErrorMessage(error) });
    }
  }
  return results;
}
