import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { calAccounts, calCalendars, calEvents } from "@atlas/db/schema/calendar";
import { cardAccounts, contacts } from "@atlas/db/schema/contacts";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { notes } from "@atlas/db/schema/notes";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import { executeProposal, decide } from "../approvals/service";
import { createCapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { getThread } from "../mail/inbox";
import { createTestDb } from "../test-db";
import {
  createNote,
  getNote,
  linkNote,
  listNotes,
  NoteLinkError,
  NoteNotFoundError,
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

async function seedContact(db: Database, userId: string, name: string): Promise<string> {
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
      emails: [],
      phones: [],
      vcard: "BEGIN:VCARD\r\nEND:VCARD",
    })
    .returning();
  return contact!.id;
}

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
  });

  test("a thread link resolves to the thread's latest message", async () => {
    const db = await freshDb();
    const mail = await seedMail(db, "u1", "Thread", ["first", "second"]);
    const link = await resolveNoteTarget(db, "u1", { threadId: mail.threadId });
    expect(link).toEqual({ messageId: mail.messageIds[1] });
    await expect(
      resolveNoteTarget(db, "u1", { threadId: mail.threadId, messageId: mail.messageIds[0] }),
    ).rejects.toBeInstanceOf(NoteLinkError);
  });

  test("rejects links to missing or foreign targets and keeps notes on link delete", async () => {
    const db = await freshDb();
    const mine = await seedMail(db, "u1", "Mine", ["one"]);
    const theirs = await seedMail(db, "u2", "Theirs", ["one"]);
    const foreignEvent = await seedEvent(db, "u2", "Secret");
    const foreignContact = await seedContact(db, "u2", "Secret");
    const ownEvent = await seedEvent(db, "u1", "Mine");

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
    });
    await db.delete(calEvents).where(eq(calEvents.id, ownEvent));
    expect(await getNote(db, "u1", note.id)).toMatchObject({ messageId: mine.messageIds[0], eventId: null });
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
});
