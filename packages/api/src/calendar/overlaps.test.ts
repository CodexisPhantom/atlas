import { describe, expect, test } from "bun:test";

import { conflictingEventIds, type OverlapEvent } from "./overlaps";

const ZURICH = "Europe/Zurich";

function event(overrides: Partial<OverlapEvent> & { id: string }): OverlapEvent {
  return {
    start: "2026-11-12T10:00:00.000Z",
    end: "2026-11-12T11:00:00.000Z",
    allDay: false,
    ...overrides,
  };
}

describe("conflictingEventIds", () => {
  test("marks timed events that overlap and leaves adjacent events alone", () => {
    const ids = conflictingEventIds([
      event({ id: "a", start: "2026-11-12T10:00:00Z", end: "2026-11-12T11:00:00Z" }),
      event({ id: "b", start: "2026-11-12T10:30:00Z", end: "2026-11-12T11:30:00Z" }),
      event({ id: "c", start: "2026-11-12T11:30:00Z", end: "2026-11-12T12:00:00Z" }),
      event({ id: "d", start: "2026-11-12T12:00:00Z", end: "2026-11-12T13:00:00Z" }),
    ]);
    expect(ids).toEqual(new Set(["a", "b"]));
  });

  test("treats zero-duration events as touching the instant they sit on", () => {
    const ids = conflictingEventIds([
      event({ id: "span", start: "2026-11-12T10:00:00Z", end: "2026-11-12T11:00:00Z" }),
      event({ id: "inside", start: "2026-11-12T10:30:00Z", end: "2026-11-12T10:30:00Z" }),
      event({ id: "at-end", start: "2026-11-12T11:00:00Z", end: "2026-11-12T11:00:00Z" }),
    ]);
    expect(ids).toEqual(new Set(["span", "inside"]));

    const points = conflictingEventIds([
      event({ id: "p1", start: "2026-11-12T10:00:00Z", end: "2026-11-12T10:00:00Z" }),
      event({ id: "p2", start: "2026-11-12T10:00:00Z", end: "2026-11-12T10:00:00Z" }),
      event({ id: "p3", start: "2026-11-12T10:01:00Z", end: "2026-11-12T10:01:00Z" }),
    ]);
    expect(points).toEqual(new Set(["p1", "p2"]));
  });

  test("matches all-day events against local dates in the caller's time zone", () => {
    const events = [
      event({
        id: "all-day",
        allDay: true,
        start: "2026-11-12T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      // 00:30 on 12 November in Zurich, still 11 November in UTC.
      event({ id: "late-zurich", start: "2026-11-11T23:30:00Z", end: "2026-11-11T23:45:00Z" }),
      // 00:00 on 13 November in Zurich, still 12 November in UTC.
      event({ id: "early-next", start: "2026-11-12T23:00:00Z", end: "2026-11-12T23:30:00Z" }),
    ];
    expect(conflictingEventIds(events, ZURICH)).toEqual(new Set(["all-day", "late-zurich"]));
    expect(conflictingEventIds(events, "UTC")).toEqual(new Set(["all-day", "early-next"]));
  });

  test("matches multi-day all-day events by their floating dates", () => {
    const ids = conflictingEventIds([
      event({
        id: "trip",
        allDay: true,
        start: "2026-11-11T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      event({
        id: "single",
        allDay: true,
        start: "2026-11-12T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      event({
        id: "next",
        allDay: true,
        start: "2026-11-13T00:00:00Z",
        end: "2026-11-14T00:00:00Z",
      }),
    ]);
    expect(ids).toEqual(new Set(["trip", "single"]));
  });

  test("returns no ids for an empty list or a single event", () => {
    expect(conflictingEventIds([])).toEqual(new Set());
    expect(conflictingEventIds([event({ id: "only" })])).toEqual(new Set());
  });

  test("matches a zero-duration timed event against an all-day event on its local date", () => {
    const events = [
      event({
        id: "all-day",
        allDay: true,
        start: "2026-11-12T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      event({ id: "point", start: "2026-11-12T10:00:00Z", end: "2026-11-12T10:00:00Z" }),
      event({ id: "next-day", start: "2026-11-13T10:00:00Z", end: "2026-11-13T10:00:00Z" }),
    ];
    expect(conflictingEventIds(events, ZURICH)).toEqual(new Set(["all-day", "point"]));
  });

  test("a timed event ending at local midnight does not overlap the next all-day day", () => {
    const events = [
      event({
        id: "evening",
        start: "2026-11-12T22:00:00Z",
        end: "2026-11-12T23:00:00Z",
      }),
      event({
        id: "thursday",
        allDay: true,
        start: "2026-11-12T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      event({
        id: "friday",
        allDay: true,
        start: "2026-11-13T00:00:00Z",
        end: "2026-11-14T00:00:00Z",
      }),
    ];
    expect(conflictingEventIds(events, ZURICH)).toEqual(new Set(["evening", "thursday"]));
  });

  test("falls back to UTC for an invalid time zone", () => {
    const events = [
      event({
        id: "all-day",
        allDay: true,
        start: "2026-11-12T00:00:00Z",
        end: "2026-11-13T00:00:00Z",
      }),
      event({ id: "late-utc", start: "2026-11-12T23:30:00Z", end: "2026-11-12T23:45:00Z" }),
      event({ id: "early-next", start: "2026-11-13T00:30:00Z", end: "2026-11-13T00:45:00Z" }),
    ];
    expect(conflictingEventIds(events, "Mars/Olympus")).toEqual(new Set(["all-day", "late-utc"]));
  });
});
