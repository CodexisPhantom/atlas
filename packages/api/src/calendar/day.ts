import {
  addDaysToKey,
  addMonthsToKey,
  calendarDateToInstant,
  dateKeyParts,
  dayOfWeekOfKey,
  resolveTimeZone,
  toDateKey,
} from "../time";

export type CalendarMode = "day" | "week" | "month";

export type CalendarPeriod = {
  /** Instant at local midnight where the period starts. */
  start: Date;
  /** Instant at local midnight where the period ends, exclusive. */
  end: Date;
  /** Local start date, `YYYY-MM-DD`, inclusive. */
  startDate: string;
  /** Local end date, `YYYY-MM-DD`, exclusive. */
  endDate: string;
  /** IANA time zone of the period. */
  timeZone: string;
};

export type CalendarDayEvent = {
  id: string;
  summary: string | null;
  start: string;
  end: string;
  allDay: boolean;
  recurring: boolean;
  location: string | null;
  status: string | null;
  calendar: { id: string; name: string; color: string | null };
};

export type CalendarDayGroup<T extends CalendarDayEvent = CalendarDayEvent> = {
  key: string;
  date: Date;
  events: T[];
};

const pad = (value: number) => String(value).padStart(2, "0");

/** Local period bounds around `anchor` in `timeZone`. */
export function periodRange(anchor: Date, mode: CalendarMode, timeZone: string): CalendarPeriod {
  const zone = resolveTimeZone(timeZone);
  const anchorDate = toDateKey(anchor, zone);
  let startDate: string;
  let endDate: string;
  if (mode === "day") {
    startDate = anchorDate;
    endDate = addDaysToKey(startDate, 1);
  } else if (mode === "week") {
    const offset = (dayOfWeekOfKey(anchorDate) + 6) % 7;
    startDate = addDaysToKey(anchorDate, -offset);
    endDate = addDaysToKey(startDate, 7);
  } else {
    const { year, month } = dateKeyParts(anchorDate);
    startDate = `${year}-${pad(month)}-01`;
    endDate = addMonthsToKey(startDate, 1);
  }
  return {
    start: calendarDateToInstant(startDate, zone),
    end: calendarDateToInstant(endDate, zone),
    startDate,
    endDate,
    timeZone: zone,
  };
}

/** Inclusive local calendar dates covered by an event. All-day dates are floating. */
export function eventDayRange(
  event: Pick<CalendarDayEvent, "start" | "end" | "allDay">,
  timeZone: string,
): { first: string; last: string } {
  if (event.allDay) {
    const first = event.start.slice(0, 10);
    const end = event.end.slice(0, 10);
    const last = end > first ? addDaysToKey(end, -1) : first;
    return { first, last };
  }
  const zone = resolveTimeZone(timeZone);
  const start = new Date(event.start);
  const end = new Date(event.end);
  const first = toDateKey(start, zone);
  const last =
    end.getTime() > start.getTime() ? toDateKey(new Date(end.getTime() - 1), zone) : first;
  return { first, last };
}

/** Splits events into local day groups inside `period`, each group sorted for display. */
export function groupByDay<T extends CalendarDayEvent>(
  items: T[],
  period: CalendarPeriod,
): CalendarDayGroup<T>[] {
  const zone = resolveTimeZone(period.timeZone);
  const byDay = new Map<string, CalendarDayGroup<T>>();
  for (const event of items) {
    const { first, last } = eventDayRange(event, zone);
    if (first >= period.endDate || last < period.startDate) continue;
    let dayKey = first < period.startDate ? period.startDate : first;
    const lastKey = last >= period.endDate ? addDaysToKey(period.endDate, -1) : last;
    while (dayKey <= lastKey) {
      const existing = byDay.get(dayKey);
      const day: CalendarDayGroup<T> = existing ?? {
        key: dayKey,
        date: calendarDateToInstant(dayKey, zone),
        events: [],
      };
      day.events.push(event);
      if (!existing) byDay.set(dayKey, day);
      dayKey = addDaysToKey(dayKey, 1);
    }
  }
  return [...byDay.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((group) => ({
      ...group,
      events: group.events.sort(
        (a, b) =>
          Number(b.allDay) - Number(a.allDay) ||
          a.start.localeCompare(b.start) ||
          (a.summary ?? "").localeCompare(b.summary ?? "") ||
          a.id.localeCompare(b.id),
      ),
    }));
}

/** Period heading in the user's locale, using `formatRange` for weeks. */
export function periodLabel(period: CalendarPeriod, mode: CalendarMode, locale?: string): string {
  const timeZone = period.timeZone;
  if (mode === "day") {
    return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone }).format(period.start);
  }
  if (mode === "month") {
    return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone }).format(
      period.start,
    );
  }
  const last = calendarDateToInstant(addDaysToKey(period.endDate, -1), timeZone);
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone,
  }).formatRange(period.start, last);
}

const CALENDAR_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CALENDAR_STATUSES = new Set(["TENTATIVE", "CONFIRMED", "CANCELLED"]);

/** Returns the provider color when it is a hex value, otherwise null. */
export function validCalendarColor(value: string | null | undefined): string | null {
  return value && CALENDAR_COLOR.test(value) ? value : null;
}

/** Validates a provider calendar color before binding it to a style attribute. */
export function calendarColor(value: string | null | undefined): string {
  return validCalendarColor(value) ?? "var(--primary)";
}

/** Returns the RFC 5545 VEVENT status in upper case, otherwise null. */
export function validCalendarStatus(value: string | null | undefined): string | null {
  const status = value?.trim().toUpperCase();
  return status && CALENDAR_STATUSES.has(status) ? status : null;
}

/** Status check shared by the page, case-insensitive like the query filter. */
export function isTentative(status: string | null | undefined): boolean {
  return status?.toUpperCase() === "TENTATIVE";
}
