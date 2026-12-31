import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { notes } from "@atlas/db/schema/notes";
import { call } from "@orpc/server";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import { executeProposal, decide } from "../approvals/service";
import { createCapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { getContact, listContacts } from "../contacts/directory";
import type { Context } from "../context";
import { getThread } from "../mail/inbox";
import { calendarRouter } from "../routers/calendar";
import { mailRouter } from "../routers/mail";
import { createTestDb } from "../test-db";
import {
  createNote,
  getNote,
  linkNote,
  listNotes,
  NoteLinkError,
  NoteNotFoundError,
  notesForContacts,
  notesForEvents,
  notesForThread,
  resolveNoteTarget,
  searchNotes,
} from "./service";

async function freshDb(): Promise<Database> {
  const db = await createTestDb("u1");
  await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
  return db;
}

async function seedMail(
  db: Database,
  userId: string,
  subject: string,
  bodies: string[],
): Promise<{ threadId: string; messageIds: string[] }> {
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId,
      provider: "gmail",
      email: `${crypto.randomUUID()}@x.com`,
      username: "x",
      passwordEncrypted: "x",
      imapHost: "h",
      imapPort: 1,
      smtpHost: "h",
      smtpPort: 1,
    })
    .returning();
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId: account!.id,
      externalId: crypto.randomUUID(),
      subject,
      lastMessageAt: new Date(2026, 10, 1),
    })
    .returning();
  const messageIds: string[] = [];
  for (const [index, body] of bodies.entries()) {
    const [message] = await db
      .insert(mailMessages)
      .values({
        accountId: account!.id,
        threadId: thread!.id,
        externalId: crypto.randomUUID(),
        folder: "INBOX",
        uid: index + 1,
        uidValidity: "1",
        subject,
        from: [{ address: "ann@x.com" }],
        to: [],
        cc: [],
        date: new Date(2026, 10, index + 1),
        flags: [],
        labels: [],
        attachments: [],
        bodyText: body,
        snippet: body,
      })
      .returning();
    messageIds.push(message!.id);
  }
  return { threadId: thread!.id, messageIds };
}

async function seedEvent(db: Database, userId: string, summary: string): Promise<string> {
  const [account] = await db
    .insert(calAccounts)
    .values({
      userId,
      provider: "infomaniak",
      email: `${crypto.randomUUID()}@ik.me`,
      username: "AB12345",
      passwordEncrypted: "x",
      serverUrl: "https://caldav.example",
    })
    .returning();
  const [calendar] = await db
    .insert(calCalendars)
    .values({
      accountId: account!.id,
      href: `/cal/${crypto.randomUUID()}`,
      name: "Personal",
      supportedComponents: ["VEVENT"],
    })
    .returning();
  const [event] = await db
    .insert(calEvents)
    .values({
      accountId: account!.id,
      calendarId: calendar!.id,
      externalId: crypto.randomUUID(),
      uid: crypto.randomUUID(),
      resourceHref: "/event.ics",
      summary,
      start: new Date("2026-11-10T10:00:00Z"),
      end: new Date("2026-11-10T11:00:00Z"),
    })
    .returning();
  return event!.id;
}

async function seedContact(
  db: Database,
  userId: string,
  name: string,
  emails: { value: string; type?: string }[] = [],
): Promise<string> {
  const [account] = await db
    .insert(cardAccounts)
    .values({
      userId,
      provider: "infomaniak",
      username: "AB12345",
      passwordEncrypted: "x",
      serverUrl: "https://carddav.example",
    })
    .returning();
  const [contact] = await db
    .insert(contacts)
    .values({
      provider: "infomaniak",
      accountId: account!.id,
      addressBook: "/book",
      externalId: crypto.randomUUID(),
      displayName: name,
      emails,
      phones: [],
      vcard: "BEGIN:VCARD\r\nEND:VCARD",
    })
    .returning();
  return contact!.id;
}

