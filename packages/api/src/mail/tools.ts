import type { AIProvider, Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import {
  mailMessages,
  mailThreads,
  triageCategories,
  type MailParty,
} from "@atlas/db/schema/mail";
import {
  PRIVACY_RULES,
  pseudonymize,
  pseudonymizeAddress,
  restore,
  UNTRUSTED_RULES,
  type Vault,
} from "@atlas/privacy";
import { asc, eq } from "drizzle-orm";

import type { Proposal } from "../approvals/service";
import type { Tool } from "../capabilities/types";
import { metered } from "../metered";
import { draftLengths, draftReply, draftTones } from "./draft";
import {
  getThread,
  listThreads,
  MailThreadNotFoundError,
  type InboxThread,
  type ThreadDetail,
} from "./inbox";
import type { MailPrivacyConfig } from "./privacy-config";
import { searchMail, type SearchResult } from "./search";
import {
  ask,
  cut,
  headersPrompt,
  maskOptions,
  MAX_MESSAGES,
  pseudonymizedPrompt,
} from "./triage";

export type MaskContext = {
  privacy: MailPrivacyConfig;
  vault: Vault;
};

export type MailToolOptions = MaskContext & {
  db: Database;
  userId: string;
  sessionId: string;
  encryptionKey: Uint8Array;
  ai: AIProvider | null;
  embedder: Embedder | null;
};

const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
const asInt = (value: unknown, fallback: number, min: number, max: number) => {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

const toAddress = (p?: MailParty) => (p?.address ? { name: p.name, email: p.address } : undefined);
const toAddresses = (ps: MailParty[]) =>
  ps.flatMap((p) => {
    const address = toAddress(p);
    return address ? [address] : [];
  });
const partyHeader = (p?: MailParty) =>
  p ? (p.name ? `${p.name} <${p.address ?? ""}>` : (p.address ?? "")) : "unknown";

const masked = (ctx: MaskContext) => ctx.privacy.content === "pseudonymized";
const metadataOptions = (ctx: MaskContext) => ({ ...maskOptions(ctx.privacy), clean: false });

async function maskText(text: string, ctx: MaskContext): Promise<string> {
  if (!text) return text;
  return (await pseudonymize({ body: text }, ctx.vault, metadataOptions(ctx))).text;
}

async function maskParty(party: MailParty | undefined, ctx: MaskContext): Promise<string> {
  if (!party) return "unknown";
  if (!masked(ctx)) return partyHeader(party);
  if (party.address) {
    return pseudonymizeAddress({ name: party.name, email: party.address }, ctx.vault, maskOptions(ctx.privacy));
  }
  return party.name ? maskText(party.name, ctx) : "unknown";
}

async function maskParties(parties: MailParty[], ctx: MaskContext): Promise<string[]> {
  return Promise.all(parties.map((party) => maskParty(party, ctx)));
}

const actorAddresses = (message: {
  from: MailParty[];
  to: MailParty[];
  cc: MailParty[];
}) => ({
  from: toAddress(message.from[0]),
  to: toAddresses(message.to),
  cc: toAddresses(message.cc),
});

async function maskBody(
  message: {
    bodyText: string | null;
    snippet?: string | null;
    from: MailParty[];
    to: MailParty[];
    cc: MailParty[];
  },
  ctx: MaskContext,
): Promise<string | undefined> {
  if (!masked(ctx) || ctx.privacy.bodyChars === 0) return undefined;
  const raw = message.bodyText ?? message.snippet ?? null;
  if (!raw) return undefined;
  const result = await pseudonymize(
    { body: raw, ...actorAddresses(message) },
    ctx.vault,
    maskOptions(ctx.privacy),
  );
  return cut(result.text, ctx.privacy.bodyChars);
}

async function maskSubject(
  subject: string | null,
  actor: { from?: { name?: string; email: string }; to?: { name?: string; email: string }[]; cc?: { name?: string; email: string }[] },
  ctx: MaskContext,
): Promise<string | null> {
  if (subject === null) return null;
  if (!masked(ctx)) return subject;
  return (
    await pseudonymize({ body: subject, ...actor }, ctx.vault, metadataOptions(ctx))
  ).text;
}

async function maskThreadSummary(thread: InboxThread, ctx: MaskContext) {
  const subject = await maskSubject(
    thread.subject,
    { from: toAddress(thread.participants[0]) },
    ctx,
  );
  const participants = await maskParties(thread.participants, ctx);
  const snippet =
    masked(ctx) && ctx.privacy.bodyChars !== 0 && thread.snippet
      ? cut(await maskText(thread.snippet, ctx), ctx.privacy.bodyChars)
      : undefined;
  const summary = masked(ctx) && thread.summary ? await maskText(thread.summary, ctx) : undefined;
  return {
    id: thread.id,
    accountId: thread.accountId,
    subject,
    lastMessageAt: thread.lastMessageAt,
    messageCount: thread.messageCount,
    participants,
    unread: thread.unread,
    ...(snippet !== undefined ? { snippet } : {}),
    triageCategory: thread.triageCategory,
    triageScore: thread.triageScore,
    ...(summary !== undefined ? { summary } : {}),
    triagedAt: thread.triagedAt,
  };
}

async function maskThreadDetail(thread: ThreadDetail, ctx: MaskContext) {
  const messages = [];
  for (const message of thread.messages) {
    const actor = actorAddresses(message);
    const body = await maskBody(message, ctx);
    const attachments = masked(ctx)
      ? await Promise.all(
          message.attachments.map(async (attachment) => ({
            ...attachment,
            ...(attachment.filename
              ? { filename: await maskText(attachment.filename, ctx) }
              : {}),
          })),
        )
      : undefined;
    messages.push({
      id: message.id,
      from: await maskParties(message.from, ctx),
      to: await maskParties(message.to, ctx),
      cc: await maskParties(message.cc, ctx),
      date: message.date,
      subject: await maskSubject(message.subject, actor, ctx),
      labels: message.labels,
      ...(body !== undefined ? { body } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    });
  }
  const summary = masked(ctx) && thread.summary ? await maskText(thread.summary, ctx) : undefined;
  return {
    id: thread.id,
    accountId: thread.accountId,
    subject: await maskSubject(
      thread.subject,
      { from: toAddress(thread.messages.at(-1)?.from[0]) },
      ctx,
    ),
    lastMessageAt: thread.lastMessageAt,
    triageCategory: thread.triageCategory,
    triageScore: thread.triageScore,
    ...(summary !== undefined ? { summary } : {}),
    triagedAt: thread.triagedAt,
    messages,
  };
}

async function maskSearchResult(hit: SearchResult, ctx: MaskContext) {
  const { match, ...thread } = hit;
  const summary = await maskThreadSummary(thread, ctx);
  const highlight =
    masked(ctx) && ctx.privacy.bodyChars !== 0 && match.highlight
      ? cut(await maskText(match.highlight, ctx), ctx.privacy.bodyChars)
      : undefined;
  return {
    ...summary,
    match: {
      messageId: match.messageId,
      ...(highlight !== undefined ? { highlight } : {}),
    },
  };
}

const summarySystem = (privacy: MailPrivacyConfig) =>
  `You summarize email threads for one person. Write a short plain-text summary in the language of the last message: who is writing, what they ask or decide, and any date, amount or action. Reply with the summary only and do not invent facts the thread does not contain.
${
  privacy.content === "headers"
    ? "You only see the headers of each message (sender, subject, date), never the body. Summarize what the thread appears to be about from those headers and do not pretend to know the content."
    : PRIVACY_RULES
}

${UNTRUSTED_RULES}`;

async function summarizeThread(
  options: MailToolOptions,
  threadId: string,
  instructions: string | undefined,
) {
  const { db, userId, ai } = options;
  if (!ai) return { error: "AI is not configured (set AI_MODEL and AI_API_KEY)" };
  try {
    await getThread(db, userId, threadId);
    const [thread] = await db.select().from(mailThreads).where(eq(mailThreads.id, threadId));
    const messages = await db
      .select()
      .from(mailMessages)
      .where(eq(mailMessages.threadId, threadId))
      .orderBy(asc(mailMessages.date), asc(mailMessages.uid));
    if (!thread || messages.length === 0) return { error: "Thread has no message to summarize" };
    const recent = messages.slice(-MAX_MESSAGES);
    const ctx: MaskContext = { privacy: options.privacy, vault: options.vault };
    const prompt =
      options.privacy.content === "headers"
        ? headersPrompt(thread.subject, recent)
        : await pseudonymizedPrompt(thread.subject, recent, options.vault, options.privacy);
    const focus = instructions
      ? `\n\nUser focus: ${await maskText(instructions, ctx)}`
      : "";
    const summary = (
      await ask(
        metered(ai, db, userId, "chat"),
        summarySystem(options.privacy),
        `${prompt}${focus}`,
        `mail:${threadId}`,
      )
    ).trim();
    if (!summary) return { error: "The model returned an empty summary" };
    if (!restore(summary, options.vault).ok) {
      return { error: "The model used a placeholder it was never given" };
    }
    const subject = await maskSubject(thread.subject, {}, ctx);
    return { threadId, subject, summary, messages: recent.length };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const maskEmail = async (value: unknown, ctx: MaskContext): Promise<unknown> => {
  if (typeof value !== "string") return value;
  if (!value) return value;
  return pseudonymizeAddress({ email: value }, ctx.vault, maskOptions(ctx.privacy));
};

const emailsOf = (value: unknown): { email: string }[] => {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.filter((item): item is string => typeof item === "string" && item.includes("@")).map((email) => ({ email }));
};

const payloadActors = (payload: Record<string, unknown>) => ({
  from: typeof payload.from === "string" ? { email: payload.from } : undefined,
  to: emailsOf(payload.to),
  cc: emailsOf(payload.cc),
});

async function maskEmailPayload(payload: Record<string, unknown>, ctx: MaskContext) {
  const out: Record<string, unknown> = { ...payload };
  if ("from" in out) out.from = await maskEmail(out.from, ctx);
  for (const field of ["to", "cc"] as const) {
    const value = out[field];
    if (Array.isArray(value)) out[field] = await Promise.all(value.map((item) => maskEmail(item, ctx)));
    else if (typeof value === "string") out[field] = await maskEmail(value, ctx);
  }
  const actors = payloadActors(payload);
  for (const field of ["subject", "text", "body", "html"] as const) {
    if (typeof out[field] === "string") {
      out[field] = (
        await pseudonymize({ body: out[field], ...actors }, ctx.vault, metadataOptions(ctx))
      ).text;
    }
  }
  return out;
}

async function maskResult(value: unknown, ctx: MaskContext): Promise<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const field of ["accepted", "rejected"] as const) {
    if (Array.isArray(out[field])) {
      out[field] = await Promise.all(out[field].map((item) => maskEmail(item, ctx)));
    }
  }
  return out;
}

/** Safe proposal view for chat tools. Mail bodies, addresses and subjects stay masked. */
export async function proposalModelView(proposal: Proposal, ctx: MaskContext) {
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  const actors = payloadActors(payload);
  return {
    id,
    actionType,
    summary: (await pseudonymize({ body: summary, ...actors }, ctx.vault, metadataOptions(ctx))).text,
    payload: await maskEmailPayload(payload, ctx),
    status,
    actor,
    result: await maskResult(result, ctx),
    error,
    createdAt,
  };
}

export function createMailTools(options: MailToolOptions): Tool[] {
  const { db, userId, sessionId, ai, embedder } = options;
  const ctx: MaskContext = { privacy: options.privacy, vault: options.vault };
  const restoreAnswer = (text: string) => restore(text, options.vault).text;
  const threadIdOf = (args: Record<string, unknown>) =>
    asString(args.threadId) ?? asString(args.id);

  const tools: Tool[] = [
    {
      definition: {
        name: "list_mail_threads",
        description:
          "List threads from the local mail mirror, newest first. Filter with participant to find the last thread with a person. Mail text is masked; use read_mail_thread for full messages.",
        parameters: {
          type: "object",
          properties: {
            participant: {
              type: "string",
              description: "Only threads with this name or address in From, To or Cc",
            },
            category: {
              type: "string",
              enum: [...triageCategories],
              description: "Triage category",
            },
            accountId: { type: "string", description: "Only this mail account" },
            scope: {
              type: "string",
              enum: ["inbox", "all"],
              description: "all (default) covers every folder, inbox only messages in INBOX",
            },
            limit: { type: "integer", minimum: 1, maximum: 50, description: "Default 10" },
            cursor: { type: "integer", minimum: 0, description: "nextCursor of the previous page" },
          },
        },
      },
      async run(args) {
        const category = triageCategories.find((candidate) => candidate === args.category);
        const scope = args.scope === "inbox" ? "inbox" : "all";
        const participant = asString(args.participant)?.trim() || undefined;
        const accountId = asString(args.accountId) || undefined;
        const limit = asInt(args.limit, 10, 1, 50);
        const cursor =
          typeof args.cursor === "number" && Number.isInteger(args.cursor) && args.cursor >= 0
            ? args.cursor
            : undefined;
        const page = await listThreads(db, userId, {
          category,
          accountId,
          participant,
          scope,
          limit,
          cursor,
        });
        const threads = [];
        for (const thread of page.items) threads.push(await maskThreadSummary(thread, ctx));
        return { threads, nextCursor: page.nextCursor };
      },
    },
    {
      definition: {
        name: "read_mail_thread",
        description:
          "Read one mail thread with its messages from the local mirror. Mail text is masked; body is omitted when the privacy settings send headers only.",
        parameters: {
          type: "object",
          properties: {
            threadId: { type: "string", description: "Thread id from list_mail_threads or search_mail" },
            id: { type: "string", description: "Alias for threadId" },
          },
        },
      },
      async run(args) {
        const threadId = threadIdOf(args);
        if (!threadId) return { error: "threadId must be a string" };
        try {
          return await maskThreadDetail(await getThread(db, userId, threadId), ctx);
        } catch (error) {
          if (error instanceof MailThreadNotFoundError) return { error: error.message };
          throw error;
        }
      },
    },
    {
      definition: {
        name: "search_mail",
        description:
          "Search the mail history by words in subjects and bodies, combining full text with semantic hits when configured. Returns one entry per thread with masked text.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to search for" },
            accountId: { type: "string", description: "Only this mail account" },
            limit: { type: "integer", minimum: 1, maximum: 50, description: "Default 10" },
          },
          required: ["query"],
        },
      },
      async run(args) {
        const query = asString(args.query)?.trim();
        if (!query) return { error: "query must be a non-empty string" };
        const accountId = asString(args.accountId) || undefined;
        const limit = asInt(args.limit, 10, 1, 50);
        const hits = await searchMail(db, embedder, userId, { query, accountId, limit });
        const results = [];
        for (const hit of hits) results.push(await maskSearchResult(hit, ctx));
        return { results };
      },
    },
    {
      definition: {
        name: "summarize_mail_thread",
        description:
          "Summarize one mail thread with the model. Mail text is masked before it reaches the model and the summary is returned masked for the chat answer.",
        parameters: {
          type: "object",
          properties: {
            threadId: { type: "string", description: "Thread id" },
            instructions: { type: "string", description: "Optional focus for the summary" },
          },
          required: ["threadId"],
        },
      },
      async run(args) {
        const threadId = threadIdOf(args);
        if (!threadId) return { error: "threadId must be a string" };
        const instructions = asString(args.instructions);
        return summarizeThread(options, threadId, instructions);
      },
    },
    {
      definition: {
        name: "draft_mail_reply",
        description:
          "Draft a reply to a mail thread and add it to the approval queue as a pending send_email proposal. Nothing is sent until the user approves it. The draft is stored with real values; the reply returned here stays masked.",
        parameters: {
          type: "object",
          properties: {
            threadId: { type: "string", description: "Thread id to reply to" },
            tone: { type: "string", enum: [...draftTones], description: "Default neutral" },
            length: { type: "string", enum: [...draftLengths], description: "Default medium" },
            instructions: { type: "string", description: "Optional steer for the reply" },
          },
          required: ["threadId"],
        },
      },
      async run(args, call) {
        const threadId = threadIdOf(args);
        if (!threadId) return { error: "threadId must be a string" };
        if (!ai) return { error: "AI is not configured (set AI_MODEL and AI_API_KEY)" };
        const tone = draftTones.find((candidate) => candidate === args.tone) ?? "neutral";
        const length = draftLengths.find((candidate) => candidate === args.length) ?? "medium";
        let instructions = asString(args.instructions)?.trim() || undefined;
        if (instructions) {
          const restored = restore(instructions, options.vault);
          if (!restored.ok) return { error: "The instructions used a placeholder that was never given" };
          instructions = options.privacy.content === "pseudonymized" ? restored.text : instructions;
        }
        try {
          const detail = await getThread(db, userId, threadId);
          for (const message of detail.messages) {
            await maskParties(message.from, ctx);
            await maskParties(message.to, ctx);
            await maskParties(message.cc, ctx);
          }
          const proposal = await draftReply(db, ai, userId, threadId, {
            tone,
            length,
            instructions,
            privacy: options.privacy,
            key: options.encryptionKey,
            actor: "chat",
            idempotencyKey: `mail:draft:${sessionId}:${call.id}`,
          });
          return proposalModelView(proposal, ctx);
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
    },
  ];
  return tools.map((tool) => ({ ...tool, restoreText: restoreAnswer }));
}
