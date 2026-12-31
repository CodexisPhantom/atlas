import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import {
  cardAccounts,
  contacts,
  type ContactEmail,
  type ContactPhone,
} from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { and, arrayOverlaps, asc, desc, eq, sql } from "drizzle-orm";

import { threadColumns, withMessages, type InboxThread } from "../mail/inbox";
import { notesForContacts, type Note } from "../notes/service";
import {
  foldName,
  matchesQuery,
  mergeDirectory,
  normalizeEmail,
  possibleMatches,
  type DirectoryCard,
  type DirectoryPerson,
  type MailAddress,
  type PossibleMatch,
  type PossibleMatches,
} from "./merge";

export const CONTACT_THREAD_LIMIT = 100;

const EMPTY_MATCHES: PossibleMatches = { items: [], total: 0 };

/** Junk, spam, drafts and trash folders, and Gmail's matching labels, stay out of contacts. */
const visibleMailMessage = sql`(
  lower(${mailMessages.folder}) !~ '(^|[/.])(trash|junk|spam|drafts?|deleted (items|messages)|junk e-?mail|bulk mail)([/.]|$)'
  and not (
    '\\Trash' = any(${mailMessages.labels})
    or '\\Spam' = any(${mailMessages.labels})
    or '\\Draft' = any(${mailMessages.labels})
  )
)`;

export class ContactNotFoundError extends Error {
  constructor() {
    super("Contact not found");
  }
}

export type ContactListItem = {
  id: string;
  displayName: string;
  organization: string | null;
  emails: string[];
  phones: ContactPhone[];
  fromAddressBook: boolean;
  fromMail: boolean;
  lastInteractionAt: Date | null;
  possibleMatches: PossibleMatch[];
  possibleMatchCount: number;
  /** Every contacts.id row merged into this person. Empty for mail-only contacts. */
  cardIds: string[];
};

export type ContactListPage = {
  items: ContactListItem[];
  nextCursor: number | null;
  total: number;
};

export type ContactEvent = {
  id: string;
  summary: string | null;
  location: string | null;
  start: Date;
  end: Date;
  allDay: boolean;
  status: string | null;
  calendarName: string;
};

export type ContactCardSummary = {
  id: string;
  accountId: string;
  addressBook: string;
  displayName: string;
  firstName: string | null;
  lastName: string | null;
  organization: string | null;
  emails: ContactEmail[];
  phones: ContactPhone[];
  notes: string | null;
};

export type ContactDetail = ContactListItem & {
  firstName: string | null;
  lastName: string | null;
  notes: string | null;
  /** The address-book entries behind this person. Empty for mail-only contacts. */
  cards: ContactCardSummary[];
  threads: InboxThread[];
  hasMoreThreads: boolean;
  events: ContactEvent[];
  linkedNotes: Note[];
};

type MailAggregateRow = {
  email: string;
  name: string | null;
  last_at: Date | string | null;
};

async function loadCards(db: Database, userId: string): Promise<DirectoryCard[]> {
  return db
    .select({
      id: contacts.id,
      accountId: contacts.accountId,
      addressBook: contacts.addressBook,
      externalId: contacts.externalId,
      uid: contacts.uid,
      displayName: contacts.displayName,
      firstName: contacts.firstName,
      lastName: contacts.lastName,
      organization: contacts.organization,
      emails: contacts.emails,
      phones: contacts.phones,
      notes: contacts.notes,
      updatedAt: contacts.updatedAt,
    })
    .from(contacts)
    .innerJoin(cardAccounts, eq(cardAccounts.id, contacts.accountId))
    .where(eq(cardAccounts.userId, userId));
}

