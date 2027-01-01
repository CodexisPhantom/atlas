/**
 * Hand-written CalDAV fixtures from RFC 4791, RFC 5545 and Infomaniak's CalDAV help pages
 * (sync.infomaniak.com, short username, application password). No real account was
 * available to record traffic, so these are synthetic. Tests only.
 */
import type { CalProvider } from "@atlas/db/schema/calendar";
import ICAL from "ical.js";

export type CalDavFixtureEvent = {
  /** Event resource path relative to the calendar collection href. */
  path: string;
  etag: string;
  ics: string;
};

export type CalDavFixtureCalendar = {
  href: string;
  name: string;
  description?: string;
  color?: string;
  supportedComponents: string[];
  events: CalDavFixtureEvent[];
  /** Overrides the PUT Location header, for testing cross-origin redirects and locations. */
  putLocation?: string;
};

export type CalDavFixture = {
  principalPath: string;
  homePath: string;
  calendars: CalDavFixtureCalendar[];
};

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;

const ZURICH_VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Zurich",
  "BEGIN:STANDARD",
  "DTSTART:19701025T030000",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "TZNAME:CET",
  "END:STANDARD",
  "BEGIN:DAYLIGHT",
  "DTSTART:19700329T020000",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "TZNAME:CEST",
  "END:DAYLIGHT",
  "END:VTIMEZONE",
];

export const caldavCredentials = { username: "AB12345", password: "app-password-1234" };

export const caldavFixtures: Record<CalProvider, CalDavFixture> = {
  infomaniak: {
    principalPath: "/principals/AB12345/",
    homePath: "/calendars/AB12345/",
    calendars: [
      {
        href: "/calendars/AB12345/primary/",
        name: "Personnel",
        description: "Calendrier principal",
        color: "#2E7D32FF",
        supportedComponents: ["VEVENT"],
        events: [
          {
            path: "dejeuner-marie.ics",
            etag: "etag-dejeuner-1",
            ics: ics(
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "PRODID:-//Infomaniak//Calendar//EN",
              "CALSCALE:GREGORIAN",
              ...ZURICH_VTIMEZONE,
              "BEGIN:VEVENT",
              "UID:dejeuner-marie@example.ch",
              "DTSTAMP:20261101T080000Z",
              "DTSTART;TZID=Europe/Zurich:20261112T150000",
              "DTEND;TZID=Europe/Zurich:20261112T160000",
              "SUMMARY:Déjeuner avec Marie",
              "DESCRIPTION:Discuter du projet Atlas",
              "LOCATION:Genève",
              "STATUS:CONFIRMED",
              "ORGANIZER;CN=Marie Dupont:mailto:marie@example.ch",
              "ATTENDEE;CN=Ada Lovelace;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:ada@example.ch",
              "ATTENDEE;CN=Marie Dupont;PARTSTAT=TENTATIVE;ROLE=REQ-PARTICIPANT:mailto:marie@example.ch",
              "END:VEVENT",
              "END:VCALENDAR",
            ),
          },
          {
            path: "weekly-sync.ics",
            etag: "etag-weekly-1",
            ics: ics(
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "PRODID:-//Infomaniak//Calendar//EN",
              "CALSCALE:GREGORIAN",
              "BEGIN:VEVENT",
              "UID:weekly-sync@example.ch",
              "DTSTAMP:20261001T080000Z",
              "DTSTART:20261102T090000Z",
              "DTEND:20261102T100000Z",
              "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4",
              "EXDATE:20261116T090000Z",
              "SUMMARY:Weekly sync",
              "LOCATION:Room A",
              "STATUS:CONFIRMED",
              "ATTENDEE;CN=Ada;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:ada@example.ch",
              "END:VEVENT",
              "BEGIN:VEVENT",
              "UID:weekly-sync@example.ch",
              "DTSTAMP:20261001T080000Z",
              "RECURRENCE-ID:20261109T090000Z",
              "DTSTART:20261109T103000Z",
              "DTEND:20261109T113000Z",
              "SUMMARY:Weekly sync (moved)",
              "LOCATION:Room B",
              "STATUS:CONFIRMED",
              "ATTENDEE;CN=Ada;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:ada@example.ch",
              "END:VEVENT",
              "END:VCALENDAR",
            ),
          },
          {
            path: "offsite.ics",
            etag: "etag-offsite-1",
            ics: ics(
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "PRODID:-//Infomaniak//Calendar//EN",
              "CALSCALE:GREGORIAN",
              "BEGIN:VEVENT",
              "UID:offsite@example.ch",
              "DTSTAMP:20261001T080000Z",
              "DTSTART;VALUE=DATE:20261111",
              "DTEND;VALUE=DATE:20261113",
              "SUMMARY:Offsite équipe",
              "STATUS:CONFIRMED",
              "END:VEVENT",
              "END:VCALENDAR",
            ),
          },
          {
            path: "old-event.ics",
            etag: "etag-old-1",
            ics: ics(
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "PRODID:-//Infomaniak//Calendar//EN",
              "CALSCALE:GREGORIAN",
              "BEGIN:VEVENT",
              "UID:old-event@example.ch",
              "DTSTAMP:20250101T080000Z",
              "DTSTART:20250115T100000Z",
              "DTEND:20250115T110000Z",
              "SUMMARY:Ancien événement",
              "STATUS:CONFIRMED",
              "END:VEVENT",
              "END:VCALENDAR",
            ),
          },
        ],
      },
      {
        href: "/calendars/AB12345/team/",
        name: "Équipe",
        color: "#1565C0FF",
        supportedComponents: ["VEVENT"],
        events: [
          {
            path: "team-standup.ics",
            etag: "etag-standup-1",
            ics: ics(
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "PRODID:-//Infomaniak//Calendar//EN",
              "CALSCALE:GREGORIAN",
              "BEGIN:VEVENT",
              "UID:team-standup@example.ch",
              "DTSTAMP:20261001T080000Z",
              "DTSTART:20261113T083000Z",
              "DTEND:20261113T084500Z",
              "SUMMARY:Point équipe",
              "LOCATION:Visioconférence",
              "STATUS:CONFIRMED",
              "TRANSP:TRANSPARENT",
              "ORGANIZER;CN=Lead:mailto:lead@example.ch",
              "ATTENDEE;CN=Ada;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:ada@example.ch",
              "END:VEVENT",
              "END:VCALENDAR",
            ),
          },
        ],
      },
    ],
  },
};

