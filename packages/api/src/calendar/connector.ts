import type { CalProvider } from "@atlas/db/schema/calendar";
import { XMLParser } from "fast-xml-parser";
import ICAL from "ical.js";

/** Public endpoint and app-password note for the supported provider. */
export const calPresets: Record<CalProvider, { serverUrl: string }> = {
  infomaniak: { serverUrl: "https://sync.infomaniak.com/" },
};

export type CalDavConnectionConfig = {
  serverUrl: string;
  auth: { username: string; password: string };
  /** Tests only: permits an http:// server URL for the local fake server. */
  allowInsecureHttp?: boolean;
};

export type CalendarDateRange = { start: Date; end: Date };

export type CalDavCalendar = {
  /** Absolute URL of the calendar collection. */
  href: string;
  name: string;
  description?: string;
  color?: string;
  /** Components advertised by the server, e.g. `VEVENT`. Empty when not advertised. */
  supportedComponents: string[];
};

export type CalDavAttendee = {
  email?: string;
  name?: string;
  role?: string;
  status?: string;
};

export type CalDavOrganizer = {
  email?: string;
  name?: string;
};

export type CalDavEvent = {
  uid: string;
  /** Original occurrence start (ISO) for a recurring instance. Absent on a single event. */
  recurrenceId?: string;
  resourceHref: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  start: string;
  end: string;
  allDay: boolean;
  /** True when the event has TRANSP:TRANSPARENT (free). */
  transparent: boolean;
  recurring: boolean;
  organizer?: CalDavOrganizer;
  attendees: CalDavAttendee[];
};

export type NewCalDavEvent = {
  uid?: string;
  summary: string;
  description?: string;
  location?: string;
  start: Date | string;
  end: Date | string;
  allDay?: boolean;
  attendees?: { email: string; name?: string }[];
};

export type CreatedCalDavEvent = {
  uid: string;
  resourceHref: string;
  etag?: string;
  event: CalDavEvent;
};

export type CalDavFetchResult = {
  events: CalDavEvent[];
  failedResources: number;
};

export interface CalDavConnector {
  listCalendars(): Promise<CalDavCalendar[]>;
  fetchEvents(calendarHref: string, range: CalendarDateRange): Promise<CalDavFetchResult>;
  fetchEventByUid(calendarHref: string, uid: string): Promise<CalDavEvent | null>;
  createEvent(calendarHref: string, event: NewCalDavEvent): Promise<CreatedCalDavEvent>;
  close(): Promise<void>;
}

export class CalDavHttpError extends Error {
  readonly status: number;

  constructor(status: number, statusText: string, detail?: string) {
    const suffix = detail ? ` (${detail})` : "";
    super(`CalDAV request failed: ${status}${statusText ? ` ${statusText}` : ""}${suffix}`);
    this.name = "CalDavHttpError";
    this.status = status;
  }
}

/** A rejected password needs a new app password, not a retry with backoff. */
export function isCalDavAuthError(error: unknown): boolean {
  return error instanceof CalDavHttpError && error.status === 401;
}

/** Drizzle's "Failed query: ..." hides the Postgres reason in `cause`. */
export function calendarErrorMessage(error: unknown): string {
  const e = error as { message?: string; cause?: unknown } | null;
  if (e?.message?.startsWith("Failed query:") && e.cause instanceof Error) return e.cause.message;
  return e?.message ?? String(error);
}

type XmlRecord = Record<string, unknown>;
type DavResponse = { href: string; props: XmlRecord };

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (_name, path) =>
    path === "multistatus.response" || path === "multistatus.response.propstat",
});

const asArray = <T>(value: T | T[] | undefined | null): T[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

const asRecord = (value: unknown): XmlRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as XmlRecord) : {};

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return textOf(value[0]);
  const text = asRecord(value)["#text"];
  return typeof text === "string" ? text : undefined;
}

