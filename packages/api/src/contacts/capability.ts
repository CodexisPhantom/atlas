import { atlasAudit } from "@atlas/auth/audit";
import { parseName, pseudonymize, restore, Vault, type EntityType } from "@atlas/privacy";
import { audit } from "evlog";
import { z } from "zod";

import { createProposal, type Proposal } from "../approvals/service";
import type { CapabilityRegistry } from "../capabilities/registry";
import type { Capability, ProposalType, Tool } from "../capabilities/types";
import { HEADERS_ONLY, type MailPrivacyConfig } from "../mail/privacy-config";
import { maskOptions } from "../mail/triage";
import {
  ContactNotFoundError,
  getContact,
  type ContactDetail,
  type ContactListItem,
} from "./directory";
import {
  contactInputSchema,
  createContactSchema,
  deleteContactSchema,
  editContactSchema,
  executeCreateContact,
  executeDeleteContact,
  executeEditContact,
  findContactsForChat,
  parseContactInput,
  prepareCreateContact,
  prepareDeleteContact,
  prepareEditContact,
  storedContactSnapshotSchema,
  type ContactExecutorOptions,
  type ContactInput,
  type ContactMasker,
  type ContactSnapshot,
} from "./manage";

export type ContactsCapabilityOptions = ContactExecutorOptions & {
  mailPrivacy?: MailPrivacyConfig;
  vault?: Vault;
};

export type ContactMaskContext = { privacy: MailPrivacyConfig; vault: Vault };

const masked = (ctx: ContactMaskContext) => ctx.privacy.content === "pseudonymized";
const maskOptionsFor = (ctx: ContactMaskContext) => ({
  ...maskOptions(ctx.privacy),
  clean: false,
  entities: { ...ctx.privacy.entities, EMAIL: true },
});

function maskValue(value: string, ctx: ContactMaskContext, type: EntityType): string {
  if (!masked(ctx) || !value) return value;
  return ctx.vault.placeholderFor(type, value);
}

function maskPerson(value: string, ctx: ContactMaskContext): string {
  if (!masked(ctx) || !value) return value;
  const person = parseName(value);
  return person ? ctx.vault.registerPerson(person) : ctx.vault.placeholderFor("PERSON", value);
}

function maskFieldList(
  fields: readonly { value: string; type?: string }[],
  ctx: ContactMaskContext,
  type: EntityType,
): { value: string; type?: string }[] {
  return fields.map((field) => {
    const value = maskValue(field.value, ctx, type);
    return field.type ? { value, type: field.type } : { value };
  });
}

function maskSnapshot(snapshot: ContactSnapshot, ctx: ContactMaskContext): ContactSnapshot {
  return {
    displayName: maskPerson(snapshot.displayName, ctx),
    firstName: snapshot.firstName === null ? null : maskPerson(snapshot.firstName, ctx),
    lastName: snapshot.lastName === null ? null : maskPerson(snapshot.lastName, ctx),
    organization:
      snapshot.organization === null ? null : maskValue(snapshot.organization, ctx, "PERSON"),
    emails: maskFieldList(snapshot.emails, ctx, "EMAIL"),
    phones: maskFieldList(snapshot.phones, ctx, "PHONE"),
    notes: snapshot.notes === null ? null : maskValue(snapshot.notes, ctx, "SECRET"),
  };
}

function maskListItem(item: ContactListItem, ctx: ContactMaskContext): ContactListItem {
  if (!masked(ctx)) return item;
  return {
    ...item,
    displayName: maskPerson(item.displayName, ctx),
    organization: item.organization === null ? null : maskValue(item.organization, ctx, "PERSON"),
    emails: item.emails.map((email) => maskValue(email, ctx, "EMAIL")),
    phones: maskFieldList(item.phones, ctx, "PHONE"),
  };
}

