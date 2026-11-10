import type { Database } from "@atlas/db";
import { mailAccounts } from "@atlas/db/schema/mail";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { Executor } from "../approvals/service";
import { MailAccountNotFoundError, withMailAccount } from "./accounts";
import type { MailConnectionConfig, MailConnector } from "./connector";

/** The payload can be edited by the user, so it is checked again at send time. */
const sendEmail = z.object({
  accountId: z.string().min(1),
  to: z.array(z.email()).min(1).max(50),
  cc: z.array(z.email()).max(50).default([]),
  subject: z.string().trim().min(1).max(998),
  text: z.string().trim().min(1),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).default([]),
});

/**
 * Sends the approved reply from the account's own address. The Message-ID derives from the
 * proposal id, so even a send repeated after a crash is one message to the receivers.
 * Only the outcome is returned: the body never reaches the result or any log.
 */
function sendEmailExecutor(
  db: Database,
  key: Uint8Array,
  open?: (config: MailConnectionConfig) => Promise<MailConnector>,
): Executor {
  return async (payload, proposal) => {
    const parsed = sendEmail.safeParse(payload);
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
  };
}

/** Action executors by action type. */
export function createExecutors(
  db: Database,
  key: Uint8Array,
  open?: (config: MailConnectionConfig) => Promise<MailConnector>,
): Record<string, Executor> {
  return { send_email: sendEmailExecutor(db, key, open) };
}