async function seedEmptyThread(db: Database, userId: string): Promise<string> {
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId,
      provider: "gmail",
      email: `${crypto.randomUUID()}@x.com`,
      username: "x",
      passwordEncrypted: "x",
      imapHost: "h",
      imapPort: 1,
      smtpHost: "h",
      smtpPort: 1,
    })
    .returning();
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId: account!.id,
      externalId: crypto.randomUUID(),
      subject: "Empty",
      lastMessageAt: new Date(2026, 10, 1),
    })
    .returning();
  return thread!.id;
}

const contextFor = (db: Database, userId = "u1") =>
  ({
    session: { user: { id: userId } },
    db,
    encryptionKey: new Uint8Array(32),
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

function toolMap(db: Database, userId = "u1"): Record<string, Tool> {
  const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
  const tools = createChatTools({ db, userId, sessionId: "s1", registry });
  return Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]));
}

let calls = 0;
function callTool(tools: Record<string, Tool>, name: string, args: Record<string, unknown>) {
  return tools[name]!.run(args, {
    id: `call-${++calls}`,
    name,
    arguments: args,
  }) as Promise<any>;
}

describe("notes storage", () => {
  test("creates notes with optional message, event and contact links", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Invoice", ["first", "second"]);
    const eventId = await seedEvent(db, "u1", "Dentist");
    const contactId = await seedContact(db, "u1", "Marie");

    const plain = await createNote(db, "u1", { content: "  Buy bread  " });
    expect(plain).toMatchObject({ content: "Buy bread", messageId: null, eventId: null, contactId: null });

    const linked = await createNote(db, "u1", {
      content: "Pay this invoice",
      messageId: mail.messageIds[1],
      eventId,
      contactId,
    });
    expect(linked).toMatchObject({
      messageId: mail.messageIds[1],
      eventId,
      contactId,
    });

    const threadNote = await createNote(db, "u1", {
      content: "Thread note",
      messageId: mail.messageIds[0],
    });
    const onThread = await notesForThread(db, "u1", mail.threadId);
    expect(onThread.map((row) => row.id).sort()).toEqual([linked.id, threadNote.id].sort());
    expect(await listNotes(db, "u1", { messageId: mail.messageIds[1] })).toEqual([linked]);
    expect(await listNotes(db, "u1", { eventId })).toEqual([linked]);
    expect(await listNotes(db, "u1", { contactId })).toEqual([linked]);
    expect(await notesForContacts(db, "u1", [contactId])).toEqual([linked]);
    expect(await notesForContacts(db, "u1", [])).toEqual([]);
    expect(await notesForEvents(db, "u1", [eventId])).toEqual([linked]);
    expect(await notesForEvents(db, "u1", [])).toEqual([]);
  });

  test("a thread link resolves to the thread's latest message", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Thread", ["first", "second"]);
    const link = await resolveNoteTarget(db, "u1", { threadId: mail.threadId });
    expect(link).toEqual({ messageId: mail.messageIds[1] });
    await expect(
      resolveNoteTarget(db, "u1", { threadId: mail.threadId, messageId: mail.messageIds[0] }),
    ).rejects.toBeInstanceOf(NoteLinkError);
    const emptyThread = await seedEmptyThread(db, "u1");
    await expect(resolveNoteTarget(db, "u1", { threadId: emptyThread })).rejects.toThrow(
      "Thread has no message to link",
    );
  });

  test("rejects links to missing or foreign targets and keeps notes on link delete", async () => {
    const db = await freshDb();
    const mine = await seedMail(db, "u1", "Mine", ["one"]);
    const theirs = await seedMail(db, "u2", "Theirs", ["one"]);
    const foreignEvent = await seedEvent(db, "u2", "Secret");
    const foreignContact = await seedContact(db, "u2", "Secret");
    const ownEvent = await seedEvent(db, "u1", "Mine");
    const ownContact = await seedContact(db, "u1", "Keep");

    for (const input of [
      { messageId: theirs.messageIds[0] },
      { eventId: foreignEvent },
      { contactId: foreignContact },
      { threadId: theirs.threadId },
      { messageId: "missing" },
    ]) {
      await expect(
        createNote(db, "u1", { content: "Nope", ...input }),
      ).rejects.toBeInstanceOf(NoteLinkError);
    }
    await expect(
      resolveNoteTarget(db, "u1", { messageId: "missing", eventId: "missing" }),
    ).rejects.toThrow("Message not found");

    const note = await createNote(db, "u1", {
      content: "Keep after delete",
      messageId: mine.messageIds[0],
      eventId: ownEvent,
      contactId: ownContact,
    });
    await db.delete(calEvents).where(eq(calEvents.id, ownEvent));
    expect(await getNote(db, "u1", note.id)).toMatchObject({
      messageId: mine.messageIds[0],
      eventId: null,
      contactId: ownContact,
    });
    await db.delete(mailMessages).where(eq(mailMessages.id, mine.messageIds[0]!));
    expect(await getNote(db, "u1", note.id)).toMatchObject({
      messageId: null,
      eventId: null,
      contactId: ownContact,
    });
    await db.delete(contacts).where(eq(contacts.id, ownContact));
    expect(await getNote(db, "u1", note.id)).toMatchObject({
      messageId: null,
      eventId: null,
      contactId: null,
    });
    await expect(listNotes(db, "u2")).resolves.toEqual([]);
  });

  test("linkNote adds links, preserves existing ones and refuses foreign notes", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Mine", ["one"]);
    const eventId = await seedEvent(db, "u1", "Mine");
    const contactId = await seedContact(db, "u1", "Mine");
    const note = await createNote(db, "u1", {
      content: "Linked",
      messageId: mail.messageIds[0],
    });

    const linked = await linkNote(db, "u1", { noteId: note.id, eventId, contactId });
    expect(linked).toMatchObject({
      messageId: mail.messageIds[0],
      eventId,
      contactId,
    });
    await expect(linkNote(db, "u1", { noteId: "missing", eventId })).rejects.toBeInstanceOf(
      NoteNotFoundError,
    );
    await expect(linkNote(db, "u2", { noteId: note.id, eventId })).rejects.toBeInstanceOf(
      NoteNotFoundError,
    );
    await expect(linkNote(db, "u1", { noteId: note.id })).rejects.toBeInstanceOf(NoteLinkError);
  });

  test("linkNote replaces a link of the same kind and accepts card-<id> contacts", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Mine", ["one", "two"]);
    const contactId = await seedContact(db, "u1", "Ada", [{ value: "ada@example.ch" }]);
    const foreignContact = await seedContact(db, "u2", "Secret");
    const note = await createNote(db, "u1", {
      content: "Linked",
      messageId: mail.messageIds[0],
    });
    const relinked = await linkNote(db, "u1", {
      noteId: note.id,
      messageId: mail.messageIds[1],
      contactId: `card-${contactId}`,
    });
    expect(relinked).toMatchObject({
      messageId: mail.messageIds[1],
      contactId,
    });
    const prefixed = await createNote(db, "u1", {
      content: "Prefixed contact",
      contactId: `card-${contactId}`,
    });
    expect(prefixed.contactId).toBe(contactId);
    await expect(
      createNote(db, "u1", { content: "Foreign", contactId: `card-${foreignContact}` }),
    ).rejects.toBeInstanceOf(NoteLinkError);
    await expect(
      createNote(db, "u1", { content: "Mail only", contactId: "mail-abcdef" }),
    ).rejects.toBeInstanceOf(NoteLinkError);
  });
});