function maskQuery(text: string, ctx: ContactMaskContext): string {
  if (!masked(ctx) || !text) return text;
  if (text.includes("@")) return maskValue(text, ctx, "EMAIL");
  if (/^[+\d][\d\s().-]{5,}$/.test(text)) return maskValue(text, ctx, "PHONE");
  return maskPerson(text, ctx);
}

export function contactMasker(ctx: ContactMaskContext): ContactMasker {
  return {
    item: (item) => maskListItem(item, ctx),
    text: (text) => maskQuery(text, ctx),
  };
}

async function maskSummary(text: string, ctx: ContactMaskContext): Promise<string> {
  if (!masked(ctx) || !text) return text;
  return (await pseudonymize({ body: text }, ctx.vault, maskOptionsFor(ctx))).text;
}

function denyContactLookup(id: string): void {
  audit(
    atlasAudit.AUTH_DENIED({
      actor: { type: "agent", id: "chat" },
      target: { id, kind: "contact" },
      outcome: "denied",
      reason: "Contact not found or not owned",
    }),
  );
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" "))
    .join("; ");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneLine(text: string, max: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}...` : compact;
}

function proposalView(proposal: Proposal) {
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  return { id, actionType, summary, payload, status, actor, result, error, createdAt };
}

function auditContactResult(result: unknown) {
  if (!result || typeof result !== "object") return undefined;
  const contact = result as { id?: unknown; deleted?: unknown };
  if (typeof contact.id !== "string") return undefined;
  return {
    id: contact.id,
    ...(contact.deleted === true ? { deleted: true } : {}),
  };
}

function readSnapshot(value: unknown): ContactSnapshot | null {
  const parsed = storedContactSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const fieldFormat = (fields: readonly { value: string; type?: string }[]): string =>
  fields.map((field) => (field.type ? `${field.value} (${field.type})` : field.value)).join(", ") ||
  "none";

function snapshotLines(snapshot: ContactSnapshot): string[] {
  const lines = [
    `Name: ${snapshot.displayName}`,
    ...(snapshot.firstName ? [`First name: ${snapshot.firstName}`] : []),
    ...(snapshot.lastName ? [`Last name: ${snapshot.lastName}`] : []),
    `Emails: ${fieldFormat(snapshot.emails)}`,
    `Phones: ${fieldFormat(snapshot.phones)}`,
    `Organization: ${snapshot.organization ?? "none"}`,
    ...(snapshot.notes ? [`Notes: ${oneLine(snapshot.notes, 200)}`] : []),
  ];
  return lines;
}

const diffFields: {
  label: string;
  value: (snapshot: ContactSnapshot) => string;
}[] = [
  { label: "Name", value: (snapshot) => snapshot.displayName },
  { label: "First name", value: (snapshot) => snapshot.firstName ?? "none" },
  { label: "Last name", value: (snapshot) => snapshot.lastName ?? "none" },
  { label: "Organization", value: (snapshot) => snapshot.organization ?? "none" },
  { label: "Emails", value: (snapshot) => fieldFormat(snapshot.emails) },
  { label: "Phones", value: (snapshot) => fieldFormat(snapshot.phones) },
  { label: "Notes", value: (snapshot) => snapshot.notes ?? "none" },
];

function previewCreateContact(payload: Record<string, unknown>): string {
  const after = readSnapshot(payload.after);
  if (!after) return "Add contact";
  return ["New contact", ...snapshotLines(after)].join("\n");
}

function previewEditContact(payload: Record<string, unknown>): string {
  const before = readSnapshot(payload.before);
  const after = readSnapshot(payload.after);
  if (!before || !after) return "Edit contact";
  const changes = diffFields
    .filter((field) => field.value(before) !== field.value(after))
    .flatMap((field) => [
      `${field.label}:`,
      `  Before: ${field.value(before)}`,
      `  After: ${field.value(after)}`,
    ]);
  return [`Edit contact "${before.displayName}"`, ...changes].join("\n");
}

function previewDeleteContact(payload: Record<string, unknown>): string {
  const before = readSnapshot(payload.before);
  if (!before) return "Delete contact";
  return [`Delete contact "${before.displayName}"`, ...snapshotLines(before)].join("\n");
}

function contactView(item: ContactListItem, ctx: ContactMaskContext) {
  const maskedItem = maskListItem(item, ctx);
  return {
    id: maskedItem.id,
    displayName: maskedItem.displayName,
    organization: maskedItem.organization,
    emails: maskedItem.emails,
    phones: maskedItem.phones,
    fromAddressBook: maskedItem.fromAddressBook,
    cardIds: maskedItem.cardIds,
  };
}

function detailView(detail: ContactDetail, ctx: ContactMaskContext) {
  return {
    ...contactView(detail, ctx),
    firstName: detail.firstName === null ? null : maskPerson(detail.firstName, ctx),
    lastName: detail.lastName === null ? null : maskPerson(detail.lastName, ctx),
    notes: detail.notes === null ? null : maskValue(detail.notes, ctx, "SECRET"),
  };
}

function maskResult(value: unknown, ctx: ContactMaskContext) {
  if (!masked(ctx)) return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof source.id === "string") out.id = source.id;
  if (source.deleted === true) out.deleted = true;
  if (typeof source.displayName === "string") {
    out.displayName = maskPerson(source.displayName, ctx);
  }
  for (const key of ["firstName", "lastName"] as const) {
    if (typeof source[key] === "string") out[key] = maskPerson(source[key], ctx);
    else if (source[key] === null) out[key] = null;
  }
  if (typeof source.organization === "string") {
    out.organization = maskValue(source.organization, ctx, "PERSON");
  } else if (source.organization === null) out.organization = null;
  if (Array.isArray(source.emails)) {
    out.emails = maskFieldList(
      source.emails.filter(
        (field): field is { value: string; type?: string } =>
          Boolean(field) &&
          typeof field === "object" &&
          typeof (field as { value?: unknown }).value === "string",
      ),
      ctx,
      "EMAIL",
    );
  }
  if (Array.isArray(source.phones)) {
    out.phones = maskFieldList(
      source.phones.filter(
        (field): field is { value: string; type?: string } =>
          Boolean(field) &&
          typeof field === "object" &&
          typeof (field as { value?: unknown }).value === "string",
      ),
      ctx,
      "PHONE",
    );
  }
  if (typeof source.notes === "string") out.notes = maskValue(source.notes, ctx, "SECRET");
  else if (source.notes === null) out.notes = null;
  return out;
}

function maskPayload(payload: Record<string, unknown>, ctx: ContactMaskContext) {
  const out: Record<string, unknown> = {};
  for (const key of ["accountId", "addressBook", "cardId"] as const) {
    if (typeof payload[key] === "string") out[key] = payload[key];
  }
  for (const key of ["before", "after"] as const) {
    const snapshot = readSnapshot(payload[key]);
    if (snapshot) out[key] = maskSnapshot(snapshot, ctx);
    else if (payload[key] === null) out[key] = null;
  }
  return out;
}

function proposalModelView(proposal: Proposal, ctx: ContactMaskContext) {
  if (!masked(ctx)) return proposalView(proposal);
  const payload = maskPayload(proposal.payload, ctx);
  return maskSummary(proposal.summary, ctx).then((summary) => ({
    id: proposal.id,
    actionType: proposal.actionType,
    summary,
    payload,
    status: proposal.status,
    actor: proposal.actor,
    result: maskResult(proposal.result, ctx),
    error: proposal.error ? "Action failed. Open the approval queue for details." : null,
    createdAt: proposal.createdAt,
  }));
}

function createContactType(
  { db, ...rest }: ContactsCapabilityOptions,
  ctx: ContactMaskContext,
): ProposalType {
  const options = { db, encryptionKey: rest.encryptionKey, open: rest.open };
  return {
    actionType: "create_contact",
    schema: createContactSchema,
    preview: previewCreateContact,
    auditResult: auditContactResult,
    modelView: (proposal) => proposalModelView(proposal, ctx),
    async prepare(payload, context) {
      const parsed = parseContactInput(payload.after ?? payload);
      if ("error" in parsed) return parsed;
      const accountId = asString(payload.accountId).trim() || undefined;
      const addressBook = asString(payload.addressBook).trim() || undefined;
      return prepareCreateContact(context.db, context.userId, {
        ...parsed.data,
        accountId,
        addressBook,
      });
    },
    async execute(payload, proposal) {
      const parsed = createContactSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid contact proposal: ${describeIssues(parsed.error)}`);
      }
      return executeCreateContact(options, parsed.data, proposal.id, proposal.userId);
    },
  };
}

