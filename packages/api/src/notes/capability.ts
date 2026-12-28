import type { Database } from "@atlas/db";
import { z } from "zod";

import { createProposal, type Proposal } from "../approvals/service";
import type { Capability, ProposalType } from "../capabilities/types";
import {
  createNote,
  getNote,
  linkNote,
  NoteLinkError,
  NoteNotFoundError,
  resolveNoteTarget,
  searchNotes,
  type Note,
  type NoteLink,
} from "./service";

export const noteContentSchema = z.string().trim().min(1).max(10_000);

const linkFields = {
  messageId: z.string().trim().min(1).optional(),
  eventId: z.string().trim().min(1).optional(),
  contactId: z.string().trim().min(1).optional(),
};

/** Payload stored on a `create_note` proposal after a thread id, if any, was resolved. */
export const createNoteSchema = z.object({
  content: noteContentSchema,
  ...linkFields,
});

/** Payload stored on a `link_note` proposal. At least one link is required. */
export const linkNoteSchema = z
  .object({
    noteId: z.string().trim().min(1),
    ...linkFields,
  })
  .refine(
    (value) => Boolean(value.messageId || value.eventId || value.contactId),
    "Pick at least one message, event or contact to link",
  );

const proposeNoteArgs = z.object({
  content: noteContentSchema,
  ...linkFields,
  threadId: z.string().trim().min(1).optional(),
});

const linkNoteArgs = z
  .object({
    noteId: z.string().trim().min(1),
    ...linkFields,
    threadId: z.string().trim().min(1).optional(),
  })
  .refine(
    (value) => Boolean(value.messageId || value.threadId || value.eventId || value.contactId),
    "Pick at least one message, thread, event or contact to link",
  );

const searchNotesArgs = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(25).default(10),
});

const asString = (value: unknown) => (typeof value === "string" ? value : "");
const oneLine = (text: string, max: number) => {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}...` : compact;
};

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" "))
    .join("; ");
}

function proposalView(proposal: Proposal) {
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  return { id, actionType, summary, payload, status, actor, result, error, createdAt };
}

function compactLink(link: NoteLink): NoteLink {
  return {
    ...(link.messageId ? { messageId: link.messageId } : {}),
    ...(link.eventId ? { eventId: link.eventId } : {}),
    ...(link.contactId ? { contactId: link.contactId } : {}),
  };
}

function linkLines(payload: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const messageId = asString(payload.messageId).trim();
  const eventId = asString(payload.eventId).trim();
  const contactId = asString(payload.contactId).trim();
  if (messageId) lines.push(`Message: ${messageId}`);
  if (eventId) lines.push(`Event: ${eventId}`);
  if (contactId) lines.push(`Contact: ${contactId}`);
  return lines;
}

function previewCreateNote(payload: Record<string, unknown>): string {
  const content = asString(payload.content);
  return [oneLine(content, 280) || "Create note", ...linkLines(payload)].join("\n");
}

function previewLinkNote(payload: Record<string, unknown>): string {
  const noteId = asString(payload.noteId).trim();
  const links = linkLines(payload);
  return [
    noteId ? `Link note ${noteId}` : "Link note",
    ...(links.length ? links : ["No link target"]),
  ].join("\n");
}

function auditLinks(result: unknown) {
  if (!result || typeof result !== "object") return undefined;
  const note = result as {
    id?: unknown;
    messageId?: unknown;
    eventId?: unknown;
    contactId?: unknown;
  };
  if (typeof note.id !== "string") return undefined;
  return {
    id: note.id,
    messageId: typeof note.messageId === "string" ? note.messageId : null,
    eventId: typeof note.eventId === "string" ? note.eventId : null,
    contactId: typeof note.contactId === "string" ? note.contactId : null,
  };
}

function createNoteType(db: Database): ProposalType {
  return {
    actionType: "create_note",
    schema: createNoteSchema,
    preview: previewCreateNote,
    auditResult: auditLinks,
    async prepare(payload, context) {
      const parsed = createNoteSchema.safeParse(payload);
      if (!parsed.success) {
        return { error: `Invalid note: ${describeIssues(parsed.error)}` };
      }
      let link: NoteLink;
      try {
        link = await resolveNoteTarget(context.db, context.userId, parsed.data);
      } catch (error) {
        if (error instanceof NoteLinkError) return { error: error.message };
        throw error;
      }
      return { payload: { content: parsed.data.content, ...compactLink(link) } };
    },
    async execute(payload, proposal) {
      const parsed = createNoteSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid note proposal: ${describeIssues(parsed.error)}`);
      }
      return createNote(db, proposal.userId, parsed.data);
    },
  };
}