describe("note search", () => {
  test("finds notes by content, highlights matches, scopes to the user and ranks", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Acme", ["body"]);
    const invoice = await createNote(db, "u1", {
      content: "Acme invoice needs payment by Friday",
      messageId: mail.messageIds[0],
    });
    const other = await createNote(db, "u1", { content: "Dentist on Tuesday" });
    await createNote(db, "u2", { content: "Acme secret invoice" });

    const hits = await searchNotes(db, "u1", { query: "invoice", limit: 10 });
    expect(hits.map((hit) => hit.id)).toEqual([invoice.id]);
    expect(hits[0]!.highlight).toContain("«invoice»");
    expect(hits[0]).toMatchObject({ messageId: mail.messageIds[0] });

    const acme = await searchNotes(db, "u1", { query: "acme", limit: 10 });
    expect(acme.map((hit) => hit.id)).toEqual([invoice.id]);
    expect(acme[0]!.content).toBe(invoice.content);
    expect(other.content).toBe("Dentist on Tuesday");

    expect(await searchNotes(db, "u1", { query: "   ", limit: 10 })).toEqual([]);
    expect(await searchNotes(db, "u1", { query: "dentist", limit: 1 })).toHaveLength(1);
    expect(await searchNotes(db, "u1", { query: "secret", limit: 10 })).toEqual([]);
  });

  test("ranks notes with more matching occurrences higher", async () => {
    const db = await freshDb();
    const heavy = await createNote(db, "u1", { content: "orbit orbit orbit launch" });
    const light = await createNote(db, "u1", { content: "orbit launch" });
    const hits = await searchNotes(db, "u1", { query: "orbit", limit: 10 });
    expect(hits.map((hit) => hit.id)).toEqual([heavy.id, light.id]);
  });
});