/** A fresh mutable copy, so a test can change events without touching the shared fixture. */
export const cloneCalDavFixture = (provider: CalProvider): CalDavFixture =>
  structuredClone(caldavFixtures[provider]);

export type FakeServer = { port: number; stop(): void };

export type FakeCalDavRequest = { method: string; path: string; body?: string };

export type FakeCalDav = FakeServer & {
  url: string;
  fixture: CalDavFixture;
  requests: FakeCalDavRequest[];
  created: { href: string; ics: string }[];
};

type TimeRange = { start: Date; end: Date };

function parseCalDavUtc(value: string): Date | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return null;
  return new Date(
    Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    ),
  );
}

function reportUid(body: string): string | null {
  const match = /<c:prop-filter name="UID">[\s\S]*?<c:text-match[^>]*>([^<]*)<\/c:text-match>/.exec(
    body,
  );
  return match ? match[1]! : null;
}

function icsHasUid(ics: string, uid: string): boolean {
  try {
    const component = new ICAL.Component(ICAL.parse(ics));
    return component
      .getAllSubcomponents("vevent")
      .some((vevent) => (new ICAL.Event(vevent).uid ?? "").trim() === uid);
  } catch {
    return false;
  }
}

function reportTimeRange(body: string): TimeRange | null {
  const range = /<c:time-range\s+start="([^"]+)"\s+end="([^"]+)"/.exec(body);
  if (!range) return null;
  const start = parseCalDavUtc(range[1]!);
  const end = parseCalDavUtc(range[2]!);
  if (!start || !end) return null;
  return { start, end };
}

const overlapsRange = (start: Date, end: Date, range: TimeRange): boolean => {
  if (end.getTime() <= start.getTime()) {
    return start.getTime() >= range.start.getTime() && start.getTime() < range.end.getTime();
  }
  return end.getTime() > range.start.getTime() && start.getTime() < range.end.getTime();
};

function icsOverlapsRange(ics: string, range: TimeRange): boolean {
  let component: ICAL.Component;
  try {
    component = new ICAL.Component(ICAL.parse(ics));
  } catch {
    // Invalid resources are still returned, so the client can test parse-error handling.
    return true;
  }
  const events = component.getAllSubcomponents("vevent").map((vevent) => new ICAL.Event(vevent));
  const toDate = (time: ICAL.Time) => new Date(time.toUnixTime() * 1000);
  for (const event of events) {
    if (!event.isRecurrenceException()) continue;
    if (overlapsRange(toDate(event.startDate), toDate(event.endDate), range)) return true;
  }
  for (const master of events) {
    if (master.isRecurrenceException()) continue;
    if (!master.isRecurring()) {
      if (overlapsRange(toDate(master.startDate), toDate(master.endDate), range)) return true;
      continue;
    }
    const iterator = master.iterator();
    let visited = 0;
    let truncated = false;
    for (let next = iterator.next(); next; next = iterator.next()) {
      if (++visited > 5_000) {
        truncated = true;
        break;
      }
      if (toDate(next).getTime() >= range.end.getTime()) break;
      const details = master.getOccurrenceDetails(next);
      if (overlapsRange(toDate(details.startDate), toDate(details.endDate), range)) return true;
    }
    if (truncated) return true;
  }
  return false;
}

const xmlEscape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function multistatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>`;
}

function propResponse(href: string, props: string): string {
  return `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function xmlResponse(body: string, status = 207, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/xml; charset=utf-8", ...headers },
  });
}

