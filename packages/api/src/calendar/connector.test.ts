import { afterEach, describe, expect, test } from "bun:test";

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
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

function setup(password = caldavCredentials.password) {
  const fixture = cloneCalDavFixture("infomaniak");
  const server = startFakeCalDav(fixture, caldavCredentials);
  servers.push(server);
  const config = {
    serverUrl: server.url,
    auth: { username: caldavCredentials.username, password },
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
      const events = await connector.fetchEvents(`${server.url}calendars/AB12345/primary/`, {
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
      const cancelled = await connector.fetchEvents(
        `${config.serverUrl}calendars/AB12345/primary/`,
        { start: new Date("2026-11-16T00:00:00Z"), end: new Date("2026-11-17T00:00:00Z") },
      );
      expect(cancelled).toEqual([]);
      const later = await connector.fetchEvents(`${config.serverUrl}calendars/AB12345/primary/`, {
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

      const events = await connector.fetchEvents(`${server.url}calendars/AB12345/primary/`, {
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
