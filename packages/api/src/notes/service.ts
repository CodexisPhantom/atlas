import type { Database } from "@atlas/db";
import { calAccounts, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { notes } from "@atlas/db/schema/notes";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

/** Columns returned for every note read. `search` stays internal. */
const noteColumns = {
  id: notes.id,
  content: notes.content,
  messageId: notes.messageId,
  eventId: notes.eventId,
  contactId: notes.contactId,
  createdAt: notes.createdAt,
  updatedAt: notes.updatedAt,
};

export type Note = {
  id: string;
  content: string;
  messageId: string | null;
  eventId: string | null;
  contactId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type NoteLink = {
  messageId?: string;
  eventId?: string;
  contactId?: string;
};

/** A link target as supplied by a tool. `threadId` resolves to a message in that thread. */
export type NoteTarget = NoteLink & { threadId?: string };

export type NoteSearchResult = Note & {
  /** `highlight` marks matched words with « ». Plain text, no HTML. */
  highlight: string | null;
};

export class NoteNotFoundError extends Error {
  constructor() {
    super("Note not found");
  }
}

/** A link target that is missing, ambiguous or not owned by the caller. */
export class NoteLinkError extends Error {}

const clean = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

async function ownedMessageId(db: Database, userId: string, messageId: string): Promise<string> {
  const [row] = await db
    .select({ id: mailMessages.id })
    .from(mailMessages)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailMessages.accountId))
    .where(and(eq(mailMessages.id, messageId), eq(mailAccounts.userId, userId)));
  if (!row) throw new NoteLinkError("Message not found");
  return row.id;
}

async function latestMessageId(db: Database, userId: string, threadId: string): Promise<string> {
  const [thread] = await db
    .select({ id: mailThreads.id })
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(and(eq(mailThreads.id, threadId), eq(mailAccounts.userId, userId)));
  if (!thread) throw new NoteLinkError("Thread not found");
  const [message] = await db
    .select({ id: mailMessages.id })
    .from(mailMessages)
    .where(eq(mailMessages.threadId, threadId))
    .orderBy(
      sql`${mailMessages.date} desc nulls last`,
      desc(mailMessages.uid),
      desc(mailMessages.id),
    )
    .limit(1);
  if (!message) throw new NoteLinkError("Thread has no message to link");
  return message.id;
}

async function ownedEventId(db: Database, userId: string, eventId: string): Promise<string> {
  const [row] = await db
    .select({ id: calEvents.id })
    .from(calEvents)
    .innerJoin(calAccounts, eq(calAccounts.id, calEvents.accountId))
    .where(and(eq(calEvents.id, eventId), eq(calAccounts.userId, userId)));
  if (!row) throw new NoteLinkError("Event not found");
  return row.id;
}

async function ownedContactId(db: Database, userId: string, contactId: string): Promise<string> {
  const rawId = contactId.startsWith("card-") ? contactId.slice("card-".length) : contactId;
  const [row] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .innerJoin(cardAccounts, eq(cardAccounts.id, contacts.accountId))
    .where(and(eq(contacts.id, rawId), eq(cardAccounts.userId, userId)));
  if (!row) throw new NoteLinkError("Contact not found");
  return row.id;
}

/**
 * Checks each supplied target belongs to the user and returns the link columns to store.
 * A thread resolves to its latest message. Throws NoteLinkError instead of leaking a
 * foreign id.
 */
export async function resolveNoteTarget(
  db: Database,
  userId: string,
  target: NoteTarget,
): Promise<NoteLink> {
  const messageId = clean(target.messageId);
  const threadId = clean(target.threadId);
  const eventId = clean(target.eventId);
  const contactId = clean(target.contactId);
  if (messageId && threadId) {
    throw new NoteLinkError("Give either messageId or threadId, not both");
  }
  const link: NoteLink = {};
  if (threadId) link.messageId = await latestMessageId(db, userId, threadId);
  else if (messageId) link.messageId = await ownedMessageId(db, userId, messageId);
  if (eventId) link.eventId = await ownedEventId(db, userId, eventId);
  if (contactId) link.contactId = await ownedContactId(db, userId, contactId);
  return link;
}

/** Reads one note of the user. Throws NoteNotFoundError for a missing or foreign id. */
export async function getNote(db: Database, userId: string, id: string): Promise<Note> {
  const [row] = await db
    .select(noteColumns)
    .from(notes)
    .where(and(eq(notes.id, id), eq(notes.userId, userId)));
  if (!row) throw new NoteNotFoundError();
  return row;
}

