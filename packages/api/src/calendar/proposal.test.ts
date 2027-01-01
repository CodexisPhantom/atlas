import type { Database } from "@atlas/db";
import { calEvents } from "@atlas/db/schema/calendar";
import { contacts } from "@atlas/db/schema/contacts";
import { afterEach, describe, expect, test } from "bun:test";
import { mockAudit } from "evlog";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";

import { decide, executeProposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { createCardAccount } from "../contacts/accounts";
import { createTestDb } from "../test-db";
import { createCalendarAccount } from "./accounts";
import { openCalDavConnector, type CalDavConnectionConfig } from "./connector";
import {
  caldavCredentials,
  cloneCalDavFixture,
  startFakeCalDav,
  type FakeServer,
} from "./fixtures";
import { syncCalendarAccount } from "./sync";

const key = new Uint8Array(randomBytes(32));
const userId = "u1";

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

let calls = 0;
function toolMap(db: Database, registry: CapabilityRegistry) {
  const tools = createChatTools({ db, userId, sessionId: "s1", registry });
  return Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]));
}

function run(tools: Record<string, Tool>, name: string, args: Record<string, unknown>) {
  return tools[name]!.run(args, { id: `call-${++calls}`, name, arguments: args }) as Promise<any>;
}

async function approveAndExecute(db: Database, registry: CapabilityRegistry, id: string) {
  await decide(db, id, userId, { event: "approve" });
  return executeProposal(db, id, registry.executors());
}

async function setup() {
  const db = await createTestDb(userId);
  const fixture = cloneCalDavFixture("infomaniak");
  const server = startFakeCalDav(fixture, caldavCredentials);
  servers.push(server);
  const account = await createCalendarAccount(db, key, {
    userId,
    provider: "infomaniak",
    email: "ada@ik.me",
    username: caldavCredentials.username,
    password: caldavCredentials.password,
  });
  const open = (config: CalDavConnectionConfig) =>
    openCalDavConnector({ ...config, serverUrl: server.url, allowInsecureHttp: true });
  await syncCalendarAccount(db, key, account.id, userId, open, {
    now: new Date("2026-11-10T12:00:00Z"),
  });
  const registry = createCapabilityRegistry({ db, encryptionKey: key, calOpen: open });
  const card = await createCardAccount(db, key, {
    userId,
    provider: "infomaniak",
    username: "AB12345",
    password: "app-password-1234",
  });
  await db.insert(contacts).values({
    provider: "infomaniak",
    accountId: card.id,
    addressBook: "https://sync.infomaniak.com/addressbooks/AB12345/contacts/",
    externalId: "marie.vcf",
    displayName: "Marie Dupont",
    emails: [{ value: "marie@example.ch" }],
    phones: [],
    vcard: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Marie Dupont\r\nEND:VCARD\r\n",
  });
  const tools = toolMap(db, registry);
  return { db, server, account, registry, tools };
}

