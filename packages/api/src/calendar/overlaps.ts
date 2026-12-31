import { resolveTimeZone } from "../time";
import { eventDayRange, type CalendarDayEvent } from "./day";

export type OverlapEvent = Pick<CalendarDayEvent, "id" | "start" | "end" | "allDay">;

type TimedInterval = { start: number; end: number };

type PreparedEvent = {
  id: string;
  allDay: boolean;
  startMs: number;
  endMs: number;
  first: string;
  last: string;
};

function timedOverlap(a: TimedInterval, b: TimedInterval): boolean {
  const aPoint = a.end <= a.start;
  const bPoint = b.end <= b.start;
  if (aPoint && bPoint) return a.start === b.start;
  if (aPoint) return b.start <= a.start && a.start < b.end;
  if (bPoint) return a.start <= b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function eventsOverlap(a: PreparedEvent, b: PreparedEvent): boolean {
  if (!a.allDay && !b.allDay) {
    return timedOverlap({ start: a.startMs, end: a.endMs }, { start: b.startMs, end: b.endMs });
  }
  return a.first <= b.last && b.first <= a.last;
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
  const prepared: PreparedEvent[] = events.map((event) => {
    const { first, last } = eventDayRange(event, zone);
    return {
      id: event.id,
      allDay: event.allDay,
      startMs: new Date(event.start).getTime(),
      endMs: new Date(event.end).getTime(),
      first,
      last,
    };
  });
  const ids = new Set<string>();
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i]!;
      const b = prepared[j]!;
      if (eventsOverlap(a, b)) {
        ids.add(a.id);
        ids.add(b.id);
      }
    }
  }
  return ids;
}
