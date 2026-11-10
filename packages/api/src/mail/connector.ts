import type { MailAttachment, MailProvider } from "@atlas/db/schema/mail";
import {
  ImapFlow,
  type FetchMessageObject,
  type MessageAddressObject,
  type MessageStructureObject,
} from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";

/** `implicit` TLS from the first byte, `starttls` required upgrade, `off` cleartext (local tests only). */
export type Endpoint = { host: string; port: number; tls: "implicit" | "starttls" | "off" };

/** Public endpoints. Both need an app password on a 2FA account. */
export const mailPresets: Record<MailProvider, { imap: Endpoint; smtp: Endpoint }> = {
  gmail: {
    imap: { host: "imap.gmail.com", port: 993, tls: "implicit" },
    smtp: { host: "smtp.gmail.com", port: 465, tls: "implicit" },
  },
  infomaniak: {
    imap: { host: "mail.infomaniak.com", port: 993, tls: "implicit" },
    smtp: { host: "mail.infomaniak.com", port: 465, tls: "implicit" },
  },
};

export type MailConnectionConfig = {
  imap: Endpoint;
  smtp: Endpoint;
  auth: { user: string; pass: string };
};

export type MailFolder = {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
  /** False for pure containers such as Gmail's `[Gmail]`. */
  selectable: boolean;
};

/** Where a folder sync stopped. A changed `uidValidity` means every UID is new again. */
export type MailCursor = { uidValidity: string; lastUid: number; highestModseq?: string };

export type MailAddress = { name?: string; address?: string };

export type MailHeader = {
  uid: number;
  messageId?: string;
  inReplyTo?: string;
  /** Provider thread id (Gmail X-GM-THRID, OBJECTID THREADID). */
  threadId?: string;
  emailId?: string;
  subject?: string;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  date?: string;
  flags: string[];
  /** Gmail labels. Empty elsewhere. */
  labels: string[];
  size?: number;
  /** Parts that are attachments. Metadata only, nothing is downloaded. */
  attachments: MailAttachment[];
};

export type MailChanges = {
  /** New messages, and on CONDSTORE servers also messages whose flags changed. */
  messages: MailHeader[];
  cursor: MailCursor;
  /** True when the cursor was missing or stale and the whole folder was listed. */
  reset: boolean;
};

export type OutgoingMail = {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  /** Fixed Message-ID, so a retried send is the same message to receivers. */
  messageId?: string;
};

export type SentMail = {
  messageId: string;
  accepted: string[];
  rejected: string[];
  /** A copy was stored in the Sent folder over IMAP. */
  savedToSent: boolean;
};

export type SendOptions = {
  /** SMTP alone stores nothing; Gmail files a copy itself, most other servers do not. */
  saveToSent?: boolean;
};

export interface MailConnector {
  listFolders(): Promise<MailFolder[]>;
  fetchChanges(folder: string, cursor: MailCursor | null): Promise<MailChanges>;
  /** Every UID now in the folder. A mirrored UID missing here was expunged. */
  listUids(folder: string): Promise<number[]>;
  /** Raw RFC 822 source, or null when the UID no longer exists. */
  fetchBody(folder: string, uid: number): Promise<Buffer | null>;
  send(mail: OutgoingMail, options?: SendOptions): Promise<SentMail>;
  close(): Promise<void>;
}

/** True for a rejected login on either protocol, which needs a new password, not a retry. */
export function isAuthError(error: unknown): boolean {
  const e = error as { authenticationFailed?: boolean; code?: string } | null;
  return e?.authenticationFailed === true || e?.code === "EAUTH";
}

/**
 * imapflow says only "Command failed"; the server's own reply says why. Drizzle's
 * "Failed query: ..." hides the Postgres reason in `cause`.
 */
export function mailErrorMessage(error: unknown): string {
  const e = error as { message?: string; responseText?: string; cause?: unknown } | null;
  if (e?.message?.startsWith("Failed query:") && e.cause instanceof Error) return e.cause.message;
  const message = e?.message ?? String(error);
  return e?.responseText ? `${message}: ${e.responseText}` : message;
}

const addresses = (list?: MessageAddressObject[]): MailAddress[] =>
  (list ?? []).map(({ name, address }) => ({ name, address }));

/** Walks the MIME tree. A part is an attachment when so marked or when it carries a filename. */
function attachmentsOf(node?: MessageStructureObject): MailAttachment[] {
  if (!node) return [];
  if (node.childNodes?.length) return node.childNodes.flatMap(attachmentsOf);
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (node.disposition?.toLowerCase() !== "attachment" && !filename) return [];
  return [{ partId: node.part ?? "1", filename, contentType: node.type, size: node.size }];
}

