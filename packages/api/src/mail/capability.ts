import type { Database } from "@atlas/db";
import { mailAccounts } from "@atlas/db/schema/mail";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { Capability, ProposalType } from "../capabilities/types";
import { MailAccountNotFoundError, withMailAccount } from "./accounts";
import type { MailConnectionConfig, MailConnector } from "./connector";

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
function sendEmailType({ db, encryptionKey: key, open }: MailCapabilityOptions): ProposalType {
  return {
    actionType: "send_email",
    schema: sendEmailSchema,
    preview: previewEmail,
    auditResult: () => undefined,
    async execute(payload, proposal) {
      const parsed = sendEmailSchema.safeParse(payload);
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

export function createMailCapability(options: MailCapabilityOptions): Capability {
  return {
    name: "mail",
    proposalTypes: [sendEmailType(options)],
  };
}
