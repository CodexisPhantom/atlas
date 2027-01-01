/** IANA time zone used when none is supplied or the supplied zone is invalid. */
export const DEFAULT_TIME_ZONE = "UTC";

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (value: number) => String(value).padStart(2, "0");

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** Returns a valid IANA time zone name, falling back to UTC. */
export function resolveTimeZone(value: unknown): string {
  return typeof value === "string" && isValidTimeZone(value) ? value.trim() : DEFAULT_TIME_ZONE;
}

export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const zone = resolveTimeZone(timeZone);
  let formatter = zonedFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zonedFormatters.set(zone, formatter);
  }
  return formatter;
}

/** Wall-clock parts of `date` in `timeZone`. */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts: ZonedParts = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  for (const part of zonedFormatter(timeZone).formatToParts(date)) {
    if (part.type === "year") parts.year = Number(part.value);
    else if (part.type === "month") parts.month = Number(part.value);
    else if (part.type === "day") parts.day = Number(part.value);
    else if (part.type === "hour") parts.hour = Number(part.value);
    else if (part.type === "minute") parts.minute = Number(part.value);
    else if (part.type === "second") parts.second = Number(part.value);
  }
  return parts;
}

/** Formats the calendar date of `date` in `timeZone` as `YYYY-MM-DD`. */
export function toDateKey(date: Date, timeZone: string = DEFAULT_TIME_ZONE): string {
  const { year, month, day } = zonedParts(date, timeZone);
  return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
}

export function isValidDateKey(value: string): boolean {
  const match = DATE_KEY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function dateKeyParts(key: string): { year: number; month: number; day: number } {
  const match = DATE_KEY.exec(key);
  if (!match || !isValidDateKey(key)) {
    throw new Error(`Invalid calendar date "${key}"`);
  }
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

export function addDaysToKey(key: string, days: number): string {
  const { year, month, day } = dateKeyParts(key);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${String(date.getUTCFullYear()).padStart(4, "0")}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function addMonthsToKey(key: string, months: number): string {
  const { year, month, day } = dateKeyParts(key);
  const targetIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return `${String(targetYear).padStart(4, "0")}-${pad(targetMonth + 1)}-${pad(Math.min(day, lastDay))}`;
}

/** Day of week of a calendar date, 0 = Sunday. */
export function dayOfWeekOfKey(key: string): number {
  const { year, month, day } = dateKeyParts(key);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** UTC midnight of a floating calendar date. */
export function dateKeyToUtcMidnight(key: string): Date {
  const { year, month, day } = dateKeyParts(key);
  return new Date(Date.UTC(year, month - 1, day));
}

function zonedOffsetMs(utcMs: number, timeZone: string): number {
  const wholeSecond = Math.floor(utcMs / 1000) * 1000;
  const parts = zonedParts(new Date(wholeSecond), timeZone);
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    wholeSecond
  );
}

const LOCAL_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Converts a local wall-clock time to an instant. Follows Temporal's "compatible" policy
 * for DST transitions: a time inside a spring-forward gap moves forward by the gap length
 * so a day window still starts on its own date, and an ambiguous time inside a fall-back
 * fold resolves to its earlier occurrence.
 */
function zonedLocalToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const zone = resolveTimeZone(timeZone);
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set([
    zonedOffsetMs(guess - 2 * LOCAL_DAY_MS, zone),
    zonedOffsetMs(guess + 2 * LOCAL_DAY_MS, zone),
  ]);
  const matches: number[] = [];
  for (const offset of offsets) {
    const instant = guess - offset;
    const parts = zonedParts(new Date(instant), zone);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      matches.push(instant);
    }
  }
  if (matches.length > 0) return new Date(Math.min(...matches));
  const beforeGap = zonedOffsetMs(guess - 2 * LOCAL_DAY_MS, zone);
  return new Date(guess - beforeGap);
}

/** The instant at local midnight of `key` in `timeZone`. */
export function calendarDateToInstant(key: string, timeZone: string): Date {
  const { year, month, day } = dateKeyParts(key);
  return zonedLocalToInstant(year, month, day, 0, 0, timeZone);
}

/** The instant at a local wall-clock time of `key` in `timeZone`. */
export function calendarDateTimeToInstant(
  key: string,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const { year, month, day } = dateKeyParts(key);
  return zonedLocalToInstant(year, month, day, hour, minute, timeZone);
}

export function isSameCalendarDay(a: Date, b: Date, timeZone: string = DEFAULT_TIME_ZONE): boolean {
  return toDateKey(a, timeZone) === toDateKey(b, timeZone);
}

const promptDateFormatters = new Map<string, Intl.DateTimeFormat>();
const promptTimeFormatters = new Map<string, Intl.DateTimeFormat>();

/** Current date and time with weekday, formatted for the system prompt. */
export function formatPromptDateTime(now: Date, timeZone: string): string {
  const zone = resolveTimeZone(timeZone);
  let dateFormatter = promptDateFormatters.get(zone);
  if (!dateFormatter) {
    dateFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    promptDateFormatters.set(zone, dateFormatter);
  }
  let timeFormatter = promptTimeFormatters.get(zone);
  if (!timeFormatter) {
    timeFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    promptTimeFormatters.set(zone, timeFormatter);
  }
  return `${dateFormatter.format(now)}, ${timeFormatter.format(now)} (${zone})`;
}