function parseMultistatus(xml: string): DavResponse[] {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new Error("CalDAV XML response contains a disallowed declaration");
  }
  const parsed = asRecord(parser.parse(xml) as unknown);
  const multistatus = asRecord(parsed.multistatus);
  const responses: DavResponse[] = [];
  for (const raw of asArray(multistatus.response)) {
    const response = asRecord(raw);
    const href = textOf(response.href);
    if (!href) continue;
    const props: XmlRecord = {};
    for (const rawPropstat of asArray(response.propstat)) {
      const propstat = asRecord(rawPropstat);
      const status = textOf(propstat.status);
      if (!status || !/(?:^|\s)2\d\d(?:\s|$)/.test(status)) continue;
      Object.assign(props, asRecord(propstat.prop));
    }
    responses.push({ href, props });
  }
  return responses;
}

function assertAllowedUrl(url: URL, serverOrigin: string): void {
  if (url.origin !== serverOrigin) {
    throw new Error("CalDAV href or request leaves the configured server origin");
  }
  if (url.username || url.password) {
    throw new Error("CalDAV href must not include credentials");
  }
}

function resolveHref(href: string, base: string, serverOrigin: string, collection = false): string {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    throw new Error("CalDAV response contained an invalid href");
  }
  assertAllowedUrl(url, serverOrigin);
  if (collection && !url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

const PROPFIND_HEAD =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>';
const PROPFIND_TAIL = "</d:prop></d:propfind>";

const propfind = (props: string) => `${PROPFIND_HEAD}${props}${PROPFIND_TAIL}`;

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_EXPANDED_OCCURRENCES = 100_000;

function calDavTime(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function mailtoAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const address = value.replace(/^mailto:/i, "").trim();
  return address || undefined;
}

const timeZoneFormatters = new Map<string, Intl.DateTimeFormat | null>();

function timeZoneFormatter(tzid: string): Intl.DateTimeFormat | null {
  if (timeZoneFormatters.has(tzid)) return timeZoneFormatters.get(tzid) ?? null;
  let formatter: Intl.DateTimeFormat | null = null;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatter.formatToParts(new Date(0));
  } catch {
    formatter = null;
  }
  timeZoneFormatters.set(tzid, formatter);
  return formatter;
}

function timeZoneOffsetMs(utcMs: number, formatter: Intl.DateTimeFormat): number {
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(new Date(utcMs))) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) - utcMs;
}

function wallClockToUtc(time: ICAL.Time, formatter: Intl.DateTimeFormat): Date {
  const guess = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
  const firstOffset = timeZoneOffsetMs(guess, formatter);
  let actual = guess - firstOffset;
  const secondOffset = timeZoneOffsetMs(actual, formatter);
  if (secondOffset !== firstOffset) actual = guess - secondOffset;
  return new Date(actual);
}

function timeToDate(time: ICAL.Time, tzid?: string): Date {
  if (time.isDate) {
    return new Date(Date.UTC(time.year, time.month - 1, time.day));
  }
  if (time.zone.tzid !== "floating") {
    return new Date(time.toUnixTime() * 1000);
  }
  const formatter = tzid ? timeZoneFormatter(tzid) : null;
  if (formatter) return wallClockToUtc(time, formatter);
  return new Date(
    Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second),
  );
}

function isoOf(time: ICAL.Time, tzid?: string): string {
  return timeToDate(time, tzid).toISOString();
}

function textOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function organizerOf(component: ICAL.Component): CalDavOrganizer | undefined {
  const prop = component.getFirstProperty("organizer");
  if (!prop) return undefined;
  const email = mailtoAddress(prop.getFirstValue());
  const name = textOrUndefined(prop.getParameter("cn"));
  if (!email && !name) return undefined;
  return { ...(email ? { email } : {}), ...(name ? { name } : {}) };
}

