import type { Database } from "@atlas/db";

import {
  DEFAULT_CALENDAR_EVENT_LIMIT,
  listCalendarEvents,
  type CalendarEventRange,
  type CalendarEventSummary,
} from "./events";

export const DEFAULT_CONFLICT_LIMIT = 100;

export type CalendarConflict = Omit<CalendarEventSummary, "notes">;

export type CalendarConflictReport = {
  conflicts: CalendarConflict[];
  /** True when more events overlap the period than the query limit. */
  truncated: boolean;
  /** Set by a tool when the requested period extends past the mirrored window. */
  warning?: string;
};

/**
 * Mirrored events of the caller that overlap the proposed period. Uses the same half-open
 * and all-day rules as `listCalendarEvents`, so a period that shows an event on the
 * calendar page reports the same event as a conflict. Reads Postgres only: cancelled
 * events and other users' events never appear.
 */
export async function findCalendarConflicts(
  db: Database,
  userId: string,
  range: CalendarEventRange,
  options: { limit?: number } = {},
): Promise<CalendarConflictReport> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_CONFLICT_LIMIT, 1),
    DEFAULT_CALENDAR_EVENT_LIMIT,
  );
  const { events, truncated } = await listCalendarEvents(db, userId, range, {
    limit,
    includeNotes: false,
    excludeNonBlocking: true,
  });
  return {
    conflicts: events.map((event) => ({
      id: event.id,
      summary: event.summary,
      start: event.start,
      end: event.end,
      allDay: event.allDay,
      recurring: event.recurring,
      location: event.location,
      status: event.status,
      calendar: event.calendar,
    })),
    truncated,
  };
}