describe("create_event proposal from chat", () => {
  test("proposes once, creates one CalDAV event on approval, retries once and audits the result", async () => {
    const { db, server, account, registry, tools } = await setup();
    const proposal = await run(tools, "propose_create_event", {
      summary: "Point projet",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
      attendees: ["Marie"],
      location: "Salle 2",
      description: "Préparer le lancement",
    });
    expect(proposal).toMatchObject({
      actionType: "create_event",
      summary: 'Create event "Point projet"',
      status: "pending",
      actor: "chat",
      payload: {
        accountId: account.id,
        summary: "Point projet",
        start: "2026-11-19T09:00:00.000Z",
        end: "2026-11-19T09:45:00.000Z",
        allDay: false,
        location: "Salle 2",
        description: "Préparer le lancement",
      },
    });
    expect(proposal.payload.attendees).toHaveLength(1);
    expect(server.requests.some((request) => request.method === "PUT")).toBe(false);

    const captured = mockAudit();
    let done;
    try {
      done = await approveAndExecute(db, registry, proposal.id);
    } finally {
      captured.restore();
    }
    expect(done).toMatchObject({
      status: "executed",
      result: {
        uid: `${proposal.id}@atlas`,
        calendarId: proposal.payload.calendarId,
        summary: "Point projet",
        start: "2026-11-19T09:00:00.000Z",
        end: "2026-11-19T09:45:00.000Z",
        allDay: false,
      },
    });
    const executed = captured.assertAudit({
      action: "atlas.PROPOSAL_EXECUTED",
      outcome: "success",
      target: { type: "proposal", id: proposal.id },
    });
    expect(executed.changes?.after).toMatchObject({
      result: {
        id: `${proposal.id}@atlas`,
        uid: `${proposal.id}@atlas`,
        calendarId: proposal.payload.calendarId,
        start: "2026-11-19T09:00:00.000Z",
        end: "2026-11-19T09:45:00.000Z",
        allDay: false,
      },
    });
    expect(JSON.stringify(executed)).not.toContain("Point projet");
    expect(JSON.stringify(executed)).not.toContain("marie@example.ch");

    expect(server.created).toHaveLength(1);
    const ics = server.created[0]!.ics.replace(/\r\n /g, "");
    expect(ics).toContain(`UID:${proposal.id}@atlas`);
    expect(ics).toContain("SUMMARY:Point projet");
    expect(ics).toContain("DTSTART:20261119T090000Z");
    expect(ics).toContain("DTEND:20261119T094500Z");
    expect(ics).toContain("mailto:marie@example.ch");
    expect(ics).toContain("LOCATION:Salle 2");

    const mirrored = await db
      .select()
      .from(calEvents)
      .where(eq(calEvents.uid, `${proposal.id}@atlas`));
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({
      summary: "Point projet",
      location: "Salle 2",
      start: new Date("2026-11-19T09:00:00Z"),
      end: new Date("2026-11-19T09:45:00Z"),
    });

    const beforeRetry = await db
      .select()
      .from(calEvents)
      .where(eq(calEvents.calendarId, proposal.payload.calendarId));
    const retry = await executeProposal(db, proposal.id, registry.executors());
    expect(retry).toMatchObject({ status: "executed", result: done.result });
    expect(server.created).toHaveLength(1);
    expect(
      await db
        .select()
        .from(calEvents)
        .where(eq(calEvents.uid, `${proposal.id}@atlas`)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(calEvents)
        .where(eq(calEvents.calendarId, proposal.payload.calendarId)),
    ).toHaveLength(beforeRetry.length);
  });

  test("a replayed chat tool call maps to the same proposal", async () => {
    const { tools } = await setup();
    const call = { id: "same-event-call", name: "propose_create_event", arguments: {} };
    const args = {
      summary: "Point projet",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
    };
    const first = (await tools.propose_create_event!.run(args, call)) as { id: string };
    const second = (await tools.propose_create_event!.run(args, call)) as { id: string };
    expect(second.id).toBe(first.id);
  });

  test("creates an all-day event from date-only bounds", async () => {
    const { db, server, registry, tools } = await setup();
    const proposal = await run(tools, "propose_create_event", {
      title: "Offsite",
      start: "2026-11-25",
      end: "2026-11-27",
    });
    expect(proposal).toMatchObject({
      status: "pending",
      payload: { summary: "Offsite", start: "2026-11-25", end: "2026-11-27", allDay: true },
    });
    const done = await approveAndExecute(db, registry, proposal.id);
    expect(done).toMatchObject({
      status: "executed",
      result: { allDay: true, start: "2026-11-25T00:00:00.000Z", end: "2026-11-27T00:00:00.000Z" },
    });
    expect(server.created[0]!.ics).toContain("DTSTART;VALUE=DATE:20261125");
    expect(server.created[0]!.ics).toContain("DTEND;VALUE=DATE:20261127");
  });

  test("asks for a connected calendar account, a valid range and a known attendee", async () => {
    const db = await createTestDb(userId);
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    const tools = toolMap(db, registry);
    expect(
      await run(tools, "propose_create_event", {
        summary: "Point",
        start: "2026-11-19T09:00:00Z",
        end: "2026-11-19T09:45:00Z",
      }),
    ).toEqual({ error: expect.stringContaining("No calendar account") });

    const setupResult = await setup();
    const noSummary = await run(setupResult.tools, "propose_create_event", {
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
    });
    expect(noSummary).toEqual({ error: expect.stringContaining("summary is required") });
    const badRange = await run(setupResult.tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-19T10:00:00Z",
      end: "2026-11-19T09:00:00Z",
    });
    expect(badRange).toEqual({ error: expect.stringContaining("end must be after start") });
    const unknownAttendee = await run(setupResult.tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
      attendees: ["Unknown Person"],
    });
    expect(unknownAttendee).toEqual({ error: expect.stringContaining("No contact matches") });
  });

  test("masks attendee and event text in the proposal view for the model", async () => {
    const { tools } = await setup();
    const proposal = await run(tools, "propose_create_event", {
      summary: "Call +41 79 123 45 67",
      start: "2026-11-19T09:00:00Z",
      end: "2026-11-19T09:45:00Z",
      attendees: ["Marie Dupont"],
    });
    expect(proposal.payload.summary).toContain("<PHONE_");
    expect(JSON.stringify(proposal)).not.toContain("+41 79 123 45 67");
    const restored = tools.propose_create_event!.restoreText!(JSON.stringify(proposal));
    expect(restored).toContain("+41 79 123 45 67");
  });
});