function attendeeOf(prop: ICAL.Property): CalDavAttendee {
  const email = mailtoAddress(prop.getFirstValue());
  const name = textOrUndefined(prop.getParameter("cn"));
  const role = textOrUndefined(prop.getParameter("role"));
  const status = textOrUndefined(prop.getParameter("partstat"));
  return {
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(role ? { role } : {}),
    ...(status ? { status } : {}),
  };
}

function eventFields(source: ICAL.Event) {
  const component = source.component;
  const transp = textOrUndefined(component.getFirstPropertyValue("transp"));
  return {
    summary: textOrUndefined(source.summary),
    description: textOrUndefined(source.description),
    location: textOrUndefined(source.location),
    status: textOrUndefined(component.getFirstPropertyValue("status")),
    transparent: transp?.toUpperCase() === "TRANSPARENT",
    organizer: organizerOf(component),
    attendees: source.attendees.map(attendeeOf).filter((a) => Object.keys(a).length > 0),
  };
}

type EventTiming = {
  resourceHref: string;
  fallbackUid: string;
  recurrenceId?: string;
  startTime: ICAL.Time;
  endTime: ICAL.Time;
  startTzid?: string;
  endTzid?: string;
  recurring: boolean;
};

function toCalDavEvent(source: ICAL.Event, timing: EventTiming): CalDavEvent {
  const start = timeToDate(timing.startTime, timing.startTzid);
  const end = timeToDate(timing.endTime, timing.endTzid);
  const fields = eventFields(source);
  return {
    uid: source.uid || timing.fallbackUid,
    ...(timing.recurrenceId ? { recurrenceId: timing.recurrenceId } : {}),
    resourceHref: timing.resourceHref,
    summary: fields.summary,
    description: fields.description,
    location: fields.location,
    status: fields.status,
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: timing.startTime.isDate,
    transparent: fields.transparent,
    recurring: timing.recurring,
    ...(fields.organizer ? { organizer: fields.organizer } : {}),
    attendees: fields.attendees,
  };
}

function overlaps(start: Date, end: Date, range: CalendarDateRange): boolean {
  if (end.getTime() <= start.getTime()) {
    return start.getTime() >= range.start.getTime() && start.getTime() < range.end.getTime();
  }
  return end.getTime() > range.start.getTime() && start.getTime() < range.end.getTime();
}

type ParsedEvent = {
  event: ICAL.Event;
  resourceHref: string;
  fallbackUid: string;
  startTzid?: string;
  endTzid?: string;
  recurrenceTzid?: string;
};