function editContactType(
  { db, ...rest }: ContactsCapabilityOptions,
  ctx: ContactMaskContext,
): ProposalType {
  const options = { db, encryptionKey: rest.encryptionKey, open: rest.open };
  return {
    actionType: "edit_contact",
    schema: editContactSchema,
    preview: previewEditContact,
    auditResult: auditContactResult,
    modelView: (proposal) => proposalModelView(proposal, ctx),
    async prepare(payload, context) {
      const cardId = asString(payload.cardId).trim() || asString(payload.contactId).trim();
      if (!cardId) return { error: "cardId is required." };
      const parsed = parseContactInput(payload.after ?? payload);
      if ("error" in parsed) return parsed;
      try {
        return await prepareEditContact(context.db, context.userId, cardId, parsed.data);
      } catch (error) {
        if (error instanceof ContactNotFoundError) return { error: "Contact not found." };
        throw error;
      }
    },
    async execute(payload, proposal) {
      const parsed = editContactSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid contact proposal: ${describeIssues(parsed.error)}`);
      }
      return executeEditContact(options, parsed.data, proposal.userId);
    },
  };
}

function deleteContactType(
  { db, ...rest }: ContactsCapabilityOptions,
  ctx: ContactMaskContext,
): ProposalType {
  const options = { db, encryptionKey: rest.encryptionKey, open: rest.open };
  return {
    actionType: "delete_contact",
    schema: deleteContactSchema,
    preview: previewDeleteContact,
    auditResult: auditContactResult,
    modelView: (proposal) => proposalModelView(proposal, ctx),
    async prepare(payload, context) {
      const cardId = asString(payload.cardId).trim() || asString(payload.contactId).trim();
      if (!cardId) return { error: "cardId is required." };
      try {
        return await prepareDeleteContact(context.db, context.userId, cardId);
      } catch (error) {
        if (error instanceof ContactNotFoundError) return { error: "Contact not found." };
        throw error;
      }
    },
    async execute(payload, proposal) {
      const parsed = deleteContactSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid contact proposal: ${describeIssues(parsed.error)}`);
      }
      return executeDeleteContact(options, parsed.data, proposal.userId);
    },
  };
}

