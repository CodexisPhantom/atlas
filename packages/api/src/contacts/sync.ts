import type { Database } from "@atlas/db";
import { cardAccounts, cardAddressBooks, contacts } from "@atlas/db/schema/contacts";
import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { type CardAccount, withCardAccount } from "./accounts";
import {
  cardErrorMessage,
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

/** Upserts one contact. Returns "inserted", "updated" or null when nothing differed. */
async function upsertContact(
  db: Database,
  account: CardAccount,
  addressBook: string,
  contact: ContactCard,
): Promise<"inserted" | "updated" | null> {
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
    .returning({ inserted: sql<boolean>`(xmax = 0)` });
  return rows[0] ? (rows[0].inserted ? "inserted" : "updated") : null;
}

async function deleteContact(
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
    .where(and(eq(cardAddressBooks.accountId, accountId), eq(cardAddressBooks.href, book.href)));
  if (!existing) {
    await db.insert(cardAddressBooks).values({ accountId, href: book.href, ...values });
    return;
  }
  if (
    existing.name === values.name &&
    existing.syncToken === values.syncToken &&
    existing.ctag === values.ctag
  ) {
    return;
  }
  await db.update(cardAddressBooks).set(values).where(eq(cardAddressBooks.id, existing.id));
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
  const changes = await connector.fetchChanges(book.href, state?.syncToken ?? null);

  await db.transaction(async (tx) => {
    const live = new Set<string>();
    for (const change of changes.changes) {
      if (change.type === "delete") {
        if (await deleteContact(tx, account, change.href)) stats.deleted++;
        continue;
      }
      live.add(change.contact.href);
      const result = await upsertContact(tx, account, book.href, change.contact);
      if (result) stats[result]++;
    }
    if (changes.reset) {
      stats.deleted += await deleteMissing(tx, account, book.href, live);
    }
    await saveAddressBook(tx, account.id, book, changes.syncToken);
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
  const { result } = await withCardAccount(
    db,
    key,
    id,
    userId,
    async (connector, account) => {
      const stats: CardSyncStats = { addressBooks: 0, inserted: 0, updated: 0, deleted: 0 };
      const books = await connector.listAddressBooks();
      for (const book of books) {
        await syncAddressBook(db, connector, account, book, stats);
      }
      return stats;
    },
    open,
  );
  return result;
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
