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

export interface CalDavConnector {
  listCalendars(): Promise<CalDavCalendar[]>;
  fetchEvents(calendarHref: string, range: CalendarDateRange): Promise<CalDavEvent[]>;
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
      if (status && !/\s2\d\d(?:\s|$)/.test(status)) continue;
      Object.assign(props, asRecord(propstat.prop));
    }
    responses.push({ href, props });
  }
  return responses;
}

function resolveHref(href: string, base: string, collection = false): string {
  const url = new URL(href, base);
  if (collection && !url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

const PROPFIND_HEAD =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>';
const PROPFIND_TAIL = "</d:prop></d:propfind>";

const propfind = (props: string) => `${PROPFIND_HEAD}${props}${PROPFIND_TAIL}`;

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

function timeToDate(time: ICAL.Time): Date {
  if (time.isDate || time.zone.tzid === "floating") {
    return new Date(
      Date.UTC(
        time.year,
        time.month - 1,
        time.day,
        time.isDate ? 0 : time.hour,
        time.isDate ? 0 : time.minute,
        time.isDate ? 0 : time.second,
      ),
    );
  }
  return new Date(time.toUnixTime() * 1000);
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
  return {
    summary: textOrUndefined(source.summary),
    description: textOrUndefined(source.description),
    location: textOrUndefined(source.location),
    status: textOrUndefined(component.getFirstPropertyValue("status")),
    organizer: organizerOf(component),
    attendees: source.attendees.map(attendeeOf).filter((a) => Object.keys(a).length > 0),
  };
}

type EventTiming = {
  resourceHref: string;
  recurrenceId?: string;
  startTime: ICAL.Time;
  endTime: ICAL.Time;
  recurring: boolean;
};

function toCalDavEvent(source: ICAL.Event, timing: EventTiming): CalDavEvent {
  const start = timeToDate(timing.startTime);
  const end = timeToDate(timing.endTime);
  const fields = eventFields(source);
  return {
    uid: source.uid || timing.resourceHref,
    ...(timing.recurrenceId ? { recurrenceId: timing.recurrenceId } : {}),
    resourceHref: timing.resourceHref,
    summary: fields.summary,
    description: fields.description,
    location: fields.location,
    status: fields.status,
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: timing.startTime.isDate,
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

const MAX_EXPANDED_OCCURRENCES = 50_000;

function expandEvent(
  master: ICAL.Event,
  resourceHref: string,
  range: CalendarDateRange,
): CalDavEvent[] {
  if (!master.isRecurring()) {
    const start = master.startDate;
    const end = master.endDate;
    if (!overlaps(timeToDate(start), timeToDate(end), range)) return [];
    return [
      toCalDavEvent(master, {
        resourceHref,
        startTime: start,
        endTime: end,
        recurring: false,
      }),
    ];
  }

  const events: CalDavEvent[] = [];
  const iterator = master.iterator();
  let visited = 0;
  for (let next = iterator.next(); next; next = iterator.next()) {
    if (++visited > MAX_EXPANDED_OCCURRENCES) break;
    // Occurrences are ordered by their original start; later ones cannot overlap the range.
    if (timeToDate(next).getTime() >= range.end.getTime()) break;
    const details = master.getOccurrenceDetails(next);
    const start = timeToDate(details.startDate);
    const end = timeToDate(details.endDate);
    if (!overlaps(start, end, range)) continue;
    events.push(
      toCalDavEvent(details.item, {
        resourceHref,
        recurrenceId: timeToDate(details.recurrenceId).toISOString(),
        startTime: details.startDate,
        endTime: details.endDate,
        recurring: true,
      }),
    );
  }
  return events;
}

type ParsedEvent = { event: ICAL.Event; resourceHref: string };

function expandResource(
  ics: string,
  resourceHref: string,
  range: CalendarDateRange,
): CalDavEvent[] {
  const component = new ICAL.Component(ICAL.parse(ics));
  const parsed: ParsedEvent[] = component
    .getAllSubcomponents("vevent")
    .map((vevent) => ({ event: new ICAL.Event(vevent), resourceHref }));
  const groups = new Map<string, ParsedEvent[]>();
  for (const entry of parsed) {
    const key = entry.event.uid;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  }

  const events: CalDavEvent[] = [];
  for (const group of groups.values()) {
    const master = group.find((entry) => !entry.event.isRecurrenceException());
    const exceptions = group.filter((entry) => entry.event.isRecurrenceException());
    if (master) {
      for (const exception of exceptions) {
        try {
          master.event.relateException(exception.event);
        } catch {
          // A mismatched exception is still mirrored on its own.
        }
      }
      events.push(...expandEvent(master.event, master.resourceHref, range));
      if (!master.event.isRecurring()) {
        for (const exception of exceptions) {
          const start = exception.event.startDate;
          const end = exception.event.endDate;
          if (!overlaps(timeToDate(start), timeToDate(end), range)) continue;
          const recurrenceId = timeToDate(exception.event.recurrenceId).toISOString();
          events.push(
            toCalDavEvent(exception.event, {
              resourceHref: exception.resourceHref,
              recurrenceId,
              startTime: start,
              endTime: end,
              recurring: true,
            }),
          );
        }
      }
    } else {
      for (const exception of exceptions) {
        const start = exception.event.startDate;
        const end = exception.event.endDate;
        if (!overlaps(timeToDate(start), timeToDate(end), range)) continue;
        const recurrenceId = timeToDate(exception.event.recurrenceId).toISOString();
        events.push(
          toCalDavEvent(exception.event, {
            resourceHref: exception.resourceHref,
            recurrenceId,
            startTime: start,
            endTime: end,
            recurring: true,
          }),
        );
      }
    }
  }
  return events;
}

function inputDate(value: Date | string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid event date");
  return date;
}

function buildEventIcs(input: NewCalDavEvent, uid: string): string {
  const start = inputDate(input.start);
  const end = inputDate(input.end);
  if (end.getTime() <= start.getTime()) throw new Error("Event end must be after start");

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
  event.addPropertyWithValue("summary", input.summary);
  if (input.description?.trim()) event.addPropertyWithValue("description", input.description);
  if (input.location?.trim()) event.addPropertyWithValue("location", input.location);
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
  const start = inputDate(input.start);
  const end = inputDate(input.end);
  if (end.getTime() <= start.getTime()) throw new Error("Event end must be after start");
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
  const summary = textOrUndefined(input.summary);
  const description = textOrUndefined(input.description);
  const location = textOrUndefined(input.location);
  const event: CalDavEvent = {
    uid,
    resourceHref,
    ...(summary ? { summary: input.summary } : {}),
    ...(description ? { description: input.description } : {}),
    ...(location ? { location: input.location } : {}),
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: Boolean(input.allDay),
    recurring: false,
    attendees,
  };
  return { uid, resourceHref, ...(etag ? { etag } : {}), event };
}

/** Discovery plus calendar collection operations over HTTPS with Basic auth (app password). */
export async function openCalDavConnector(
  config: CalDavConnectionConfig,
): Promise<CalDavConnector> {
  const serverUrl = new URL(config.serverUrl);
  if (serverUrl.protocol !== "https:" && serverUrl.protocol !== "http:") {
    throw new Error("CalDAV server URL must use http or https");
  }
  const baseUrl = serverUrl.href;
  const authorization = `Basic ${Buffer.from(`${config.auth.username}:${config.auth.password}`, "utf8").toString("base64")}`;

  async function request(
    method: string,
    url: string,
    options: { depth?: string; body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Authorization: authorization };
    if (options.depth) headers.Depth = options.depth;
    if (options.body !== undefined) headers["Content-Type"] = "application/xml; charset=utf-8";
    Object.assign(headers, options.headers);
    const response = await fetch(url, {
      method,
      headers,
      body: options.body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const detail = text.trim().replace(/\s+/g, " ").slice(0, 300);
      throw new CalDavHttpError(response.status, response.statusText, detail || undefined);
    }
    return response;
  }

  async function discoverPrincipal(): Promise<string> {
    const response = await request("PROPFIND", baseUrl, {
      depth: "1",
      body: propfind("<d:current-user-principal/>"),
    });
    for (const item of parseMultistatus(await response.text())) {
      const principal = asRecord(item.props["current-user-principal"]);
      const href = textOf(principal.href);
      if (href) return resolveHref(href, baseUrl, true);
    }
    throw new Error("CalDAV discovery failed: no current-user-principal");
  }

  async function discoverCalendarHome(principalUrl: string): Promise<string> {
    const response = await request("PROPFIND", principalUrl, {
      depth: "0",
      body: propfind("<c:calendar-home-set/>"),
    });
    for (const item of parseMultistatus(await response.text())) {
      const home = asRecord(item.props["calendar-home-set"]);
      const href = textOf(home.href);
      if (href) return resolveHref(href, principalUrl, true);
    }
    throw new Error("CalDAV discovery failed: no calendar-home-set");
  }

  const principalUrl = await discoverPrincipal();
  const homeUrl = await discoverCalendarHome(principalUrl);

  return {
    async listCalendars() {
      const response = await request("PROPFIND", homeUrl, {
        depth: "1",
        body: propfind(
          "<d:resourcetype/><d:displayname/><c:calendar-description/><c:calendar-color/><c:supported-calendar-component-set/>",
        ),
      });
      const calendars: CalDavCalendar[] = [];
      for (const item of parseMultistatus(await response.text())) {
        const resourceType = asRecord(item.props.resourcetype);
        if (!("calendar" in resourceType)) continue;
        if ("schedule-inbox" in resourceType || "schedule-outbox" in resourceType) continue;
        const href = resolveHref(item.href, homeUrl, true);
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
      const query = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${calDavTime(range.start)}" end="${calDavTime(range.end)}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
      const response = await request("REPORT", calendarHref, { depth: "1", body: query });
      const events: CalDavEvent[] = [];
      for (const item of parseMultistatus(await response.text())) {
        const data = textOf(item.props["calendar-data"]);
        if (!data) continue;
        const resourceHref = resolveHref(item.href, calendarHref);
        events.push(...expandResource(data, resourceHref, range));
      }
      return events.sort(
        (a, b) =>
          a.start.localeCompare(b.start) ||
          a.uid.localeCompare(b.uid) ||
          (a.recurrenceId ?? "").localeCompare(b.recurrenceId ?? ""),
      );
    },

    async createEvent(calendarHref, input) {
      const uid = input.uid?.trim() || `${crypto.randomUUID()}@atlas`;
      const ics = buildEventIcs(input, uid);
      const base = calendarHref.endsWith("/") ? calendarHref : `${calendarHref}/`;
      const resourceUrl = new URL(`${encodeURIComponent(uid)}.ics`, base).href;
      const response = await request("PUT", resourceUrl, {
        body: ics,
        headers: {
          "Content-Type": "text/calendar; charset=utf-8",
          "If-None-Match": "*",
        },
      });
      await response.text();
      const location = response.headers.get("location");
      const resourceHref = location ? resolveHref(location, resourceUrl) : resourceUrl;
      const etag = response.headers.get("etag") ?? undefined;
      return createdEventFromInput(input, uid, resourceHref, etag);
    },

    async close() {
      // HTTP is stateless: no session to close.
    },
  };
}
