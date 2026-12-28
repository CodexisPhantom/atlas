import type { AIProvider, Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { triageCategories, type MailParty } from "@atlas/db/schema/mail";
import {
  PLACEHOLDER,
  PRIVACY_RULES,
  pseudonymize,
  pseudonymizeAddress,
  restore,
  UNTRUSTED_RULES,
  Vault,
  type Address,
} from "@atlas/privacy";

import type { Proposal } from "../approvals/service";
import type { Tool } from "../capabilities/types";
import { toolError } from "../errors";
import { metered } from "../metered";
import { draftLengths, draftReply, draftTones } from "./draft";
import {
  getThread,
  listThreads,
  loadThreadSources,
  MailThreadNotFoundError,
  type InboxThread,
  type ThreadDetail,
  type ThreadSource,
} from "./inbox";
import {
  frameToolInstructions,
  prepareSummaryInstructions,
} from "./instructions";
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

export type ProposalMaskContext = MaskContext & { db?: Database };

export type MailToolOptions = MaskContext & {
  db: Database;
  userId: string;
  sessionId: string;
  encryptionKey: Uint8Array;
  ai: AIProvider | null;
  embedder: Embedder | null;
};

type Actors = {
  from?: Address;
  to?: Address[];
  cc?: Address[];
  replyTo?: Address[];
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
const proposalOptions = (ctx: MaskContext) => ({
  ...maskOptions(ctx.privacy),
  clean: false,
  entities: { ...ctx.privacy.entities, EMAIL: true },
});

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
}): Actors => ({
  from: toAddress(message.from[0]),
  to: toAddresses(message.to),
  cc: toAddresses(message.cc),
});

const allPartyActors = (parties: MailParty[]): Actors => ({ to: toAddresses(parties) });

