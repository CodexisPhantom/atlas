import type { Database } from "@atlas/db";
import {
  calAccounts,
  calCalendars,
  calEventAttendees,
  calEvents,
  calSyncState,
  type CalOrganizer,
} from "@atlas/db/schema/calendar";
import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { withCalendarAccount } from "./accounts";
import {
  calendarErrorMessage,
  CalDavHttpError,
  type CalDavAttendee,
  type CalDavCalendar,
  type CalDavConnectionConfig,
  type CalDavConnector,
  type CalDavEvent,
  type CalendarDateRange,
  type CreatedCalDavEvent,
  type NewCalDavEvent,
} from "./connector";

type Open = (config: CalDavConnectionConfig) => Promise<CalDavConnector>;

export type CalendarSyncStats = {
  calendars: number;
  inserted: number;
  updated: number;
  deleted: number;
};

export type DueCalendarSyncResult =
  | { accountId: string; stats: CalendarSyncStats }
  | { accountId: string; error: string };

export class CalendarNotFoundError extends Error {
  constructor() {
    super("Calendar not found");
  }
}

export const CALENDAR_SYNC_PAST_DAYS = 30;
export const CALENDAR_SYNC_FUTURE_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Events mirrored from now back 30 days and forward 365 days; recurring series expand inside. */
export function calendarSyncWindow(now: Date = new Date()): CalendarDateRange {
  return {
    start: new Date(now.getTime() - CALENDAR_SYNC_PAST_DAYS * DAY_MS),
    end: new Date(now.getTime() + CALENDAR_SYNC_FUTURE_DAYS * DAY_MS),
  };
}

const excluded = (column: PgColumn) => sql`excluded.${sql.identifier(column.name)}`;

const organizerKey = (organizer: CalOrganizer | null | undefined): string =>
  organizer ? JSON.stringify([organizer.email ?? null, organizer.name ?? null]) : "";

const attendeeKey = (attendee: CalDavAttendee): string =>
  JSON.stringify([
    attendee.email ?? null,
    attendee.name ?? null,
    attendee.role ?? null,
    attendee.status ?? null,
  ]);

const attendeesKey = (attendees: CalDavAttendee[]): string =>
  attendees.map(attendeeKey).sort().join("\n");

const externalIdOf = (event: CalDavEvent): string =>
  event.recurrenceId ? `${event.uid}#${event.recurrenceId}` : event.uid;

const supportsEvents = (calendar: { supportedComponents: string[] }): boolean =>
  calendar.supportedComponents.length === 0 ||
  calendar.supportedComponents.some((component) => component.trim().toUpperCase() === "VEVENT");

const activeCalendarAccountOps = new Map<string, Promise<void>>();

/** Serializes in-process calendar account operations without holding a DB transaction. */
async function withCalendarAccountLock<T>(accountId: string, run: () => Promise<T>): Promise<T> {
  const previous = activeCalendarAccountOps.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  activeCalendarAccountOps.set(accountId, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (activeCalendarAccountOps.get(accountId) === tail) {
      activeCalendarAccountOps.delete(accountId);
    }
  }
}

const overlaps = (start: Date, end: Date, range: CalendarDateRange): boolean => {
  if (end.getTime() <= start.getTime()) {
    return start.getTime() >= range.start.getTime() && start.getTime() < range.end.getTime();
  }
  return end.getTime() > range.start.getTime() && start.getTime() < range.end.getTime();
};

async function syncCalendars(
  db: Database,
  accountId: string,
  calendars: CalDavCalendar[],
  stats: CalendarSyncStats,
): Promise<Map<string, string>> {
  const existing = await db
    .select()
    .from(calCalendars)
    .where(eq(calCalendars.accountId, accountId));
  if (calendars.length === 0 && existing.length > 0) {
    throw new Error("CalDAV server returned no calendars; keeping the existing calendar mirror");
  }
  const incomingHrefs = new Set(calendars.map((calendar) => calendar.href));

  for (const calendar of calendars) {
    const values = {
      accountId,
      href: calendar.href,
      name: calendar.name,
      description: calendar.description ?? null,
      color: calendar.color ?? null,
      supportedComponents: calendar.supportedComponents,
    };
    await db
      .insert(calCalendars)
      .values(values)
      .onConflictDoUpdate({
        target: [calCalendars.accountId, calCalendars.href],
        set: {
          name: excluded(calCalendars.name),
          description: excluded(calCalendars.description),
          color: excluded(calCalendars.color),
          supportedComponents: excluded(calCalendars.supportedComponents),
        },
        setWhere: or(
          sql`${calCalendars.name} is distinct from ${excluded(calCalendars.name)}`,
          sql`${calCalendars.description} is distinct from ${excluded(calCalendars.description)}`,
          sql`${calCalendars.color} is distinct from ${excluded(calCalendars.color)}`,
          sql`${calCalendars.supportedComponents} is distinct from ${excluded(calCalendars.supportedComponents)}`,
        ),
      });
  }

  const removed = existing.filter((calendar) => !incomingHrefs.has(calendar.href));
  if (removed.length > 0) {
    const removedIds = removed.map((calendar) => calendar.id);
    const gone = await db
      .select({ id: calEvents.id })
      .from(calEvents)
      .where(inArray(calEvents.calendarId, removedIds));
    stats.deleted += gone.length;
    await db.delete(calCalendars).where(inArray(calCalendars.id, removedIds));
  }

  const rows = await db
    .select({ id: calCalendars.id, href: calCalendars.href })
    .from(calCalendars)
    .where(eq(calCalendars.accountId, accountId));
  return new Map(rows.map((row) => [row.href, row.id]));
}

