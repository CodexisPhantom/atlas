import type { Database } from "@atlas/db";
import { calAccounts, calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";

import { notesForEvents, type Note } from "../notes/service";

export const DEFAULT_CALENDAR_EVENT_LIMIT = 500;

export type CalendarEventRange = { start: Date; end: Date };

export type CalendarEventSummary = {
  id: string;
  summary: string | null;
  /** ISO 8601 timestamp. */
  start: string;
  /** ISO 8601 timestamp. */
  end: string;
  allDay: boolean;
  recurring: boolean;
  location: string | null;
  status: string | null;
  calendar: { id: string; name: string; color: string | null };
  /** Notes linked to this event, newest first. */
  notes: Note[];
};

export type CalendarEventList = {
  events: CalendarEventSummary[];
  /** True when more events overlap the range than the query limit. */
  truncated: boolean;
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function parseInstant(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const date = ISO_DATE.exec(text);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    if (!isCalendarDate(year, month, day)) return null;
    return new Date(Date.UTC(year, month - 1, day));
  }
  const dateTime = ISO_DATE_TIME.exec(text);
  if (!dateTime) return null;
  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = dateTime[6] ? Number(dateTime[6]) : 0;
  if (!isCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const RANGE_FORMAT =
  "an ISO 8601 date (for example 2026-11-12) or date-time with a time zone (for example 2026-11-12T00:00:00Z)";

/** Parses a half-open period `[start, end)`. Date-only values are UTC midnight. */
export function parseCalendarEventRange(
  start: unknown,
  end: unknown,
): CalendarEventRange | { error: string } {
  const from = parseInstant(start);
  if (!from) return { error: `start must be ${RANGE_FORMAT}` };
  const to = parseInstant(end);
  if (!to) return { error: `end must be ${RANGE_FORMAT}` };
  if (to.getTime() <= from.getTime()) return { error: "end must be after start" };
  return { start: from, end: to };
}

/**
 * Events mirrored from the caller's calendars that overlap `[range.start, range.end)`.
 * Reads Postgres only: synced events are already expanded per occurrence. Cancelled events
 * are omitted. The calendar join enforces ownership, so another user's events never appear.
 */
export async function listCalendarEvents(
  db: Database,
  userId: string,
  range: CalendarEventRange,
  options: { limit?: number } = {},
): Promise<CalendarEventList> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_CALENDAR_EVENT_LIMIT, 1),
    DEFAULT_CALENDAR_EVENT_LIMIT,
  );
  const rows = await db
    .select({
      id: calEvents.id,
      summary: calEvents.summary,
      start: calEvents.start,
      end: calEvents.end,
      allDay: calEvents.allDay,
      recurring: calEvents.recurring,
      location: calEvents.location,
      status: calEvents.status,
      calendarId: calCalendars.id,
      calendarName: calCalendars.name,
      calendarColor: calCalendars.color,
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
        lt(calEvents.start, range.end),
        gt(calEvents.end, range.start),
        sql`(${calEvents.status} is null or upper(${calEvents.status}) <> 'CANCELLED')`,
      ),
    )
    .orderBy(asc(calEvents.start), asc(calEvents.end), asc(calEvents.id))
    .limit(limit + 1);

  const truncated = rows.length > limit;
  const events = rows.slice(0, limit).map((row) => ({
    id: row.id,
    summary: row.summary,
    start: row.start.toISOString(),
    end: row.end.toISOString(),
    allDay: row.allDay,
    recurring: row.recurring,
    location: row.location,
    status: row.status,
    calendar: {
      id: row.calendarId,
      name: row.calendarName,
      color: row.calendarColor,
    },
  }));
  const notes = await notesForEvents(
    db,
    userId,
    events.map((event) => event.id),
  );
  const notesByEvent = new Map<string, Note[]>();
  for (const note of notes) {
    if (!note.eventId) continue;
    const list = notesByEvent.get(note.eventId);
    if (list) list.push(note);
    else notesByEvent.set(note.eventId, [note]);
  }
  return {
    events: events.map((event) => ({ ...event, notes: notesByEvent.get(event.id) ?? [] })),
    truncated,
  };
}
