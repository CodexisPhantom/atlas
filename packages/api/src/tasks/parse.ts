import type { TaskPriority } from "@atlas/db/schema/tasks";

import {
  addDaysToKey,
  addMonthsToKey,
  DEFAULT_TIME_ZONE,
  isValidDateKey,
  resolveTimeZone,
  toDateKey,
} from "../time";

const MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tues: 2,
  tue: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thurs: 4,
  thur: 4,
  thu: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTH_PATTERN =
  "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";

const WEEKDAY_PATTERN =
  "monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|wed|thurs|thur|thu|fri|sat|sun";

const SHORT_WEEKDAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

const DATE_CONTEXT_WORDS = new Set([
  "on",
  "by",
  "due",
  "before",
  "for",
  "next",
  "this",
  "coming",
  "from",
  "until",
  "till",
  "starting",
  "after",
  "around",
]);

export type ParsedDueDate = { dueDate: string; index: number; length: number };

/** Formats the UTC calendar date as `YYYY-MM-DD`. */
export function formatDate(date: Date): string {
  return toDateKey(date, "UTC");
}

export function isValidDateString(value: string): boolean {
  return isValidDateKey(value);
}

function todayOf(now: Date, timeZone: string): string {
  return toDateKey(now, resolveTimeZone(timeZone));
}

function resolveMonthDay(
  monthName: string,
  day: number,
  year: number | undefined,
  today: string,
): string | null {
  const month = MONTHS[monthName.toLowerCase()];
  if (!month || day < 1 || day > 31) return null;
  const check = (candidateYear: number) => {
    const date = new Date(Date.UTC(candidateYear, month - 1, day));
    if (
      date.getUTCFullYear() !== candidateYear ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return null;
    }
    return formatDate(date);
  };
  if (year !== undefined) return check(year);
  const currentYear = Number(today.slice(0, 4));
  for (let offset = 0; offset < 8; offset++) {
    const candidate = check(currentYear + offset);
    if (candidate && candidate >= today) return candidate;
  }
  return null;
}

type Candidate = ParsedDueDate & { strength: number };

function hasDateContext(text: string, index: number): boolean {
  const before = text.slice(0, index).trimEnd();
  if (!before) return true;
  if (/[,;:]$/.test(before) || before.endsWith("(") || before.endsWith("[")) return true;
  const word = /([A-Za-z]+)$/.exec(before)?.[1]?.toLowerCase();
  return word !== undefined && DATE_CONTEXT_WORDS.has(word);
}

function atClauseEnd(text: string, end: number): boolean {
  const after = text.slice(end);
  return /^\s*$/.test(after) || /^\s*[,;.!?)\]]/.test(after);
}

function collectMatches(
  text: string,
  pattern: RegExp,
  resolve: (match: RegExpExecArray) => { dueDate: string; strength?: number } | string | null,
  out: Candidate[],
) {
  for (const match of text.matchAll(pattern)) {
    const resolved = resolve(match);
    if (!resolved) continue;
    const parsed =
      typeof resolved === "string"
        ? { dueDate: resolved, strength: 2 }
        : { strength: 2, ...resolved };
    out.push({
      dueDate: parsed.dueDate,
      index: match.index,
      length: match[0].length,
      strength: parsed.strength,
    });
  }
}

/**
 * Finds the first date expression in a sentence and resolves it against `now` as a calendar
 * date in `timeZone`. Supports ISO dates, weekdays, today/tomorrow, "in N days", month names.
 * "next <weekday>" means the coming weekday; it adds a week only when that weekday is today.
 */