type EventRow = typeof calEvents.$inferSelect;
type AttendeeRow = typeof calEventAttendees.$inferSelect;

function eventValues(
  accountId: string,
  calendarId: string,
  externalId: string,
  event: CalDavEvent,
) {
  return {
    accountId,
    calendarId,
    externalId,
    uid: event.uid,
    recurrenceId: event.recurrenceId ?? null,
    resourceHref: event.resourceHref,
    summary: event.summary ?? null,
    description: event.description ?? null,
    location: event.location ?? null,
    status: event.status ?? null,
    start: new Date(event.start),
    end: new Date(event.end),
    allDay: event.allDay,
    transparent: event.transparent ?? false,
    recurring: event.recurring,
    organizer: event.organizer ?? null,
  };
}

function eventDiffers(existing: EventRow, values: ReturnType<typeof eventValues>): boolean {
  return (
    existing.uid !== values.uid ||
    existing.recurrenceId !== values.recurrenceId ||
    existing.resourceHref !== values.resourceHref ||
    existing.summary !== values.summary ||
    existing.description !== values.description ||
    existing.location !== values.location ||
    existing.status !== values.status ||
    existing.start.getTime() !== values.start.getTime() ||
    existing.end.getTime() !== values.end.getTime() ||
    existing.allDay !== values.allDay ||
    existing.transparent !== values.transparent ||
    existing.recurring !== values.recurring ||
    organizerKey(existing.organizer) !== organizerKey(values.organizer)
  );
}

async function replaceAttendees(
  db: Database,
  eventId: string,
  attendees: CalDavAttendee[],
): Promise<void> {
  await db.delete(calEventAttendees).where(eq(calEventAttendees.eventId, eventId));
  if (attendees.length === 0) return;
  await db.insert(calEventAttendees).values(
    attendees.map((attendee) => ({
      eventId,
      email: attendee.email ?? null,
      name: attendee.name ?? null,
      role: attendee.role ?? null,
      status: attendee.status ?? null,
    })),
  );
}

async function writeEvent(
  db: Database,
  accountId: string,
  calendarId: string,
  incoming: CalDavEvent,
  existing: EventRow | undefined,
  existingAttendees: AttendeeRow[],
  stats: CalendarSyncStats,
): Promise<boolean> {
  const externalId = externalIdOf(incoming);
  const values = eventValues(accountId, calendarId, externalId, incoming);

  if (!existing) {
    const [upserted] = await db
      .insert(calEvents)
      .values(values)
      .onConflictDoUpdate({
        target: [calEvents.calendarId, calEvents.externalId],
        set: {
          uid: excluded(calEvents.uid),
          recurrenceId: excluded(calEvents.recurrenceId),
          resourceHref: excluded(calEvents.resourceHref),
          summary: excluded(calEvents.summary),
          description: excluded(calEvents.description),
          location: excluded(calEvents.location),
          status: excluded(calEvents.status),
          start: excluded(calEvents.start),
          end: excluded(calEvents.end),
          allDay: excluded(calEvents.allDay),
          transparent: excluded(calEvents.transparent),
          recurring: excluded(calEvents.recurring),
          organizer: excluded(calEvents.organizer),
        },
      })
      .returning({ id: calEvents.id });
    await replaceAttendees(db, upserted!.id, incoming.attendees);
    stats.inserted++;
    return true;
  }

  const fieldsChanged = eventDiffers(existing, values);
  const oldAttendees = existingAttendees.map((row) => ({
    ...(row.email ? { email: row.email } : {}),
    ...(row.name ? { name: row.name } : {}),
    ...(row.role ? { role: row.role } : {}),
    ...(row.status ? { status: row.status } : {}),
  }));
  const attendeesChanged = attendeesKey(oldAttendees) !== attendeesKey(incoming.attendees);
  if (!fieldsChanged && !attendeesChanged) return false;

  if (fieldsChanged) {
    await db.update(calEvents).set(values).where(eq(calEvents.id, existing.id));
  }
  if (attendeesChanged) await replaceAttendees(db, existing.id, incoming.attendees);
  stats.updated++;
  return true;
}

