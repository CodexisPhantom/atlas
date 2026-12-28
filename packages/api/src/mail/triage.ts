import type { AIProvider, ChatMessage } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { decryptSecret, encryptSecret } from "@atlas/db/secret";
import {
  mailAccounts,
  mailMessages,
  mailThreads,
  triageCategories,
  type MailParty,
} from "@atlas/db/schema/mail";
import {
  nullPiiDetector,
  openRedactionDetector,
  PRIVACY_RULES,
  pseudonymize,
  pseudonymizeAddress,
  restore,
  UNTRUSTED_RULES,
  Vault,
  wrapEmail,
  type Detector,
} from "@atlas/privacy";
import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { metered } from "../metered";
import type { MailPrivacyConfig } from "./privacy-config";

/** Messages sent to the model, newest kept. */
export const MAX_MESSAGES = 8;
/** Prompt size cap. The oldest messages are dropped first. */
const PROMPT_CHARS = 12000;

const base = `You triage email threads for one busy person. Reply with one JSON object and nothing else:
{"category": "actionable" | "fyi" | "newsletter" | "noise", "score": 0-100, "summary": "..."}
- actionable: a person or system needs a reply or action from the user.
- fyi: useful to know, nothing to do (receipts, confirmations, notifications).
- newsletter: bulk or marketing mail the user subscribed to.
- noise: promotions, automated chatter, spam.
score is priority: 100 needs action today, 0 can be ignored. summary is at most two sentences in the language of the mail.`;

const headersNote = `You only see the headers of each message (sender, subject, date, labels), never the body.
Base category, score and summary on those headers alone. Do not invent content: say what the thread appears to be about.`;

const systemFor = (privacy: MailPrivacyConfig) =>
  privacy.content === "headers"
    ? `${base}\n\n${headersNote}\n\n${UNTRUSTED_RULES}`
    : `${base}\n\n${PRIVACY_RULES}\n\n${UNTRUSTED_RULES}`;

const verdict = z.object({
  category: z.enum(triageCategories),
  score: z.number().transform((n) => Math.min(100, Math.max(0, Math.round(n)))),
  summary: z.string().trim().min(1).max(1000),
});
export type TriageVerdict = z.infer<typeof verdict>;

/** Models wrap JSON in ```json fences or prose. Take the outermost object. */
export function parseVerdict(text: string): TriageVerdict {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("the model did not return JSON");
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("the model returned invalid JSON");
  }
  const parsed = verdict.safeParse(json);
  if (!parsed.success) throw new Error("the model returned an unexpected answer");
  return parsed.data;
}

const party = (p?: MailParty) =>
  p ? (p.name ? `${p.name} <${p.address ?? ""}>` : (p.address ?? "")) : "unknown";

export type Message = typeof mailMessages.$inferSelect;
export type PromptMessage = Pick<
  Message,
  "date" | "labels" | "from" | "to" | "cc" | "bodyText" | "subject"
> & { snippet?: string | null };

/** Headers only: sender, subject, date and labels. No body, snippet, flags or attachments. */
export function headersPrompt(threadSubject: string | null, messages: PromptMessage[]): string {
  return fit(
    messages.map((m) =>
      wrapEmail(
        `Date: ${m.date?.toISOString() ?? "unknown"}\nLabels: ${m.labels.join(" ") || "-"}`,
        { from: party(m.from[0]), subject: m.subject ?? threadSubject ?? "(none)" },
      ),
    ),
  );
}

/** Cuts to `max` characters (-1: no cut) without leaving half a placeholder such as `<PHONE_`. */
export function cut(text: string, max: number): string {
  let out = text.replace(/\s+/g, " ").trim();
  if (max < 0) return out;
  out = out.slice(0, max);
  const open = out.lastIndexOf("<");
  return open > out.lastIndexOf(">") ? out.slice(0, open).trimEnd() : out;
}

const toAddress = (p?: MailParty) => (p?.address ? { name: p.name, email: p.address } : undefined);
const toAddresses = (ps: MailParty[]) => ps.flatMap((p) => toAddress(p) ?? []);

let openRedaction: Detector | undefined;
// One nullpii engine per privacy config (the model load is slow).
const nullPiiDetectors = new WeakMap<MailPrivacyConfig, Detector>();
function nullPii(privacy: MailPrivacyConfig): Detector {
  let d = nullPiiDetectors.get(privacy);
  if (!d) nullPiiDetectors.set(privacy, (d = nullPiiDetector(privacy.nullPii)));
  return d;
}

export const maskOptions = (privacy: MailPrivacyConfig) => ({
  entities: privacy.entities,
  extraDetectors: [
    ...(privacy.openRedaction ? [(openRedaction ??= openRedactionDetector())] : []),
    ...(privacy.nullPii.enabled ? [nullPii(privacy)] : []),
  ],
});

/**
 * Masked sender, subject and body excerpt per message. Everything is masked BEFORE the cut,
 * so no real value survives it. The vault is updated in place.
 */
export async function pseudonymizedPrompt(
  threadSubject: string | null,
  messages: PromptMessage[],
  vault: Vault,
  privacy: MailPrivacyConfig,
): Promise<string> {
  const options = maskOptions(privacy);
  const blocks: string[] = [];
  for (const m of messages) {
    const from = toAddress(m.from[0]);
    const subject = m.subject ?? threadSubject;
    const body =
      privacy.bodyChars !== 0
        ? (
            await pseudonymize(
              { body: m.bodyText ?? m.snippet ?? "", from, to: toAddresses(m.to), cc: toAddresses(m.cc) },
              vault,
              options,
            )
          ).text
        : "";
    const maskedSubject = subject
      ? (await pseudonymize({ body: subject }, vault, { ...options, clean: false })).text
      : "(none)";
    blocks.push(
      wrapEmail(`Date: ${m.date?.toISOString() ?? "unknown"}\n${cut(body, privacy.bodyChars)}`, {
        from: from ? pseudonymizeAddress(from, vault, options) : "unknown",
        subject: maskedSubject,
      }),
    );
  }
  return fit(blocks);
}

