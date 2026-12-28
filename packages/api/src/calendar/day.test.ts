import { describe, expect, test } from "bun:test";

import {
  calendarColor,
  eventDayRange,
  groupByDay,
  isTentative,
  periodLabel,
  periodRange,
  type CalendarDayEvent,
} from "./day";

const ZURICH = "Europe/Zurich";

function event(overrides: Partial<CalendarDayEvent> & { id: string }): CalendarDayEvent {
  return {
    summary: "Event",
    start: "2026-11-12T10:00:00.000Z",
    end: "2026-11-12T11:00:00.000Z",
    allDay: false,
    recurring: false,
    location: null,
    status: "CONFIRMED",
    calendar: { id: "cal-1", name: "Personnel", color: "#2E7D32FF" },
    ...overrides,
  };
}

describe("periodRange", () => {
  const anchor = new Date("2026-11-12T12:00:00Z");

  test("builds local day, week and month bounds in the user's zone", () => {
    const day = periodRange(anchor, "day", ZURICH);
    expect(day).toEqual({
      start: new Date("2026-11-11T23:00:00.000Z"),
      end: new Date("2026-11-12T23:00:00.000Z"),
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: ZURICH,
    });

    const week = periodRange(anchor, "week", ZURICH);
    expect(week).toMatchObject({
      startDate: "2026-11-09",
      endDate: "2026-11-16",
      start: new Date("2026-11-08T23:00:00.000Z"),
      end: new Date("2026-11-15T23:00:00.000Z"),
    });

    const month = periodRange(anchor, "month", ZURICH);
    expect(month).toMatchObject({
      startDate: "2026-11-01",
      endDate: "2026-12-01",
      start: new Date("2026-10-31T23:00:00.000Z"),
      end: new Date("2026-11-30T23:00:00.000Z"),
    });
  });

  test("falls back to UTC for an invalid time zone", () => {
    expect(periodRange(anchor, "day", "Mars/Olympus")).toMatchObject({
      startDate: "2026-11-12",
      endDate: "2026-11-13",
      timeZone: "UTC",
      start: new Date("2026-11-12T00:00:00.000Z"),
    });
  });
});

describe("eventDayRange", () => {
  test("keeps all-day dates floating", () => {
    expect(
      eventDayRange(
        event({
          id: "a",
          allDay: true,
          start: "2026-11-11T00:00:00Z",
          end: "2026-11-12T00:00:00Z",
        }),
        ZURICH,
      ),
    ).toEqual({ first: "2026-11-11", last: "2026-11-11" });
    expect(
      eventDayRange(
        event({
          id: "b",
          allDay: true,
          start: "2026-11-11T00:00:00Z",
          end: "2026-11-13T00:00:00Z",
        }),
        ZURICH,
      ),
    ).toEqual({ first: "2026-11-11", last: "2026-11-12" });
  });

  test("maps timed events to local calendar dates", () => {
    expect(
      eventDayRange(
        event({
          id: "crossing",
          start: "2026-11-11T22:00:00Z",
          end: "2026-11-12T01:00:00Z",
        }),
        ZURICH,
      ),
    ).toEqual({ first: "2026-11-11", last: "2026-11-12" });
    expect(
      eventDayRange(
        event({
          id: "zero",
          start: "2026-11-11T23:00:00Z",
          end: "2026-11-11T23:00:00Z",
        }),
        ZURICH,
      ),
    ).toEqual({ first: "2026-11-12", last: "2026-11-12" });
  });
});

describe("groupByDay", () => {
  test("groups one local day and leaves adjacent all-day events out", () => {
    const period = periodRange(new Date("2026-11-12T12:00:00Z"), "day", ZURICH);
    const allDayThursday = event({
      id: "all-day-thu",
      allDay: true,
      start: "2026-11-12T00:00:00Z",
      end: "2026-11-13T00:00:00Z",
    });
    const earlyThursday = event({
      id: "early-thu",
      start: "2026-11-11T23:30:00Z",
      end: "2026-11-12T00:00:00Z",
    });
    const lateThursday = event({
      id: "late-thu",
      start: "2026-11-12T18:00:00Z",
      end: "2026-11-12T19:00:00Z",
    });
    const groups = groupByDay(
      [
        event({
          id: "all-day-wed",
          allDay: true,
          start: "2026-11-11T00:00:00Z",
          end: "2026-11-12T00:00:00Z",
        }),
        allDayThursday,
        event({
          id: "all-day-fri",
          allDay: true,
          start: "2026-11-13T00:00:00Z",
          end: "2026-11-14T00:00:00Z",
        }),
        event({
          id: "early-fri",
          start: "2026-11-12T23:30:00Z",
          end: "2026-11-13T00:00:00Z",
        }),
        lateThursday,
        earlyThursday,
      ],
      period,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("2026-11-12");
    expect(groups[0]!.date.toISOString()).toBe("2026-11-11T23:00:00.000Z");
    expect(groups[0]!.events.map((item) => item.id)).toEqual([
      "all-day-thu",
      "early-thu",
      "late-thu",
    ]);
  });

  test("expands multi-day events across the days of a week", () => {
    const period = periodRange(new Date("2026-11-12T12:00:00Z"), "week", ZURICH);
    const groups = groupByDay(
      [
        event({
          id: "trip",
          allDay: true,
          start: "2026-11-10T00:00:00Z",
          end: "2026-11-13T00:00:00Z",
        }),
      ],
      period,
    );
    expect(groups.map((group) => group.key)).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(groups.every((group) => group.events[0]!.id === "trip")).toBe(true);
  });
});

describe("periodLabel", () => {
  const anchor = new Date("2026-11-12T12:00:00Z");

  test("formats day, month and week titles in the user's locale", () => {
    expect(periodLabel(periodRange(anchor, "day", ZURICH), "day", "en-US")).toBe(
      "November 12, 2026",
    );
    expect(periodLabel(periodRange(anchor, "month", ZURICH), "month", "en-US")).toBe(
      "November 2026",
    );
    expect(periodLabel(periodRange(anchor, "week", ZURICH), "week", "en-US")).toBe(
      "Nov 9 – 15, 2026",
    );
  });
});

describe("calendarColor", () => {
  test("accepts short and alpha hex colors and falls back otherwise", () => {
    expect(calendarColor("#abc")).toBe("#abc");
    expect(calendarColor("#abcd")).toBe("#abcd");
    expect(calendarColor("#AABBCC")).toBe("#AABBCC");
    expect(calendarColor("#aabbccdd")).toBe("#aabbccdd");
    expect(calendarColor("")).toBe("var(--primary)");
    expect(calendarColor(null)).toBe("var(--primary)");
    expect(calendarColor("red")).toBe("var(--primary)");
    expect(calendarColor("url(javascript:alert(1))")).toBe("var(--primary)");
  });
});

describe("isTentative", () => {
  test("checks case-insensitively", () => {
    expect(isTentative("TENTATIVE")).toBe(true);
    expect(isTentative("tentative")).toBe(true);
    expect(isTentative("CONFIRMED")).toBe(false);
    expect(isTentative(null)).toBe(false);
  });
});
