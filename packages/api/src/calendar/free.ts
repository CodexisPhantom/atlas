import type { Database } from "@atlas/db";

import {
  addDaysToKey,
  calendarDateTimeToInstant,
  dateKeyToUtcMidnight,
  dayOfWeekOfKey,
  resolveTimeZone,
  toDateKey,
} from "../time";
import { eventDayRange } from "./day";
import {
  DEFAULT_CALENDAR_EVENT_LIMIT,
  listCalendarEvents,
  type CalendarEventRange,
  type CalendarEventSummary,
} from "./events";
import { calendarSyncWindow } from "./sync";

export const DEFAULT_FREE_SLOT_DAY_START = "09:00";
export const DEFAULT_FREE_SLOT_DAY_END = "18:00";
export const DEFAULT_FREE_SLOT_LIMIT = 10;
export const MAX_FREE_SLOT_LIMIT = 50;
export const MAX_FREE_SLOT_DURATION_MINUTES = 24 * 60;
export const MAX_FREE_SLOT_DAYS = 366;

export type FreeSlot = {
  /** ISO 8601 timestamp. */
  start: string;
  /** ISO 8601 timestamp. */
  end: string;
};

export type FreeSlotReport = {
  slots: FreeSlot[];
  /** True when more free slots fit the period than the tool returns. */
  truncated: boolean;
  /** Set when part of the period is outside the mirror window or events overflow the query. */
  warning?: string;
};

export type FindFreeSlotsOptions = {
  durationMinutes: number;
  dayStart?: string;
  dayEnd?: string;
  includeWeekends?: boolean;
  limit?: number;
  timeZone?: string;
  /** Slots never start before this instant. */
  notBefore?: Date;
};

type Clock = { hour: number; minute: number };