function linkNoteType(db: Database): ProposalType {
  return {
    actionType: "link_note",
    schema: linkNoteSchema,
    preview: previewLinkNote,
    auditResult: auditLinks,
    async prepare(payload, context) {
      const parsed = linkNoteSchema.safeParse(payload);
      if (!parsed.success) {
        return { error: `Invalid note link: ${describeIssues(parsed.error)}` };
      }
      try {
        await getNote(context.db, context.userId, parsed.data.noteId);
      } catch (error) {
        if (error instanceof NoteNotFoundError) return { error: error.message };
        throw error;
      }
      let link: NoteLink;
      try {
        link = await resolveNoteTarget(context.db, context.userId, parsed.data);
      } catch (error) {
        if (error instanceof NoteLinkError) return { error: error.message };
        throw error;
      }
      return { payload: { noteId: parsed.data.noteId, ...compactLink(link) } };
    },
    async execute(payload, proposal) {
      const parsed = linkNoteSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid note link proposal: ${describeIssues(parsed.error)}`);
      }
      return linkNote(db, proposal.userId, parsed.data);
    },
  };
}

export function createNotesCapability({ db }: { db: Database }): Capability {
  return {
    name: "notes",
    proposalTypes: [createNoteType(db), linkNoteType(db)],
    tools: ({ db, userId, sessionId, registry }) => [
      {
        definition: {
          name: "propose_note",
          description:
            "Propose a note for the user to approve. Put the note text in content. Link it " +
            "to an email message (messageId) or mail thread (threadId), a calendar event " +
            "(eventId), or a contact (contactId) by id when the user names one.",
          parameters: {
            type: "object",
            properties: {
              content: { type: "string", description: "Note text" },
              messageId: { type: "string", description: "Message id from the mail mirror" },
              threadId: { type: "string", description: "Mail thread id; links its latest message" },
              eventId: { type: "string", description: "Event id from the calendar mirror" },
              contactId: {
                type: "string",
                description:
                  "Contact id from the address book: a contacts.id or card-<id> from the contacts page",
              },
            },
            required: ["content"],
          },
        },
        async run(args, call) {
          const parsed = proposeNoteArgs.safeParse(args);
          if (!parsed.success) return { error: `Invalid note: ${describeIssues(parsed.error)}` };
          let link: NoteLink;
          try {
            link = await resolveNoteTarget(db, userId, parsed.data);
          } catch (error) {
            if (error instanceof NoteLinkError) return { error: error.message };
            throw error;
          }
          const payload = { content: parsed.data.content, ...compactLink(link) };
          const proposal = await createProposal(
            db,
            {
              userId,
              actor: "chat",
              actionType: "create_note",
              summary: "Create note",
              payload,
              idempotencyKey: `chat:${sessionId}:${call.id}`,
            },
            registry,
          );
          return proposalView(proposal);
        },
      },
      {
        definition: {
          name: "link_note",
          description:
            "Propose linking an existing note to an email message or mail thread, a calendar " +
            "event, or a contact. Linking a new message, event or contact replaces an existing " +
            "link of that same kind. The link only runs after the user approves it.",
          parameters: {
            type: "object",
            properties: {
              noteId: { type: "string", description: "Id of the note to link" },
              messageId: { type: "string", description: "Message id from the mail mirror" },
              threadId: { type: "string", description: "Mail thread id; links its latest message" },
              eventId: { type: "string", description: "Event id from the calendar mirror" },
              contactId: {
                type: "string",
                description:
                  "Contact id from the address book: a contacts.id or card-<id> from the contacts page",
              },
            },
            required: ["noteId"],
          },
        },
        async run(args, call) {
          const parsed = linkNoteArgs.safeParse(args);
          if (!parsed.success) return { error: `Invalid note link: ${describeIssues(parsed.error)}` };
          let note: Note;
          try {
            note = await getNote(db, userId, parsed.data.noteId);
          } catch (error) {
            if (error instanceof NoteNotFoundError) return { error: error.message };
            throw error;
          }
          let link: NoteLink;
          try {
            link = await resolveNoteTarget(db, userId, parsed.data);
          } catch (error) {
            if (error instanceof NoteLinkError) return { error: error.message };
            throw error;
          }
          const kinds = [
            link.messageId ? "message" : null,
            link.eventId ? "event" : null,
            link.contactId ? "contact" : null,
          ].filter((kind): kind is string => kind !== null);
          if (kinds.length === 0) return { error: "Pick at least one link target" };
          const replaced = [
            link.messageId && note.messageId && note.messageId !== link.messageId
              ? "message"
              : null,
            link.eventId && note.eventId && note.eventId !== link.eventId ? "event" : null,
            link.contactId && note.contactId && note.contactId !== link.contactId
              ? "contact"
              : null,
          ].filter((kind): kind is string => kind !== null);
          const replacement = replaced.length
            ? `, replacing the existing ${replaced.join(" and ")} link`
            : "";
          const proposal = await createProposal(
            db,
            {
              userId,
              actor: "chat",
              actionType: "link_note",
              summary: `Link note to ${kinds.join(" and ")}${replacement}`,
              payload: { noteId: parsed.data.noteId, ...compactLink(link) },
              idempotencyKey: `chat:${sessionId}:${call.id}`,
            },
            registry,
          );
          return proposalView(proposal);
        },
      },
      {
        definition: {
          name: "search_notes",
          description:
            "Search the user's notes by words in their content. Returns matching notes with " +
            "a highlighted excerpt and their linked message, event or contact ids.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Words to search for" },
              limit: { type: "number", description: "Maximum results, default 10" },
            },
            required: ["query"],
          },
        },
        async run(args) {
          const parsed = searchNotesArgs.safeParse(args);
          if (!parsed.success) {
            return { error: `Invalid note search: ${describeIssues(parsed.error)}` };
          }
          const results = await searchNotes(db, userId, parsed.data);
          return {
            notes: results.map((note) => ({
              id: note.id,
              content: note.content,
              highlight: note.highlight,
              messageId: note.messageId,
              eventId: note.eventId,
              contactId: note.contactId,
              createdAt: note.createdAt,
              updatedAt: note.updatedAt,
            })),
          };
        },
      },
    ],
  };
}
