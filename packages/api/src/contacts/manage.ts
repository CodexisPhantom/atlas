import type { Database } from "@atlas/db";
import {
  cardAddressBooks,
  cardAccounts,
  contacts,
  type ContactEmail,
  type ContactPhone,
} from "@atlas/db/schema/contacts";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { SafeToolError } from "../errors";
import type { CardAccount } from "./accounts";
import { listCardAccounts, withCardAccount } from "./accounts";
import {
  CardDavError,
  type CardConnectionConfig,
  type CardConnector,
  type ContactCard,
} from "./connector";
import {
  ContactNotFoundError,
  findContactSummary,
  listContacts,
  listMatchingContacts,
  type ContactListItem,
} from "./directory";
import { foldName, normalizeEmail } from "./merge";
import { removeMirrorContact, upsertMirrorContact, withAccountSyncLock } from "./sync";
import type { ContactDraft, ParsedVCard } from "./vcard";

/** A change the agent or a surface asked for before any provider write happens. */
export class ContactChangeError extends SafeToolError {}

const TYPE_TOKEN = /^[A-Za-z0-9-]+$/;
const TYPE_MESSAGE = "Use letters, numbers and hyphens for the type";
const fieldTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .refine((value) => {
    const tokens = value.split(",").map((token) => token.trim()).filter(Boolean);
    return tokens.length > 0 && tokens.every((token) => TYPE_TOKEN.test(token));
  }, TYPE_MESSAGE);

const emailString = z
  .string()
  .trim()
  .max(320)
  .refine((value) => /^[^\s@]+@[^\s@]+$/.test(value), "Expected an email address");

const phoneString = z.string().trim().min(1).max(100);

const emailFieldInput = z.union([
  emailString.transform((value) => ({ value })),
  z.object({
    value: emailString,
    type: fieldTypeSchema.optional(),
  }),
]);

const phoneFieldInput = z.union([
  phoneString.transform((value) => ({ value })),
  z.object({
    value: phoneString,
    type: fieldTypeSchema.optional(),
  }),
]);

/** Fields accepted from the contacts form and from chat tools. */
export const contactInputSchema = z.object({
  displayName: z.string().trim().max(500).nullable().optional(),
  firstName: z.string().trim().max(200).nullable().optional(),
  lastName: z.string().trim().max(200).nullable().optional(),
  organization: z.string().trim().max(500).nullable().optional(),
  emails: z.array(emailFieldInput).max(50).optional(),
  phones: z.array(phoneFieldInput).max(50).optional(),
  notes: z.string().trim().max(10_000).nullable().optional(),
});

export type ContactInput = z.infer<typeof contactInputSchema>;

const snapshotFieldSchema = z.object({
  value: z.string().trim().min(1).max(320),
  type: fieldTypeSchema.optional(),
});

/** The stored shape of a synced contact: provider data can exceed the write limits. */
const storedFieldSchema = z.object({
  value: z.string(),
  type: z.string().optional(),
});

export const storedContactSnapshotSchema = z.object({
  displayName: z.string().min(1),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  organization: z.string().nullable(),
  emails: z.array(storedFieldSchema),
  phones: z.array(storedFieldSchema),
  notes: z.string().nullable(),
});

/** The write shape of a contact on both sides of a proposal. */
export const contactSnapshotSchema = z.object({
  displayName: z.string().trim().min(1).max(500),
  firstName: z.string().trim().max(200).nullable(),
  lastName: z.string().trim().max(200).nullable(),
  organization: z.string().trim().max(500).nullable(),
  emails: z.array(snapshotFieldSchema).max(50),
  phones: z.array(snapshotFieldSchema).max(50),
  notes: z.string().trim().max(10_000).nullable(),
});

export type ContactSnapshot = z.infer<typeof storedContactSnapshotSchema>;

const writeFieldSchemas = {
  displayName: contactSnapshotSchema.shape.displayName,
  firstName: contactSnapshotSchema.shape.firstName,
  lastName: contactSnapshotSchema.shape.lastName,
  organization: contactSnapshotSchema.shape.organization,
  emails: contactSnapshotSchema.shape.emails,
  phones: contactSnapshotSchema.shape.phones,
  notes: contactSnapshotSchema.shape.notes,
};
const snapshotFieldKeys = Object.keys(writeFieldSchemas) as (keyof ContactSnapshot)[];

function fieldValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => fieldValueEqual(item, b[index]));
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => fieldValueEqual(left[key], right[key]));
  }
  return false;
}

function writeLimitIssues(
  before: ContactSnapshot | null,
  after: ContactSnapshot,
): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  for (const key of snapshotFieldKeys) {
    if (before && fieldValueEqual(before[key], after[key])) continue;
    const parsed = writeFieldSchemas[key].safeParse(after[key]);
    if (parsed.success) continue;
    for (const issue of parsed.error.issues) {
      issues.push({
        path: ["after", key, ...issue.path.map(String)],
        message: issue.message,
      });
    }
  }
  return issues;
}

function describeIssueList(issues: readonly { path: string[]; message: string }[]): string {
  return issues.map((issue) => issue.path.join(".") + " " + issue.message).join("; ");
}

export const createContactSchema = z.object({
  accountId: z.string().min(1),
  addressBook: z.string().min(1).optional(),
  before: z.null(),
  after: contactSnapshotSchema,
});

export const editContactSchema = z
  .object({
    cardId: z.string().min(1),
    before: storedContactSnapshotSchema,
    after: storedContactSnapshotSchema,
  })
  .superRefine((value, ctx) => {
    for (const issue of writeLimitIssues(value.before, value.after)) {
      ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
    }
  });

export const deleteContactSchema = z.object({
  cardId: z.string().min(1),
  before: storedContactSnapshotSchema,
  after: z.null(),
});

export type CreateContactPayload = z.infer<typeof createContactSchema>;
export type EditContactPayload = z.infer<typeof editContactSchema>;
export type DeleteContactPayload = z.infer<typeof deleteContactSchema>;

export type ContactActionResult = {
  id: string;
  displayName: string;
  firstName: string | null;
  lastName: string | null;
  organization: string | null;
  emails: ContactEmail[];
  phones: ContactPhone[];
  notes: string | null;
  deleted?: boolean;
};

export type ContactExecutorOptions = {
  db: Database;
  encryptionKey: Uint8Array;
  /** Test seam: opens a connector instead of dialing the provider. */
  open?: (config: CardConnectionConfig) => Promise<CardConnector>;
};

type CardRow = {
  id: string;
  accountId: string;
  addressBook: string;
  externalId: string;
  etag: string | null;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  organization: string | null;
  emails: ContactEmail[];
  phones: ContactPhone[];
  notes: string | null;
};

const cardColumns = {
  id: contacts.id,
  accountId: contacts.accountId,
  addressBook: contacts.addressBook,
  externalId: contacts.externalId,
  etag: contacts.etag,
  displayName: contacts.displayName,
  firstName: contacts.firstName,
  lastName: contacts.lastName,
  organization: contacts.organization,
  emails: contacts.emails,
  phones: contacts.phones,
  notes: contacts.notes,
};