async function syncEventsForCalendar(
  db: Database,
  accountId: string,
  calendarId: string,
  incoming: CalDavEvent[],
  range: CalendarDateRange,
  preserveMissing: boolean,
  stats: CalendarSyncStats,
): Promise<boolean> {
  const existing = await db.select().from(calEvents).where(eq(calEvents.calendarId, calendarId));
  const existingByExternal = new Map(existing.map((row) => [row.externalId, row]));
  const existingAttendees = existing.length
    ? await db
        .select()
        .from(calEventAttendees)
        .where(
          inArray(
            calEventAttendees.eventId,
            existing.map((row) => row.id),
          ),
        )
    : [];
  const attendeesByEvent = new Map<string, AttendeeRow[]>();
  for (const row of existingAttendees) {
    const list = attendeesByEvent.get(row.eventId);
    if (list) list.push(row);
    else attendeesByEvent.set(row.eventId, [row]);
  }

  const deduped = new Map<string, CalDavEvent>();
  for (const event of incoming) deduped.set(externalIdOf(event), event);

  const live = new Set<string>();
  let changed = false;
  for (const [externalId, event] of deduped) {
    live.add(externalId);
    const row = existingByExternal.get(externalId);
    const didChange = await writeEvent(
      db,
      accountId,
      calendarId,
      event,
      row,
      row ? (attendeesByEvent.get(row.id) ?? []) : [],
      stats,
    );
    changed = changed || didChange;
  }
  const gone = preserveMissing
    ? []
    : existing.filter((row) => !live.has(row.externalId) && overlaps(row.start, row.end, range));
  if (gone.length > 0) {
    await db.delete(calEvents).where(
      inArray(
        calEvents.id,
        gone.map((row) => row.id),
      ),
    );
    stats.deleted += gone.length;
    changed = true;
  }
  return changed;
}

async function writeSyncState(
  db: Database,
  accountId: string,
  calendarId: string,
  runAt: Date,
  changed: boolean,
): Promise<void> {
  const [state] = await db
    .select()
    .from(calSyncState)
    .where(eq(calSyncState.calendarId, calendarId));
  if (!state) {
    await db.insert(calSyncState).values({ accountId, calendarId, lastRunAt: runAt });
  } else if (changed) {
    await db
      .update(calSyncState)
      .set({ lastRunAt: runAt, lastError: null })
      .where(eq(calSyncState.id, state.id));
  }
}

/**
 * Mirrors calendars and expanded events into Postgres. Recurring series expand inside the
 * scan window. Rows are upserted on (calendar, external id) and written only when a value
 * differs, so a second sync over unchanged data writes nothing.
 */