const mergeActors = (...actors: Actors[]): Actors => ({
  from: actors.find((actor) => actor.from)?.from,
  to: actors.flatMap((actor) => actor.to ?? []),
  cc: actors.flatMap((actor) => actor.cc ?? []),
  replyTo: actors.flatMap((actor) => actor.replyTo ?? []),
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
  actor: Actors,
  ctx: MaskContext,
): Promise<string | null> {
  if (subject === null) return null;
  if (!masked(ctx)) return subject;
  return (
    await pseudonymize({ body: subject, ...actor }, ctx.vault, metadataOptions(ctx))
  ).text;
}

async function maskThreadSummary(
  thread: InboxThread,
  source: ThreadSource | undefined,
  ctx: MaskContext,
) {
  const parties = source?.parties.length ? source.parties : thread.participants;
  const actors = mergeActors(allPartyActors(parties), {
    from: toAddress(thread.participants[0]),
  });
  const subject = await maskSubject(thread.subject, actors, ctx);
  const participants = await maskParties(thread.participants, ctx);
  let snippet: string | undefined;
  if (masked(ctx) && ctx.privacy.bodyChars !== 0) {
    const latest = source?.latest;
    const raw = latest?.bodyText ?? null;
    if (latest && raw) {
      const maskedBody = (
        await pseudonymize(
          { body: raw, ...mergeActors(actors, actorAddresses(latest)) },
          ctx.vault,
          metadataOptions(ctx),
        )
      ).text;
      const limit = ctx.privacy.bodyChars < 0 ? 200 : Math.min(ctx.privacy.bodyChars, 200);
      snippet = cut(maskedBody, limit);
    }
  }
  const summary =
    masked(ctx) && thread.summary
      ? (
          await pseudonymize(
            { body: thread.summary, ...actors },
            ctx.vault,
            metadataOptions(ctx),
          )
        ).text
      : undefined;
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
  const partiesByMessage = new Map<
    string,
    { from: string[]; to: string[]; cc: string[] }
  >();
  if (masked(ctx)) {
    for (const message of thread.messages) {
      partiesByMessage.set(message.id, {
        from: await maskParties(message.from, ctx),
        to: await maskParties(message.to, ctx),
        cc: await maskParties(message.cc, ctx),
      });
    }
  }
  const allParties = thread.messages.flatMap((message) => [
    ...message.from,
    ...message.to,
    ...message.cc,
  ]);
  const allActors = allPartyActors(allParties);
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
    const parties = partiesByMessage.get(message.id);
    messages.push({
      id: message.id,
      from: parties?.from ?? (await maskParties(message.from, ctx)),
      to: parties?.to ?? (await maskParties(message.to, ctx)),
      cc: parties?.cc ?? (await maskParties(message.cc, ctx)),
      date: message.date,
      subject: await maskSubject(
        message.subject,
        mergeActors(allActors, actor),
        ctx,
      ),
      labels: message.labels,
      ...(body !== undefined ? { body } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    });
  }
  const summary =
    masked(ctx) && thread.summary
      ? (
          await pseudonymize(
            { body: thread.summary, ...allActors },
            ctx.vault,
            metadataOptions(ctx),
          )
        ).text
      : undefined;
  const lastMessage = thread.messages.at(-1);
  return {
    id: thread.id,
    accountId: thread.accountId,
    subject: await maskSubject(
      thread.subject,
      mergeActors(allActors, lastMessage ? actorAddresses(lastMessage) : {}),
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

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const queryTerms = (query: string) =>
  [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((term) => term.length > 1 && term !== "or" && term !== "and" && term !== "not")
    .sort((a, b) => b.length - a.length)
    .slice(0, 32);

function highlightExcerpt(text: string, query: string, max: number): string {
  const terms = queryTerms(query);
  const termPattern = terms.length
    ? `(?<![\\p{L}\\p{N}])(?:${terms.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`
    : "";
  const placeholderSpans = (value: string) =>
    [...value.matchAll(PLACEHOLDER)].map((match) => [match.index!, match.index! + match[0].length] as const);
  const matches = (value: string) =>
    termPattern ? [...value.matchAll(new RegExp(termPattern, "giu"))] : [];
  let start = 0;
  if (termPattern) {
    const spans = placeholderSpans(text);
    for (const match of matches(text)) {
      const begin = match.index!;
      const end = begin + match[0].length;
      if (spans.some(([a, b]) => begin < b && end > a)) continue;
      start = Math.max(0, begin - 80);
      break;
    }
  }
  for (const [begin, end] of placeholderSpans(text)) {
    if (start > begin && start < end) start = end;
  }
  const slice = text.slice(start);
  let out = "";
  let cursor = 0;
  if (termPattern) {
    const spans = placeholderSpans(slice);
    for (const match of matches(slice)) {
      const begin = match.index!;
      const end = begin + match[0].length;
      if (spans.some(([a, b]) => begin < b && end > a)) continue;
      out += slice.slice(cursor, begin) + `«${match[0]}»`;
      cursor = end;
    }
  }
  out += slice.slice(cursor);
  return cut(out, max);
}

async function maskSearchResult(
  hit: SearchResult,
  source: ThreadSource | undefined,
  query: string,
  ctx: MaskContext,
) {
  const { match, ...thread } = hit;
  const summary = await maskThreadSummary(thread, source, ctx);
  let highlight: string | undefined;
  if (masked(ctx) && ctx.privacy.bodyChars !== 0) {
    const matched = source?.messages.get(match.messageId);
    const raw = matched?.bodyText ?? null;
    if (matched && raw) {
      const actors = mergeActors(
        allPartyActors(source?.parties ?? []),
        actorAddresses(matched),
      );
      const maskedBody = (
        await pseudonymize(
          { body: raw, ...actors },
          ctx.vault,
          metadataOptions(ctx),
        )
      ).text;
      highlight = highlightExcerpt(maskedBody, query, ctx.privacy.bodyChars);
    }
  }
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
    const detail = await getThread(db, userId, threadId);
    if (detail.messages.length === 0) return { error: "Thread has no message to summarize" };
    const recent = detail.messages.slice(-MAX_MESSAGES);
    const ctx: MaskContext = { privacy: options.privacy, vault: options.vault };
    const prompt =
      options.privacy.content === "headers"
        ? headersPrompt(detail.subject, recent)
        : await pseudonymizedPrompt(detail.subject, recent, options.vault, options.privacy);
    const focusText = instructions
      ? await prepareSummaryInstructions(instructions, ctx)
      : undefined;
    const focus = focusText ? frameToolInstructions(focusText) : "";
    const summary = (
      await ask(
        metered(ai, db, userId, "chat"),
        summarySystem(options.privacy),
        `${prompt}${focus}`,
        `mail:${threadId}:summary`,
      )
    ).trim();
    if (!summary) return { error: "The model returned an empty summary" };
    if (!restore(summary, options.vault).ok) {
      return { error: "The model used a placeholder it was never given" };
    }
    const subject = await maskSubject(detail.subject, {}, ctx);
    return { threadId, subject, summary, messages: recent.length };
  } catch (error) {
    return toolError("summarize_mail_thread", error);
  }
}

const maskEmail = async (value: unknown, ctx: MaskContext): Promise<unknown> => {
  if (typeof value !== "string") return value;
  if (!value) return value;
  return pseudonymizeAddress({ email: value }, ctx.vault, proposalOptions(ctx));
};

const emailList = (value: unknown): string[] => {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.filter(
    (item): item is string => typeof item === "string" && item.includes("@"),
  );
};

function buildProposalActors(
  payload: Record<string, unknown>,
  parties: MailParty[],
): Actors {
  const byAddress = new Map<string, MailParty>();
  for (const party of parties) {
    if (party.address) byAddress.set(party.address.toLowerCase(), party);
  }
  const address = (email: string): Address => {
    const party = byAddress.get(email.toLowerCase());
    return party?.name ? { name: party.name, email } : { email };
  };
  return {
    from:
      typeof payload.from === "string" && payload.from.includes("@")
        ? address(payload.from)
        : undefined,
    to: [
      ...emailList(payload.to).map(address),
      ...toAddresses(parties),
    ],
    cc: [...emailList(payload.cc), ...emailList(payload.bcc)].map(address),
    replyTo: emailList(payload.replyTo).map(address),
  };
}

const EMAIL_PAYLOAD_FIELDS = [
  "accountId",
  "threadId",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "text",
  "body",
  "html",
  "inReplyTo",
  "references",
] as const;

const HEADER_PAYLOAD_FIELDS = [
  "accountId",
  "threadId",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "inReplyTo",
  "references",
] as const;

async function maskEmailPayload(
  payload: Record<string, unknown>,
  ctx: MaskContext,
  actors: Actors,
  fields: readonly (typeof EMAIL_PAYLOAD_FIELDS)[number][],
) {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!(field in payload)) continue;
    const value = payload[field];
    if (field === "from" || field === "to" || field === "cc" || field === "bcc" || field === "replyTo") {
      if (typeof value === "string") out[field] = await maskEmail(value, ctx);
      else if (Array.isArray(value)) {
        const maskedItems = [];
        for (const item of value) {
          if (typeof item === "string") maskedItems.push(await maskEmail(item, ctx));
        }
        out[field] = maskedItems;
      }
    } else if (field === "subject" || field === "text" || field === "body" || field === "html") {
      if (typeof value === "string") {
        out[field] = (
          await pseudonymize(
            { body: value, ...actors },
            ctx.vault,
            proposalOptions(ctx),
          )
        ).text;
      }
    } else if (field === "references") {
      if (Array.isArray(value)) {
        out[field] = value.filter((item): item is string => typeof item === "string");
      }
    } else if (typeof value === "string") {
      out[field] = value;
    }
  }
  return out;
}

async function maskResult(value: unknown, ctx: MaskContext) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of ["messageId", "accepted", "rejected", "savedToSent"]) {
    if (!(field in source)) continue;
    const item = source[field];
    if (field === "accepted" || field === "rejected") {
      if (Array.isArray(item)) {
        out[field] = await Promise.all(
          item.filter((entry): entry is string => typeof entry === "string").map((entry) => maskEmail(entry, ctx)),
        );
      }
    } else if (typeof item === "string" || typeof item === "boolean") {
      out[field] = item;
    }
  }
  return out;
}