/** A minimal CalDAV server implementing principal discovery, calendar listing, REPORT and PUT. */
export function startFakeCalDav(
  fixture: CalDavFixture,
  credentials: { username: string; password: string },
): FakeCalDav {
  const requests: FakeCalDavRequest[] = [];
  const created: { href: string; ics: string }[] = [];
  const expectedAuth = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64")}`;
  let etagCounter = 0;

  const eventHref = (calendar: CalDavFixtureCalendar, event: CalDavFixtureEvent) =>
    `${calendar.href}${event.path}`;

  function handle(request: Request, body: string, path: string): Response {
    const method = request.method.toUpperCase();
    if (request.headers.get("authorization") !== expectedAuth) {
      return new Response("Invalid credentials", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="CalDAV"' },
      });
    }

    if (method === "PROPFIND" && path === "/") {
      return xmlResponse(
        multistatus([
          propResponse(
            "/",
            `<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal><d:href>${fixture.principalPath}</d:href></d:current-user-principal>`,
          ),
        ]),
      );
    }

    if (method === "PROPFIND" && path === fixture.principalPath) {
      return xmlResponse(
        multistatus([
          propResponse(
            fixture.principalPath,
            `<d:resourcetype><d:principal/></d:resourcetype><c:calendar-home-set><d:href>${fixture.homePath}</d:href></c:calendar-home-set>`,
          ),
        ]),
      );
    }

    if (method === "PROPFIND" && path === fixture.homePath) {
      const responses = [
        propResponse(
          fixture.homePath,
          "<d:resourcetype><d:collection/></d:resourcetype><d:displayname>AB12345</d:displayname>",
        ),
        ...fixture.calendars.map((calendar) =>
          propResponse(
            calendar.href,
            [
              "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>",
              `<d:displayname>${xmlEscape(calendar.name)}</d:displayname>`,
              calendar.description
                ? `<c:calendar-description>${xmlEscape(calendar.description)}</c:calendar-description>`
                : "",
              calendar.color
                ? `<c:calendar-color>${xmlEscape(calendar.color)}</c:calendar-color>`
                : "",
              `<c:supported-calendar-component-set>${calendar.supportedComponents
                .map((component) => `<c:comp name="${xmlEscape(component)}"/>`)
                .join("")}</c:supported-calendar-component-set>`,
            ].join(""),
          ),
        ),
      ];
      return xmlResponse(multistatus(responses));
    }

    const calendar = fixture.calendars.find((c) => path === c.href || path.startsWith(c.href));
    if (!calendar) return new Response("Not found", { status: 404 });

    if (method === "REPORT" && path === calendar.href) {
      if (!body.includes("calendar-query") || !body.includes("calendar-data")) {
        return new Response("Bad REPORT", { status: 400 });
      }
      const uid = reportUid(body);
      const range = reportTimeRange(body);
      const matching = uid
        ? calendar.events.filter((event) => icsHasUid(event.ics, uid))
        : range
          ? calendar.events.filter((event) => icsOverlapsRange(event.ics, range))
          : calendar.events;
      return xmlResponse(
        multistatus(
          matching.map((event) =>
            propResponse(
              eventHref(calendar, event),
              `<d:getetag>"${xmlEscape(event.etag)}"</d:getetag><c:calendar-data>${xmlEscape(event.ics)}</c:calendar-data>`,
            ),
          ),
        ),
      );
    }

    if (method === "PUT" && path.startsWith(calendar.href)) {
      const relative = decodeURIComponent(path.slice(calendar.href.length));
      if (!relative || relative.includes("/") || !relative.endsWith(".ics")) {
        return new Response("Bad event path", { status: 400 });
      }
      const existing = calendar.events.find((event) => event.path === relative);
      if (existing && request.headers.get("if-none-match") === "*") {
        return new Response("Already exists", { status: 412 });
      }
      const etag = `etag-created-${++etagCounter}`;
      if (existing) existing.ics = body;
      else calendar.events.push({ path: relative, etag, ics: body });
      if (existing) existing.etag = etag;
      const href = `${calendar.href}${relative}`;
      created.push({ href, ics: body });
      return new Response(null, {
        status: 201,
        headers: { ETag: `"${etag}"`, Location: calendar.putLocation ?? href },
      });
    }

    return new Response("Method not allowed", { status: 405 });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      const body =
        request.method === "PROPFIND" || request.method === "REPORT" || request.method === "PUT"
          ? await request.text()
          : "";
      requests.push({ method: request.method.toUpperCase(), path, ...(body ? { body } : {}) });
      return handle(request, body, path);
    },
  });

  return {
    port: server.port ?? 0,
    url: `http://127.0.0.1:${server.port}/`,
    fixture,
    requests,
    created,
    stop: () => server.stop(true),
  };
}
