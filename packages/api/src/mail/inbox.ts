import type { AIProvider } from "@atlas/ai";
import type { Database } from "@atlas/db";
import {
  mailAccounts,
  mailMessages,
  mailThreads,
  type MailAttachment,
  type MailParty,
  type TriageCategory,
} from "@atlas/db/schema/mail";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { SafeToolError } from "../errors";
import { notesForThread, type Note } from "../notes/service";
import { triageThread, type TriageOptions } from "./triage";

export class MailThreadNotFoundError extends SafeToolError {
  constructor() {
    super("Thread not found");
  }
}

/** Triage needs a model; the caller maps this to a readable API error. */
export class TriageUnavailableError extends SafeToolError {
  constructor() {
    super("AI is not configured");
  }
}

export type InboxThread = {
  id: string;
  accountId: string;
  accountEmail: string;
  subject: string | null;
  lastMessageAt: Date | null;
  messageCount: number;
  /** Senders of the latest message. */
  participants: MailParty[];
  /** True when any message lacks `\Seen`. */
  unread: boolean;
  /** Snippet of the latest message. */
  snippet: string | null;
  triageCategory: TriageCategory | null;
  triageScore: number | null;
  summary: string | null;
  triagedAt: Date | null;
};

export type InboxPage = { items: InboxThread[]; nextCursor: number | null };

export type ThreadSourceMessage = {
  id: string;
  from: MailParty[];
  to: MailParty[];
  cc: MailParty[];
  bodyText: string | null;
  snippet: string | null;
};

export type ThreadSource = {
  /** Every From, To and Cc party across the thread's messages. */
  parties: MailParty[];
  latest?: ThreadSourceMessage;
  messages: Map<string, ThreadSourceMessage>;
};

/** Every read joins the user's accounts, so another user's thread is never visible. */
export const threadColumns = {
  id: mailThreads.id,
  accountId: mailThreads.accountId,
  accountEmail: mailAccounts.email,
  subject: mailThreads.subject,
  lastMessageAt: mailThreads.lastMessageAt,
  triageCategory: mailThreads.triageCategory,
  triageScore: mailThreads.triageScore,
  summary: mailThreads.summary,
  triagedAt: mailThreads.triagedAt,
};

type ThreadRow = {
  id: string;
  accountId: string;
  accountEmail: string;
  subject: string | null;
  lastMessageAt: Date | null;
  triageCategory: TriageCategory | null;
  triageScore: number | null;
  summary: string | null;
  triagedAt: Date | null;
};

/** Adds count, participants, unread and snippet from each thread's messages. */
export async function withMessages(db: Database, page: ThreadRow[]): Promise<InboxThread[]> {
  const messages = page.length
    ? await db
        .select({
          threadId: mailMessages.threadId,
          from: mailMessages.from,
          flags: mailMessages.flags,
          snippet: mailMessages.snippet,
        })
        .from(mailMessages)
        .where(
          inArray(
            mailMessages.threadId,
            page.map((t) => t.id),
          ),
        )
        .orderBy(sql`${mailMessages.date} desc nulls last`, desc(mailMessages.uid))
    : [];

  return page.map((t): InboxThread => {
    const own = messages.filter((m) => m.threadId === t.id);
    const latest = own[0];
    return {
      ...t,
      messageCount: own.length,
      participants: latest?.from ?? [],
      unread: own.some((m) => !m.flags.includes("\\Seen")),
      snippet: latest?.snippet ?? null,
    };
  });
}

/**
 * Loads the full bodies and all participants for a set of the user's threads, so callers can
 * mask complete values before cutting snippets or highlights.
 */
export async function loadThreadSources(
  db: Database,
  userId: string,
  threadIds: string[],
): Promise<Map<string, ThreadSource>> {
  const out = new Map<string, ThreadSource>();
  if (threadIds.length === 0) return out;
  const rows = await db
    .select({
      id: mailMessages.id,
      threadId: mailMessages.threadId,
      from: mailMessages.from,
      to: mailMessages.to,
      cc: mailMessages.cc,
      bodyText: mailMessages.bodyText,
      snippet: mailMessages.snippet,
    })
    .from(mailMessages)
    .innerJoin(mailThreads, eq(mailThreads.id, mailMessages.threadId))
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(and(eq(mailAccounts.userId, userId), inArray(mailThreads.id, threadIds)))
    .orderBy(sql`${mailMessages.date} desc nulls last`, desc(mailMessages.uid));
  for (const row of rows) {
    let source = out.get(row.threadId);
    if (!source) {
      source = { parties: [], messages: new Map() };
      out.set(row.threadId, source);
    }
    source.parties.push(...row.from, ...row.to, ...row.cc);
    const message = {
      id: row.id,
      from: row.from,
      to: row.to,
      cc: row.cc,
      bodyText: row.bodyText,
      snippet: row.snippet,
    };
    source.messages.set(row.id, message);
    source.latest ??= message;
  }
  return out;
}