/** Creates an owned note, validating every linked message, event or contact. */
export async function createNote(
  db: Database,
  userId: string,
  input: { content: string } & NoteLink,
): Promise<Note> {
  const content = input.content.trim();
  if (!content) throw new NoteLinkError("Note content cannot be empty");
  const link = await resolveNoteTarget(db, userId, input);
  const [row] = await db
    .insert(notes)
    .values({
      userId,
      content,
      messageId: link.messageId ?? null,
      eventId: link.eventId ?? null,
      contactId: link.contactId ?? null,
    })
    .returning(noteColumns);
  return row!;
}

/**
 * Adds one or more links to an existing owned note. A new link of a kind replaces the
 * existing link of that kind; other kinds stay as they are.
 */
export async function linkNote(
  db: Database,
  userId: string,
  input: { noteId: string } & NoteLink,
): Promise<Note> {
  await getNote(db, userId, input.noteId);
  const link = await resolveNoteTarget(db, userId, input);
  const changes: Partial<Pick<Note, "messageId" | "eventId" | "contactId">> = {};
  if (link.messageId) changes.messageId = link.messageId;
  if (link.eventId) changes.eventId = link.eventId;
  if (link.contactId) changes.contactId = link.contactId;
  if (Object.keys(changes).length === 0) {
    throw new NoteLinkError("Pick at least one message, event or contact to link");
  }
  const [row] = await db
    .update(notes)
    .set(changes)
    .where(and(eq(notes.id, input.noteId), eq(notes.userId, userId)))
    .returning(noteColumns);
  if (!row) throw new NoteNotFoundError();
  return row;
}

/** Lists the user's notes, optionally narrowed to one linked message, event or contact. */
export async function listNotes(
  db: Database,
  userId: string,
  opts: { messageId?: string; eventId?: string; contactId?: string; limit?: number } = {},
): Promise<Note[]> {
  return db
    .select(noteColumns)
    .from(notes)
    .where(
      and(
        eq(notes.userId, userId),
        opts.messageId !== undefined ? eq(notes.messageId, opts.messageId) : undefined,
        opts.eventId !== undefined ? eq(notes.eventId, opts.eventId) : undefined,
        opts.contactId !== undefined ? eq(notes.contactId, opts.contactId) : undefined,
      ),
    )
    .orderBy(desc(notes.createdAt), desc(notes.id))
    .limit(opts.limit ?? 100);
}

/** Notes linked to any message of one thread, newest first. The caller owns the thread. */
export async function notesForThread(
  db: Database,
  userId: string,
  threadId: string,
): Promise<Note[]> {
  return db
    .select(noteColumns)
    .from(notes)
    .innerJoin(mailMessages, eq(mailMessages.id, notes.messageId))
    .where(and(eq(notes.userId, userId), eq(mailMessages.threadId, threadId)))
    .orderBy(desc(notes.createdAt), desc(notes.id));
}

/** Notes linked to any card of one contact cluster, newest first. Empty ids return none. */
export async function notesForContacts(
  db: Database,
  userId: string,
  contactIds: string[],
): Promise<Note[]> {
  if (contactIds.length === 0) return [];
  return db
    .select(noteColumns)
    .from(notes)
    .where(and(eq(notes.userId, userId), inArray(notes.contactId, contactIds)))
    .orderBy(desc(notes.createdAt), desc(notes.id));
}

/** Notes linked to any of the events, newest first. Empty ids return none. */
export async function notesForEvents(
  db: Database,
  userId: string,
  eventIds: string[],
): Promise<Note[]> {
  if (eventIds.length === 0) return [];
  return db
    .select(noteColumns)
    .from(notes)
    .where(and(eq(notes.userId, userId), inArray(notes.eventId, eventIds)))
    .orderBy(desc(notes.createdAt), desc(notes.id));
}

/**
 * Full-text search over the user's notes, ranked by ts_rank, with a «highlight» excerpt.
 * The simple configuration is used because notes mix languages, as with mail search.
 */
export async function searchNotes(
  db: Database,
  userId: string,
  opts: { query: string; limit: number },
): Promise<NoteSearchResult[]> {
  const q = opts.query.trim();
  if (!q) return [];
  const tsquery = sql`websearch_to_tsquery('simple', ${q})`;
  const rows = await db
    .select({
      ...noteColumns,
      highlight: sql<string | null>`ts_headline('simple', ${notes.content}, ${tsquery}, 'StartSel=«, StopSel=», MaxWords=30, MinWords=10')`,
    })
    .from(notes)
    .where(and(eq(notes.userId, userId), sql`${notes.search} @@ ${tsquery}`))
    .orderBy(sql`ts_rank(${notes.search}, ${tsquery}) desc`, desc(notes.createdAt), desc(notes.id))
    .limit(opts.limit);
  return rows;
}