async function loadMailAddresses(
  db: Database,
  userId: string,
): Promise<{ addresses: MailAddress[]; own: string[] }> {
  const [accounts, [owner]] = await Promise.all([
    db
      .select({ email: mailAccounts.email })
      .from(mailAccounts)
      .where(eq(mailAccounts.userId, userId)),
    db.select({ email: user.email }).from(user).where(eq(user.id, userId)),
  ]);
  const own = [...accounts.map((account) => account.email), ...(owner ? [owner.email] : [])]
    .map(normalizeEmail)
    .filter(Boolean);

  const result = (await db.execute(sql`
    select
      party.key as email,
      (array_agg(nullif(party.value, '') order by ${mailMessages.date} desc nulls last, ${mailMessages.uid} desc)
        filter (where nullif(party.value, '') is not null))[1] as name,
      max(${mailMessages.date}) as last_at
    from ${mailMessages}
    inner join ${mailAccounts} on ${mailAccounts.id} = ${mailMessages.accountId}
    cross join lateral jsonb_each_text(${mailMessages.participantNames}) as party
    where ${mailAccounts.userId} = ${userId}
      and ${visibleMailMessage}
    group by party.key
  `)) as unknown as { rows: MailAggregateRow[] };

  const addresses = (result.rows ?? []).map((row) => ({
    email: row.email,
    name: row.name,
    lastAt: row.last_at ? new Date(row.last_at) : null,
  }));
  return { addresses, own };
}

async function loadPeople(db: Database, userId: string): Promise<DirectoryPerson[]> {
  const [cards, mail] = await Promise.all([loadCards(db, userId), loadMailAddresses(db, userId)]);
  return mergeDirectory(cards, mail.addresses, mail.own).toSorted((a, b) => {
    const byName = foldName(a.displayName).localeCompare(foldName(b.displayName));
    return byName || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id);
  });
}

function cardDisplayName(card: DirectoryCard): string {
  return (
    card.displayName?.trim() ||
    [card.firstName, card.lastName].filter(Boolean).join(" ").trim() ||
    card.emails[0]?.value ||
    card.externalId
  );
}

function toListItem(person: DirectoryPerson, matches: PossibleMatches): ContactListItem {
  return {
    id: person.id,
    displayName: person.displayName,
    organization: person.organization,
    emails: person.emails,
    phones: person.phones,
    fromAddressBook: person.fromAddressBook,
    fromMail: person.fromMail,
    lastInteractionAt: person.lastInteractionAt,
    possibleMatches: matches.items,
    possibleMatchCount: matches.total,
    cardIds: person.cards.map((card) => card.id),
  };
}

/** One merged contact by its person id, without threads, events or notes. */
export async function findContactSummary(
  db: Database,
  userId: string,
  id: string,
): Promise<ContactListItem | null> {
  const people = await loadPeople(db, userId);
  const person = people.find((candidate) => candidate.id === id);
  return person ? toListItem(person, EMPTY_MATCHES) : null;
}

/** Every merged contact matching a search query, for exact name resolution. */
export async function listMatchingContacts(
  db: Database,
  userId: string,
  query: string,
): Promise<ContactListItem[]> {
  const people = await loadPeople(db, userId);
  const trimmed = query.trim();
  const filtered = trimmed ? people.filter((person) => matchesQuery(person, trimmed)) : people;
  return filtered.map((person) => toListItem(person, EMPTY_MATCHES));
}

/** Searches the merged address-book and mail list, one entry per person. */
export async function listContacts(
  db: Database,
  userId: string,
  opts: { query?: string; limit: number; cursor?: number },
): Promise<ContactListPage> {
  const people = await loadPeople(db, userId);
  const query = opts.query?.trim() ?? "";
  const filtered = query ? people.filter((person) => matchesQuery(person, query)) : people;
  const offset = opts.cursor ?? 0;
  const page = filtered.slice(offset, offset + opts.limit);
  const matches = possibleMatches(people, page);
  return {
    items: page.map((person) => toListItem(person, matches.get(person.id) ?? EMPTY_MATCHES)),
    nextCursor: offset + opts.limit < filtered.length ? offset + opts.limit : null,
    total: filtered.length,
  };
}

function emailList(emails: string[]) {
  return sql.join(
    emails.map((email) => sql`${email}`),
    sql`, `,
  );
}