const cleanText = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function normalizeFields(
  fields: readonly { value: string; type?: string | null }[] | undefined,
  fallback: readonly { value: string; type?: string }[],
): { value: string; type?: string }[] {
  if (fields === undefined) {
    return fallback.map((field) => ({ ...field }));
  }
  const seen = new Set<string>();
  const out: { value: string; type?: string }[] = [];
  for (const field of fields) {
    const value = field.value.trim();
    if (!value) continue;
    const type = field.type?.trim().toLowerCase() || undefined;
    const key = `${value.toLowerCase()}\u0000${type ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(type ? { value, type } : { value });
  }
  return out;
}

function normalizeInput(
  input: ContactInput,
  base: ContactSnapshot | null,
): ContactSnapshot {
  const firstName =
    input.firstName === undefined ? (base?.firstName ?? null) : cleanText(input.firstName);
  const lastName =
    input.lastName === undefined ? (base?.lastName ?? null) : cleanText(input.lastName);
  const organization =
    input.organization === undefined
      ? (base?.organization ?? null)
      : cleanText(input.organization);
  const notes = input.notes === undefined ? (base?.notes ?? null) : cleanText(input.notes);
  const emails = normalizeFields(input.emails, base?.emails ?? []);
  const phones = normalizeFields(input.phones, base?.phones ?? []);
  const explicitName = input.displayName === undefined ? undefined : cleanText(input.displayName);
  const explicitCleared = input.displayName !== undefined && explicitName === null;
  const baseDisplay = cleanText(base?.displayName);
  const oldCombined = [base?.firstName, base?.lastName].filter(Boolean).join(" ").trim();
  const derivedName = [firstName, lastName].filter(Boolean).join(" ").trim();
  const shouldDerive =
    !baseDisplay || explicitCleared || (input.displayName === undefined && baseDisplay === oldCombined);
  const autoName = derivedName || emails[0]?.value || (explicitCleared ? null : baseDisplay);
  const displayName = explicitName ?? (shouldDerive ? autoName : baseDisplay);
  if (!displayName) throw new ContactChangeError("A contact needs a name or an email address.");
  return { displayName, firstName, lastName, organization, emails, phones, notes };
}

function snapshotFromRow(row: CardRow): ContactSnapshot {
  const displayName =
    row.displayName?.trim() ||
    [row.firstName, row.lastName].filter(Boolean).join(" ").trim() ||
    row.emails[0]?.value ||
    row.externalId;
  return storedContactSnapshotSchema.parse({
    displayName,
    firstName: row.firstName,
    lastName: row.lastName,
    organization: row.organization,
    emails: row.emails,
    phones: row.phones,
    notes: row.notes,
  });
}

async function loadCardById(db: Database, userId: string, cardId: string): Promise<CardRow | null> {
  const [row] = await db
    .select(cardColumns)
    .from(contacts)
    .innerJoin(cardAccounts, eq(cardAccounts.id, contacts.accountId))
    .where(and(eq(contacts.id, cardId), eq(cardAccounts.userId, userId)));
  return row ?? null;
}

/** Accepts a contacts.id or a `card-<id>` page id; mail-only people have no card. */
export async function resolveEditableCard(
  db: Database,
  userId: string,
  id: string,
): Promise<CardRow> {
  const trimmed = id.trim();
  if (!trimmed) throw new ContactNotFoundError();
  if (trimmed.startsWith("mail-")) {
    throw new ContactChangeError(
      "This contact comes from mail history and has no address book entry to change.",
    );
  }
  const cardId = trimmed.startsWith("card-") ? trimmed.slice("card-".length) : trimmed;
  const row = await loadCardById(db, userId, cardId);
  if (!row) throw new ContactNotFoundError();
  return row;
}

function pickUniqueContact(
  items: readonly ContactListItem[],
  query: string,
): ContactListItem | "ambiguous" {
  if (items.length === 1) return items[0]!;
  const email = normalizeEmail(query);
  if (email.includes("@")) {
    const exact = items.filter((item) =>
      item.emails.some((candidate) => normalizeEmail(candidate) === email),
    );
    if (exact.length === 1) return exact[0]!;
  }
  const folded = foldName(query);
  if (folded) {
    const exact = items.filter((item) => foldName(item.displayName) === folded);
    if (exact.length === 1) return exact[0]!;
  }
  return "ambiguous";
}

export type ContactMasker = {
  item(item: ContactListItem): ContactListItem;
  text(text: string): string;
};

function candidateLabel(item: ContactListItem): string {
  const email = item.emails[0];
  return email ? `${item.displayName} <${email}> (${item.id})` : `${item.displayName} (${item.id})`;
}

function ambiguousError(
  query: string,
  page: { items: ContactListItem[]; total: number },
  mask?: ContactMasker,
): string {
  const more = page.total > page.items.length ? ` and ${page.total - page.items.length} more` : "";
  const shownQuery = mask ? mask.text(query) : query;
  const labels = page.items
    .slice(0, 5)
    .map((item) => candidateLabel(mask ? mask.item(item) : item));
  return `Several contacts match "${shownQuery}": ${labels.join(", ")}${more}. Ask the user which one.`;
}

function ambiguousCardError(item: ContactListItem, mask?: ContactMasker): string {
  const shown = mask ? mask.item(item) : item;
  return `"${shown.displayName}" has several address book entries: ${item.cardIds.join(", ")}. Ask the user which entry to use.`;
}

export async function findContactsForChat(
  db: Database,
  userId: string,
  opts: { query?: string; limit?: number },
): Promise<{ items: ContactListItem[]; total: number }> {
  const page = await listContacts(db, userId, {
    query: opts.query?.trim() || undefined,
    limit: opts.limit ?? 10,
  });
  return { items: page.items, total: page.total };
}

async function resolveContactTarget(
  db: Database,
  userId: string,
  target: { contactId?: string; name?: string },
  mask?: ContactMasker,
): Promise<CardRow> {
  const contactId = target.contactId?.trim();
  if (contactId) {
    if (contactId.startsWith("card-") || contactId.startsWith("mail-")) {
      const summary = await findContactSummary(db, userId, contactId);
      if (summary) {
        const shown = mask ? mask.item(summary) : summary;
        if (summary.cardIds.length === 0) {
          throw new ContactChangeError(
            `"${shown.displayName}" is known only from mail history and has no address book entry.`,
          );
        }
        if (summary.cardIds.length > 1) {
          throw new ContactChangeError(ambiguousCardError(summary, mask));
        }
        const row = await loadCardById(db, userId, summary.cardIds[0]!);
        if (!row) throw new ContactNotFoundError();
        return row;
      }
    }
    return resolveEditableCard(db, userId, contactId);
  }
  const query = target.name?.trim();
  if (!query) throw new ContactChangeError("Give a contact id or a name.");
  const items = await listMatchingContacts(db, userId, query);
  const shownQuery = mask ? mask.text(query) : query;
  if (items.length === 0) throw new ContactChangeError(`No contact matches "${shownQuery}".`);
  const chosen = pickUniqueContact(items, query);
  if (chosen === "ambiguous") {
    throw new ContactChangeError(ambiguousError(query, { items, total: items.length }, mask));
  }
  if (chosen.cardIds.length === 0) {
    const shown = mask ? mask.item(chosen) : chosen;
    throw new ContactChangeError(
      `"${shown.displayName}" is known only from mail history and has no address book entry.`,
    );
  }
  if (chosen.cardIds.length > 1) {
    throw new ContactChangeError(ambiguousCardError(chosen, mask));
  }
  const row = await loadCardById(db, userId, chosen.cardIds[0]!);
  if (!row) throw new ContactNotFoundError();
  return row;
}

/** Resolves a name used as a mail recipient. Returns null when no contact matches. */
export async function resolveRecipientEmail(
  db: Database,
  userId: string,
  value: string,
  mask?: ContactMasker,
): Promise<{ email: string } | { error: string } | null> {
  const query = value.trim();
  if (!query || query.includes("@")) return null;
  const items = await listMatchingContacts(db, userId, query);
  if (items.length === 0) return null;
  const chosen = pickUniqueContact(items, query);
  if (chosen === "ambiguous") {
    return { error: ambiguousError(query, { items, total: items.length }, mask) };
  }
  const shown = mask ? mask.item(chosen) : chosen;
  if (chosen.emails.length === 0) {
    return { error: `The contact "${shown.displayName}" has no email address.` };
  }
  if (chosen.emails.length > 1) {
    const addresses = mask ? chosen.emails.map((email) => mask.text(email)) : chosen.emails;
    return {
      error: `The contact "${shown.displayName}" has several email addresses: ${addresses.join(", ")}. Ask the user which one to use.`,
    };
  }
  return { email: chosen.emails[0]! };
}

async function resolveCreateAccount(
  db: Database,
  userId: string,
  accountId: string | undefined,
): Promise<CardAccount> {
  const accounts = await listCardAccounts(db, userId);
  if (accountId?.trim()) {
    const account = accounts.find((candidate) => candidate.id === accountId.trim());
    if (!account) throw new ContactChangeError("Address book account not found.");
    if (!account.enabled) throw new ContactChangeError("Address book account is disabled.");
    return account;
  }
  const enabled = accounts.filter((account) => account.enabled);
  if (enabled.length === 0) {
    throw new ContactChangeError(
      "No address book account is connected. Add one in Connectors first.",
    );
  }
  if (enabled.length > 1) {
    throw new ContactChangeError(
      `Several address book accounts are connected: ${enabled
        .map((account) => account.username)
        .join(", ")}. Ask the user which one to use.`,
    );
  }
  return enabled[0]!;
}

async function defaultAddressBook(db: Database, accountId: string): Promise<string | undefined> {
  const books = await db
    .select({ href: cardAddressBooks.href, name: cardAddressBooks.name })
    .from(cardAddressBooks)
    .where(eq(cardAddressBooks.accountId, accountId))
    .orderBy(cardAddressBooks.name, cardAddressBooks.href);
  if (books.length === 0) return undefined;
  const chosen = books.find((book) => /^contacts$/i.test(book.name.trim())) ?? books[0];
  if (!chosen) return undefined;
  return chosen.href;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" "))
    .join("; ");
}

export function parseContactInput(raw: unknown): { data: ContactInput } | { error: string } {
  const parsed = contactInputSchema.safeParse(raw ?? {});
  if (!parsed.success) return { error: `Invalid contact: ${describeIssues(parsed.error)}` };
  return { data: parsed.data };
}

export async function prepareCreateContact(
  db: Database,
  userId: string,
  input: ContactInput & { accountId?: string; addressBook?: string },
): Promise<{ payload: CreateContactPayload } | { error: string }> {
  try {
    const after = contactSnapshotSchema.parse(normalizeInput(input, null));
    const account = await resolveCreateAccount(db, userId, input.accountId);
    const providedBook = input.addressBook?.trim();
    if (providedBook) {
      const [book] = await db
        .select({ href: cardAddressBooks.href })
        .from(cardAddressBooks)
        .where(
          and(eq(cardAddressBooks.accountId, account.id), eq(cardAddressBooks.href, providedBook)),
        );
      if (!book) throw new ContactChangeError("Address book not found on this account.");
    }
    const addressBook = providedBook || (await defaultAddressBook(db, account.id));
    return {
      payload: {
        accountId: account.id,
        ...(addressBook ? { addressBook } : {}),
        before: null,
        after,
      },
    };
  } catch (error) {
    if (error instanceof ContactChangeError) return { error: error.message };
    if (error instanceof z.ZodError) return { error: `Invalid contact: ${describeIssues(error)}` };
    throw error;
  }
}

export async function prepareEditContact(
  db: Database,
  userId: string,
  target: { contactId?: string; name?: string } | string,
  input: ContactInput,
  mask?: ContactMasker,
): Promise<{ payload: EditContactPayload } | { error: string }> {
  try {
    const row =
      typeof target === "string"
        ? await resolveEditableCard(db, userId, target)
        : await resolveContactTarget(db, userId, target, mask);
    const before = snapshotFromRow(row);
    const after = storedContactSnapshotSchema.parse(normalizeInput(input, before));
    const issues = writeLimitIssues(before, after);
    if (issues.length > 0) {
      return { error: `Invalid contact: ${describeIssueList(issues)}` };
    }
    if (fieldValueEqual(before, after)) {
      throw new ContactChangeError("No changes to save.");
    }
    return { payload: { cardId: row.id, before, after } };
  } catch (error) {
    if (error instanceof ContactChangeError) return { error: error.message };
    if (error instanceof z.ZodError) return { error: `Invalid contact: ${describeIssues(error)}` };
    throw error;
  }
}

export async function prepareDeleteContact(
  db: Database,
  userId: string,
  target: { contactId?: string; name?: string } | string,
  mask?: ContactMasker,
): Promise<{ payload: DeleteContactPayload } | { error: string }> {
  try {
    const row =
      typeof target === "string"
        ? await resolveEditableCard(db, userId, target)
        : await resolveContactTarget(db, userId, target, mask);
    return { payload: { cardId: row.id, before: snapshotFromRow(row), after: null } };
  } catch (error) {
    if (error instanceof ContactChangeError) return { error: error.message };
    if (error instanceof z.ZodError) return { error: `Invalid contact: ${describeIssues(error)}` };
    throw error;
  }
}

function snapshotToCreateDraft(snapshot: ContactSnapshot): ContactDraft {
  return {
    displayName: snapshot.displayName,
    firstName: snapshot.firstName ?? undefined,
    lastName: snapshot.lastName ?? undefined,
    organization: snapshot.organization ?? undefined,
    emails: snapshot.emails,
    phones: snapshot.phones,
    notes: snapshot.notes ?? undefined,
  };
}

function snapshotToUpdateDraft(snapshot: ContactSnapshot): ContactDraft {
  return {
    displayName: snapshot.displayName,
    firstName: snapshot.firstName ?? "",
    lastName: snapshot.lastName ?? "",
    organization: snapshot.organization ?? "",
    emails: snapshot.emails,
    phones: snapshot.phones,
    notes: snapshot.notes ?? "",
  };
}

function resultFromCard(id: string, card: ParsedVCard | ContactSnapshot): ContactActionResult {
  return {
    id,
    displayName: card.displayName ?? "",
    firstName: card.firstName ?? null,
    lastName: card.lastName ?? null,
    organization: card.organization ?? null,
    emails: card.emails.map((field) => ({ ...field })),
    phones: card.phones.map((field) => ({ ...field })),
    notes: card.notes ?? null,
  };
}

function newContactHref(addressBook: string, uid: string): string {
  const url = new URL(addressBook, "https://atlas.invalid/");
  const prefix = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return `${prefix}${encodeURIComponent(uid)}.vcf${url.search}`;
}

async function pickAddressBook(connector: CardConnector): Promise<string> {
  const books = await connector.listAddressBooks();
  if (books.length === 0) throw new CardDavError("No address book found on the account");
  const preferred =
    books.find((book) => /^contacts$/i.test(book.name.trim())) ??
    books.toSorted((a, b) => a.href.localeCompare(b.href))[0];
  if (!preferred) throw new CardDavError("No address book found on the account");
  return preferred.href;
}

export async function executeCreateContact(
  options: ContactExecutorOptions,
  payload: CreateContactPayload,
  proposalId: string,
  userId: string,
): Promise<ContactActionResult> {
  const { db, encryptionKey: key, open } = options;
  const { result } = await withAccountSyncLock(payload.accountId, () =>
    withCardAccount(
      db,
      key,
      payload.accountId,
      userId,
      async (connector, account) => {
        const addressBook = payload.addressBook ?? (await pickAddressBook(connector));
        let card: ContactCard;
        try {
          card = await connector.createContact(addressBook, snapshotToCreateDraft(payload.after), proposalId);
        } catch (error) {
          if (error instanceof CardDavError && error.status === 412) {
            const existing = await connector.fetchContact(newContactHref(addressBook, proposalId));
            if (!existing) throw error;
            card = existing;
          } else {
            throw error;
          }
        }
        const saved = await upsertMirrorContact(db, account, addressBook, card);
        if (!saved) throw new Error("Contact was written to the address book but not mirrored");
        return resultFromCard(saved.id, card);
      },
      open,
    ),
  );
  return result;
}

const conflictMessage = "Contact changed since this proposal was created. Create a new proposal.";

function assertUnchanged(row: CardRow, before: ContactSnapshot): void {
  if (!fieldValueEqual(snapshotFromRow(row), before)) throw new ContactChangeError(conflictMessage);
}

async function providerConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CardDavError && error.status === 412) {
      throw new ContactChangeError(
        "Contact changed on the server since it was synced. Create a new proposal.",
      );
    }
    throw error;
  }
}

export async function executeEditContact(
  options: ContactExecutorOptions,
  payload: EditContactPayload,
  userId: string,
): Promise<ContactActionResult> {
  const { db, encryptionKey: key, open } = options;
  const initial = await loadCardById(db, userId, payload.cardId);
  if (!initial) throw new ContactNotFoundError();
  const { result } = await withAccountSyncLock(initial.accountId, async () => {
    const row = await loadCardById(db, userId, payload.cardId);
    if (!row) throw new ContactNotFoundError();
    assertUnchanged(row, payload.before);
    return withCardAccount(
      db,
      key,
      row.accountId,
      userId,
      async (connector, account) => {
        const updated = await providerConflict(() =>
          connector.updateContact(
            row.externalId,
            snapshotToUpdateDraft(payload.after),
            row.etag ?? undefined,
          ),
        );
        const saved = await upsertMirrorContact(db, account, row.addressBook, updated);
        return resultFromCard(saved?.id ?? row.id, updated);
      },
      open,
    );
  });
  return result;
}

export async function executeDeleteContact(
  options: ContactExecutorOptions,
  payload: DeleteContactPayload,
  userId: string,
): Promise<ContactActionResult> {
  const { db, encryptionKey: key, open } = options;
  const initial = await loadCardById(db, userId, payload.cardId);
  if (!initial) throw new ContactNotFoundError();
  const { result } = await withAccountSyncLock(initial.accountId, async () => {
    const row = await loadCardById(db, userId, payload.cardId);
    if (!row) throw new ContactNotFoundError();
    assertUnchanged(row, payload.before);
    return withCardAccount(
      db,
      key,
      row.accountId,
      userId,
      async (connector, account) => {
        await providerConflict(() => connector.deleteContact(row.externalId, row.etag ?? undefined));
        await removeMirrorContact(db, account, row.externalId);
        return {
          ...resultFromCard(row.id, snapshotFromRow(row)),
          deleted: true,
        };
      },
      open,
    );
  });
  return result;
}
