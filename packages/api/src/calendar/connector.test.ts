import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  calendarErrorMessage,
  isCalDavAuthError,
  openCalDavConnector,
  type CalDavEvent,
} from "./connector";
import {
  caldavCredentials,
  cloneCalDavFixture,
  startFakeCalDav,
  type FakeCalDav,
} from "./fixtures";

let servers: FakeCalDav[] = [];
let rawServers: { stop(): void }[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
  for (const server of rawServers) server.stop();
  rawServers = [];
});

function startRawServer(
  handler: (request: Request, url: URL) => Response | Promise<Response>,
): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => handler(request, new URL(request.url)),
  });
  rawServers.push({ stop: () => server.stop(true) });
  return `http://127.0.0.1:${server.port}/`;
}

const icsText = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;

const withAuth = (serverUrl: string) => ({
  serverUrl,
  auth: { username: caldavCredentials.username, password: caldavCredentials.password },
  allowInsecureHttp: true,
});

const primaryCalendar = (fixture: ReturnType<typeof cloneCalDavFixture>) =>
  fixture.calendars.find((calendar) => calendar.href.endsWith("/primary/"))!;

function setup(password = caldavCredentials.password) {
  const fixture = cloneCalDavFixture("infomaniak");
  const server = startFakeCalDav(fixture, caldavCredentials);
  servers.push(server);
  const config = {
    serverUrl: server.url,
    auth: { username: caldavCredentials.username, password },
    allowInsecureHttp: true,
  };
  return { fixture, server, config };
}

const pathOf = (href: string) => new URL(href).pathname;