export async function syncCalendarAccount(
  db: Database,
  key: Uint8Array,
  id: string,
  userId: string,
  open?: Open,
  options: { now?: Date; range?: CalendarDateRange } = {},
): Promise<CalendarSyncStats> {
  const now = options.now ?? new Date();
  const range = options.range ?? calendarSyncWindow(now);
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`calendar_account:${id}`}))`);
    try {
      const { result } = await withCalendarAccount(
        tx,
        key,
        id,
        userId,
        async (connector) => {
          const stats: CalendarSyncStats = { calendars: 0, inserted: 0, updated: 0, deleted: 0 };
          const calendars = await connector.listCalendars();
          const calendarIds = await syncCalendars(tx, id, calendars, stats);
          for (const calendar of calendars) {
            if (!supportsEvents(calendar)) continue;
            const calendarId = calendarIds.get(calendar.href);
            if (!calendarId) continue;
            const { events, failedResources } = await connector.fetchEvents(calendar.href, range);
            const changed = await syncEventsForCalendar(
              tx,
              id,
              calendarId,
              events,
              range,
              failedResources > 0,
              stats,
            );
            await writeSyncState(tx, id, calendarId, now, changed);
            stats.calendars++;
          }
          return stats;
        },
        open,
      );
      return { ok: true as const, stats: result };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.stats;
}

function createdFromEvent(event: CalDavEvent): CreatedCalDavEvent {
  return { uid: event.uid, resourceHref: event.resourceHref, event };
}

async function fetchExistingByUid(
  connector: CalDavConnector,
  calendarHref: string,
  uid: string,
): Promise<CalDavEvent | null> {
  try {
    return await connector.fetchEventByUid(calendarHref, uid);
  } catch {
    return null;
  }
}

async function mirrorCreatedEvent(
  db: Database,
  accountId: string,
  calendarId: string,
  created: CreatedCalDavEvent,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`calendar_account:${accountId}`}))`,
    );
    const externalId = externalIdOf(created.event);
    const [existing] = await tx
      .select()
      .from(calEvents)
      .where(and(eq(calEvents.calendarId, calendarId), eq(calEvents.externalId, externalId)));
    const attendeeRows = existing
      ? await tx.select().from(calEventAttendees).where(eq(calEventAttendees.eventId, existing.id))
      : [];
    const stats: CalendarSyncStats = { calendars: 0, inserted: 0, updated: 0, deleted: 0 };
    await writeEvent(tx, accountId, calendarId, created.event, existing, attendeeRows, stats);
    await writeSyncState(tx, accountId, calendarId, new Date(), true);
  });
}

/**
 * Creates an event over CalDAV and reconciles the created occurrence into the mirror.
 * The network session and mirror write stay outside a DB transaction; a 412, timeout or 5xx
 * after the PUT checks the server by UID and reconciles the existing event before failing.
 */
export async function createCalendarEvent(
  db: Database,
  key: Uint8Array,
  accountId: string,
  userId: string,
  calendarId: string,
  input: NewCalDavEvent,
  open?: Open,
): Promise<CreatedCalDavEvent> {
  return withCalendarAccountLock(accountId, async () => {
    const [calendar] = await db
      .select({
        id: calCalendars.id,
        href: calCalendars.href,
        supportedComponents: calCalendars.supportedComponents,
      })
      .from(calCalendars)
      .innerJoin(calAccounts, eq(calCalendars.accountId, calAccounts.id))
      .where(
        and(
          eq(calCalendars.id, calendarId),
          eq(calCalendars.accountId, accountId),
          eq(calAccounts.userId, userId),
        ),
      );
    if (!calendar) throw new CalendarNotFoundError();
    if (!supportsEvents(calendar)) throw new Error("Calendar does not support events.");
    const uid = input.uid?.trim() || `${crypto.randomUUID()}@atlas`;
    const desired: NewCalDavEvent = { ...input, uid };

    const { result } = await withCalendarAccount(
      db,
      key,
      accountId,
      userId,
      async (connector) => {
        let created: CreatedCalDavEvent;
        try {
          created = await connector.createEvent(calendar.href, desired);
        } catch (error) {
          const recoverable =
            !(error instanceof CalDavHttpError) || error.status === 412 || error.status >= 500;
          const existing = recoverable
            ? await fetchExistingByUid(connector, calendar.href, uid)
            : null;
          if (!existing) throw error;
          created = createdFromEvent(existing);
        }
        try {
          await mirrorCreatedEvent(db, accountId, calendarId, created);
        } catch (error) {
          const existing = await fetchExistingByUid(connector, calendar.href, uid);
          if (!existing) throw error;
          created = createdFromEvent(existing);
          await mirrorCreatedEvent(db, accountId, calendarId, created);
        }
        return created;
      },
      open,
    );
    return result;
  });
}

/** The scheduler tick: syncs every enabled account not waiting for re-auth and due for retry. */
export async function syncDueCalendarAccounts(
  db: Database,
  key: Uint8Array,
  now: Date = new Date(),
  open?: Open,
): Promise<DueCalendarSyncResult[]> {
  const due = await db
    .select({ id: calAccounts.id, userId: calAccounts.userId })
    .from(calAccounts)
    .where(
      and(
        eq(calAccounts.enabled, true),
        ne(calAccounts.status, "auth_failed"),
        or(isNull(calAccounts.nextRetryAt), lte(calAccounts.nextRetryAt, now)),
      ),
    );
  const results: DueCalendarSyncResult[] = [];
  for (const account of due) {
    try {
      results.push({
        accountId: account.id,
        stats: await syncCalendarAccount(db, key, account.id, account.userId, open, { now }),
      });
    } catch (error) {
      results.push({
        accountId: account.id,
        error: calendarErrorMessage(error),
      });
    }
  }
  return results;
}