async function proposalParties(
  proposal: Proposal,
  db: Database | undefined,
): Promise<MailParty[]> {
  if (!db) return [];
  const threadId = typeof proposal.payload.threadId === "string" ? proposal.payload.threadId : undefined;
  if (!threadId) return [];
  const sources = await loadThreadSources(db, proposal.userId, [threadId]);
  return sources.get(threadId)?.parties ?? [];
}

/** Safe proposal view for chat tools. Mail bodies, addresses and subjects stay masked. */
export async function proposalModelView(proposal: Proposal, ctx: ProposalMaskContext) {
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  const content = masked(ctx);
  const viewContext: MaskContext = content ? ctx : { ...ctx, vault: new Vault() };
  const parties = await proposalParties(proposal, ctx.db);
  const actors = buildProposalActors(payload, parties);
  const fields = content ? EMAIL_PAYLOAD_FIELDS : HEADER_PAYLOAD_FIELDS;
  const maskedSummary = (
    await pseudonymize(
      { body: summary, ...actors },
      viewContext.vault,
      proposalOptions(viewContext),
    )
  ).text;
  return {
    id,
    actionType,
    summary: maskedSummary,
    payload: await maskEmailPayload(payload, viewContext, actors, fields),
    status,
    actor,
    result: await maskResult(result, viewContext),
    error: error ? "Action failed. Open the approval queue for details." : null,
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
        let participant = asString(args.participant)?.trim() || undefined;
        if (participant) {
          const resolved = restore(participant, options.vault);
          if (!resolved.ok) {
            return { error: "The participant filter used a placeholder that was never given" };
          }
          participant = resolved.text;
        }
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
        const sources = await loadThreadSources(db, userId, page.items.map((thread) => thread.id));
        const threads = [];
        for (const thread of page.items) {
          threads.push(await maskThreadSummary(thread, sources.get(thread.id), ctx));
        }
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
        const headersOnly = !masked(ctx);
        const hits = await searchMail(db, headersOnly ? null : embedder, userId, {
          query,
          accountId,
          limit,
          headersOnly,
        });
        const sources = await loadThreadSources(db, userId, hits.map((hit) => hit.id));
        const results = [];
        for (const hit of hits) {
          results.push(await maskSearchResult(hit, sources.get(hit.id), query, ctx));
        }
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
        const instructions = asString(args.instructions)?.trim() || undefined;
        try {
          const detail = await getThread(db, userId, threadId);
          if (masked(ctx)) {
            for (const message of detail.messages) {
              await maskParties(message.from, ctx);
              await maskParties(message.to, ctx);
              await maskParties(message.cc, ctx);
            }
          }
          const proposal = await draftReply(db, ai, userId, threadId, {
            tone,
            length,
            instructions,
            privacy: options.privacy,
            key: options.encryptionKey,
            actor: "chat",
            idempotencyKey: `mail:draft:${sessionId}:${call.id}`,
            sessionVault: options.vault,
          });
          return proposalModelView(proposal, { ...ctx, db });
        } catch (error) {
          return toolError("draft_mail_reply", error);
        }
      },
    },
  ];
  return tools.map((tool) => ({ ...tool, restoreText: restoreAnswer }));
}