async function contactThreads(
  db: Database,
  userId: string,
  emails: string[],
): Promise<{ threads: InboxThread[]; hasMoreThreads: boolean }> {
  if (emails.length === 0) return { threads: [], hasMoreThreads: false };
  const rows = await db
    .select(threadColumns)
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(
      and(
        eq(mailAccounts.userId, userId),
        sql`exists (
          select 1
          from ${mailMessages}
          where ${mailMessages.threadId} = ${mailThreads.id}
            and ${arrayOverlaps(mailMessages.participants, emails)}
            and ${visibleMailMessage}
        )`,
      ),
    )
    .orderBy(sql`${mailThreads.lastMessageAt} desc nulls last`, desc(mailThreads.id))
    .limit(CONTACT_THREAD_LIMIT + 1);
  const threads = await withMessages(db, rows.slice(0, CONTACT_THREAD_LIMIT));
  return { threads, hasMoreThreads: rows.length > CONTACT_THREAD_LIMIT };
}

async function contactEvents(
  db: Database,
  userId: string,
  emails: string[],
): Promise<ContactEvent[]> {
  if (emails.length === 0) return [];
  const list = emailList(emails);
  return db
    .select({
      id: calEvents.id,
      summary: calEvents.summary,
      location: calEvents.location,
      start: calEvents.start,
      end: calEvents.end,
      allDay: calEvents.allDay,
      status: calEvents.status,
      calendarName: calCalendars.name,
    })
    .from(calEvents)
    .innerJoin(calAccounts, eq(calAccounts.id, calEvents.accountId))
    .innerJoin(
      calCalendars,
      and(
        eq(calCalendars.id, calEvents.calendarId),
        eq(calCalendars.accountId, calEvents.accountId),
      ),
    )
    .where(
      and(
        eq(calAccounts.userId, userId),
        sql`(
          atlas_normalize_email(${calEvents.organizer} ->> 'email') in (${list})
          or exists (
            select 1
            from ${calEventAttendees}
            where ${calEventAttendees.eventId} = ${calEvents.id}
              and atlas_normalize_email(${calEventAttendees.email}) in (${list})
          )
        )`,
      ),
    )
    .orderBy(asc(calEvents.start), asc(calEvents.id));
}

function lastInteraction(
  mailAt: Date | null,
  events: ContactEvent[],
  now = Date.now(),
): Date | null {
  let latest = mailAt;
  for (const event of events) {
    if (event.end.getTime() > now || event.status?.toUpperCase() === "CANCELLED") continue;
    if (!latest || event.start > latest) latest = event.start;
  }
  return latest;
}

/** One contact with details, mail threads, events, notes and possible matches. */
export async function getContact(db: Database, userId: string, id: string): Promise<ContactDetail> {
  const people = await loadPeople(db, userId);
  const person = people.find((candidate) => candidate.id === id);
  if (!person) throw new ContactNotFoundError();
  const cardIds = person.cards.map((card) => card.id);
  const cards: ContactCardSummary[] = person.cards.map((card) => ({
    id: card.id,
    accountId: card.accountId,
    addressBook: card.addressBook,
    displayName: cardDisplayName(card),
    firstName: card.firstName,
    lastName: card.lastName,
    organization: card.organization,
    emails: card.emails,
    phones: card.phones,
    notes: card.notes,
  }));
  const [threadPage, events, linkedNotes] = await Promise.all([
    contactThreads(db, userId, person.matchEmails),
    contactEvents(db, userId, person.matchEmails),
    notesForContacts(db, userId, cardIds),
  ]);
  const matches = possibleMatches(people, [person]);
  return {
    ...toListItem(person, matches.get(person.id) ?? EMPTY_MATCHES),
    firstName: person.firstName,
    lastName: person.lastName,
    notes: person.notes,
    cards,
    lastInteractionAt: lastInteraction(person.lastInteractionAt, events),
    threads: threadPage.threads,
    hasMoreThreads: threadPage.hasMoreThreads,
    events,
    linkedNotes,
  };
}