const createArgsSchema = contactInputSchema.extend({
  name: z.string().trim().max(500).optional(),
  accountId: z.string().trim().min(1).optional(),
});

const editArgsSchema = contactInputSchema.extend({
  contactId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(500).optional(),
});

const deleteArgsSchema = z.object({
  contactId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(500).optional(),
});

const findArgsSchema = z.object({
  query: z.string().trim().max(500).optional(),
  contactId: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(25).default(10),
});

function contactToolInput(data: ContactInput & Record<string, unknown>): ContactInput {
  const { displayName, firstName, lastName, organization, emails, phones, notes } = data;
  return { displayName, firstName, lastName, organization, emails, phones, notes };
}

function createContactTools(
  options: ContactsCapabilityOptions,
  context: { userId: string; sessionId: string; registry: CapabilityRegistry },
  ctx: ContactMaskContext,
): Tool[] {
  const { db } = options;
  const { userId, sessionId, registry } = context;
  const masker = contactMasker(ctx);
  const propose = async (
    callId: string,
    actionType: string,
    summary: string,
    payload: Record<string, unknown>,
  ) => {
    const proposal = await createProposal(
      db,
      {
        userId,
        actor: "chat",
        actionType,
        summary,
        payload,
        idempotencyKey: `chat:${sessionId}:${callId}`,
      },
      registry,
    );
    return proposalModelView(proposal, ctx);
  };

  return [
    {
      definition: {
        name: "find_contact",
        description:
          "Find or list contacts by name, email address, organization or phone. Use it to turn a " +
          "name the user mentions into a contact before drafting a mail or planning an event. " +
          "When several contacts match, ask the user which one they mean instead of picking one.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Name, email address, organization or phone to search for.",
            },
            contactId: {
              type: "string",
              description: "Known contact id from the contacts page.",
            },
            limit: {
              type: "number",
              description: "Maximum results, default 10.",
            },
          },
        },
      },
      async run(args) {
        const parsed = findArgsSchema.safeParse(args);
        if (!parsed.success)
          return { error: `Invalid contact search: ${describeIssues(parsed.error)}` };
        if (parsed.data.contactId) {
          try {
            const detail = await getContact(db, userId, parsed.data.contactId);
            return { contacts: [detailView(detail, ctx)], total: 1 };
          } catch (error) {
            if (error instanceof ContactNotFoundError) {
              denyContactLookup(parsed.data.contactId);
              return { error: "Contact not found." };
            }
            throw error;
          }
        }
        const query = parsed.data.query?.trim();
        const page = await findContactsForChat(db, userId, { query, limit: parsed.data.limit });
        const contacts = page.items.map((item) => contactView(item, ctx));
        if (page.total === 1 && contacts[0]) {
          return { contacts, total: 1, contact: contacts[0] };
        }
        if (page.total === 0) {
          return {
            contacts: [],
            total: 0,
            ...(query ? { error: `No contact matches "${masker.text(query)}".` } : {}),
          };
        }
        return {
          contacts,
          total: page.total,
          ambiguous: true,
          question: "Several contacts match. Ask the user which one they mean.",
        };
      },
    },
    {
      definition: {
        name: "propose_create_contact",
        description:
          "Propose creating an address book contact for the user to approve. Nothing is written " +
          "until approval. Pass displayName (or name), emails as strings, and optional phones, " +
          "organization and notes.",
        parameters: {
          type: "object",
          properties: {
            displayName: { type: "string", description: "Full name shown in the contacts list." },
            name: { type: "string", description: "Alias for displayName." },
            firstName: { type: "string" },
            lastName: { type: "string" },
            organization: { type: "string" },
            emails: {
              type: "array",
              items: { type: "string" },
              description: "Email addresses, for example marie@example.com.",
            },
            phones: {
              type: "array",
              items: { type: "string" },
              description: "Phone numbers.",
            },
            notes: { type: "string" },
            accountId: {
              type: "string",
              description: "Address book account id when several are connected.",
            },
          },
        },
      },
      async run(args, call) {
        const parsed = createArgsSchema.safeParse(args);
        if (!parsed.success) {
          return { error: `Invalid contact: ${describeIssues(parsed.error)}` };
        }
        if (!parsed.data.displayName && parsed.data.name) {
          parsed.data.displayName = parsed.data.name;
        }
        const prepared = await prepareCreateContact(db, userId, {
          ...contactToolInput(parsed.data),
          accountId: parsed.data.accountId,
        });
        if ("error" in prepared) return prepared;
        return propose(
          call.id,
          "create_contact",
          `Create contact "${prepared.payload.after.displayName}"`,
          prepared.payload,
        );
      },
    },
    {
      definition: {
        name: "propose_edit_contact",
        description:
          "Propose changing an address book contact. Give contactId (from find_contact) or name, " +
          "plus only the fields to change. The proposal shows the old and new values and only " +
          "runs after the user approves it. Use displayName for a new name and name to pick the " +
          "contact.",
        parameters: {
          type: "object",
          properties: {
            contactId: { type: "string", description: "Contact id from find_contact." },
            name: { type: "string", description: "Contact name to find when the id is unknown." },
            displayName: { type: "string", description: "New display name." },
            firstName: { type: "string" },
            lastName: { type: "string" },
            organization: { type: "string" },
            emails: {
              type: "array",
              items: { type: "string" },
              description: "Replaces the whole email list when given.",
            },
            phones: {
              type: "array",
              items: { type: "string" },
              description: "Replaces the whole phone list when given.",
            },
            notes: { type: "string" },
          },
        },
      },
      async run(args, call) {
        const parsed = editArgsSchema.safeParse(args);
        if (!parsed.success) {
          return { error: `Invalid contact edit: ${describeIssues(parsed.error)}` };
        }
        const { contactId, name: targetName, ...input } = parsed.data;
        if (!contactId && !targetName) {
          return { error: "Give contactId from find_contact, or the contact name." };
        }
        let prepared: Awaited<ReturnType<typeof prepareEditContact>>;
        try {
          prepared = await prepareEditContact(
            db,
            userId,
            { contactId, name: targetName },
            contactToolInput(input),
            masker,
          );
        } catch (error) {
          if (error instanceof ContactNotFoundError) {
            denyContactLookup(contactId ?? targetName ?? "contact");
            return { error: "Contact not found." };
          }
          throw error;
        }
        if ("error" in prepared) return prepared;
        return propose(
          call.id,
          "edit_contact",
          `Edit contact "${prepared.payload.before.displayName}"`,
          prepared.payload,
        );
      },
    },
    {
      definition: {
        name: "propose_delete_contact",
        description:
          "Propose deleting an address book contact. Nothing is removed until the user approves " +
          "the proposal. Give contactId from find_contact or the contact name.",
        parameters: {
          type: "object",
          properties: {
            contactId: { type: "string", description: "Contact id from find_contact." },
            name: { type: "string", description: "Contact name to find when the id is unknown." },
          },
        },
      },
      async run(args, call) {
        const parsed = deleteArgsSchema.safeParse(args);
        if (!parsed.success) {
          return { error: `Invalid contact delete: ${describeIssues(parsed.error)}` };
        }
        if (!parsed.data.contactId && !parsed.data.name) {
          return { error: "Give contactId from find_contact, or the contact name." };
        }
        let prepared: Awaited<ReturnType<typeof prepareDeleteContact>>;
        try {
          prepared = await prepareDeleteContact(
            db,
            userId,
            {
              contactId: parsed.data.contactId,
              name: parsed.data.name,
            },
            masker,
          );
        } catch (error) {
          if (error instanceof ContactNotFoundError) {
            denyContactLookup(parsed.data.contactId ?? parsed.data.name ?? "contact");
            return { error: "Contact not found." };
          }
          throw error;
        }
        if ("error" in prepared) return prepared;
        return propose(
          call.id,
          "delete_contact",
          `Delete contact "${prepared.payload.before.displayName}"`,
          prepared.payload,
        );
      },
    },
  ];
}

export function createContactsCapability(options: ContactsCapabilityOptions): Capability {
  const vault = options.vault ?? new Vault();
  const privacy = options.mailPrivacy ?? HEADERS_ONLY;
  const ctx: ContactMaskContext = { privacy, vault };
  const restoreAnswer = (text: string) => restore(text, vault).text;
  return {
    name: "contacts",
    proposalTypes: [
      createContactType(options, ctx),
      editContactType(options, ctx),
      deleteContactType(options, ctx),
    ],
    tools: ({ userId, sessionId, registry }) =>
      createContactTools(options, { userId, sessionId, registry }, ctx).map((tool) => ({
        ...tool,
        restoreText: restoreAnswer,
      })),
  };
}
