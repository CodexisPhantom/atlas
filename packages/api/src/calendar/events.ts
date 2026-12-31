import type { Database } from "@atlas/db";
import { calAccounts, calCalendars, calEventAttendees, calEvents } from "@atlas/db/schema/calendar";
import { and, asc, eq, gt, gte, lt, lte, or, sql } from "drizzle-orm";

import {
  addDaysToKey,
  calendarDateToInstant,
  dateKeyToUtcMidnight,
  resolveTimeZone,
  toDateKey,
} from "../time";

import { notesForEvents, type Note } from "../notes/service";

export const DEFAULT_CALENDAR_EVENT_LIMIT = 500;

export type CalendarEventRange = {
  /** Instant where the range starts, inclusive. */
  start: Date;
  /** Instant where the range ends, exclusive. */
  end: Date;
  /**
   * Local calendar date of the start bound, `YYYY-MM-DD`. Derived from `start` and
   * `timeZone` when omitted.
   */
  startDate?: string;
  /**
   * Exclusive local calendar date of the end bound, `YYYY-MM-DD`. Derived from `end` and
   * `timeZone` when omitted.
   */
  endDate?: string;
  /** IANA time zone used for date-only bounds and all-day events. Defaults to UTC. */
  timeZone?: string;
};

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

function parseBound(
  value: unknown,
  timeZone: string,
): { instant: Date; dateOnly: string | null } | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const date = ISO_DATE.exec(text);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    if (!isCalendarDate(year, month, day)) return null;
    const key = `${date[1]}-${date[2]}-${date[3]}`;
    return { instant: calendarDateToInstant(key, timeZone), dateOnly: key };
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
  return Number.isNaN(parsed.getTime()) ? null : { instant: parsed, dateOnly: null };
}

const RANGE_FORMAT =
  "an ISO 8601 date (for example 2026-11-12) or date-time with a time zone (for example 2026-11-12T00:00:00Z)";

/**
 * Parses a half-open period `[start, end)`. Date-only values are local midnight in
 * `timeZone`, which defaults to UTC.
 */
export function parseCalendarEventRange(
  start: unknown,
  end: unknown,
  timeZone?: string,
): CalendarEventRange | { error: string } {
  const zone = resolveTimeZone(timeZone);
  const from = parseBound(start, zone);
  if (!from) return { error: `start must be ${RANGE_FORMAT}` };
  const to = parseBound(end, zone);
  if (!to) return { error: `end must be ${RANGE_FORMAT}` };
  if (to.instant.getTime() <= from.instant.getTime()) return { error: "end must be after start" };
  const startDate = from.dateOnly ?? toDateKey(from.instant, zone);
  const lastDate = toDateKey(new Date(to.instant.getTime() - 1), zone);
  return {
    start: from.instant,
    end: to.instant,
    startDate,
    endDate: addDaysToKey(lastDate, 1),
    timeZone: zone,
  };
}

/**
 * Events mirrored from the caller's calendars that overlap `[range.start, range.end)`.
 * Date-only bounds in `range` are local dates in `range.timeZone`. All-day events are
 * matched against floating calendar dates, timed events against instants, and zero-duration
 * events match by their start. Reads Postgres only: synced events are already expanded per
 * occurrence. Cancelled events are omitted. Events from disabled accounts stay visible,
 * matching the mail mirror and the Connectors page. The calendar join enforces ownership, so
 * another user's events never appear. `excludeNonBlocking` also drops TRANSPARENT events and
 * events the account owner declined, which do not block a proposed period.
 */
export async function listCalendarEvents(
  db: Database,
  userId: string,
  range: CalendarEventRange,
  options: { limit?: number; includeNotes?: boolean; excludeNonBlocking?: boolean } = {},
): Promise<CalendarEventList> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_CALENDAR_EVENT_LIMIT, 1),
    DEFAULT_CALENDAR_EVENT_LIMIT,
  );
  const timeZone = resolveTimeZone(range.timeZone);
  const startDate = range.startDate ?? toDateKey(range.start, timeZone);
  const endDate =
    range.endDate ?? addDaysToKey(toDateKey(new Date(range.end.getTime() - 1), timeZone), 1);
  const allDayStart = dateKeyToUtcMidnight(startDate);
  const allDayEnd = dateKeyToUtcMidnight(endDate);
  const overlaps = (from: Date, to: Date) =>
    and(
      lt(calEvents.start, to),
      or(
        gt(calEvents.end, from),
        and(lte(calEvents.end, calEvents.start), gte(calEvents.start, from)),
      ),
    );
  const conditions = [
    eq(calAccounts.userId, userId),
    sql`(${calEvents.status} is null or upper(${calEvents.status}) <> 'CANCELLED')`,
    or(
      and(eq(calEvents.allDay, false), overlaps(range.start, range.end)),
      and(eq(calEvents.allDay, true), overlaps(allDayStart, allDayEnd)),
    ),
  ];
  if (options.excludeNonBlocking) {
    conditions.push(
      eq(calEvents.transparent, false),
      sql`not exists (
        select 1 from ${calEventAttendees}
        where ${calEventAttendees.eventId} = ${calEvents.id}
          and upper(coalesce(${calEventAttendees.status}, '')) = 'DECLINED'
          and atlas_normalize_email(${calEventAttendees.email}) = atlas_normalize_email(${calAccounts.email})
      )`,
    );
  }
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
    .where(and(...conditions))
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
  if (options.includeNotes === false) {
    return {
      events: events.map((event) => ({ ...event, notes: [] })),
      truncated,
    };
  }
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
