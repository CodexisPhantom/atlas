import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts, type ContactPhone } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { and, asc, desc, eq, sql } from "drizzle-orm";

import { threadColumns, withMessages, type InboxThread } from "../mail/inbox";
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
} from "./merge";

const CONTACT_THREAD_LIMIT = 100;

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

export type ContactDetail = ContactListItem & {
  firstName: string | null;
  lastName: string | null;
  notes: string | null;
  threads: InboxThread[];
  events: ContactEvent[];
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
      lower(btrim(party ->> 'address')) as email,
      (array_agg(nullif(btrim(party ->> 'name'), '') order by ${mailMessages.date} desc nulls last, ${mailMessages.uid} desc)
        filter (where nullif(btrim(party ->> 'name'), '') is not null))[1] as name,
      max(${mailMessages.date}) as last_at
    from ${mailMessages}
    inner join ${mailAccounts} on ${mailAccounts.id} = ${mailMessages.accountId}
    cross join lateral jsonb_array_elements(
      ${mailMessages.from} || ${mailMessages.to} || ${mailMessages.cc}
    ) as party
    where ${mailAccounts.userId} = ${userId}
      and nullif(btrim(party ->> 'address'), '') is not null
    group by lower(btrim(party ->> 'address'))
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

function toListItem(person: DirectoryPerson, matches: PossibleMatch[]): ContactListItem {
  return {
    id: person.id,
    displayName: person.displayName,
    organization: person.organization,
    emails: person.emails,
    phones: person.phones,
    fromAddressBook: person.fromAddressBook,
    fromMail: person.fromMail,
    lastInteractionAt: person.lastInteractionAt,
    possibleMatches: matches,
  };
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
  const matches = possibleMatches(people);
  return {
    items: page.map((person) => toListItem(person, matches.get(person.id) ?? [])),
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
): Promise<InboxThread[]> {
  if (emails.length === 0) return [];
  const list = emailList(emails);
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
          cross join lateral jsonb_array_elements(
            ${mailMessages.from} || ${mailMessages.to} || ${mailMessages.cc}
          ) as party
          where ${mailMessages.threadId} = ${mailThreads.id}
            and lower(btrim(coalesce(party ->> 'address', ''))) in (${list})
        )`,
      ),
    )
    .orderBy(sql`${mailThreads.lastMessageAt} desc nulls last`, desc(mailThreads.id))
    .limit(CONTACT_THREAD_LIMIT);
  return withMessages(db, rows);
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
          lower(btrim(coalesce(${calEvents.organizer} ->> 'email', ''))) in (${list})
          or exists (
            select 1
            from ${calEventAttendees}
            where ${calEventAttendees.eventId} = ${calEvents.id}
              and lower(btrim(coalesce(${calEventAttendees.email}, ''))) in (${list})
          )
        )`,
      ),
    )
    .orderBy(asc(calEvents.start), asc(calEvents.id));
}

/** One contact with details, mail threads, events and possible matches. */
export async function getContact(db: Database, userId: string, id: string): Promise<ContactDetail> {
  const people = await loadPeople(db, userId);
  const person = people.find((candidate) => candidate.id === id);
  if (!person) throw new ContactNotFoundError();
  const [threads, events] = await Promise.all([
    contactThreads(db, userId, person.emails),
    contactEvents(db, userId, person.emails),
  ]);
  const matches = possibleMatches(people);
  return {
    ...toListItem(person, matches.get(person.id) ?? []),
    firstName: person.firstName,
    lastName: person.lastName,
    notes: person.notes,
    threads,
    events,
  };
}