describe("notes capability", () => {
  test("a note proposed from chat is pending until approved, then shows on the thread and in search", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Acme invoice", ["Please pay"]);
    const tools = toolMap(db);

    const proposed = await callTool(tools, "propose_note", {
      content: "Pay the Acme invoice before Friday",
      threadId: mail.threadId,
    });
    expect(proposed).toMatchObject({
      status: "pending",
      actionType: "create_note",
      payload: {
        content: "Pay the Acme invoice before Friday",
        messageId: mail.messageIds[0],
      },
    });
    expect(await db.select().from(notes)).toHaveLength(0);

    const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
    await decide(db, proposed.id, "u1", { event: "approve" });
    const done = await executeProposal(db, proposed.id, registry.executors());
    expect(done.status).toBe("executed");
    expect(done.result).toMatchObject({
      content: "Pay the Acme invoice before Friday",
      messageId: mail.messageIds[0],
    });

    const thread = await getThread(db, "u1", mail.threadId);
    expect(thread.notes).toHaveLength(1);
    expect(thread.notes[0]).toMatchObject({
      content: "Pay the Acme invoice before Friday",
      messageId: mail.messageIds[0],
    });

    const found = await callTool(tools, "search_notes", { query: "invoice" });
    expect(found.notes).toHaveLength(1);
    expect(found.notes[0]).toMatchObject({
      id: thread.notes[0]!.id,
      messageId: mail.messageIds[0],
    });
    expect(found.notes[0].highlight).toContain("«invoice»");

    const otherUser = toolMap(db, "u2");
    expect(await callTool(otherUser, "search_notes", { query: "invoice" })).toEqual({ notes: [] });
  });

  test("link_note proposes an edit, validates targets and only links after approval", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Trip", ["one"]);
    const eventId = await seedEvent(db, "u1", "Trip planning");
    const foreignEvent = await seedEvent(db, "u2", "Secret");
    const note = await createNote(db, "u1", { content: "Book the hotel" });
    const tools = toolMap(db);

    expect(await callTool(tools, "link_note", { noteId: note.id })).toEqual({
      error: expect.stringContaining("at least one"),
    });
    expect(await callTool(tools, "link_note", { noteId: "missing", eventId })).toEqual({
      error: "Note not found",
    });
    expect(await callTool(tools, "link_note", { noteId: note.id, eventId: foreignEvent })).toEqual({
      error: "Event not found",
    });

    const proposed = await callTool(tools, "link_note", {
      noteId: note.id,
      eventId,
      threadId: mail.threadId,
    });
    expect(proposed).toMatchObject({
      status: "pending",
      actionType: "link_note",
      payload: { noteId: note.id, eventId, messageId: mail.messageIds[0] },
    });
    expect((await getNote(db, "u1", note.id)).eventId).toBeNull();

    const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
    await decide(db, proposed.id, "u1", { event: "approve" });
    await executeProposal(db, proposed.id, registry.executors());
    expect(await getNote(db, "u1", note.id)).toMatchObject({
      eventId,
      messageId: mail.messageIds[0],
    });
  });

  test("a replayed proposal call returns the same proposal and bad args propose nothing", async () => {
    const db = await freshDb();
    const tools = toolMap(db);
    const call = {
      id: "same-call",
      name: "propose_note",
      arguments: { content: "A note" },
    };
    const first = (await tools.propose_note!.run(call.arguments, call)) as { id: string };
    const second = (await tools.propose_note!.run(call.arguments, call)) as { id: string };
    expect(second.id).toBe(first.id);
    expect(await callTool(tools, "propose_note", { content: "   " })).toEqual({
      error: expect.stringContaining("content"),
    });
    expect(await callTool(tools, "search_notes", { query: " " })).toEqual({
      error: expect.stringContaining("query"),
    });
    expect(await callTool(tools, "propose_note", { content: "Note", messageId: "nope" })).toEqual({
      error: "Message not found",
    });
  });

  test("previews are readable and audit results omit note content", async () => {
    const db = await freshDb();
    const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
    const editProposal = await callTool(toolMap(db), "propose_note", { content: "Old private words" });
    const editAudit = mockAudit();
    try {
      await decide(db, editProposal.id, "u1", {
        event: "edit",
        payload: { content: "New private words" },
      });
      const edited = editAudit.assertAudit({
        action: "atlas.PROPOSAL_EDITED",
        outcome: "success",
        target: { type: "proposal", id: editProposal.id },
      });
      expect(JSON.stringify(edited.changes)).not.toContain("private");
      expect(JSON.stringify(edited.changes)).toContain("[REDACTED]");
    } finally {
      editAudit.restore();
    }
    expect(
      registry.preview("create_note", {
        content: "Pay the invoice",
        messageId: "m1",
        eventId: "e1",
        contactId: "c1",
      }),
    ).toBe("Pay the invoice\nMessage: m1\nEvent: e1\nContact: c1");
    expect(registry.preview("link_note", { noteId: "n1", eventId: "e1" })).toBe(
      "Link note n1\nEvent: e1",
    );
    expect(registry.preview("link_note", {})).toContain("No link target");
    expect(registry.preview("create_note", {})).toBe("Create note");

    const tools = toolMap(db);
    const proposed = await callTool(tools, "propose_note", { content: "Private words" });
    const captured = mockAudit();
    try {
      await decide(db, proposed.id, "u1", { event: "approve" });
      await executeProposal(db, proposed.id, registry.executors());
      const executed = captured.assertAudit({
        action: "atlas.PROPOSAL_EXECUTED",
        outcome: "success",
        target: { type: "proposal", id: proposed.id },
      });
      expect(JSON.stringify(executed.changes)).not.toContain("Private words");
      expect(executed.changes?.after).toMatchObject({ result: { id: expect.any(String) } });
    } finally {
      captured.restore();
    }
  });

  test("note proposals keep note text out of summaries and redact summary edits", async () => {
    const db = await freshDb();
    const tools = toolMap(db);
    const proposed = await callTool(tools, "propose_note", { content: "Doctor appointment Friday" });
    expect(proposed.summary).toBe("Create note");
    expect(proposed.summary).not.toContain("Doctor");

    const summaryAudit = mockAudit();
    try {
      await decide(db, proposed.id, "u1", {
        event: "edit",
        summary: "Doctor appointment moved",
      });
      const edited = summaryAudit.assertAudit({
        action: "atlas.PROPOSAL_EDITED",
        outcome: "success",
        target: { type: "proposal", id: proposed.id },
      });
      expect(JSON.stringify(edited.changes)).not.toContain("Doctor");
      expect(JSON.stringify(edited.changes)).not.toContain("appointment");
      expect(JSON.stringify(edited.changes)).toContain("[REDACTED]");
    } finally {
      summaryAudit.restore();
    }

    const direct = await callTool(tools, "create_proposal", {
      actionType: "create_note",
      summary: "Secret medication list",
      payload: { content: "Secret medication list" },
    });
    const directAudit = mockAudit();
    try {
      await decide(db, direct.id, "u1", {
        event: "edit",
        summary: "New secret medication",
      });
      const edited = directAudit.assertAudit({
        action: "atlas.PROPOSAL_EDITED",
        outcome: "success",
        target: { type: "proposal", id: direct.id },
      });
      expect(JSON.stringify(edited.changes)).not.toContain("secret");
      expect(JSON.stringify(edited.changes)).not.toContain("medication");
    } finally {
      directAudit.restore();
    }

    const note = await createNote(db, "u1", { content: "Private holiday plan" });
    const eventId = await seedEvent(db, "u1", "Trip");
    const linked = await callTool(tools, "link_note", { noteId: note.id, eventId });
    expect(linked.summary).toBe("Link note to event");
    expect(linked.summary).not.toContain("holiday");
  });

  test("link_note mentions replacing an existing link of the same kind", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Trip", ["first", "second"]);
    const note = await createNote(db, "u1", {
      content: "Book the train",
      messageId: mail.messageIds[0],
    });
    const tools = toolMap(db);
    const proposed = await callTool(tools, "link_note", {
      noteId: note.id,
      messageId: mail.messageIds[1],
    });
    expect(proposed.summary).toBe("Link note to message, replacing the existing message link");
    expect(proposed.summary).not.toContain("Book the train");
    expect(tools.link_note!.definition.description).toContain("replaces");

    const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
    await decide(db, proposed.id, "u1", { event: "approve" });
    await executeProposal(db, proposed.id, registry.executors());
    expect((await getNote(db, "u1", note.id)).messageId).toBe(mail.messageIds[1]!);
  });

  test("generic proposal tools reject invalid note payloads before queueing", async () => {
    const db = await freshDb();
    const tools = toolMap(db);
    const mail = await seedMail(db, "u1", "Mine", ["one"]);
    const foreignEvent = await seedEvent(db, "u2", "Secret");
    const foreignContact = await seedContact(db, "u2", "Secret");
    const before = (await callTool(tools, "list_proposals", {})).proposals.length;
    for (const payload of [
      { content: "Bad", messageId: "missing" },
      { content: "Bad", eventId: foreignEvent },
      { content: "Bad", contactId: foreignContact },
      { content: " " },
    ]) {
      const result = await callTool(tools, "create_proposal", {
        actionType: "create_note",
        summary: "Create note",
        payload,
      });
      expect(result).toEqual({ error: expect.any(String) });
    }
    expect((await callTool(tools, "list_proposals", {})).proposals).toHaveLength(before);

    const note = await createNote(db, "u1", { content: "Real note" });
    const proposal = await callTool(tools, "create_proposal", {
      actionType: "link_note",
      summary: "Link note",
      payload: { noteId: note.id, messageId: mail.messageIds[0] },
    });
    expect(proposal).toMatchObject({
      actionType: "link_note",
      payload: { noteId: note.id, messageId: mail.messageIds[0] },
    });
    const badEdit = await callTool(tools, "edit_proposal", {
      id: proposal.id,
      payload: { noteId: note.id, eventId: "missing" },
    });
    expect(badEdit).toEqual({ error: expect.any(String) });
    expect((await callTool(tools, "get_proposal", { id: proposal.id })).payload).toEqual({
      noteId: note.id,
      messageId: mail.messageIds[0],
    });
    const missingNote = await callTool(tools, "edit_proposal", {
      id: proposal.id,
      payload: { noteId: "missing", eventId: await seedEvent(db, "u1", "Own") },
    });
    expect(missingNote).toEqual({ error: "Note not found" });
  });
});