/** Joins the blocks, dropping the oldest while over `PROMPT_CHARS` (the newest always stays). */
function fit(blocks: string[]): string {
  let start = 0;
  let size = blocks.reduce((n, b) => n + b.length, 0);
  while (size > PROMPT_CHARS && start < blocks.length - 1) size -= blocks[start++]!.length;
  return blocks.slice(start).join("\n");
}

/** `sessionId` keeps one thread on one provider session, so its calls route and cache together. */
export async function ask(
  ai: AIProvider,
  system: string,
  prompt: string,
  sessionId?: string,
): Promise<string> {
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: prompt },
  ];
  let text = "";
  for await (const event of ai.streamChat(messages, [], sessionId)) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "text") text += event.delta;
  }
  return text;
}

export type TriageOptions = {
  privacy: MailPrivacyConfig;
  /** App ENCRYPTION_KEY, seals the per-thread vault. */
  key: Uint8Array;
};

export const vaultAad = (threadId: string) => `mail_threads:${threadId}:vault`;

/** A vault that cannot be read (key changed, damaged) restarts empty: placeholders are only stable per vault. */
export function openVault(thread: { id: string; vault: string | null }, key: Uint8Array): Vault {
  if (!thread.vault) return new Vault();
  try {
    return Vault.fromJSON(JSON.parse(decryptSecret(thread.vault, key, vaultAad(thread.id))));
  } catch {
    return new Vault();
  }
}

/**
 * Scores one thread and stores category, score and summary. On an AI or parse failure the
 * thread stays as it was (untriaged or on its old verdict) and the error is returned, not
 * thrown, so a batch moves on to the next thread. Mail text is never logged.
 */
export async function triageThread(
  db: Database,
  ai: AIProvider,
  threadId: string,
  { privacy, key }: TriageOptions,
): Promise<{ error: string | null }> {
  const [found] = await db
    .select({ thread: mailThreads, userId: mailAccounts.userId })
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(eq(mailThreads.id, threadId));
  if (!found) return { error: "Thread not found" };
  const { thread } = found;
  const model = metered(ai, db, found.userId, "triage");
  const messages = await db
    .select()
    .from(mailMessages)
    .where(eq(mailMessages.threadId, threadId))
    .orderBy(asc(mailMessages.date), asc(mailMessages.uid));
  const recent = messages.slice(-MAX_MESSAGES);
  try {
    let result: TriageVerdict;
    let summary: string | null;
    let sealedVault: string | undefined;
    if (privacy.content === "headers") {
      result = parseVerdict(await ask(model, systemFor(privacy), headersPrompt(thread.subject, recent), `mail:${threadId}:triage`));
      summary = result.summary;
    } else {
      const vault = openVault(thread, key);
      const prompt = await pseudonymizedPrompt(thread.subject, recent, vault, privacy);
      result = parseVerdict(await ask(model, systemFor(privacy), prompt, `mail:${threadId}:triage`));
      // Real values go back locally. A placeholder the vault does not know was invented by the
      // model: keep category and score but drop the summary, rather than store a sentence
      // with a hole or a made-up value.
      const restored = restore(result.summary, vault);
      summary = restored.ok ? restored.text : null;
      sealedVault = encryptSecret(JSON.stringify(vault.toJSON()), key, vaultAad(threadId));
    }
    await db
      .update(mailThreads)
      .set({
        triageCategory: result.category,
        triageScore: result.score,
        summary,
        ...(sealedVault ? { vault: sealedVault } : {}),
        triagedAt: new Date(),
      })
      .where(eq(mailThreads.id, threadId));
    return { error: null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Triages up to `limit` threads, newest first, one by one: never triaged, or a message
 * arrived since. In `pseudonymized` mode a thread waits until every message has its body,
 * so the model sees text; `headers` mode needs no body.
 */
export async function triagePendingThreads(
  db: Database,
  ai: AIProvider,
  { limit, ...options }: { limit: number } & TriageOptions,
): Promise<{ triaged: number; failed: number }> {
  const pending = await db
    .select({ id: mailThreads.id })
    .from(mailThreads)
    .where(
      and(
        or(isNull(mailThreads.triagedAt), lt(mailThreads.triagedAt, mailThreads.lastMessageAt)),
        options.privacy.content === "headers"
          ? undefined
          : sql`not exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and ${mailMessages.bodyText} is null)`,
      ),
    )
    .orderBy(sql`${mailThreads.lastMessageAt} desc nulls last`, desc(mailThreads.createdAt))
    .limit(limit);
  const stats = { triaged: 0, failed: 0 };
  for (const { id } of pending) {
    const { error } = await triageThread(db, ai, id, options);
    if (error) {
      // Without the stamp a thread the model keeps failing on is picked first on every tick
      // and starves the rest. It is retried when a new message arrives, or on demand.
      await db.update(mailThreads).set({ triagedAt: new Date() }).where(eq(mailThreads.id, id));
      stats.failed++;
    } else stats.triaged++;
  }
  return stats;
}