describe("CalDAV connector against hand-written Infomaniak fixtures", () => {
  test("discovers the principal and lists calendars", async () => {
    const { server, config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const calendars = await connector.listCalendars();
      expect(calendars.map((calendar) => calendar.name)).toEqual(["Personnel", "Équipe"]);
      expect(calendars.map((calendar) => pathOf(calendar.href))).toEqual([
        "/calendars/AB12345/primary/",
        "/calendars/AB12345/team/",
      ]);
      expect(calendars[0]).toMatchObject({
        description: "Calendrier principal",
        color: "#2E7D32FF",
        supportedComponents: ["VEVENT"],
      });
      expect(calendars[1]).toMatchObject({ color: "#1565C0FF", supportedComponents: ["VEVENT"] });
    } finally {
      await connector.close();
    }
    expect(server.requests.map((request) => request.method)).toEqual([
      "PROPFIND",
      "PROPFIND",
      "PROPFIND",
    ]);
  });

  test("fetches events and expands recurring series with exceptions", async () => {
    const { server, config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const queryStart = new Date("2026-11-01T00:00:00Z");
      const queryEnd = new Date("2026-12-01T00:00:00Z");
      const { events } = await connector.fetchEvents(`${server.url}calendars/AB12345/primary/`, {
        start: queryStart,
        end: queryEnd,
      });
      expect(events).toHaveLength(5);
      expect(events.some((event) => event.uid === "old-event@example.ch")).toBe(false);

      const lunch = events.find((event) => event.uid === "dejeuner-marie@example.ch")!;
      expect(lunch).toMatchObject({
        start: "2026-11-12T14:00:00.000Z",
        end: "2026-11-12T15:00:00.000Z",
        allDay: false,
        recurring: false,
        summary: "Déjeuner avec Marie",
        description: "Discuter du projet Atlas",
        location: "Genève",
        status: "CONFIRMED",
        transparent: false,
        organizer: { email: "marie@example.ch", name: "Marie Dupont" },
      });
      expect(lunch.attendees).toEqual([
        {
          email: "ada@example.ch",
          name: "Ada Lovelace",
          role: "REQ-PARTICIPANT",
          status: "ACCEPTED",
        },
        {
          email: "marie@example.ch",
          name: "Marie Dupont",
          role: "REQ-PARTICIPANT",
          status: "TENTATIVE",
        },
      ]);
      expect(pathOf(lunch.resourceHref)).toBe("/calendars/AB12345/primary/dejeuner-marie.ics");

      const weekly: CalDavEvent[] = events.filter(
        (event) => event.uid === "weekly-sync@example.ch",
      );
      expect(weekly.map((event) => event.recurrenceId)).toEqual([
        "2026-11-02T09:00:00.000Z",
        "2026-11-09T09:00:00.000Z",
        "2026-11-23T09:00:00.000Z",
      ]);
      expect(weekly.every((event) => event.recurring)).toBe(true);
      expect(weekly.every((event) => event.attendees.length === 1)).toBe(true);
      expect(weekly[0]).toMatchObject({
        summary: "Weekly sync",
        location: "Room A",
        start: "2026-11-02T09:00:00.000Z",
        end: "2026-11-02T10:00:00.000Z",
      });
      // The RECURRENCE-ID occurrence keeps its slot as identity but moves its times and fields.
      expect(weekly[1]).toMatchObject({
        summary: "Weekly sync (moved)",
        location: "Room B",
        start: "2026-11-09T10:30:00.000Z",
        end: "2026-11-09T11:30:00.000Z",
      });
      expect(weekly[2]).toMatchObject({
        summary: "Weekly sync",
        location: "Room A",
        start: "2026-11-23T09:00:00.000Z",
        end: "2026-11-23T10:00:00.000Z",
      });

      const { events: teamEvents } = await connector.fetchEvents(
        `${server.url}calendars/AB12345/team/`,
        { start: queryStart, end: queryEnd },
      );
      const standup = teamEvents.find((event) => event.uid === "team-standup@example.ch")!;
      expect(standup.transparent).toBe(true);

      const offsite = events.find((event) => event.uid === "offsite@example.ch")!;
      expect(offsite).toMatchObject({
        start: "2026-11-11T00:00:00.000Z",
        end: "2026-11-13T00:00:00.000Z",
        allDay: true,
        recurring: false,
        summary: "Offsite équipe",
        attendees: [],
      });

      const report = server.requests.find((request) => request.method === "REPORT")!;
      expect(report.body).toContain("calendar-query");
      expect(report.body).toContain('start="20261101T000000Z"');
      expect(report.body).toContain('end="20261201T000000Z"');
    } finally {
      await connector.close();
    }
  });

  test("honours EXDATE and range boundaries", async () => {
    const { config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const { events: cancelled } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-16T00:00:00Z"), end: new Date("2026-11-17T00:00:00Z") },
      );
      expect(cancelled).toEqual([]);
      const { events: later } = await connector.fetchEvents(`${config.serverUrl}calendars/AB12345/primary/`, {
        start: new Date("2026-12-01T00:00:00Z"),
        end: new Date("2026-12-15T00:00:00Z"),
      });
      expect(later).toEqual([]);
    } finally {
      await connector.close();
    }
  });

  test("creates an event with PUT and returns the mirrored occurrence", async () => {
    const { server, config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const created = await connector.createEvent(`${server.url}calendars/AB12345/primary/`, {
        uid: "nouvel-evenement@example.ch",
        summary: "Nouvelle réunion",
        description: "Préparer le lancement",
        location: "Salle 2",
        start: "2026-11-20T09:00:00Z",
        end: "2026-11-20T10:00:00Z",
        attendees: [{ email: "marie@example.ch", name: "Marie" }],
      });
      expect(created.uid).toBe("nouvel-evenement@example.ch");
      expect(created.etag).toMatch(/^"etag-created-/);
      expect(pathOf(created.resourceHref)).toContain("nouvel-evenement");
      expect(created.event).toMatchObject({
        uid: "nouvel-evenement@example.ch",
        summary: "Nouvelle réunion",
        description: "Préparer le lancement",
        location: "Salle 2",
        start: "2026-11-20T09:00:00.000Z",
        end: "2026-11-20T10:00:00.000Z",
        allDay: false,
        recurring: false,
        attendees: [
          {
            email: "marie@example.ch",
            name: "Marie",
            role: "REQ-PARTICIPANT",
            status: "NEEDS-ACTION",
          },
        ],
      });
      expect(server.created).toHaveLength(1);
      expect(server.created[0]!.ics).toContain("UID:nouvel-evenement@example.ch");
      expect(server.created[0]!.ics).toContain("SUMMARY:Nouvelle réunion");
      expect(server.created[0]!.ics).toContain("DTSTART:20261120T090000Z");
      const unfolded = server.created[0]!.ics.replace(/\r\n /g, "");
      expect(unfolded).toContain(
        "ATTENDEE;CN=Marie;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT:mailto:marie@example.ch",
      );

      const { events } = await connector.fetchEvents(`${server.url}calendars/AB12345/primary/`, {
        start: new Date("2026-11-19T00:00:00Z"),
        end: new Date("2026-11-21T00:00:00Z"),
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        uid: "nouvel-evenement@example.ch",
        summary: "Nouvelle réunion",
        start: "2026-11-20T09:00:00.000Z",
      });

      const allDay = await connector.createEvent(`${server.url}calendars/AB12345/primary/`, {
        uid: "journee@example.ch",
        summary: "Journée libre",
        start: "2026-11-25",
        end: "2026-11-26",
        allDay: true,
      });
      expect(allDay.event).toMatchObject({
        start: "2026-11-25T00:00:00.000Z",
        end: "2026-11-26T00:00:00.000Z",
        allDay: true,
      });
      expect(server.created[1]!.ics).toContain("DTSTART;VALUE=DATE:20261125");
      expect(server.created[1]!.ics).toContain("DTEND;VALUE=DATE:20261126");
    } finally {
      await connector.close();
    }
  });

  test("a wrong app password fails as an auth error", async () => {
    const { config, server } = setup("wrong-password");
    const error = await openCalDavConnector(config).catch((caught: unknown) => caught);
    expect(isCalDavAuthError(error)).toBe(true);
    expect(calendarErrorMessage(error)).toContain("401");
    expect(calendarErrorMessage(error)).toContain("Invalid credentials");
    expect(server.requests).toHaveLength(1);
  });

  test("rejects an existing resource instead of overwriting it", async () => {
    const { server, config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const event = {
        uid: "unique-event@example.ch",
        summary: "Première version",
        start: "2026-11-20T09:00:00Z",
        end: "2026-11-20T10:00:00Z",
      };
      await connector.createEvent(`${server.url}calendars/AB12345/primary/`, event);
      const error = await connector
        .createEvent(`${server.url}calendars/AB12345/primary/`, event)
        .catch((caught: unknown) => caught);
      expect(isCalDavAuthError(error)).toBe(false);
      expect(calendarErrorMessage(error)).toContain("412");
    } finally {
      await connector.close();
    }
  });
});

