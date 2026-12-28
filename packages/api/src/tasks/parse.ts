import type { TaskPriority } from "@atlas/db/schema/tasks";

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

export type ParsedDueDate = { dueDate: string; index: number; length: number };

/** Formats the UTC calendar date as `YYYY-MM-DD`. */
export function formatDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function todayOf(now: Date): string {
  return formatDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
}

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return formatDate(new Date(Date.UTC(year, month - 1, date + days)));
}

function addMonths(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const targetIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return formatDate(
    new Date(Date.UTC(targetYear, targetMonth, Math.min(date, lastDay))),
  );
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

function collectMatches(
  text: string,
  pattern: RegExp,
  resolve: (match: RegExpExecArray) => string | null,
  out: ParsedDueDate[],
) {
  for (const match of text.matchAll(pattern)) {
    const dueDate = resolve(match);
    if (!dueDate) continue;
    out.push({ dueDate, index: match.index, length: match[0].length });
  }
}

/**
 * Finds the first date expression in a sentence and resolves it against `now` as a calendar
 * date in UTC. Supports ISO dates, weekdays, today/tomorrow, "in N days", month names.
 */
export function extractDueDate(text: string, now = new Date()): ParsedDueDate | null {
  const today = todayOf(now);
  const candidates: ParsedDueDate[] = [];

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
      if (unit.startsWith("day")) return addDays(today, amount);
      if (unit.startsWith("week")) return addDays(today, amount * 7);
      return addMonths(today, amount);
    },
    candidates,
  );
  collectMatches(
    text,
    new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi"),
    (match) =>
      resolveMonthDay(
        match[1]!,
        Number(match[2]),
        match[3] ? Number(match[3]) : undefined,
        today,
      ),
    candidates,
  );
  collectMatches(
    text,
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_PATTERN})(?:,?\\s+(\\d{4}))?\\b`, "gi"),
    (match) =>
      resolveMonthDay(
        match[2]!,
        Number(match[1]),
        match[3] ? Number(match[3]) : undefined,
        today,
      ),
    candidates,
  );
  collectMatches(
    text,
    /\b(today|tonight|tomorrow|tmrw|yesterday)\b/gi,
    (match) => {
      const word = match[1]!.toLowerCase();
      if (word === "tomorrow" || word === "tmrw") return addDays(today, 1);
      if (word === "yesterday") return addDays(today, -1);
      return today;
    },
    candidates,
  );
  collectMatches(
    text,
    new RegExp(`\\b(?:(next|this|coming)\\s+)?(${WEEKDAY_PATTERN})\\b`, "gi"),
    (match) => {
      const modifier = match[1]?.toLowerCase();
      const target = WEEKDAYS[match[2]!.toLowerCase()]!;
      const [year, month, day] = today.split("-").map(Number) as [number, number, number];
      const current = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      let diff = (target - current + 7) % 7;
      if (modifier === "next" && diff === 0) diff = 7;
      return addDays(today, diff);
    },
    candidates,
  );
  collectMatches(
    text,
    /\b(next|coming)\s+(week|month)\b/gi,
    (match) => {
      const unit = match[2]!.toLowerCase();
      return unit === "week" ? addDays(today, 7) : addMonths(today, 1);
    },
    candidates,
  );

  candidates.sort((a, b) => a.index - b.index || b.length - a.length);
  return candidates[0] ?? null;
}

/** Reads a due date from a phrase such as `Friday`, `tomorrow` or `2027-01-01`. */
export function parseDueDate(text: string, now = new Date()): string | null {
  return extractDueDate(text.trim(), now)?.dueDate ?? null;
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

function removeSpans(text: string, spans: { index: number; length: number }[]): string {
  let result = text;
  for (const span of [...spans].sort((a, b) => b.index - a.index)) {
    result = `${result.slice(0, span.index)} ${result.slice(span.index + span.length)}`;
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
): { title: string; priority: TaskPriority; dueDate: string | null } {
  const original = sentence.replace(/\s+/g, " ").trim();
  const prioritySpan = extractPriority(original);
  const dueSpan = extractDueDate(original, now);

  const spans: { index: number; length: number }[] = [];
  if (prioritySpan) spans.push(prioritySpan);
  if (dueSpan) spans.push(dueSpan);

  let title = removeSpans(original, spans);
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
    title: title.slice(0, 500),
    priority: prioritySpan?.priority ?? "medium",
    dueDate: dueSpan?.dueDate ?? null,
  };
}
