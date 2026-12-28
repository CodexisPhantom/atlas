import type { Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { threadColumns, withMessages, type InboxThread } from "./inbox";

/** A thread hit, with the message that matched best. */
export type SearchResult = InboxThread & {
  /** `highlight` marks matched words with « ». Plain text, no HTML. */
  match: { messageId: string; highlight: string | null };
};

const EMBED_BATCH = 32;
const EMBED_CHARS = 8000;
/** Reciprocal Rank Fusion constant. */
const RRF_K = 60;

/**
 * Embeds up to `limit` messages that have no vector from the current model, newest first.
 * The mailbox text goes to the embedding endpoint as is. A failure keeps the batches already stored.
 */
export async function embedPending(
  db: Database,
  embedder: Embedder,
  userId?: string,
  limit = 100,
): Promise<number> {
  const rows = await db
    .select({ id: mailMessages.id, subject: mailMessages.subject, bodyText: mailMessages.bodyText })
    .from(mailMessages)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailMessages.accountId))
    .where(
      and(
        userId ? eq(mailAccounts.userId, userId) : undefined,
        isNotNull(mailMessages.bodyText),
        or(isNull(mailMessages.embedding), sql`${mailMessages.embeddingModel} is distinct from ${embedder.model}`),
        sql`length(btrim(coalesce(${mailMessages.subject}, '') || ${mailMessages.bodyText})) > 0`,
      ),
    )
    .orderBy(sql`${mailMessages.date} desc nulls last`)
    .limit(limit);

  for (let i = 0; i < rows.length; i += EMBED_BATCH) {
    const batch = rows.slice(i, i + EMBED_BATCH);
    const vectors = await embedder.embed(
      batch.map((m) => `${m.subject ?? ""}\n\n${m.bodyText}`.slice(0, EMBED_CHARS)),
    );
    for (const [j, m] of batch.entries()) {
      await db
        .update(mailMessages)
        .set({ embedding: vectors[j]!, embeddingModel: embedder.model })
        .where(eq(mailMessages.id, m.id));
    }
  }
  return rows.length;
}

/**
 * Full text and semantic hits over the user's mail, fused with Reciprocal Rank Fusion at
 * message level, then collapsed to one row per thread (its best message). Without an embedder,
 * or when embedding the query fails, only full text runs.
 */
export async function searchMail(
  db: Database,
  embedder: Embedder | null,
  userId: string,
  opts: { query: string; accountId?: string; limit: number; headersOnly?: boolean },
): Promise<SearchResult[]> {
  const q = opts.query.trim();
  if (!q) return [];
  const pool = opts.limit * 4;
  const scope = and(
    eq(mailAccounts.userId, userId),
    opts.accountId ? eq(mailMessages.accountId, opts.accountId) : undefined,
  );

  const tsquery = sql`websearch_to_tsquery('simple', ${q})`;
  const searchVector = opts.headersOnly
    ? sql`to_tsvector('simple', coalesce(${mailMessages.subject}, ''))`
    : sql`${mailMessages.search}`;
  const headlineSource = opts.headersOnly
    ? sql`coalesce(${mailMessages.subject}, '')`
    : sql`coalesce(nullif(${mailMessages.bodyText}, ''), ${mailMessages.subject}, '')`;
  const fts = await db
    .select({
      id: mailMessages.id,
      threadId: mailMessages.threadId,
      highlight: sql<string>`ts_headline('simple', ${headlineSource}, ${tsquery}, 'StartSel=«, StopSel=», MaxWords=30, MinWords=10')`,
    })
    .from(mailMessages)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailMessages.accountId))
    .where(and(scope, sql`${searchVector} @@ ${tsquery}`))
    .orderBy(sql`ts_rank(${searchVector}, ${tsquery}) desc`, desc(mailMessages.id))
    .limit(pool);

  let semantic: { id: string; threadId: string; snippet: string | null }[] = [];
  if (embedder && !opts.headersOnly) {
    try {
      const [vector] = await embedder.embed([q]);
      if (vector) {
        semantic = await db
          .select({ id: mailMessages.id, threadId: mailMessages.threadId, snippet: mailMessages.snippet })
          .from(mailMessages)
          .innerJoin(mailAccounts, eq(mailAccounts.id, mailMessages.accountId))
          .where(and(scope, eq(mailMessages.embeddingModel, embedder.model), isNotNull(mailMessages.embedding)))
          .orderBy(sql`${mailMessages.embedding} <=> ${`[${vector.join(",")}]`}::vector`, desc(mailMessages.id))
          .limit(pool);
      }
    } catch {
      // semantic search is best effort; full text results still answer
    }
  }

  const hits = new Map<string, { threadId: string; score: number; highlight: string | null }>();
  const add = (rows: { id: string; threadId: string }[], highlight: (i: number) => string | null) =>
    rows.forEach((row, i) => {
      const hit = hits.get(row.id) ?? { threadId: row.threadId, score: 0, highlight: null };
      hit.score += 1 / (RRF_K + i + 1);
      hit.highlight ??= highlight(i);
      hits.set(row.id, hit);
    });
  add(fts, (i) => fts[i]!.highlight);
  add(semantic, (i) => semantic[i]!.snippet);

  const best = new Map<string, { messageId: string; score: number; highlight: string | null }>();
  for (const [messageId, hit] of hits) {
    const current = best.get(hit.threadId);
    if (!current || hit.score > current.score) best.set(hit.threadId, { messageId, ...hit });
  }
  const top = [...best.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, opts.limit);
  if (!top.length) return [];

  const threads = await db
    .select(threadColumns)
    .from(mailThreads)
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
    .where(and(eq(mailAccounts.userId, userId), inArray(mailThreads.id, top.map(([id]) => id))));
  const items = new Map((await withMessages(db, threads)).map((t) => [t.id, t]));
  return top.flatMap(([threadId, { messageId, highlight }]) => {
    const thread = items.get(threadId);
    return thread ? [{ ...thread, match: { messageId, highlight } }] : [];
  });
}