function tzidOfProperty(component: ICAL.Component, name: string): string | undefined {
  const value = component.getFirstProperty(name)?.getParameter("tzid");
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function expandEvent(
  master: ParsedEvent,
  exceptionsByKey: Map<string, ParsedEvent>,
  range: CalendarDateRange,
): CalDavEvent[] {
  const masterEvent = master.event;
  if (!masterEvent.isRecurring()) {
    const start = masterEvent.startDate;
    const end = masterEvent.endDate;
    if (!overlaps(timeToDate(start, master.startTzid), timeToDate(end, master.endTzid), range)) {
      return [];
    }
    return [
      toCalDavEvent(masterEvent, {
        resourceHref: master.resourceHref,
        fallbackUid: master.fallbackUid,
        startTime: start,
        endTime: end,
        startTzid: master.startTzid,
        endTzid: master.endTzid,
        recurring: false,
      }),
    ];
  }

  const events: CalDavEvent[] = [];
  const exceptionKeys = new Set(exceptionsByKey.keys());
  const iterator = masterEvent.iterator();
  let visited = 0;
  for (let next = iterator.next(); next; next = iterator.next()) {
    if (++visited > MAX_EXPANDED_OCCURRENCES) {
      throw new Error(
        `CalDAV recurrence expansion exceeded ${MAX_EXPANDED_OCCURRENCES} occurrences for ${master.resourceHref}`,
      );
    }
    const slotStart = timeToDate(next, master.startTzid);
    if (slotStart.getTime() >= range.end.getTime()) break;
    const slotKey = slotStart.toISOString();
    if (exceptionKeys.has(slotKey)) continue;
    const details = masterEvent.getOccurrenceDetails(next);
    const start = timeToDate(details.startDate, master.startTzid);
    const end = timeToDate(details.endDate, master.endTzid);
    if (!overlaps(start, end, range)) continue;
    events.push(
      toCalDavEvent(masterEvent, {
        resourceHref: master.resourceHref,
        fallbackUid: master.fallbackUid,
        recurrenceId: isoOf(details.recurrenceId, master.startTzid),
        startTime: details.startDate,
        endTime: details.endDate,
        startTzid: master.startTzid,
        endTzid: master.endTzid,
        recurring: true,
      }),
    );
  }
  return events;
}

function expandResource(
  ics: string,
  resourceHref: string,
  range: CalendarDateRange,
): CalDavEvent[] {
  const component = new ICAL.Component(ICAL.parse(ics));
  const parsed: ParsedEvent[] = component.getAllSubcomponents("vevent").map((vevent, index) => {
    const startTzid = tzidOfProperty(vevent, "dtstart") ?? tzidOfProperty(vevent, "recurrence-id");
    return {
      event: new ICAL.Event(vevent),
      resourceHref,
      fallbackUid: `${resourceHref}#${index + 1}`,
      startTzid,
      endTzid:
        tzidOfProperty(vevent, "dtend") ?? startTzid ?? tzidOfProperty(vevent, "recurrence-id"),
      recurrenceTzid: tzidOfProperty(vevent, "recurrence-id") ?? tzidOfProperty(vevent, "dtstart"),
    };
  });
  const groups = new Map<string, ParsedEvent[]>();
  parsed.forEach((entry, index) => {
    const uid = typeof entry.event.uid === "string" ? entry.event.uid.trim() : "";
    const key = uid ? `uid:${uid}` : `no-uid:${index}`;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  });

  const events: CalDavEvent[] = [];
  for (const group of groups.values()) {
    const master = group.find((entry) => !entry.event.isRecurrenceException());
    const exceptions = group.filter((entry) => entry.event.isRecurrenceException());
    const exceptionsByKey = new Map<string, ParsedEvent>();
    for (const exception of exceptions) {
      const recurrenceId = exception.event.recurrenceId;
      if (!recurrenceId) continue;
      exceptionsByKey.set(isoOf(recurrenceId, exception.recurrenceTzid), exception);
    }
    if (master) events.push(...expandEvent(master, exceptionsByKey, range));
    for (const [key, exception] of exceptionsByKey) {
      const start = exception.event.startDate;
      const end = exception.event.endDate;
      if (
        !overlaps(timeToDate(start, exception.startTzid), timeToDate(end, exception.endTzid), range)
      ) {
        continue;
      }
      events.push(
        toCalDavEvent(exception.event, {
          resourceHref: exception.resourceHref,
          fallbackUid: exception.fallbackUid,
          recurrenceId: key,
          startTime: start,
          endTime: end,
          startTzid: exception.startTzid,
          endTzid: exception.endTzid,
          recurring: true,
        }),
      );
    }
  }
  return events;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function eventsForUid(ics: string, resourceHref: string, uid: string): CalDavEvent[] {
  const component = new ICAL.Component(ICAL.parse(ics));
  const events: CalDavEvent[] = [];
  component.getAllSubcomponents("vevent").forEach((vevent, index) => {
    const parsed = new ICAL.Event(vevent);
    if ((parsed.uid ?? "").trim() !== uid) return;
    const startTzid = tzidOfProperty(vevent, "dtstart") ?? tzidOfProperty(vevent, "recurrence-id");
    const endTzid =
      tzidOfProperty(vevent, "dtend") ?? startTzid ?? tzidOfProperty(vevent, "recurrence-id");
    const recurrenceId =
      parsed.isRecurrenceException() && parsed.recurrenceId
        ? isoOf(parsed.recurrenceId, tzidOfProperty(vevent, "recurrence-id") ?? startTzid)
        : undefined;
    events.push(
      toCalDavEvent(parsed, {
        resourceHref,
        fallbackUid: `${resourceHref}#${index + 1}`,
        ...(recurrenceId ? { recurrenceId } : {}),
        startTime: parsed.startDate,
        endTime: parsed.endDate,
        startTzid,
        endTzid,
        recurring: parsed.isRecurring() || parsed.isRecurrenceException(),
      }),
    );
  });
  return events;
}

function inputDate(value: Date | string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid event date");
  return date;
}

function dateOnlyUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function normalizeEventTimes(input: NewCalDavEvent): { start: Date; end: Date } {
  const rawStart = inputDate(input.start);
  const rawEnd = inputDate(input.end);
  if (rawEnd.getTime() <= rawStart.getTime()) throw new Error("Event end must be after start");
  const start = input.allDay ? dateOnlyUtc(rawStart) : rawStart;
  const end = input.allDay ? dateOnlyUtc(rawEnd) : rawEnd;
  if (end.getTime() <= start.getTime()) throw new Error("Event end must be after start");
  return { start, end };
}

function buildEventIcs(input: NewCalDavEvent, uid: string): string {
  const { start, end } = normalizeEventTimes(input);
  const summary = input.summary.trim();
  const description = input.description?.trim();
  const location = input.location?.trim();

  const calendar = new ICAL.Component(["vcalendar", [], []]);
  calendar.addPropertyWithValue("version", "2.0");
  calendar.addPropertyWithValue("prodid", "-//Atlas//CalDAV Connector//EN");
  calendar.addPropertyWithValue("calscale", "GREGORIAN");
  const event = new ICAL.Component("vevent");
  event.addPropertyWithValue("uid", uid);
  event.addPropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
  if (input.allDay) {
    const asDate = (date: Date) =>
      new ICAL.Time(
        {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          day: date.getUTCDate(),
          hour: 0,
          minute: 0,
          second: 0,
          isDate: true,
        },
        ICAL.Timezone.utcTimezone,
      );
    event.addPropertyWithValue("dtstart", asDate(start));
    event.addPropertyWithValue("dtend", asDate(end));
  } else {
    event.addPropertyWithValue("dtstart", ICAL.Time.fromJSDate(start, true));
    event.addPropertyWithValue("dtend", ICAL.Time.fromJSDate(end, true));
  }
  event.addPropertyWithValue("summary", summary);
  if (description) event.addPropertyWithValue("description", description);
  if (location) event.addPropertyWithValue("location", location);
  for (const attendee of input.attendees ?? []) {
    const email = attendee.email.trim();
    if (!email) continue;
    const prop = new ICAL.Property("attendee");
    prop.setValue(`mailto:${email}`);
    if (attendee.name?.trim()) prop.setParameter("cn", attendee.name.trim());
    prop.setParameter("partstat", "NEEDS-ACTION");
    prop.setParameter("role", "REQ-PARTICIPANT");
    event.addProperty(prop);
  }
  calendar.addSubcomponent(event);
  return calendar.toString();
}

function createdEventFromInput(
  input: NewCalDavEvent,
  uid: string,
  resourceHref: string,
  etag?: string,
): CreatedCalDavEvent {
  const { start, end } = normalizeEventTimes(input);
  const attendees: CalDavAttendee[] = [];
  for (const attendee of input.attendees ?? []) {
    const email = attendee.email.trim();
    if (!email) continue;
    const name = attendee.name?.trim();
    attendees.push({
      email,
      ...(name ? { name } : {}),
      role: "REQ-PARTICIPANT",
      status: "NEEDS-ACTION",
    });
  }
  const summary = input.summary.trim();
  const description = input.description?.trim();
  const location = input.location?.trim();
  const event: CalDavEvent = {
    uid,
    resourceHref,
    ...(summary ? { summary } : {}),
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: Boolean(input.allDay),
    transparent: false,
    recurring: false,
    attendees,
  };
  return { uid, resourceHref, ...(etag ? { etag } : {}), event };
}

function sanitizeErrorDetail(text: string): string {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`CalDAV response exceeded ${maxBytes} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be closed after cancel().
    }
  }
}

async function readErrorExcerpt(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        await reader.cancel().catch(() => {});
        break;
      }
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be closed after cancel().
    }
  }
}

/** Discovery plus calendar collection operations over HTTPS with Basic auth (app password). */
export async function openCalDavConnector(
  config: CalDavConnectionConfig,
): Promise<CalDavConnector> {
  const allowInsecureHttp = config.allowInsecureHttp === true;
  const serverUrl = new URL(config.serverUrl);
  const protocolAllowed =
    serverUrl.protocol === "https:" || (allowInsecureHttp && serverUrl.protocol === "http:");
  if (!protocolAllowed) {
    throw new Error("CalDAV server URL must use https");
  }
  if (serverUrl.username || serverUrl.password) {
    throw new Error("CalDAV server URL must not include credentials");
  }
  const serverOrigin = serverUrl.origin;
  const baseUrl = serverUrl.href;
  const authorization = `Basic ${Buffer.from(`${config.auth.username}:${config.auth.password}`, "utf8").toString("base64")}`;

  async function request(
    method: string,
    url: string,
    options: { depth?: string; body?: string; headers?: Record<string, string> } = {},
  ): Promise<{ response: Response; text: string }> {
    const target = new URL(url);
    assertAllowedUrl(target, serverOrigin);
    const headers: Record<string, string> = { Authorization: authorization };
    if (options.depth) headers.Depth = options.depth;
    if (options.body !== undefined) headers["Content-Type"] = "application/xml; charset=utf-8";
    Object.assign(headers, options.headers);
    const response = await fetch(target.href, {
      method,
      headers,
      body: options.body,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new CalDavHttpError(response.status, response.statusText, "Redirects are not allowed");
    }
    if (!response.ok) {
      let raw = "";
      try {
        raw = await readErrorExcerpt(response, MAX_ERROR_BYTES);
      } catch {
        raw = "";
      }
      const detail = sanitizeErrorDetail(raw);
      throw new CalDavHttpError(response.status, response.statusText, detail || undefined);
    }
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    return { response, text };
  }

  async function discoverPrincipal(): Promise<string> {
    const { text } = await request("PROPFIND", baseUrl, {
      depth: "0",
      body: propfind("<d:current-user-principal/>"),
    });
    for (const item of parseMultistatus(text)) {
      const principal = asRecord(item.props["current-user-principal"]);
      const href = textOf(principal.href);
      if (href) return resolveHref(href, baseUrl, serverOrigin, true);
    }
    throw new Error("CalDAV discovery failed: no current-user-principal");
  }

  async function discoverCalendarHome(principalUrl: string): Promise<string> {
    const { text } = await request("PROPFIND", principalUrl, {
      depth: "0",
      body: propfind("<c:calendar-home-set/>"),
    });
    for (const item of parseMultistatus(text)) {
      const home = asRecord(item.props["calendar-home-set"]);
      const href = textOf(home.href);
      if (href) return resolveHref(href, principalUrl, serverOrigin, true);
    }
    throw new Error("CalDAV discovery failed: no calendar-home-set");
  }

  const principalUrl = await discoverPrincipal();
  const homeUrl = await discoverCalendarHome(principalUrl);

  return {
    async listCalendars() {
      const { text } = await request("PROPFIND", homeUrl, {
        depth: "1",
        body: propfind(
          "<d:resourcetype/><d:displayname/><c:calendar-description/><c:calendar-color/><c:supported-calendar-component-set/>",
        ),
      });
      const calendars: CalDavCalendar[] = [];
      for (const item of parseMultistatus(text)) {
        const resourceType = asRecord(item.props.resourcetype);
        if (!("calendar" in resourceType)) continue;
        if ("schedule-inbox" in resourceType || "schedule-outbox" in resourceType) continue;
        const href = resolveHref(item.href, homeUrl, serverOrigin, true);
        const components = asArray(asRecord(item.props["supported-calendar-component-set"]).comp)
          .map((comp) => asRecord(comp)["@_name"])
          .filter((name): name is string => typeof name === "string");
        const description = textOrUndefined(textOf(item.props["calendar-description"]));
        const color = textOrUndefined(textOf(item.props["calendar-color"]));
        calendars.push({
          href,
          name: textOrUndefined(textOf(item.props.displayname)) ?? href,
          ...(description ? { description } : {}),
          ...(color ? { color } : {}),
          supportedComponents: components,
        });
      }
      return calendars;
    },

    async fetchEvents(calendarHref, range) {
      const calendarUrl = new URL(calendarHref);
      assertAllowedUrl(calendarUrl, serverOrigin);
      const query = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${calDavTime(range.start)}" end="${calDavTime(range.end)}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
      const { text } = await request("REPORT", calendarUrl.href, {
        depth: "1",
        body: query,
      });
      const events: CalDavEvent[] = [];
      let failedResources = 0;
      for (const item of parseMultistatus(text)) {
        const data = textOf(item.props["calendar-data"]);
        if (!data) continue;
        const resourceHref = resolveHref(item.href, calendarUrl.href, serverOrigin);
        try {
          events.push(...expandResource(data, resourceHref, range));
        } catch (error) {
          failedResources++;
          const detail =
            error instanceof Error
              ? `${error.name}: ${error.message.replace(/[\r\n]+/g, " ").slice(0, 160)}`
              : "error";
          console.warn(`CalDAV event resource skipped: ${resourceHref.slice(0, 200)} (${detail})`);
        }
      }
      events.sort(
        (a, b) =>
          a.start.localeCompare(b.start) ||
          a.uid.localeCompare(b.uid) ||
          (a.recurrenceId ?? "").localeCompare(b.recurrenceId ?? ""),
      );
      return { events, failedResources };
    },

    async fetchEventByUid(calendarHref, uid) {
      const calendarUrl = new URL(calendarHref);
      assertAllowedUrl(calendarUrl, serverOrigin);
      const query = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match></c:prop-filter>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
      const { text } = await request("REPORT", calendarUrl.href, { depth: "1", body: query });
      for (const item of parseMultistatus(text)) {
        const data = textOf(item.props["calendar-data"]);
        if (!data) continue;
        const resourceHref = resolveHref(item.href, calendarUrl.href, serverOrigin);
        try {
          const events = eventsForUid(data, resourceHref, uid);
          if (events.length > 0) return events[0]!;
        } catch {
          // A malformed resource should not hide a matching event elsewhere.
        }
      }
      return null;
    },

    async createEvent(calendarHref, input) {
      const uid = input.uid?.trim() || `${crypto.randomUUID()}@atlas`;
      const ics = buildEventIcs(input, uid);
      const base = calendarHref.endsWith("/") ? calendarHref : `${calendarHref}/`;
      const resourceUrl = new URL(`${encodeURIComponent(uid)}.ics`, base).href;
      assertAllowedUrl(new URL(resourceUrl), serverOrigin);
      const { response } = await request("PUT", resourceUrl, {
        body: ics,
        headers: {
          "Content-Type": "text/calendar; charset=utf-8",
          "If-None-Match": "*",
        },
      });
      const location = response.headers.get("location");
      const resourceHref = location
        ? resolveHref(location, resourceUrl, serverOrigin)
        : resourceUrl;
      const etag = response.headers.get("etag") ?? undefined;
      return createdEventFromInput(input, uid, resourceHref, etag);
    },

    async close() {
      // HTTP is stateless: no session to close.
    },
  };
}