function toHeader(message: FetchMessageObject): MailHeader {
  const envelope = message.envelope;
  const date = envelope?.date ?? message.internalDate;
  return {
    uid: message.uid,
    messageId: envelope?.messageId,
    inReplyTo: envelope?.inReplyTo,
    threadId: message.threadId,
    emailId: message.emailId,
    subject: envelope?.subject,
    from: addresses(envelope?.from),
    to: addresses(envelope?.to),
    cc: addresses(envelope?.cc),
    date: date === undefined ? undefined : new Date(date).toISOString(),
    flags: [...(message.flags ?? [])],
    labels: [...(message.labels ?? [])],
    size: message.size,
    attachments: attachmentsOf(message.bodyStructure),
  };
}

/** Logs in over IMAP. The password lives only in this closure, never in a log. */
export async function openMailConnector(config: MailConnectionConfig): Promise<MailConnector> {
  const { tls, ...imapEndpoint } = config.imap;
  const imap = new ImapFlow({
    ...imapEndpoint,
    secure: tls === "implicit",
    doSTARTTLS: tls === "starttls" ? true : tls === "off" ? false : undefined,
    auth: config.auth,
    logger: false,
    disableAutoIdle: true,
  });
  await imap.connect();

  /** The mail is already sent: a failed copy is reported, never thrown. */
  async function appendToSent(raw: Buffer): Promise<boolean> {
    try {
      const sent = (await imap.list()).find((f) => f.specialUse === "\\Sent");
      if (!sent) return false;
      return Boolean(await imap.append(sent.path, raw, ["\\Seen"]));
    } catch {
      return false;
    }
  }

  return {
    async listFolders() {
      const list = await imap.list();
      return list.map(({ path, name, delimiter, specialUse, flags }) => ({
        path,
        name,
        delimiter,
        specialUse,
        selectable: !flags.has("\\Noselect") && !flags.has("\\NonExistent"),
      }));
    },

    async fetchChanges(folder, cursor) {
      const lock = await imap.getMailboxLock(folder, { readOnly: true });
      try {
        const mailbox = imap.mailbox;
        if (!mailbox) throw new Error(`Folder "${folder}" did not open`);
        const uidValidity = String(mailbox.uidValidity);
        const highestModseq = mailbox.highestModseq?.toString();
        const reset = !cursor || cursor.uidValidity !== uidValidity;
        const lastUid = reset ? 0 : cursor.lastUid;

        let messages: MailHeader[] = [];
        if (mailbox.exists > 0) {
          // With CONDSTORE, CHANGEDSINCE returns new and re-flagged messages in one pass.
          const changedSince =
            !reset && cursor.highestModseq && highestModseq
              ? BigInt(cursor.highestModseq)
              : undefined;
          const range = changedSince === undefined ? `${lastUid + 1}:*` : "1:*";
          const fetched = await imap.fetchAll(
            range,
            {
              uid: true,
              flags: true,
              envelope: true,
              internalDate: true,
              size: true,
              threadId: true,
              labels: true,
              bodyStructure: true,
            },
            { uid: true, changedSince },
          );
          // "N:*" always matches the newest message, even when N is past it.
          messages = fetched
            .filter((m) => changedSince !== undefined || m.uid > lastUid)
            .map(toHeader);
        }

        const maxUid = Math.max(lastUid, ...messages.map((m) => m.uid));
        return { messages, reset, cursor: { uidValidity, lastUid: maxUid, highestModseq } };
      } finally {
        lock.release();
      }
    },

    async listUids(folder) {
      const lock = await imap.getMailboxLock(folder, { readOnly: true });
      try {
        return (await imap.search({ all: true }, { uid: true })) || [];
      } finally {
        lock.release();
      }
    },

    async fetchBody(folder, uid) {
      const lock = await imap.getMailboxLock(folder, { readOnly: true });
      try {
        const message = await imap.fetchOne(String(uid), { source: true }, { uid: true });
        return message ? (message.source ?? null) : null;
      } finally {
        lock.release();
      }
    },

    async send(mail, { saveToSent = false } = {}) {
      const { tls, ...smtpEndpoint } = config.smtp;
      const transport = nodemailer.createTransport({
        ...smtpEndpoint,
        secure: tls === "implicit",
        requireTLS: tls === "starttls",
        ignoreTLS: tls === "off",
        auth: config.auth,
      });
      // Built once, so the copy in Sent is byte for byte what the receivers got.
      const message = new MailComposer(mail).compile();
      const raw = await message.build();
      try {
        const info = await transport.sendMail({
          envelope: { from: mail.from, to: [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])] },
          raw,
        });
        const list = (value: unknown) =>
          ((value as (string | { address: string })[]) ?? []).map((a) =>
            typeof a === "string" ? a : a.address,
          );
        return {
          messageId: message.messageId(),
          accepted: list(info.accepted),
          rejected: list(info.rejected),
          savedToSent: saveToSent && (await appendToSent(raw)),
        };
      } finally {
        transport.close();
      }
    },

    async close() {
      await imap.logout().catch(() => imap.close());
    },
  };
}
