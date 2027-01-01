import type { Database } from "@atlas/db";
import { mailAccounts } from "@atlas/db/schema/mail";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { ProposalType } from "../capabilities/types";
import { resolveRecipientEmail, type ContactMasker } from "../contacts/manage";
import { listMailAccounts, MailAccountNotFoundError, withMailAccount } from "./accounts";
import type { MailConnectionConfig, MailConnector } from "./connector";
import { hasUnresolvedPlaceholder } from "./instructions";

/** The payload can be edited by the user, so it is checked again at send time. */
export const sendEmailSchema = z.object({
  accountId: z.string().min(1),
  to: z.array(z.email()).min(1).max(50),
  cc: z.array(z.email()).max(50).default([]),
  subject: z.string().trim().min(1).max(998),
  text: z.string().trim().min(1),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).default([]),
});

/**
 * Completes a `send_email` payload written by the model, which cannot know account ids: the
 * sender is `from` (or a known `accountId`), else the user's only enabled account. Returns
 * an error the model can act on instead of a payload that would fail after approval.
 */
export async function prepareEmail(
  db: Database,
  userId: string,
  payload: Record<string, unknown>,
  mask?: ContactMasker,
): Promise<{ payload: Record<string, unknown> } | { error: string }> {
  if (containsPlaceholder(payload)) {
    return { error: "The email payload contains an unresolved placeholder." };
  }
  const accounts = (await listMailAccounts(db, userId)).filter((account) => account.enabled);
  if (accounts.length === 0) {
    return { error: "No mail account can send. Ask the user to connect or enable one." };
  }
  const from = typeof payload.from === "string" ? payload.from.toLowerCase() : undefined;
  const account = from
    ? accounts.find((candidate) => candidate.email.toLowerCase() === from)
    : (accounts.find((candidate) => candidate.id === payload.accountId) ??
      (accounts.length === 1 ? accounts[0] : undefined));
  if (!account) {
    const addresses = accounts.map((candidate) => candidate.email).join(", ");
    return { error: `Set \`from\` to one of: ${addresses}. Ask the user if it is unclear.` };
  }
  let completed: Record<string, unknown> = {
    ...payload,
    accountId: account.id,
    from: account.email,
  };
  for (const key of ["to", "cc"] as const) {
    const resolved = await resolveRecipients(db, userId, completed[key], mask);
    if ("error" in resolved) return { error: resolved.error };
    completed = { ...completed, [key]: resolved.value };
  }
  const parsed = sendEmailSchema.safeParse(completed);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`);
    return { error: `Invalid email payload: ${issues.join("; ")}` };
  }
  return { payload: completed };
}

/** Turns a contact name in a recipient list into its address; ambiguous names ask the user. */
async function resolveRecipients(
  db: Database,
  userId: string,
  value: unknown,
  mask?: ContactMasker,
): Promise<{ value: unknown } | { error: string }> {
  if (!Array.isArray(value)) return { value };
  const resolved: unknown[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim() && !entry.includes("@")) {
      const contact = await resolveRecipientEmail(db, userId, entry, mask);
      if (contact && "error" in contact) return contact;
      if (contact) {
        resolved.push(contact.email);
        continue;
      }
      const shown = entry.trim();
      return {
        error: `No contact matches "${mask ? mask.text(shown) : shown}". Ask the user for the email address.`,
      };
    }
    resolved.push(entry);
  }
  return { value: resolved };
}

function containsPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return hasUnresolvedPlaceholder(value);
  if (Array.isArray(value)) return value.some(containsPlaceholder);
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(containsPlaceholder);
  }
  return false;
}

const asText = (value: unknown) => (typeof value === "string" ? value : "");
const asAddresses = (value: unknown) =>
  (Array.isArray(value) ? value : typeof value === "string" ? [value] : []).filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );

/** Readable queue preview, tolerant of an edited payload that no longer parses. */
function previewEmail(payload: Record<string, unknown>): string {
  const parsed = sendEmailSchema.safeParse(payload);
  const to = parsed.success ? parsed.data.to : asAddresses(payload.to);
  const cc = parsed.success ? parsed.data.cc : asAddresses(payload.cc);
  const subject = parsed.success ? parsed.data.subject : asText(payload.subject);
  const text = parsed.success ? parsed.data.text : asText(payload.text) || asText(payload.body);
  const lines: string[] = [];
  if (to.length) lines.push(`To: ${to.join(", ")}`);
  if (cc.length) lines.push(`Cc: ${cc.join(", ")}`);
  if (subject) lines.push(`Subject: ${subject}`);
  if (text) {
    if (lines.length) lines.push("");
    lines.push(text.length > 280 ? `${text.slice(0, 280)}...` : text);
  }
  return lines.join("\n") || "Send email";
}

export type MailCapabilityOptions = {
  db: Database;
  encryptionKey: Uint8Array;
  /** Test seam: opens a connector instead of dialing the provider. */
  open?: (config: MailConnectionConfig) => Promise<MailConnector>;
};

/**
 * Sends the approved reply from the account's own address. The Message-ID derives from the
 * proposal id, so even a send repeated after a crash is one message to the receivers.
 * Only the outcome is returned: the body never reaches the result or any log.
 */
export function sendEmailType({
  db,
  encryptionKey: key,
  open,
}: MailCapabilityOptions): ProposalType {
  return {
    actionType: "send_email",
    schema: sendEmailSchema,
    preview: previewEmail,
    auditResult: () => undefined,
    async execute(payload, proposal) {
      // Proposals filed without going through the chat tools may name no account yet.
      let complete = payload;
      if (!payload.accountId) {
        const prepared = await prepareEmail(db, proposal.userId, payload);
        if ("error" in prepared) throw new Error(prepared.error);
        complete = prepared.payload;
      }
      const parsed = sendEmailSchema.safeParse(complete);
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!;
        throw new Error(`Invalid email proposal: ${path.join(".")} ${message}`);
      }
      const mail = parsed.data;
      const [account] = await db
        .select({ email: mailAccounts.email, provider: mailAccounts.provider })
        .from(mailAccounts)
        .where(and(eq(mailAccounts.id, mail.accountId), eq(mailAccounts.userId, proposal.userId)));
      if (!account) throw new MailAccountNotFoundError();
      const { result } = await withMailAccount(
        db,
        key,
        mail.accountId,
        proposal.userId,
        (connector) =>
          connector.send(
            {
              from: account.email,
              to: mail.to,
              cc: mail.cc,
              subject: mail.subject,
              text: mail.text,
              inReplyTo: mail.inReplyTo,
              references: mail.references,
              // The sender's own domain: a made-up one such as `.local` reads as spam.
              messageId: `<${proposal.id}@${account.email.split("@")[1]}>`,
            },
            { saveToSent: account.provider !== "gmail" },
          ),
        open,
      );
      return result;
    },
  };
}