describe("linked notes on surfaces", () => {
  test("an approved note on an event shows on calendar.events", async () => {
    const db = await freshDb();
    const eventId = await seedEvent(db, "u1", "Dentist");
    const tools = toolMap(db);
    const proposed = await callTool(tools, "propose_note", {
      content: "Bring insurance card",
      eventId,
    });
    const registry = createCapabilityRegistry({ db, encryptionKey: new Uint8Array(32) });
    await decide(db, proposed.id, "u1", { event: "approve" });
    const done = await executeProposal(db, proposed.id, registry.executors());
    expect(done.status).toBe("executed");
    const result = done.result as { id: string };

    const events = await call(
      calendarRouter.events,
      { start: "2026-11-10", end: "2026-11-11" },
      { context: contextFor(db) },
    );
    expect(events.events).toHaveLength(1);
    expect(events.events[0]!.notes).toEqual([
      expect.objectContaining({ id: result.id, content: "Bring insurance card", eventId }),
    ]);
  });

  test("getContact returns linked notes for a single card, a merged cluster and none for mail only", async () => {
    const db = await freshDb();
    const singleId = await seedContact(db, "u1", "Single Person", [
      { value: "single@example.ch" },
    ]);
    const singleNote = await createNote(db, "u1", {
      content: "Single card note",
      contactId: singleId,
    });
    const singlePage = await listContacts(db, "u1", { query: "single@example.ch", limit: 10 });
    expect(singlePage.items).toHaveLength(1);
    expect(singlePage.items[0]!.id).toBe(`card-${singleId}`);
    const single = await getContact(db, "u1", `card-${singleId}`);
    expect(single.cardIds).toEqual([singleId]);
    expect(single.linkedNotes).toEqual([singleNote]);

    const firstId = await seedContact(db, "u1", "Ada Lovelace", [
      { value: "ada@example.ch" },
    ]);
    const secondId = await seedContact(db, "u1", "Ada King", [{ value: "ada@example.ch" }]);
    const anchor = [firstId, secondId].sort()[0]!;
    const nonAnchor = anchor === firstId ? secondId : firstId;
    const clusterNote = await createNote(db, "u1", {
      content: "Non-anchor card note",
      contactId: nonAnchor,
    });
    const cluster = await getContact(db, "u1", `card-${anchor}`);
    expect(cluster.cardIds.toSorted()).toEqual([firstId, secondId].sort());
    expect(cluster.linkedNotes).toEqual([clusterNote]);

    await seedMail(db, "u1", "Mail only", ["body"]);
    const mailOnlyPage = await listContacts(db, "u1", { query: "ann@x.com", limit: 10 });
    expect(mailOnlyPage.items).toHaveLength(1);
    const mailOnly = await getContact(db, "u1", mailOnlyPage.items[0]!.id);
    expect(mailOnly.id.startsWith("mail-")).toBe(true);
    expect(mailOnly.cardIds).toEqual([]);
    expect(mailOnly.linkedNotes).toEqual([]);
  });

  test("mail.thread returns notes for the thread through the router", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Invoice", ["Please pay"]);
    const note = await createNote(db, "u1", {
      content: "Router thread note",
      messageId: mail.messageIds[0],
    });
    const thread = await call(
      mailRouter.thread,
      { id: mail.threadId },
      { context: contextFor(db) },
    );
    expect(thread.notes).toEqual([
      expect.objectContaining({ id: note.id, content: "Router thread note" }),
    ]);
  });
});