function parseClock(value: string | undefined, fallback: string): Clock | null {
  const text = (value ?? fallback).trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

const minutesOf = (clock: Clock) => clock.hour * 60 + clock.minute;

const DAY_MS = 24 * 60 * 60 * 1000;
const QUARTER_HOUR_MS = 15 * 60 * 1000;

function daysBetweenKeys(startDate: string, endDate: string): number {
  return Math.round(
    (dateKeyToUtcMidnight(endDate).getTime() - dateKeyToUtcMidnight(startDate).getTime()) / DAY_MS,
  );
}

function blockAllDayDates(events: CalendarEventSummary[], timeZone: string): Set<string> {
  const blocked = new Set<string>();
  for (const event of events) {
    if (!event.allDay) continue;
    const { first, last } = eventDayRange(event, timeZone);
    for (let key = first; key <= last; key = addDaysToKey(key, 1)) blocked.add(key);
  }
  return blocked;
}

type BusyInterval = { start: number; end: number };

function busyForDay(events: CalendarEventSummary[], from: number, to: number): BusyInterval[] {
  const busy: BusyInterval[] = [];
  for (const event of events) {
    if (event.allDay) continue;
    const eventStart = new Date(event.start).getTime();
    const eventEnd = new Date(event.end).getTime();
    if (eventEnd <= eventStart) {
      if (eventStart < from || eventStart >= to) continue;
      // A zero-duration event blocks the minute it sits on.
      busy.push({ start: eventStart, end: Math.min(to, eventStart + 60_000) });
      continue;
    }
    if (eventEnd <= from || eventStart >= to) continue;
    busy.push({ start: Math.max(from, eventStart), end: Math.min(to, eventEnd) });
  }
  busy.sort((a, b) => a.start - b.start || a.end - b.end);
  return busy;
}

/** Adds the earliest slot of `durationMs` in every free gap of one day. */
function gapsForDay(
  busy: BusyInterval[],
  from: number,
  to: number,
  durationMs: number,
  add: (start: number) => boolean,
): boolean {
  let cursor = from;
  for (const interval of busy) {
    if (interval.end <= cursor) continue;
    const gapEnd = Math.min(interval.start, to);
    if (gapEnd - cursor >= durationMs && !add(cursor)) return false;
    cursor = Math.max(cursor, interval.end);
    if (cursor >= to) break;
  }
  if (cursor < to && to - cursor >= durationMs && !add(cursor)) return false;
  return true;
}

/**
 * Finds free slots of a fixed length in the caller's calendar mirror. Reads Postgres only,
 * uses the same blocking rules as `findCalendarConflicts`, and only searches inside the
 * local day window on weekdays unless weekends are included.
 */
export async function findFreeSlots(
  db: Database,
  userId: string,
  range: CalendarEventRange,
  options: FindFreeSlotsOptions,
): Promise<FreeSlotReport | { error: string }> {
  const { durationMinutes } = options;
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < 1 ||
    durationMinutes > MAX_FREE_SLOT_DURATION_MINUTES
  ) {
    return {
      error: `durationMinutes must be a whole number from 1 to ${MAX_FREE_SLOT_DURATION_MINUTES}`,
    };
  }
  const dayStart = parseClock(options.dayStart, DEFAULT_FREE_SLOT_DAY_START);
  if (!dayStart) return { error: "dayStart must be a local time such as 09:00" };
  const dayEnd = parseClock(options.dayEnd, DEFAULT_FREE_SLOT_DAY_END);
  if (!dayEnd) return { error: "dayEnd must be a local time such as 18:00" };
  if (minutesOf(dayEnd) <= minutesOf(dayStart)) {
    return { error: "dayEnd must be after dayStart" };
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > MAX_FREE_SLOT_LIMIT)
  ) {
    return { error: `limit must be a whole number from 1 to ${MAX_FREE_SLOT_LIMIT}` };
  }
  const limit = options.limit ?? DEFAULT_FREE_SLOT_LIMIT;
  const timeZone = resolveTimeZone(options.timeZone ?? range.timeZone);
  const startDate = toDateKey(range.start, timeZone);
  const endDate = addDaysToKey(toDateKey(new Date(range.end.getTime() - 1), timeZone), 1);
  const dayCount = daysBetweenKeys(startDate, endDate);
  if (dayCount <= 0) return { error: "The period is empty" };
  if (dayCount > MAX_FREE_SLOT_DAYS) {
    return { error: `The period must cover at most ${MAX_FREE_SLOT_DAYS} days` };
  }
  const keys: string[] = [];
  for (let key = startDate; key < endDate; key = addDaysToKey(key, 1)) {
    keys.push(key);
  }
  const queryRange: CalendarEventRange = { ...range, startDate, endDate, timeZone };

  const { events, truncated: eventsTruncated } = await listCalendarEvents(db, userId, queryRange, {
    limit: DEFAULT_CALENDAR_EVENT_LIMIT,
    includeNotes: false,
    excludeNonBlocking: true,
  });
  const allDayBlocked = blockAllDayDates(events, timeZone);
  const durationMs = durationMinutes * 60_000;
  const slots: FreeSlot[] = [];
  let truncated = false;

  const add = (startMs: number): boolean => {
    if (slots.length >= limit) {
      truncated = true;
      return false;
    }
    slots.push({
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + durationMs).toISOString(),
    });
    return true;
  };

  const includeWeekends = options.includeWeekends === true;
  // Rounded up so a search made at 10:07 offers 10:15.
  const earliest = options.notBefore
    ? Math.max(
        range.start.getTime(),
        Math.ceil(options.notBefore.getTime() / QUARTER_HOUR_MS) * QUARTER_HOUR_MS,
      )
    : range.start.getTime();
  for (const key of keys) {
    if (truncated) break;
    if (!includeWeekends) {
      const weekday = dayOfWeekOfKey(key);
      if (weekday === 0 || weekday === 6) continue;
    }
    if (allDayBlocked.has(key)) continue;
    const dayWindowStart = calendarDateTimeToInstant(key, dayStart.hour, dayStart.minute, timeZone);
    const dayWindowEnd = calendarDateTimeToInstant(key, dayEnd.hour, dayEnd.minute, timeZone);
    const from = Math.max(dayWindowStart.getTime(), earliest);
    const to = Math.min(dayWindowEnd.getTime(), range.end.getTime());
    if (to - from < durationMs) continue;
    const busy = busyForDay(events, from, to);
    if (!gapsForDay(busy, from, to, durationMs, add)) break;
  }

  const warnings: string[] = [];
  const window = calendarSyncWindow();
  if (
    range.start.getTime() < window.start.getTime() ||
    range.end.getTime() > window.end.getTime()
  ) {
    warnings.push(
      "Part of the requested period falls outside the mirrored window (30 days before now to 365 days after now), so free slots there may be wrong.",
    );
  }
  if (eventsTruncated) {
    warnings.push(
      "More events overlap this period than one query returns, so some slots may be busy.",
    );
  }
  const report: FreeSlotReport = { slots, truncated };
  if (warnings.length) report.warning = warnings.join(" ");
  return report;
}