test("a failed query reports the Postgres reason, not the SQL", () => {
  const error = new Error('Failed query: select "id" from "cal_events"', {
    cause: new Error('relation "cal_events" does not exist'),
  });
  expect(calendarErrorMessage(error)).toBe('relation "cal_events" does not exist');
});


describe("CalDAV connector guards and recurrence edge cases", () => {
  test("rejects cross-origin discovery and calendar hrefs", async () => {
    const fixture = cloneCalDavFixture("infomaniak");
    fixture.principalPath = "https://attacker.example/collect/";
    const server = startFakeCalDav(fixture, caldavCredentials);
    servers.push(server);
    await expect(openCalDavConnector(withAuth(server.url))).rejects.toThrow(/server origin/);

    const fixture2 = cloneCalDavFixture("infomaniak");
    primaryCalendar(fixture2).href = "https://attacker.example/calendar/";
    const server2 = startFakeCalDav(fixture2, caldavCredentials);
    servers.push(server2);
    const connector = await openCalDavConnector(withAuth(server2.url));
    try {
      await expect(connector.listCalendars()).rejects.toThrow(/server origin/);
      await expect(
        connector.fetchEvents("https://attacker.example/calendar/", {
          start: new Date("2026-11-01T00:00:00Z"),
          end: new Date("2026-12-01T00:00:00Z"),
        }),
      ).rejects.toThrow(/server origin/);
    } finally {
      await connector.close();
    }
  });

  test("discovers the principal with Depth: 0", async () => {
    const principalDepths: (string | null)[] = [];
    const url = startRawServer((request, requestUrl) => {
      const body = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${requestUrl.pathname}</d:href><d:propstat><d:prop>${requestUrl.pathname === "/" ? "<d:current-user-principal><d:href>/p/</d:href></d:current-user-principal>" : "<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>"}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      if (request.method === "PROPFIND" && requestUrl.pathname === "/") {
        principalDepths.push(request.headers.get("depth"));
      }
      return new Response(body, { status: 207, headers: { "Content-Type": "text/xml" } });
    });
    const connector = await openCalDavConnector(withAuth(url));
    await connector.close();
    expect(principalDepths).toEqual(["0"]);
  });

  test("rejects a cross-origin Location header on create", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).putLocation = "https://attacker.example/collected.ics";
    const connector = await openCalDavConnector(config);
    try {
      await expect(
        connector.createEvent(`${config.serverUrl}calendars/AB12345/primary/`, {
          summary: "Probe",
          start: "2026-11-20T09:00:00Z",
          end: "2026-11-20T10:00:00Z",
        }),
      ).rejects.toThrow(/server origin/);
    } finally {
      await connector.close();
    }
  });

  test("rejects redirects instead of forwarding credentials", async () => {
    const url = startRawServer(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data/" },
        }),
    );
    const error = await openCalDavConnector(withAuth(url)).catch((caught: unknown) => caught);
    expect(calendarErrorMessage(error)).toContain("Redirects are not allowed");
  });

  test("rejects XML with DOCTYPE or ENTITY declarations", async () => {
    const url = startRawServer(() =>
      new Response(
        `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "bar">]><d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/p/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
        { status: 207, headers: { "Content-Type": "text/xml" } },
      ),
    );
    const error = await openCalDavConnector(withAuth(url)).catch((caught: unknown) => caught);
    expect(calendarErrorMessage(error)).toContain("disallowed declaration");
  });

  test("skips propstat entries without a 2xx status", async () => {
    const url = startRawServer(() =>
      new Response(
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/p/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>`,
        { status: 207, headers: { "Content-Type": "text/xml" } },
      ),
    );
    const error = await openCalDavConnector(withAuth(url)).catch((caught: unknown) => caught);
    expect(calendarErrorMessage(error)).toContain("no current-user-principal");
  });

  test("strips tags from an HTTP error body before exposing it", async () => {
    const url = startRawServer(
      () =>
        new Response("<html><body>Invalid <b>credentials</b></body></html>", {
          status: 401,
          headers: { "Content-Type": "text/html" },
        }),
    );
    const error = await openCalDavConnector(withAuth(url)).catch((caught: unknown) => caught);
    expect(isCalDavAuthError(error)).toBe(true);
    expect(calendarErrorMessage(error)).toContain("Invalid credentials");
    expect(calendarErrorMessage(error)).not.toContain("<");
  });

  test("keeps an override moved into the window from after range.end", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).events = [
      {
        path: "moved-earlier.ics",
        etag: "e1",
        ics: icsText(
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Test//EN",
          "BEGIN:VEVENT",
          "UID:moved-earlier@example.ch",
          "DTSTAMP:20261101T080000Z",
          "DTSTART:20261102T090000Z",
          "DTEND:20261102T100000Z",
          "RRULE:FREQ=WEEKLY;COUNT=6",
          "SUMMARY:Weekly",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:moved-earlier@example.ch",
          "DTSTAMP:20261101T080000Z",
          "RECURRENCE-ID:20261207T090000Z",
          "DTSTART:20261130T090000Z",
          "DTEND:20261130T100000Z",
          "SUMMARY:Moved earlier",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      },
    ];
    const connector = await openCalDavConnector(config);
    try {
      const { events, failedResources } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") },
      );
      expect(failedResources).toBe(0);
      const moved = events.find((event) => event.recurrenceId === "2026-12-07T09:00:00.000Z");
      expect(moved).toMatchObject({
        summary: "Moved earlier",
        start: "2026-11-30T09:00:00.000Z",
        end: "2026-11-30T10:00:00.000Z",
        recurring: true,
      });
      expect(events.map((event) => event.recurrenceId).sort()).toEqual(
        [
          "2026-11-02T09:00:00.000Z",
          "2026-11-09T09:00:00.000Z",
          "2026-11-16T09:00:00.000Z",
          "2026-11-23T09:00:00.000Z",
          "2026-11-30T09:00:00.000Z",
          "2026-12-07T09:00:00.000Z",
        ].sort(),
      );
    } finally {
      await connector.close();
    }
  });

  test("keeps mismatched and orphaned exceptions and cancelled overrides", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).events = [
      {
        path: "exceptions.ics",
        etag: "e1",
        ics: icsText(
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Test//EN",
          "BEGIN:VEVENT",
          "UID:exceptions@example.ch",
          "DTSTAMP:20261101T080000Z",
          "DTSTART:20261102T090000Z",
          "DTEND:20261102T100000Z",
          "RRULE:FREQ=WEEKLY;COUNT=3",
          "SUMMARY:Master",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:exceptions@example.ch",
          "DTSTAMP:20261101T080000Z",
          "RECURRENCE-ID;VALUE=DATE:20261109",
          "DTSTART:20261109T120000Z",
          "DTEND:20261109T130000Z",
          "SUMMARY:Date mismatch",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:exceptions@example.ch",
          "DTSTAMP:20261101T080000Z",
          "RECURRENCE-ID:20261110T090000Z",
          "DTSTART:20261111T120000Z",
          "DTEND:20261111T130000Z",
          "SUMMARY:Orphan",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:exceptions@example.ch",
          "DTSTAMP:20261101T080000Z",
          "RECURRENCE-ID:20261116T090000Z",
          "DTSTART:20261116T090000Z",
          "DTEND:20261116T100000Z",
          "STATUS:CANCELLED",
          "SUMMARY:Cancelled",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      },
    ];
    const connector = await openCalDavConnector(config);
    try {
      const { events, failedResources } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-11-20T00:00:00Z") },
      );
      expect(failedResources).toBe(0);
      expect(events.filter((event) => event.summary === "Master")).toHaveLength(2);
      expect(events.find((event) => event.summary === "Date mismatch")).toMatchObject({
        recurrenceId: "2026-11-09T00:00:00.000Z",
        start: "2026-11-09T12:00:00.000Z",
        recurring: true,
      });
      expect(events.find((event) => event.summary === "Orphan")).toMatchObject({
        recurrenceId: "2026-11-10T09:00:00.000Z",
        start: "2026-11-11T12:00:00.000Z",
        recurring: true,
      });
      const cancelled = events.filter((event) => event.recurrenceId === "2026-11-16T09:00:00.000Z");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ summary: "Cancelled", status: "CANCELLED" });
    } finally {
      await connector.close();
    }
  });

  test("resolves a missing VTIMEZONE through Intl across a DST change", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).events = [
      {
        path: "dst.ics",
        etag: "e1",
        ics: icsText(
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Test//EN",
          "BEGIN:VEVENT",
          "UID:dst@example.ch",
          "DTSTAMP:20261101T080000Z",
          "DTSTART;TZID=Europe/Zurich:20261020T150000",
          "DTEND;TZID=Europe/Zurich:20261020T160000",
          "RRULE:FREQ=WEEKLY;COUNT=3",
          "SUMMARY:DST",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:dst@example.ch",
          "DTSTAMP:20261101T080000Z",
          "RECURRENCE-ID;TZID=Europe/Zurich:20261103T150000",
          "DTSTART;TZID=Europe/Zurich:20261103T160000",
          "DTEND;TZID=Europe/Zurich:20261103T170000",
          "SUMMARY:Moved DST",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      },
    ];
    const connector = await openCalDavConnector(config);
    try {
      const { events } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-10-19T00:00:00Z"), end: new Date("2026-11-05T00:00:00Z") },
      );
      expect(events.map((event) => ({ id: event.recurrenceId, start: event.start }))).toEqual([
        { id: "2026-10-20T13:00:00.000Z", start: "2026-10-20T13:00:00.000Z" },
        { id: "2026-10-27T14:00:00.000Z", start: "2026-10-27T14:00:00.000Z" },
        { id: "2026-11-03T14:00:00.000Z", start: "2026-11-03T15:00:00.000Z" },
      ]);
    } finally {
      await connector.close();
    }
  });

  test("expands a long-running hourly rule past the old cap", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).events = [
      {
        path: "hourly.ics",
        etag: "e1",
        ics: icsText(
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Test//EN",
          "BEGIN:VEVENT",
          "UID:hourly@example.ch",
          "DTSTAMP:20200101T000000Z",
          "DTSTART:20200101T000000Z",
          "DTEND:20200101T010000Z",
          "RRULE:FREQ=HOURLY",
          "SUMMARY:Hourly",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      },
    ];
    const connector = await openCalDavConnector(config);
    try {
      const { events, failedResources } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-10T00:00:00Z"), end: new Date("2026-11-10T03:00:00Z") },
      );
      expect(failedResources).toBe(0);
      expect(events.map((event) => event.start)).toEqual([
        "2026-11-10T00:00:00.000Z",
        "2026-11-10T01:00:00.000Z",
        "2026-11-10T02:00:00.000Z",
      ]);
    } finally {
      await connector.close();
    }
  });

  test("reports a resource that exceeds the expansion cap instead of dropping it silently", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fixture, config } = setup();
      primaryCalendar(fixture).events = [
        {
          path: "runaway.ics",
          etag: "e1",
          ics: icsText(
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Test//EN",
            "BEGIN:VEVENT",
            "UID:runaway@example.ch",
            "DTSTAMP:20261101T000000Z",
            "DTSTART:20261101T000000Z",
            "DTEND:20261101T000100Z",
            "RRULE:FREQ=SECONDLY",
            "SUMMARY:Runaway",
            "END:VEVENT",
            "END:VCALENDAR",
          ),
        },
      ];
      const connector = await openCalDavConnector(config);
      try {
        const result = await connector.fetchEvents(
          `${config.serverUrl}calendars/AB12345/primary/`,
          { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-11-03T00:00:00Z") },
        );
        expect(result.events).toEqual([]);
        expect(result.failedResources).toBe(1);
        expect(warn).toHaveBeenCalled();
      } finally {
        await connector.close();
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("keeps valid events when one resource is invalid iCalendar", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fixture, config } = setup();
      const primary = primaryCalendar(fixture);
      primary.events = [
        {
          path: "good.ics",
          etag: "e1",
          ics: icsText(
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Test//EN",
            "BEGIN:VEVENT",
            "UID:good@example.ch",
            "DTSTAMP:20261101T000000Z",
            "DTSTART:20261110T090000Z",
            "DTEND:20261110T100000Z",
            "SUMMARY:Good",
            "END:VEVENT",
            "END:VCALENDAR",
          ),
        },
        { path: "broken.ics", etag: "e2", ics: "not a calendar\r\n" },
      ];
      const connector = await openCalDavConnector(config);
      try {
        const result = await connector.fetchEvents(
          `${config.serverUrl}calendars/AB12345/primary/`,
          { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") },
        );
        expect(result.failedResources).toBe(1);
        expect(result.events.map((event) => event.uid)).toEqual(["good@example.ch"]);
      } finally {
        await connector.close();
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("does not let VEVENTs without UID collide and drop each other", async () => {
    const { fixture, config } = setup();
    primaryCalendar(fixture).events = [
      {
        path: "no-uid.ics",
        etag: "e1",
        ics: icsText(
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Test//EN",
          "BEGIN:VEVENT",
          "DTSTAMP:20261101T000000Z",
          "DTSTART:20261110T090000Z",
          "DTEND:20261110T100000Z",
          "SUMMARY:First",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "DTSTAMP:20261101T000000Z",
          "DTSTART:20261111T090000Z",
          "DTEND:20261111T100000Z",
          "SUMMARY:Second",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      },
    ];
    const connector = await openCalDavConnector(config);
    try {
      const { events } = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-09T00:00:00Z"), end: new Date("2026-11-12T00:00:00Z") },
      );
      expect(events.map((event) => event.summary).sort()).toEqual(["First", "Second"]);
      expect(new Set(events.map((event) => event.uid)).size).toBe(2);
    } finally {
      await connector.close();
    }
  });

  test("trims fields and normalizes all-day dates on created events", async () => {
    const { config } = setup();
    const connector = await openCalDavConnector(config);
    try {
      const created = await connector.createEvent(
        `${config.serverUrl}calendars/AB12345/primary/`,
        {
          summary: "  Trimmed  ",
          description: "  Notes  ",
          location: "  Room  ",
          start: "2026-11-25T13:45:00Z",
          end: "2026-11-26T08:15:00Z",
          allDay: true,
        },
      );
      expect(created.event).toMatchObject({
        summary: "Trimmed",
        description: "Notes",
        location: "Room",
        start: "2026-11-25T00:00:00.000Z",
        end: "2026-11-26T00:00:00.000Z",
        allDay: true,
      });
    } finally {
      await connector.close();
    }
  });
});
