import type { AIProvider } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { encryptSecret } from "@atlas/db/secret";
import { mailThreads } from "@atlas/db/schema/mail";
import { PRIVACY_RULES, restore, UNTRUSTED_RULES, type Vault } from "@atlas/privacy";
import { eq } from "drizzle-orm";

import { createProposal, type Proposal } from "../approvals/service";
import { CapabilityRegistry } from "../capabilities/registry";
import { SafeToolError } from "../errors";
import { getThread } from "./inbox";
import { frameToolInstructions, prepareDraftInstructions } from "./instructions";
import type { MailPrivacyConfig } from "./privacy-config";
import { sendEmailType } from "./proposal";
import {
  ask,
  headersPrompt,
  MAX_MESSAGES,
  openVault,
  pseudonymizedPrompt,
  vaultAad,
} from "./triage";
import { metered } from "../metered";

export const draftTones = ["neutral", "friendly", "formal", "direct"] as const;
export const draftLengths = ["short", "medium", "long"] as const;

export type DraftOptions = {
  tone: (typeof draftTones)[number];
  length: (typeof draftLengths)[number];
  /** Free-form steer from the user, e.g. "decline politely". */
  instructions?: string;
  privacy: MailPrivacyConfig;
  /** App ENCRYPTION_KEY, seals the per-thread vault. */
  key: Uint8Array;
  actor?: Proposal["actor"];
  /** Replaying the same chat tool call maps to the same proposal. */
  idempotencyKey?: string;
  /** Session vault when called from chat, so placeholders translate without plaintext. */
  sessionVault?: Vault;
};

const lengthGuide = {
  short: "1 to 2 sentences",
  medium: "one short paragraph",
  long: "2 to 3 paragraphs",
} as const;

const systemFor = ({ tone, length, privacy }: Pick<DraftOptions, "tone" | "length" | "privacy">) =>
  `You draft a reply to an email thread for the user, who will review it before it is sent.
Write only the body of the reply as plain text: no subject line, no quoted original, no preamble or explanation.
Tone: ${tone}. Length: ${lengthGuide[length]}. Write in the language of the last message.
Do not invent facts, dates, amounts or commitments the thread does not contain; leave them out instead.

${
  privacy.content === "headers"
    ? "You only see the headers of each message (sender, subject, date), never the body. Write a short, generic reply and do not pretend to know the content."
    : PRIVACY_RULES
}

${UNTRUSTED_RULES}`;

const addresses = (parties: { address?: string }[]) => parties.flatMap((p) => p.address ?? []);

/** "Re: " once, whatever case the subject already has it in. */
const replySubject = (subject: string) => (/^re:\s/i.test(subject) ? subject : `Re: ${subject}`);

/**
 * Asks the model for a reply to the thread and files it as a pending `send_email` proposal.
 * Privacy follows triage: `headers` sends headers only, `pseudonymized` masks bodies and
 * the user's instructions, then restores the real values locally. A placeholder the vault
 * does not know is a model invention: nothing is proposed. Mail text is never logged.
 */
export async function draftReply(
  db: Database,
  ai: AIProvider,
  userId: string,
  threadId: string,
  {
    tone,
    length,
    instructions,
    privacy,
    key,
    actor = "user",
    idempotencyKey,
    sessionVault,
  }: DraftOptions,
): Promise<Proposal> {
  const detail = await getThread(db, userId, threadId);
  const [threadRow] = await db
    .select({ vault: mailThreads.vault })
    .from(mailThreads)
    .where(eq(mailThreads.id, threadId));
  const messages = detail.messages;
  const last = messages.at(-1);
  if (!last) throw new SafeToolError("Thread has no message to reply to");
  const recent = messages.slice(-MAX_MESSAGES);
  const thread = { id: threadId, subject: detail.subject, vault: threadRow?.vault ?? null };

  let prompt: string;
  let vault;
  if (privacy.content === "headers") {
    prompt = headersPrompt(thread.subject, recent);
    if (instructions) {
      if (sessionVault && !restore(instructions, sessionVault).ok) {
        throw new SafeToolError("The instructions used a placeholder that was never given");
      }
      prompt += frameToolInstructions(instructions);
    }
  } else {
    vault = openVault(thread, key);
    prompt = await pseudonymizedPrompt(thread.subject, recent, vault, privacy);
    if (instructions) {
      const prepared = await prepareDraftInstructions(instructions, {
        privacy,
        targetVault: vault,
        sourceVault: sessionVault,
      });
      prompt += frameToolInstructions(prepared);
    }
  }

  let text = (
    await ask(
      metered(ai, db, userId, "draft"),
      systemFor({ tone, length, privacy }),
      prompt,
      `mail:${threadId}:draft`,
    )
  ).trim();
  if (vault) {
    const restored = restore(text, vault);
    if (!restored.ok) throw new SafeToolError("The model used a placeholder it was never given");
    text = restored.text;
    await db
      .update(mailThreads)
      .set({ vault: encryptSecret(JSON.stringify(vault.toJSON()), key, vaultAad(threadId)) })
      .where(eq(mailThreads.id, threadId));
  }
  if (!text) throw new SafeToolError("The model returned an empty reply");

  const sender = last.from[0];
  // The user's own message last: answer the people it was sent to.
  const own = sender?.address?.toLowerCase() === detail.accountEmail.toLowerCase();
  const to = own ? addresses(last.to) : addresses(last.from);
  if (to.length === 0) throw new SafeToolError("The last message has no address to reply to");
  const subject = replySubject(thread.subject ?? last.subject ?? "");

  return createProposal(
    db,
    {
      userId,
      actor,
      actionType: "send_email",
      summary: `Reply to ${own ? to[0] : (sender?.name ?? sender?.address)}: ${subject}`.slice(
        0,
        500,
      ),
      idempotencyKey: idempotencyKey ?? `send_email:${threadId}:${crypto.randomUUID()}`,
      payload: {
        accountId: detail.accountId,
        threadId,
        from: detail.accountEmail,
        to,
        cc: [],
        subject,
        text,
        ...(last.messageId ? { inReplyTo: last.messageId } : {}),
        references: [last.inReplyTo, last.messageId].flatMap((id) => id ?? []),
      },
    },
    new CapabilityRegistry([
      { name: "mail", proposalTypes: [sendEmailType({ db, encryptionKey: key })] },
    ]),
  );
}
