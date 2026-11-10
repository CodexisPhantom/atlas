import type { Database } from "@atlas/db";
import { mailAccounts, mailMessages, mailThreads, syncState } from "@atlas/db/schema/mail";
import { and, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { simpleParser } from "mailparser";

import { withMailAccount } from "./accounts";
import type { MailConnectionConfig, MailConnector, MailFolder, MailHeader } from "./connector";

type Open = (config: MailConnectionConfig) => Promise<MailConnector>;

export type SyncStats = { folders: number; inserted: number; updated: number; deleted: number };

export type DueSyncResult =
  | { accountId: string; stats: SyncStats }
  | { accountId: string; error: string };

/** The `excluded` row of an upsert: the value that would have been inserted. */
const excluded = (column: PgColumn) => sql`excluded.${sql.identifier(column.name)}`;

/**
 * Upsert pair for `onConflictDoUpdate`: overwrite the columns, but only when one of them
 * differs. A re-run over unchanged data then writes no row and leaves `updated_at` alone.
 */
function updateIfDistinct(columns: Record<string, PgColumn>) {
  return {
    set: Object.fromEntries(Object.entries(columns).map(([key, c]) => [key, excluded(c)])),
    setWhere: or(...Object.values(columns).map((c) => sql`${c} is distinct from ${excluded(c)}`)),
  };
}

/**
 * The provider email id when the sync passes a header one, else the folder copy's UID.
 * `syncFolder` drops the email id outside Gmail's All Mail: on a multi-folder server
 * (Dovecot OBJECTID) copies in two folders share it and would fight over one row.
 */
const externalIdOf = (folder: string, uidValidity: string, h: MailHeader) =>
  h.emailId ?? `${folder}:${uidValidity}:${h.uid}`;

/**
 * Thread key, most reliable first: the provider's thread id (Gmail), the thread this message
 * is already mirrored in, the thread of the message it replies to, else its own Message-ID.
 */
async function threadKeyOf(
  db: Database,
  accountId: string,
  h: MailHeader,
  externalId: string,
): Promise<string> {
  if (h.threadId) return h.threadId;
  const [known] = await db
    .select({ key: mailThreads.externalId })
    .from(mailMessages)
    .innerJoin(mailThreads, eq(mailThreads.id, mailMessages.threadId))
    .where(
      and(
        eq(mailMessages.accountId, accountId),
        or(
          eq(mailMessages.externalId, externalId),
          h.inReplyTo ? eq(mailMessages.messageId, h.inReplyTo) : undefined,
        ),
      ),
    )
    .orderBy(sql`${mailMessages.externalId} = ${externalId} desc`)
    .limit(1);
  return known?.key ?? h.messageId ?? externalId;
}

/** Inserts the thread or moves its `lastMessageAt` forward; returns its id either way. */
async function upsertThread(
  db: Database,
  accountId: string,
  externalId: string,
  h: MailHeader,
): Promise<string> {
  const lastMessageAt = h.date ? new Date(h.date) : null;
  await db
    .insert(mailThreads)
    .values({ accountId, externalId, subject: h.subject ?? null, lastMessageAt })
    .onConflictDoUpdate({
      target: [mailThreads.accountId, mailThreads.externalId],
      set: { lastMessageAt: excluded(mailThreads.lastMessageAt) },
      setWhere: sql`${excluded(mailThreads.lastMessageAt)} > coalesce(${mailThreads.lastMessageAt}, '-infinity')`,
    });
  const [thread] = await db
    .select({ id: mailThreads.id })
    .from(mailThreads)
    .where(and(eq(mailThreads.accountId, accountId), eq(mailThreads.externalId, externalId)));
  return thread!.id;
}

const messageColumns = {
  threadId: mailMessages.threadId,
  folder: mailMessages.folder,
  uid: mailMessages.uid,
  uidValidity: mailMessages.uidValidity,
  messageId: mailMessages.messageId,
  inReplyTo: mailMessages.inReplyTo,
  subject: mailMessages.subject,
  from: mailMessages.from,
  to: mailMessages.to,
  cc: mailMessages.cc,
  date: mailMessages.date,
  flags: mailMessages.flags,
  labels: mailMessages.labels,
  size: mailMessages.size,
  attachments: mailMessages.attachments,
};

/** Upserts one message. Returns "inserted", "updated" or null when nothing differed. */
async function upsertMessage(
  db: Database,
  accountId: string,
  folder: string,
  uidValidity: string,
  h: MailHeader,
): Promise<"inserted" | "updated" | null> {
  const externalId = externalIdOf(folder, uidValidity, h);
  const threadId = await upsertThread(
    db,
    accountId,
    await threadKeyOf(db, accountId, h, externalId),
    h,
  );
  const rows = await db
    .insert(mailMessages)
    .values({
      accountId,
      threadId,
      externalId,
      folder,
      uid: h.uid,
      uidValidity,
      messageId: h.messageId ?? null,
      inReplyTo: h.inReplyTo ?? null,
      subject: h.subject ?? null,
      from: h.from,
      to: h.to,
      cc: h.cc,
      date: h.date ? new Date(h.date) : null,
      flags: h.flags,
      labels: h.labels,
      size: h.size ?? null,
      attachments: h.attachments,
    })
    .onConflictDoUpdate({
      target: [mailMessages.accountId, mailMessages.externalId],
      ...updateIfDistinct(messageColumns),
    })
    // `xmax` is 0 on a row this statement inserted, set on one it updated.
    .returning({ inserted: sql<boolean>`(xmax = 0)` });
  return rows[0] ? (rows[0].inserted ? "inserted" : "updated") : null;
}

/** Drops mirror rows the server no longer has: expunged UIDs, and rows of a stale UIDVALIDITY. */
async function deleteGone(
  db: Database,
  accountId: string,
  folder: string,
  uidValidity: string,
  live: Set<number>,
): Promise<number> {
  const rows = await db
    .select({ id: mailMessages.id, uid: mailMessages.uid, uidValidity: mailMessages.uidValidity })
    .from(mailMessages)
    .where(and(eq(mailMessages.accountId, accountId), eq(mailMessages.folder, folder)));
  const gone = rows.filter((r) => r.uidValidity !== uidValidity || !live.has(r.uid));
  if (gone.length === 0) return 0;
  await db.delete(mailMessages).where(
    inArray(
      mailMessages.id,
      gone.map((r) => r.id),
    ),
  );
  await db
    .delete(mailThreads)
    .where(
      and(
        eq(mailThreads.accountId, accountId),
        sql`not exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id})`,
      ),
    );
  return gone.length;
}

async function syncFolder(
  db: Database,
  connector: MailConnector,
  accountId: string,
  folder: string,
  allMail: boolean,
  stats: SyncStats,
): Promise<void> {
  const [state] = await db
    .select()
    .from(syncState)
    .where(and(eq(syncState.accountId, accountId), eq(syncState.folder, folder)));
  const cursor = state
    ? {
        uidValidity: state.uidValidity,
        lastUid: state.lastUid,
        highestModseq: state.highestModseq ?? undefined,
      }
    : null;

  const changes = await connector.fetchChanges(folder, cursor);
  const live = new Set(await connector.listUids(folder));
  const next = changes.cursor;

  await db.transaction(async (tx) => {
    // Oldest first, so a reply finds its parent already mirrored.
    for (const h of [...changes.messages].sort((a, b) => a.uid - b.uid)) {
      const header = allMail ? h : { ...h, emailId: undefined };
      const result = await upsertMessage(tx, accountId, folder, next.uidValidity, header);
      if (result) stats[result]++;
    }
    stats.deleted += await deleteGone(tx, accountId, folder, next.uidValidity, live);

    const moved =
      !state ||
      state.uidValidity !== next.uidValidity ||
      state.lastUid !== next.lastUid ||
      (state.highestModseq ?? undefined) !== next.highestModseq;
    if (moved) {
      const values = {
        accountId,
        folder,
        uidValidity: next.uidValidity,
        lastUid: next.lastUid,
        highestModseq: next.highestModseq ?? null,
        lastRunAt: new Date(),
        lastError: null,
      };
      await tx
        .insert(syncState)
        .values(values)
        .onConflictDoUpdate({
          target: [syncState.accountId, syncState.folder],
          set: values,
        });
    }
  });
  stats.folders++;
}

/** Bodies fetched per account per sync. Bounds the cost of a first sync over a big mailbox. */
export const BODY_BACKFILL_LIMIT = 50;
/** Stored body cap. A longer body is cut: summaries need the start, not the quoted history. */
const BODY_MAX_CHARS = 64 * 1024;
const SNIPPET_CHARS = 200;

/** Plain text of a raw message. mailparser derives it from the HTML part when there is no text part. */
async function plainTextOf(source: Buffer): Promise<string> {
  try {
    return ((await simpleParser(source)).text ?? "").trim().slice(0, BODY_MAX_CHARS);
  } catch {
    return "";
  }
}

/**
 * Fills `body_text` and `snippet` for the newest mirrored messages that have none. An empty
 * string marks a body that is gone or empty, so it is not fetched again. Rows that already
 * have a body are never touched, which keeps a re-sync of unchanged data write-free.
 */
async function backfillBodies(
  db: Database,
  connector: MailConnector,
  accountId: string,
): Promise<void> {
  const pending = await db
    .select({ id: mailMessages.id, folder: mailMessages.folder, uid: mailMessages.uid })
    .from(mailMessages)
    .where(and(eq(mailMessages.accountId, accountId), isNull(mailMessages.bodyText)))
    .orderBy(sql`${mailMessages.date} desc nulls last`, desc(mailMessages.uid))
    .limit(BODY_BACKFILL_LIMIT);
  for (const m of pending) {
    const source = await connector.fetchBody(m.folder, m.uid);
    const bodyText = source ? await plainTextOf(source) : "";
    const snippet = bodyText.replace(/\s+/g, " ").slice(0, SNIPPET_CHARS);
    await db.update(mailMessages).set({ bodyText, snippet }).where(eq(mailMessages.id, m.id));
  }
}

/** Gmail's All Mail holds every message with labels, so syncing other folders would duplicate. */
function foldersToSync(folders: MailFolder[]): { paths: string[]; allMail: boolean } {
  const all = folders.find((f) => f.specialUse === "\\All" && f.selectable);
  return all
    ? { paths: [all.path], allMail: true }
    : { paths: folders.filter((f) => f.selectable).map((f) => f.path), allMail: false };
}

/**
 * Mirrors one account into Postgres so reads never reach the provider. Rows are upserted on
 * (account, external id) and only written when a value differs, so a second run over
 * unchanged data writes nothing (once bodies are backfilled). `sync_state` moves only when the cursor does.
 *
 * A flag change on an already mirrored message is seen only where the server has CONDSTORE
 * (CHANGEDSINCE). Without it only new UIDs arrive. No workaround is built.
 */
export async function syncMailAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open?: Open,
): Promise<SyncStats> {
  const { result } = await withMailAccount(
    db,
    key,
    id,
    userId,
    async (connector) => {
      const stats: SyncStats = { folders: 0, inserted: 0, updated: 0, deleted: 0 };
      const { paths, allMail } = foldersToSync(await connector.listFolders());
      for (const folder of paths) {
        await syncFolder(db, connector, id, folder, allMail, stats);
      }
      await backfillBodies(db, connector, id);
      return stats;
    },
    open,
  );
  return result;
}

/**
 * The scheduler tick: syncs every enabled account that is not waiting for a new password and
 * whose backoff has elapsed. One by one, and one failure does not stop the rest;
 * `withMailAccount` has already recorded it on the account.
 */
export async function syncDueMailAccounts(
  db: Database,
  key: Uint8Array,
  now: Date = new Date(),
  open?: Open,
): Promise<DueSyncResult[]> {
  const due = await db
    .select({ id: mailAccounts.id, userId: mailAccounts.userId })
    .from(mailAccounts)
    .where(
      and(
        eq(mailAccounts.enabled, true),
        ne(mailAccounts.status, "auth_failed"),
        or(isNull(mailAccounts.nextRetryAt), lte(mailAccounts.nextRetryAt, now)),
      ),
    );
  const results: DueSyncResult[] = [];
  for (const account of due) {
    try {
      results.push({
        accountId: account.id,
        stats: await syncMailAccount(db, key, account.id, account.userId, open),
      });
    } catch (error) {
      results.push({
        accountId: account.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