/** A message in INBOX (Gmail: the `\\Inbox` label). */
export const inInbox = sql`(${mailMessages.folder} = 'INBOX' or '\\Inbox' = any(${mailMessages.labels}))`;

/**
 * One inbox page from the mirror, newest thread first. The cursor is an offset: simple, and
 * a thread arriving mid-scroll only shifts a row, which an inbox tolerates.
 */
export async function listThreads(
  db: Database,
  userId: string,
  opts: {
    category?: TriageCategory;
    accountId?: string;
    /** Matches a participant name or address in From, To or Cc. */
    participant?: string;
    /** `inbox` keeps threads with a message in INBOX (Gmail: the `\Inbox` label). */
    scope?: "inbox" | "all";
    limit: number;
    cursor?: number;
  },
): Promise<InboxPage> {
  const offset = opts.cursor ?? 0;
  const participantPattern = opts.participant
    ? `%${opts.participant.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
    : undefined;
  const matchesParty = (parties: typeof mailMessages.from) =>
    sql`exists (select 1 from jsonb_array_elements(${parties}) as party where party->>'name' ilike ${participantPattern!} escape '\\' or party->>'address' ilike ${participantPattern!} escape '\\')`;
  const rows = await db
    .select(threadColumns)
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(
      and(
        eq(mailAccounts.userId, userId),
        opts.category ? eq(mailThreads.triageCategory, opts.category) : undefined,
        opts.accountId ? eq(mailThreads.accountId, opts.accountId) : undefined,
        opts.participant
          ? sql`exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and (${matchesParty(mailMessages.from)} or ${matchesParty(mailMessages.to)} or ${matchesParty(mailMessages.cc)}))`
          : undefined,
        opts.scope === "all"
          ? undefined
          : sql`exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and ${inInbox})`,
      ),
    )
    .orderBy(sql`${mailThreads.lastMessageAt} desc nulls last`, desc(mailThreads.id))
    .limit(opts.limit + 1)
    .offset(offset);
  const page = rows.slice(0, opts.limit);

  const items = await withMessages(db, page);
  return { items, nextCursor: rows.length > opts.limit ? offset + opts.limit : null };
}

export type ThreadMessage = {
  id: string;
  from: MailParty[];
  to: MailParty[];
  cc: MailParty[];
  date: Date | null;
  subject: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  flags: string[];
  labels: string[];
  attachments: MailAttachment[];
  bodyText: string | null;
};

export type ThreadDetail = Omit<InboxThread, "messageCount" | "participants" | "unread" | "snippet"> & {
  messages: ThreadMessage[];
  /** Notes linked to any message of this thread, newest first. */
  notes: Note[];
};

/** One thread with its messages, oldest first. Throws when it is not the user's. */
export async function getThread(
  db: Database,
  userId: string,
  id: string,
): Promise<ThreadDetail> {
  const [thread] = await db
    .select(threadColumns)
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(and(eq(mailAccounts.userId, userId), eq(mailThreads.id, id)));
  if (!thread) throw new MailThreadNotFoundError();
  const messages = await db
    .select({
      id: mailMessages.id,
      from: mailMessages.from,
      to: mailMessages.to,
      cc: mailMessages.cc,
      date: mailMessages.date,
      subject: mailMessages.subject,
      messageId: mailMessages.messageId,
      inReplyTo: mailMessages.inReplyTo,
      flags: mailMessages.flags,
      labels: mailMessages.labels,
      attachments: mailMessages.attachments,
      bodyText: mailMessages.bodyText,
    })
    .from(mailMessages)
    .where(eq(mailMessages.threadId, id))
    .orderBy(asc(mailMessages.date), asc(mailMessages.uid));
  const notes = await notesForThread(db, userId, id);
  return { ...thread, messages, notes };
}

/** Re-triages one of the user's threads on demand and returns it. A model failure is returned as `error`. */
export async function retriageThread(
  db: Database,
  ai: AIProvider | null,
  userId: string,
  id: string,
  options: TriageOptions,
): Promise<{ thread: ThreadDetail; error: string | null }> {
  await getThread(db, userId, id);
  if (!ai) throw new TriageUnavailableError();
  const { error } = await triageThread(db, ai, id, options);
  return { thread: await getThread(db, userId, id), error };
}
