import type { Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { describe, expect, test } from "bun:test";
import { eq, isNull } from "drizzle-orm";

import { createTestDb } from "../test-db";
import { embedPending, searchMail } from "./search";

const VOCAB = ["invoice", "payment", "money", "holiday", "beach"];
/** Bag of words over a tiny vocab. "money" and "payment" share a dimension group by design. */
const vec = (text: string) => {
  const t = text.toLowerCase();
  const v = VOCAB.map((w) => (t.includes(w) ? 1 : 0));
  if (t.includes("money") || t.includes("payment")) v[0] = v[1] = v[2] = 1;
  return v.some(Boolean) ? v : [0.01, 0.01, 0.01, 0.01, 0.01];
};
const fakeEmbedder = (calls: string[][] = []): Embedder => ({
  model: "fake",
  async embed(texts) {
    calls.push(texts);
    return texts.map(vec);
  },
});
const failing: Embedder = {
  model: "fake",
  async embed() {
    throw new Error("down");
  },
};

async function freshDb(): Promise<Database> {
  const db = await createTestDb("u1");
  await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
  return db;
}

/** One account per call, one thread, one message per body. Returns [threadId, ...messageIds]. */
async function seed(db: Database, userId: string, subject: string, ...bodies: string[]) {
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId,
      provider: "gmail",
      email: `${crypto.randomUUID()}@x.com`,
      username: "x",
      passwordEncrypted: "x",
      imapHost: "h",
      imapPort: 1,
      smtpHost: "h",
      smtpPort: 1,
    })
    .returning();
  const [thread] = await db
    .insert(mailThreads)
    .values({ accountId: account!.id, externalId: crypto.randomUUID(), subject })
    .returning();
  const ids: string[] = [];
  for (const [i, body] of bodies.entries()) {
    const [m] = await db
      .insert(mailMessages)
      .values({
        accountId: account!.id,
        threadId: thread!.id,
        externalId: crypto.randomUUID(),
        folder: "INBOX",
        uid: i + 1,
        uidValidity: "1",
        subject,
        from: [{ address: "ann@x.com" }],
        to: [],
        cc: [],
        date: new Date(2026, 10, i + 1),
        flags: [],
        labels: [],
        attachments: [],
        bodyText: body,
        snippet: body,
      })
      .returning();
    ids.push(m!.id);
  }
  return [thread!.id, ...ids] as const;
}

describe("full text", () => {
  test("finds by body and subject word, with a highlight; subject ranks above body", async () => {
    const db = await freshDb();
    const [body] = await seed(db, "u1", "Weekly notes", "please send the invoice today");
    const [subject] = await seed(db, "u1", "Invoice 42", "see attached");
    const hits = await searchMail(db, null, "u1", { query: "invoice", limit: 10 });
    expect(hits.map((h) => h.id)).toEqual([subject!, body!]);
    expect(hits[1]!.match.highlight).toContain("«invoice»");
    expect(await searchMail(db, null, "u1", { query: "attached", limit: 10 })).toHaveLength(1);
  });

  test("blank query is empty; another user's mail is never returned; accountId narrows", async () => {
    const db = await freshDb();
    await seed(db, "u2", "Invoice secret", "invoice");
    const [mine] = await seed(db, "u1", "Invoice mine", "x");
    expect(await searchMail(db, null, "u1", { query: "   ", limit: 10 })).toEqual([]);
    const hits = await searchMail(db, null, "u1", { query: "invoice", limit: 10 });
    expect(hits.map((h) => h.id)).toEqual([mine!]);
    expect(await searchMail(db, null, "u1", { query: "invoice", accountId: "nope", limit: 10 })).toEqual([]);
  });
});

describe("semantic", () => {
  test("embedPending fills vectors once and skips embedded rows", async () => {
    const db = await freshDb();
    await seed(db, "u1", "a", "invoice", "holiday");
    await seed(db, "u2", "b", "beach");
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);
    expect(await embedPending(db, embedder, "u1")).toBe(2);
    expect(await embedPending(db, embedder, "u1")).toBe(0);
    expect(calls).toHaveLength(1);
    const rows = await db.select().from(mailMessages).where(isNull(mailMessages.embedding));
    expect(rows).toHaveLength(1);
    expect((await db.select().from(mailMessages).where(eq(mailMessages.embeddingModel, "fake")))[0]!.embedding).toHaveLength(5);
    expect(await embedPending(db, { ...embedder, model: "other" }, "u1")).toBe(2);
  });

  test("finds a message with no lexical overlap, one row per thread", async () => {
    const db = await freshDb();
    const [paid, first, second] = await seed(db, "u1", "Bill", "payment due", "money owed");
    await seed(db, "u1", "Trip", "holiday at the beach");
    const embedder = fakeEmbedder();
    await embedPending(db, embedder, "u1");
    const lexical = await searchMail(db, null, "u1", { query: "invoice", limit: 10 });
    expect(lexical).toEqual([]);
    const hits = await searchMail(db, embedder, "u1", { query: "invoice", limit: 2 });
    expect(hits[0]!.id).toBe(paid!);
    expect([first, second]).toContain(hits[0]!.match.messageId);
    expect(hits.filter((h) => h.id === paid)).toHaveLength(1);
  });

  test("a failing embedder falls back to full text", async () => {
    const db = await freshDb();
    const [id] = await seed(db, "u1", "Invoice", "x");
    const hits = await searchMail(db, failing, "u1", { query: "invoice", limit: 10 });
    expect(hits.map((h) => h.id)).toEqual([id!]);
  });
});