export function extractDueDate(
  text: string,
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): ParsedDueDate | null {
  const today = todayOf(now, timeZone);
  const candidates: Candidate[] = [];

  collectMatches(
    text,
    /\b(\d{4}-\d{2}-\d{2})\b/g,
    (match) => (isValidDateString(match[1]!) ? match[1]! : null),
    candidates,
  );
  collectMatches(
    text,
    /\bin\s+(\d{1,3})\s+(day|days|week|weeks|month|months)\b/gi,
    (match) => {
      const amount = Number(match[1]);
      const unit = match[2]!.toLowerCase();
      if (unit.startsWith("day")) return addDaysToKey(today, amount);
      if (unit.startsWith("week")) return addDaysToKey(today, amount * 7);
      return addMonthsToKey(today, amount);
    },
    candidates,
  );
  collectMatches(
    text,
    new RegExp(
      `\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\s]*(?:days?|weeks?|months?|hours?|minutes?|years?|miles?|km)\\b)(?:,?\\s+(\\d{4}))?\\b`,
      "gi",
    ),
    (match) => {
      const monthToken = match[1]!;
      if (
        monthToken.toLowerCase() === "may" &&
        !/[A-Z]/.test(monthToken) &&
        !hasDateContext(text, match.index)
      ) {
        return null;
      }
      return resolveMonthDay(
        monthToken,
        Number(match[2]),
        match[3] ? Number(match[3]) : undefined,
        today,
      );
    },
    candidates,
  );
  collectMatches(
    text,
    new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_PATTERN})(?:,?\\s+(\\d{4}))?\\b`,
      "gi",
    ),
    (match) => {
      const monthToken = match[2]!;
      if (
        monthToken.toLowerCase() === "may" &&
        !/[A-Z]/.test(monthToken) &&
        !hasDateContext(text, match.index)
      ) {
        return null;
      }
      return resolveMonthDay(
        monthToken,
        Number(match[1]),
        match[3] ? Number(match[3]) : undefined,
        today,
      );
    },
    candidates,
  );
  collectMatches(
    text,
    /\b(today|tonight|tomorrow|tmrw|yesterday)\b/gi,
    (match) => {
      const word = match[1]!.toLowerCase();
      if (word === "tomorrow" || word === "tmrw") return addDaysToKey(today, 1);
      if (word === "yesterday") return addDaysToKey(today, -1);
      return today;
    },
    candidates,
  );
  collectMatches(
    text,
    new RegExp(`\\b(?:(next|this|coming)\\s+)?(${WEEKDAY_PATTERN})\\b`, "gi"),
    (match) => {
      const modifier = match[1]?.toLowerCase();
      const rawToken = match[2]!;
      const token = rawToken.toLowerCase();
      const ambiguous = SHORT_WEEKDAYS.has(token) && !modifier;
      const capitalizedAbbreviation =
        /^[A-Z]/.test(rawToken) && atClauseEnd(text, match.index + match[0].length);
      if (ambiguous && !hasDateContext(text, match.index) && !capitalizedAbbreviation) {
        return null;
      }
      const target = WEEKDAYS[token]!;
      const [year, month, day] = today.split("-").map(Number) as [number, number, number];
      const current = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      let diff = (target - current + 7) % 7;
      if (modifier === "next" && diff === 0) diff = 7;
      return { dueDate: addDaysToKey(today, diff), strength: ambiguous ? 1 : 2 };
    },
    candidates,
  );
  collectMatches(
    text,
    /\b(next|coming)\s+(week|month)\b/gi,
    (match) => {
      const unit = match[2]!.toLowerCase();
      return unit === "week" ? addDaysToKey(today, 7) : addMonthsToKey(today, 1);
    },
    candidates,
  );

  candidates.sort((a, b) => b.strength - a.strength || a.index - b.index || b.length - a.length);
  const best = candidates[0];
  return best ? { dueDate: best.dueDate, index: best.index, length: best.length } : null;
}

/** Reads a due date from a phrase such as `Friday`, `tomorrow` or `2027-01-01`. */
export function parseDueDate(
  text: string,
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): string | null {
  return extractDueDate(text.trim(), now, timeZone)?.dueDate ?? null;
}

export type ParsedPriority = { priority: TaskPriority; index: number; length: number };

const PRIORITY_WORDS: Record<string, TaskPriority> = {
  high: "high",
  medium: "medium",
  normal: "medium",
  low: "low",
};

export function extractPriority(text: string): ParsedPriority | null {
  const patterns: { pattern: RegExp; pick: (match: RegExpExecArray) => TaskPriority }[] = [
    {
      pattern: /\b(high|medium|normal|low)[\s-]+priority\b/i,
      pick: (match) => PRIORITY_WORDS[match[1]!.toLowerCase()]!,
    },
    {
      pattern: /\bpriority\s*[:=]?\s*(high|medium|normal|low)\b/i,
      pick: (match) => PRIORITY_WORDS[match[1]!.toLowerCase()]!,
    },
    {
      pattern: /\b(top\s+priority|urgent|asap)\b/i,
      pick: () => "high",
    },
  ];
  const found: ParsedPriority[] = [];
  for (const { pattern, pick } of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    found.push({
      priority: pick(match),
      index: match.index,
      length: match[0].length,
    });
  }
  found.sort((a, b) => a.index - b.index || b.length - a.length);
  return found[0] ?? null;
}

export function parsePriority(text: string): TaskPriority | null {
  return extractPriority(text)?.priority ?? null;
}

const DUE_PREPOSITION = /\b(?:on|by|due|before|for|at)\s+$/i;
const PRIORITY_PREPOSITION = /\b(?:with|at)\s+$/i;

type Span = { index: number; length: number; preposition?: RegExp };

function removeSpans(text: string, spans: Span[]): string {
  let result = text;
  for (const span of [...spans].sort((a, b) => b.index - a.index)) {
    let start = span.index;
    if (span.preposition) {
      const prefix = result.slice(0, start);
      const prep = span.preposition.exec(prefix);
      if (prep) start = prep.index;
    }
    result = `${result.slice(0, start)} ${result.slice(span.index + span.length)}`;
  }
  return result;
}

const LEADING_PREFIXES = [
  /^(?:please\s+)?remind\s+me(?:\s+to)?\s+/i,
  /^(?:please\s+)?remember\s+to\s+/i,
  /^(?:please\s+)?don'?t\s+forget\s+to\s+/i,
  /^(?:please\s+)?(?:add|create|new|make)\s+(?:a\s+)?(?:task|todo|to-do)(?:\s+to)?\s*:?\s*/i,
  /^(?:task|todo|to-do)\s*[:-]\s*/i,
  /^please\s+/i,
];

function trimPunctuation(text: string): string {
  return text.replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, "").trim();
}

/**
 * Splits a natural-language task sentence into a title, priority and due date.
 * `"remind me to call Paul Friday, high priority"` becomes title `Call Paul`,
 * priority `high`, due date the coming Friday.
 */
export function parseTaskSentence(
  sentence: string,
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): { title: string; priority: TaskPriority; dueDate: string | null } {
  const original = sentence.replace(/\s+/g, " ").trim();
  const prioritySpan = extractPriority(original);
  const dueSpan = extractDueDate(original, now, timeZone);

  const spans: Span[] = [];
  if (prioritySpan) spans.push({ ...prioritySpan, preposition: PRIORITY_PREPOSITION });
  if (dueSpan) spans.push({ ...dueSpan, preposition: DUE_PREPOSITION });

  let title = removeSpans(original, spans).replace(/\s+/g, " ");
  title = trimPunctuation(title);
  if (dueSpan) {
    title = title
      .replace(/^(?:on|by|due|before|for)\s+/i, "")
      .replace(/\s+(?:due|by|on|before|for|at)$/i, "");
    title = trimPunctuation(title);
  }
  let previous = "";
  while (title !== previous) {
    previous = title;
    for (const prefix of LEADING_PREFIXES) {
      title = title.replace(prefix, "");
    }
    title = trimPunctuation(title);
  }
  if (!title) title = original;
  title = title.charAt(0).toUpperCase() + title.slice(1);

  return {
    title,
    priority: prioritySpan?.priority ?? "medium",
    dueDate: dueSpan?.dueDate ?? null,
  };
}
