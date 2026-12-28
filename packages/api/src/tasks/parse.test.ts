import { describe, expect, test } from "bun:test";

import {
  extractDueDate,
  extractPriority,
  formatDate,
  parseDueDate,
  parseTaskSentence,
} from "./parse";

// Monday 28 December 2026, 10:00 UTC.
const now = new Date("2026-12-28T10:00:00Z");

describe("parseTaskSentence", () => {
  test("reads the title, due date and priority from a reminder sentence", () => {
    expect(parseTaskSentence("remind me to call Paul Friday, high priority", now)).toEqual({
      title: "Call Paul",
      priority: "high",
      dueDate: "2027-01-01",
    });
  });

  test("accepts a plain sentence without date or priority", () => {
    expect(parseTaskSentence("Buy milk", now)).toEqual({
      title: "Buy milk",
      priority: "medium",
      dueDate: null,
    });
  });

  test("strips due prepositions and normalizes normal priority", () => {
    expect(parseTaskSentence("call the bank by tomorrow, normal priority", now)).toEqual({
      title: "Call the bank",
      priority: "medium",
      dueDate: "2026-12-29",
    });
  });

  test("treats urgent as high priority and supports ISO dates", () => {
    expect(parseTaskSentence("send the report 2027-01-15 urgent", now)).toEqual({
      title: "Send the report",
      priority: "high",
      dueDate: "2027-01-15",
    });
  });

  test("collapses spaces and removes prepositions around a removed date", () => {
    expect(parseTaskSentence("call Paul Friday to review the contract", now)).toEqual({
      title: "Call Paul to review the contract",
      priority: "medium",
      dueDate: "2027-01-01",
    });
    expect(parseTaskSentence("call Paul by Friday to discuss the budget", now)).toEqual({
      title: "Call Paul to discuss the budget",
      priority: "medium",
      dueDate: "2027-01-01",
    });
    expect(parseTaskSentence("send urgent report Friday", now)).toEqual({
      title: "Send report",
      priority: "high",
      dueDate: "2027-01-01",
    });
    expect(parseTaskSentence("call Paul with high priority", now)).toEqual({
      title: "Call Paul",
      priority: "high",
      dueDate: null,
    });
    expect(parseTaskSentence("watch Friday movie", now)).toEqual({
      title: "Watch movie",
      priority: "medium",
      dueDate: "2027-01-01",
    });
  });

  test("ignores ordinary words that look like weekdays or months", () => {
    expect(parseTaskSentence("review notes we sat on", now)).toEqual({
      title: "Review notes we sat on",
      priority: "medium",
      dueDate: null,
    });
    expect(parseTaskSentence("stay out of the sun tomorrow", now)).toEqual({
      title: "Stay out of the sun",
      priority: "medium",
      dueDate: "2026-12-29",
    });
    expect(parseTaskSentence("ask Alice if she may 2 days wait", now)).toEqual({
      title: "Ask Alice if she may 2 days wait",
      priority: "medium",
      dueDate: null,
    });
    expect(parseDueDate("review notes we sat on", now)).toBeNull();
    expect(parseDueDate("ask Alice if she may 2 days wait", now)).toBeNull();
    expect(parseDueDate("stay out of the sun", now)).toBeNull();
    expect(parseDueDate("call Paul on Fri", now)).toBe("2027-01-01");
    expect(parseDueDate("call Paul Fri", now)).toBe("2027-01-01");
    expect(parseDueDate("May 5", now)).toBe("2027-05-05");
    expect(parseDueDate("on may 5", now)).toBe("2027-05-05");
  });

  test("resolves relative dates in the provided time zone", () => {
    const lateZurich = new Date("2026-12-28T23:30:00Z");
    expect(parseDueDate("today", lateZurich, "Europe/Zurich")).toBe("2026-12-29");
    expect(parseDueDate("today", lateZurich, "UTC")).toBe("2026-12-28");
    expect(parseTaskSentence("remind me to call Paul today", lateZurich, "Europe/Zurich")).toEqual({
      title: "Call Paul",
      priority: "medium",
      dueDate: "2026-12-29",
    });
    const lateNewYork = new Date("2026-12-29T01:30:00Z");
    expect(parseDueDate("today", lateNewYork, "America/New_York")).toBe("2026-12-28");
    expect(parseDueDate("today", lateNewYork, "UTC")).toBe("2026-12-29");
    expect(parseDueDate("tomorrow", lateNewYork, "America/New_York")).toBe("2026-12-29");
  });
});

describe("parseDueDate", () => {
  test("resolves relative days", () => {
    expect(parseDueDate("today", now)).toBe("2026-12-28");
    expect(parseDueDate("tomorrow", now)).toBe("2026-12-29");
    expect(parseDueDate("in 3 days", now)).toBe("2026-12-31");
    expect(parseDueDate("in 2 weeks", now)).toBe("2027-01-11");
  });

  test("resolves weekdays, including today and next week", () => {
    expect(parseDueDate("Monday", now)).toBe("2026-12-28");
    expect(parseDueDate("Friday", now)).toBe("2027-01-01");
    expect(parseDueDate("next Friday", now)).toBe("2027-01-01");
    expect(parseDueDate("next Monday", now)).toBe("2027-01-04");
    expect(parseDueDate("wed", now)).toBe("2026-12-30");
  });

  test("resolves month names and rolls to next year", () => {
    expect(parseDueDate("Jan 5", now)).toBe("2027-01-05");
    expect(parseDueDate("December 28", now)).toBe("2026-12-28");
    expect(parseDueDate("5 March 2027", now)).toBe("2027-03-05");
    expect(parseDueDate("29 February", now)).toBe("2028-02-29");
  });

  test("returns null when no date is present or the date is invalid", () => {
    expect(parseDueDate("call Paul", now)).toBeNull();
    expect(parseDueDate("2026-02-30", now)).toBeNull();
    expect(extractDueDate("not a date", now)).toBeNull();
  });

  test("formats dates in UTC", () => {
    expect(formatDate(new Date("2026-01-02T23:30:00-05:00"))).toBe("2026-01-03");
  });
});

describe("extractPriority", () => {
  test("recognizes priority phrases and urgent", () => {
    expect(extractPriority("call Paul HIGH PRIORITY")?.priority).toBe("high");
    expect(extractPriority("priority: low")?.priority).toBe("low");
    expect(extractPriority("asap")?.priority).toBe("high");
    expect(extractPriority("call Paul")).toBeNull();
  });
});
