import { describe, expect, test } from "bun:test";

import {
  addDaysToKey,
  addMonthsToKey,
  calendarDateToInstant,
  calendarDateTimeToInstant,
  dateKeyToUtcMidnight,
  formatPromptDateTime,
  isSameCalendarDay,
  isValidTimeZone,
  resolveTimeZone,
  toDateKey,
} from "./time";

describe("time zones", () => {
  test("accepts valid IANA zones and falls back to UTC", () => {
    expect(isValidTimeZone("Europe/Zurich")).toBe(true);
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(42)).toBe(false);
    expect(resolveTimeZone("Europe/Zurich")).toBe("Europe/Zurich");
    expect(resolveTimeZone("Mars/Olympus")).toBe("UTC");
    expect(resolveTimeZone(undefined)).toBe("UTC");
  });

  test("formats calendar dates in the chosen zone", () => {
    const lateEvening = new Date("2026-12-28T23:30:00Z");
    expect(toDateKey(lateEvening, "Europe/Zurich")).toBe("2026-12-29");
    expect(toDateKey(lateEvening, "UTC")).toBe("2026-12-28");
    const lateLocal = new Date("2026-12-29T01:30:00Z");
    expect(toDateKey(lateLocal, "America/New_York")).toBe("2026-12-28");
    expect(toDateKey(lateLocal, "UTC")).toBe("2026-12-29");
  });

  test("walks calendar dates across month, year and leap boundaries", () => {
    expect(addDaysToKey("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysToKey("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDaysToKey("2027-03-01", -1)).toBe("2027-02-28");
    expect(addMonthsToKey("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsToKey("2026-11-15", 2)).toBe("2027-01-15");
    expect(addMonthsToKey("2026-01-15", -1)).toBe("2025-12-15");
    expect(dateKeyToUtcMidnight("2026-11-12").toISOString()).toBe("2026-11-12T00:00:00.000Z");
  });

  test("converts local midnight to UTC across offsets and DST", () => {
    expect(calendarDateToInstant("2026-11-12", "Europe/Zurich").toISOString()).toBe(
      "2026-11-11T23:00:00.000Z",
    );
    expect(calendarDateToInstant("2026-07-01", "Europe/Zurich").toISOString()).toBe(
      "2026-06-30T22:00:00.000Z",
    );
    expect(calendarDateToInstant("2026-11-12", "America/New_York").toISOString()).toBe(
      "2026-11-12T05:00:00.000Z",
    );
    expect(calendarDateToInstant("2026-11-12", "UTC").toISOString()).toBe(
      "2026-11-12T00:00:00.000Z",
    );
  });

  test("converts a local wall-clock time to UTC across offsets and DST", () => {
    expect(calendarDateTimeToInstant("2026-11-12", 9, 30, "Europe/Zurich").toISOString()).toBe(
      "2026-11-12T08:30:00.000Z",
    );
    expect(calendarDateTimeToInstant("2026-07-01", 9, 30, "Europe/Zurich").toISOString()).toBe(
      "2026-07-01T07:30:00.000Z",
    );
    expect(calendarDateTimeToInstant("2026-03-29", 9, 0, "Europe/Zurich").toISOString()).toBe(
      "2026-03-29T07:00:00.000Z",
    );
    expect(calendarDateTimeToInstant("2026-11-12", 9, 30, "UTC").toISOString()).toBe(
      "2026-11-12T09:30:00.000Z",
    );
  });

  test("compares calendar days in the chosen zone", () => {
    const beforeMidnight = new Date("2026-11-11T23:30:00Z");
    const afterMidnight = new Date("2026-11-12T10:00:00Z");
    expect(isSameCalendarDay(beforeMidnight, afterMidnight, "Europe/Zurich")).toBe(true);
    expect(isSameCalendarDay(beforeMidnight, afterMidnight, "UTC")).toBe(false);
  });

  test("formats the current weekday and local time for the prompt", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    expect(formatPromptDateTime(now, "Europe/Zurich")).toBe(
      "Tuesday, November 10, 2026, 13:00 (Europe/Zurich)",
    );
    expect(formatPromptDateTime(now, "UTC")).toBe("Tuesday, November 10, 2026, 12:00 (UTC)");
  });
});
