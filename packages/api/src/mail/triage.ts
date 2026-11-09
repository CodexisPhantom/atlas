import type { AIProvider, ChatMessage } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { mailMessages, mailThreads, triageCategories } from "@atlas/db/schema/mail";
import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

/** Messages sent to the model, newest kept. */
const MAX_MESSAGES = 8;
/** Body characters per message, and in total. Keeps a prompt small whatever the thread size. */
const BODY_CHARS = 800;
const PROMPT_CHARS = 6000;

const system = `You triage email threads for one busy person. Reply with one JSON object and nothing else:
{"category": "actionable" | "fyi" | "newsletter" | "noise", "score": 0-100, "summary": "..."}
- actionable: a person or system needs a reply or action from the user.
- fyi: useful to know, nothing to do (receipts, confirmations, notifications).
- newsletter: bulk or marketing mail the user subscribed to.
- noise: promotions, automated chatter, spam.
score is priority: 100 needs action today, 0 can be ignored. summary is at most two sentences in the language of the mail.`;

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

const party = (p?: { name?: string; address?: string }) =>
  p ? (p.name ? `${p.name} <${p.address ?? ""}>` : (p.address ?? "")) : "unknown";

/** A compact text of the thread, oldest to newest, cut to `PROMPT_CHARS`. */
function promptOf(
  subject: string | null,
  messages: (typeof mailMessages.$inferSelect)[],
): string {
  const lines = messages.slice(-MAX_MESSAGES).map((m) =>
    [
      `From: ${party(m.from[0])}`,
      `Date: ${m.date?.toISOString() ?? "unknown"}`,
      `Flags: ${m.flags.join(" ") || "-"}  Labels: ${m.labels.join(" ") || "-"}`,
      `Attachments: ${m.attachments.length}`,
      (m.bodyText ?? m.snippet ?? "").replace(/\s+/g, " ").slice(0, BODY_CHARS),
    ].join("\n"),
  );
  return `Subject: ${subject ?? "(none)"}\n\n${lines.join("\n---\n")}`.slice(0, PROMPT_CHARS);
}

async function ask(ai: AIProvider, prompt: string): Promise<string> {
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: prompt },
  ];
  let text = "";
  for await (const event of ai.streamChat(messages)) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "text") text += event.delta;
  }
  return text;
}

/**
 * Scores one thread and stores category, score and summary. On an AI or parse failure the
 * thread stays as it was (untriaged or on its old verdict) and the error is returned, not
 * thrown, so a batch moves on to the next thread.
 */
export async function triageThread(
  db: Database,
  ai: AIProvider,
  threadId: string,
): Promise<{ error: string | null }> {
  const [thread] = await db.select().from(mailThreads).where(eq(mailThreads.id, threadId));
  if (!thread) return { error: "Thread not found" };
  const messages = await db
    .select()
    .from(mailMessages)
    .where(eq(mailMessages.threadId, threadId))
    .orderBy(asc(mailMessages.date), asc(mailMessages.uid));
  try {
    const result = parseVerdict(await ask(ai, promptOf(thread.subject, messages)));
    await db
      .update(mailThreads)
      .set({
        triageCategory: result.category,
        triageScore: result.score,
        summary: result.summary,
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
 * arrived since. A thread waits until every message has its body, so the model sees text.
 */
export async function triagePendingThreads(
  db: Database,
  ai: AIProvider,
  { limit }: { limit: number },
): Promise<{ triaged: number; failed: number }> {
  const pending = await db
    .select({ id: mailThreads.id })
    .from(mailThreads)
    .where(
      and(
        or(isNull(mailThreads.triagedAt), lt(mailThreads.triagedAt, mailThreads.lastMessageAt)),
        sql`not exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and ${mailMessages.bodyText} is null)`,
      ),
    )
    .orderBy(sql`${mailThreads.lastMessageAt} desc nulls last`, desc(mailThreads.createdAt))
    .limit(limit);
  const stats = { triaged: 0, failed: 0 };
  for (const { id } of pending) {
    const { error } = await triageThread(db, ai, id);
    if (error) {
      // Without the stamp a thread the model keeps failing on is picked first on every tick
      // and starves the rest. It is retried when a new message arrives, or on demand.
      await db.update(mailThreads).set({ triagedAt: new Date() }).where(eq(mailThreads.id, id));
      stats.failed++;
    } else stats.triaged++;
  }
  return stats;
}
