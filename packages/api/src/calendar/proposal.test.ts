import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { contacts } from "@atlas/db/schema/contacts";
import { afterEach, describe, expect, test } from "bun:test";
import { mockAudit } from "evlog";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";

import { decide, executeProposal, getProposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { createCardAccount } from "../contacts/accounts";
import { createTestDb } from "../test-db";
import { createCalendarAccount, setCalendarEnabled } from "./accounts";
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
  const registry = createCapabilityRegistry({
    db,
    encryptionKey: key,
    calOpen: open,
    now: () => new Date("2026-11-10T12:00:00Z"),
  });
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
  return { db, server, account, registry, tools, card };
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

  test("plans a meeting from chat: find a slot, propose, approve, then see it as a conflict", async () => {
    const { db, server, registry, tools } = await setup();
    const day = { start: "2026-11-19", end: "2026-11-20" };
    const search = { ...day, durationMinutes: 45 };
    const slot = (await run(tools, "find_free_slots", search)).slots[0];

    const proposal = await run(tools, "propose_create_event", {
      summary: "Point projet",
      ...slot,
      attendees: ["Marie"],
    });
    expect(proposal).toMatchObject({ status: "pending", conflicts: [] });
    await approveAndExecute(db, registry, proposal.id);
    expect(server.created).toHaveLength(1);

    const listed = await run(tools, "list_events", day);
    expect(listed.events).toContainEqual(
      expect.objectContaining({ summary: "Point projet", ...slot }),
    );
    const next = (await run(tools, "find_free_slots", search)).slots[0];
    expect(next.start >= slot.end).toBe(true);

    const clash = await run(tools, "propose_create_event", { summary: "Appel client", ...slot });
    expect(clash.status).toBe("pending");
    expect(clash.conflicts).toEqual([
      expect.objectContaining({ summary: "Point projet", ...slot }),
    ]);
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

  test("masks emails, names, event fields, results and errors in the model view", async () => {
    const { db, registry, tools, card } = await setup();
    await db.insert(contacts).values({
      provider: "infomaniak",
      accountId: card.id,
      addressBook: "https://sync.infomaniak.com/addressbooks/AB12345/contacts/",
      externalId: "marco.vcf",
      displayName: "Marco Rossi",
      emails: [{ value: "marco@example.ch" }],
      phones: [],
      vcard: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Marco Rossi\r\nEND:VCARD\r\n",
    });
    const proposal = await run(tools, "propose_create_event", {
      summary: "Revue Marie Dupont <marie@example.ch>",
      description: "Appeler +41 79 555 01 01",
      location: "Chez Marie Dupont",
      attendees: [{ email: "marie@example.ch", name: "Marie Dupont" }],
      start: "2026-11-20T09:00:00Z",
      end: "2026-11-20T09:45:00Z",
    });
    const serialized = JSON.stringify(proposal);
    for (const secret of ["Marie Dupont", "marie@example.ch", "+41 79 555 01 01"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(proposal.payload.summary).toContain("<PERSON_");
    expect(proposal.payload.summary).toContain("<EMAIL_");
    expect(proposal.payload.description).toContain("<PHONE_");
    expect(proposal.payload.location).toContain("<PERSON_");
    expect(proposal.payload.attendees[0].name).toContain("<PERSON_");
    expect(proposal.payload.attendees[0].email).toContain("<EMAIL_");
    expect(proposal.summary).not.toContain("Marie");
    expect(tools.propose_create_event!.restoreText!(serialized)).toContain("marie@example.ch");

    const done = await approveAndExecute(db, registry, proposal.id);
    expect(done.status).toBe("executed");
    const viewed = (await tools.get_proposal!.run(
      { id: proposal.id },
      { id: "call-view-masked", name: "get_proposal", arguments: {} },
    )) as { result: { summary: string; resourceHref?: string } | null; error: string | null };
    expect(viewed.result?.summary).toContain("<PERSON_");
    expect(JSON.stringify(viewed)).not.toContain("Marie Dupont");
    expect(viewed.result?.resourceHref).toBeUndefined();

    const unknown = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-20T09:00:00Z",
      end: "2026-11-20T09:45:00Z",
      attendees: ["Mystery Person"],
    });
    expect(unknown.error).toContain("<PERSON_");
    expect(JSON.stringify(unknown)).not.toContain("Mystery Person");

    const ambiguous = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-20T09:00:00Z",
      end: "2026-11-20T09:45:00Z",
      attendees: ["Mar"],
    });
    expect(ambiguous.error).toContain("Several contacts match");
    for (const secret of ["Marie Dupont", "Marco Rossi", "marie@example.ch", "marco@example.ch"]) {
      expect(JSON.stringify(ambiguous)).not.toContain(secret);
    }
  });

  test("edit_proposal re-resolves placeholders from the masked model view", async () => {
    const { db, tools } = await setup();
    const proposal = await run(tools, "propose_create_event", {
      summary: "Point +41 79 123 45 67",
      attendees: [{ email: "marie@example.ch", name: "Marie Dupont" }],
      start: "2026-11-21T09:00:00Z",
      end: "2026-11-21T09:45:00Z",
    });
    const edited = await run(tools, "edit_proposal", {
      id: proposal.id,
      payload: { ...proposal.payload, location: "Salle 3" },
    });
    expect(edited).toMatchObject({ status: "edited", payload: { location: "Salle 3" } });
    expect(edited.payload.attendees[0].email).toContain("<EMAIL_");
    const row = await getProposal(db, proposal.id, userId);
    const stored = row.payload as {
      summary: string;
      attendees: { email: string; name?: string }[];
    };
    expect(stored.summary).toContain("+41 79 123 45 67");
    expect(stored.attendees[0]!.email).toBe("marie@example.ch");
    expect(stored.attendees[0]!.name).toBe("Marie Dupont");
  });

  test("uses an explicit calendarId and refuses VTODO-only calendars on prepare and execute", async () => {
    const { db, server, registry, tools, account } = await setup();
    const calendars = await db
      .select()
      .from(calCalendars)
      .where(eq(calCalendars.accountId, account.id));
    const team = calendars.find((calendar) => calendar.href.endsWith("/team/"))!;
    const proposal = await run(tools, "propose_create_event", {
      summary: "Team sync",
      start: "2026-11-22T09:00:00Z",
      end: "2026-11-22T09:30:00Z",
      calendarId: team.id,
    });
    expect(proposal.payload.calendarId).toBe(team.id);
    const done = await approveAndExecute(db, registry, proposal.id);
    expect(done.status).toBe("executed");
    expect(server.created[0]!.href).toContain("/team/");

    const [vtodo] = await db
      .insert(calCalendars)
      .values({
        accountId: account.id,
        href: "https://sync.infomaniak.com/calendars/AB12345/tasks/",
        name: "Tâches",
        supportedComponents: ["VTODO"],
      })
      .returning();
    const refused = await run(tools, "propose_create_event", {
      summary: "Task",
      start: "2026-11-22T10:00:00Z",
      end: "2026-11-22T10:30:00Z",
      calendarId: vtodo!.id,
    });
    expect(refused).toEqual({ error: expect.stringContaining("does not support events") });

    const good = await run(tools, "propose_create_event", {
      summary: "Edited",
      start: "2026-11-22T11:00:00Z",
      end: "2026-11-22T11:30:00Z",
    });
    await decide(db, good.id, userId, {
      event: "edit",
      payload: { ...good.payload, calendarId: vtodo!.id },
    });
    await decide(db, good.id, userId, { event: "approve" });
    const failed = await executeProposal(db, good.id, registry.executors());
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("does not support events");
    expect(server.created).toHaveLength(1);
  });

  test("handles multiple and disabled accounts without exposing usernames", async () => {
    const { db, tools, account } = await setup();
    const second = await createCalendarAccount(db, key, {
      userId,
      provider: "infomaniak",
      email: "other@ik.me",
      username: "ZZ99999",
      password: "password",
    });
    const multiple = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
    });
    expect(multiple).toEqual({
      error: expect.stringContaining("Several calendar accounts are connected"),
    });
    expect(multiple.error).not.toContain("AB12345");
    expect(multiple.error).not.toContain("ZZ99999");
    expect(multiple.error).toContain(account.id);
    expect(multiple.error).toContain(second.id);

    const noCalendars = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
      accountId: second.id,
    });
    expect(noCalendars).toEqual({
      error: expect.stringContaining("No calendar on this account supports events"),
    });

    const chosen = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
      accountId: account.id,
    });
    expect(chosen.payload.accountId).toBe(account.id);

    const calendarId = chosen.payload.calendarId as string;
    await setCalendarEnabled(db, account.id, userId, false);
    const disabledCalendar = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
      calendarId,
    });
    expect(disabledCalendar).toEqual({
      error: expect.stringContaining("Calendar account is disabled"),
    });
    const disabledAccount = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
      accountId: account.id,
    });
    expect(disabledAccount).toEqual({
      error: expect.stringContaining("Calendar account is disabled"),
    });

    await setCalendarEnabled(db, second.id, userId, false);
    const noEnabled = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-23T09:00:00Z",
      end: "2026-11-23T09:30:00Z",
    });
    expect(noEnabled).toEqual({
      error: expect.stringContaining("No calendar account is connected"),
    });
  });

  test("validates attendees and bounds", async () => {
    const { tools } = await setup();
    const base = {
      summary: "Point",
      start: "2026-11-24T09:00:00Z",
      end: "2026-11-24T09:30:00Z",
    };
    const duplicate = await run(tools, "propose_create_event", {
      ...base,
      attendees: ["marie@example.ch", { email: "MARIE@example.ch", name: "Marie Dupont" }],
    });
    expect(duplicate.payload.attendees).toHaveLength(1);

    for (const attendees of [[null], [123], [{}], [""], [["x"]], 42]) {
      const result = await run(tools, "propose_create_event", { ...base, attendees });
      expect(result).toEqual({ error: expect.any(String) });
    }
    const invalidEmail = await run(tools, "propose_create_event", {
      ...base,
      attendees: [{ email: "bad@invalid" }],
    });
    expect(invalidEmail).toEqual({ error: expect.stringContaining("valid email") });

    const tooMany = await run(tools, "propose_create_event", {
      ...base,
      attendees: Array.from({ length: 51 }, (_, index) => `guest${index}@example.ch`),
    });
    expect(tooMany).toEqual({ error: expect.stringContaining("at most 50") });

    const mismatched = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-24",
      end: "2026-11-24T10:00:00Z",
    });
    expect(mismatched).toEqual({
      error: expect.stringContaining("both be dates or both be date-times"),
    });
  });

  test("keeps another user's calendar out of propose_create_event", async () => {
    const { db, tools, account } = await setup();
    const otherUser = "u-proposal-other";
    await db.insert(user).values({ id: otherUser, name: "Other", email: "other@test.dev" });
    const otherAccount = await createCalendarAccount(db, key, {
      userId: otherUser,
      provider: "infomaniak",
      email: "other@ik.me",
      username: "GH12345",
      password: "password",
    });
    const [otherCalendar] = await db
      .insert(calCalendars)
      .values({
        accountId: otherAccount.id,
        href: "https://sync.infomaniak.com/calendars/GH12345/primary/",
        name: "Other",
        supportedComponents: ["VEVENT"],
      })
      .returning();
    const byCalendar = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-24T09:00:00Z",
      end: "2026-11-24T09:30:00Z",
      calendarId: otherCalendar!.id,
    });
    expect(byCalendar).toEqual({ error: "Calendar not found." });
    const byAccount = await run(tools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-24T09:00:00Z",
      end: "2026-11-24T09:30:00Z",
      accountId: otherAccount.id,
    });
    expect(byAccount).toEqual({ error: "Calendar account not found." });

    const [ownCalendar] = await db
      .select()
      .from(calCalendars)
      .where(eq(calCalendars.accountId, account.id));
    const otherTools = Object.fromEntries(
      createChatTools({
        db,
        userId: otherUser,
        sessionId: "s1",
        registry: createCapabilityRegistry({ db, encryptionKey: key }),
      }).map((tool) => [tool.definition.name, tool]),
    );
    const cross = await run(otherTools, "propose_create_event", {
      summary: "Point",
      start: "2026-11-24T09:00:00Z",
      end: "2026-11-24T09:30:00Z",
      calendarId: ownCalendar!.id,
    });
    expect(cross).toEqual({ error: "Calendar not found." });
  });

  test("concurrent execute calls create one event", async () => {
    const { db, server, registry, tools } = await setup();
    const proposal = await run(tools, "propose_create_event", {
      summary: "Race",
      start: "2026-11-26T09:00:00Z",
      end: "2026-11-26T09:30:00Z",
    });
    await decide(db, proposal.id, userId, { event: "approve" });
    const results = await Promise.all([
      executeProposal(db, proposal.id, registry.executors()),
      executeProposal(db, proposal.id, registry.executors()),
    ]);
    expect(results.some((result) => result.status === "executed")).toBe(true);
    expect(server.created).toHaveLength(1);
    const row = await getProposal(db, proposal.id, userId);
    expect(row.status).toBe("executed");
    const rows = await db
      .select()
      .from(calEvents)
      .where(eq(calEvents.uid, `${proposal.id}@atlas`));
    expect(rows).toHaveLength(1);
  });
});
