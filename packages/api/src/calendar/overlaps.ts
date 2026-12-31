import { resolveTimeZone } from "../time";
import { eventDayRange, type CalendarDayEvent } from "./day";

export type OverlapEvent = Pick<CalendarDayEvent, "id" | "start" | "end" | "allDay">;

type TimedInterval = { start: number; end: number };

function timedOverlap(a: TimedInterval, b: TimedInterval): boolean {
  const aPoint = a.end <= a.start;
  const bPoint = b.end <= b.start;
  if (aPoint && bPoint) return a.start === b.start;
  if (aPoint) return b.start <= a.start && a.start < b.end;
  if (bPoint) return a.start <= b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function eventsOverlap(a: OverlapEvent, b: OverlapEvent, timeZone: string): boolean {
  if (!a.allDay && !b.allDay) {
    return timedOverlap(
      { start: new Date(a.start).getTime(), end: new Date(a.end).getTime() },
      { start: new Date(b.start).getTime(), end: new Date(b.end).getTime() },
    );
  }
  const aDays = eventDayRange(a, timeZone);
  const bDays = eventDayRange(b, timeZone);
  return aDays.first <= bDays.last && bDays.first <= aDays.last;
}

/**
 * Ids of events that overlap at least one other event in the list. Timed events overlap on
 * instants with a half-open interval, zero-duration events touch the instant they sit on,
 * and all-day events cover their floating local dates. Matches the overlap rules of
 * `listCalendarEvents`.
 */
export function conflictingEventIds(
  events: readonly OverlapEvent[],
  timeZone?: string,
): Set<string> {
  const zone = resolveTimeZone(timeZone);
  const ids = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const a = events[i]!;
      const b = events[j]!;
      if (eventsOverlap(a, b, zone)) {
        ids.add(a.id);
        ids.add(b.id);
      }
    }
  }
  return ids;
}
