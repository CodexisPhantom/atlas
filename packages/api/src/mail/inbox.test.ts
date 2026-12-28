import type { AIProvider, StreamEvent } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import {
  getThread,
  listThreads,
  MailThreadNotFoundError,
  retriageThread,
  TriageUnavailableError,
} from "./inbox";
import { HEADERS_ONLY } from "./privacy-config";
import { triagePendingThreads, triageThread } from "./triage";

const opts = { privacy: HEADERS_ONLY, key: new Uint8Array(32) };
const withBodies = { ...opts, privacy: { ...HEADERS_ONLY, content: "pseudonymized" as const } };

/** A fresh database with users u1 and u2. */
async function freshDb(): Promise<Database> {
  const db = await createTestDb("u1");
  await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
  return db;
}

/** Fake model: each call answers with the next scripted text (split in two deltas) or error. */
const fake = (...replies: (string | { error: string })[]): AIProvider =>
  ({
    config: {},
    async *streamChat(): AsyncGenerator<StreamEvent> {
      const r = replies.shift() ?? "";
      if (typeof r === "string") {
        yield { type: "text", delta: r.slice(0, 5) };
        yield { type: "text", delta: r.slice(5) };
      } else yield { type: "error", message: r.error };
    },
  }) as unknown as AIProvider;

async function seed(
  db: Database,
  userId: string,
  subject: string,
  at: string,
  body: string | null = "hello there",
  flags: string[] = [],
) {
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
    .values({
      accountId: account!.id,
      externalId: crypto.randomUUID(),
      subject,
      lastMessageAt: new Date(at),
    })
    .returning();
  await db.insert(mailMessages).values({
    accountId: account!.id,
    threadId: thread!.id,
    externalId: crypto.randomUUID(),
    folder: "INBOX",
    uid: 1,
    uidValidity: "1",
    subject,
    from: [{ name: "Ann", address: "ann@x.com" }],
    to: [],
    cc: [],
    date: new Date(at),
    flags,
    labels: [],
    attachments: [],
    bodyText: body,
    snippet: body,
  });
  return thread!.id;
}

const good = '{"category":"actionable","score":150,"summary":"Reply needed."}';
const threadRow = async (db: Database, id: string) =>
  (await db.select().from(mailThreads).where(eq(mailThreads.id, id)))[0]!;

describe("triage", () => {
  test("stores category, clamped score and summary; handles fenced JSON", async () => {
    const db = await freshDb();
    const id = await seed(db, "u1", "t1", "2026-11-01T00:00:00Z");
    expect(await triageThread(db, fake("```json\n" + good + "\n```"), id, opts)).toEqual({ error: null });
    const t = await threadRow(db, id);
    expect(t).toMatchObject({
      triageCategory: "actionable",
      triageScore: 100,
      summary: "Reply needed.",
    });
    expect(t.triagedAt).toBeInstanceOf(Date);
  });

  test("garbage and AI errors store nothing", async () => {
    const db = await freshDb();
    const id = await seed(db, "u1", "t2", "2026-11-01T00:00:00Z");
    expect((await triageThread(db, fake("not json"), id, opts)).error).toBeString();
    const badCategory = '{"category":"x","score":1,"summary":"s"}';
    expect((await triageThread(db, fake(badCategory), id, opts)).error).toBeString();
    expect((await triageThread(db, fake({ error: "boom" }), id, opts)).error).toBe("boom");
    expect((await threadRow(db, id)).triagedAt).toBeNull();
  });

  test("pending run skips threads without bodies and re-triages only after a newer message", async () => {
    const db = await freshDb();
    const ready = await seed(db, "u1", "ready", "2026-11-02T00:00:00Z");
    await seed(db, "u1", "nobody", "2026-11-03T00:00:00Z", null);
    const run = (ai: AIProvider) => triagePendingThreads(db, ai, { limit: 10, ...withBodies });
    expect(await run(fake(good))).toEqual({ triaged: 1, failed: 0 });
    expect(await run(fake(good))).toEqual({ triaged: 0, failed: 0 });
    await db
      .update(mailThreads)
      .set({ lastMessageAt: new Date(Date.now() + 60_000) })
      .where(eq(mailThreads.id, ready));
    expect(await run(fake(good))).toEqual({ triaged: 1, failed: 0 });
  });

  test("a thread the model fails on is not retried until a newer message", async () => {
    const db = await freshDb();
    await seed(db, "u1", "broken", "2026-11-02T00:00:00Z");
    const run = (ai: AIProvider) => triagePendingThreads(db, ai, { limit: 10, ...opts });
    expect(await run(fake("not json"))).toEqual({ triaged: 0, failed: 1 });
    expect(await run(fake(good))).toEqual({ triaged: 0, failed: 0 });
  });
});

describe("inbox", () => {
  test("lists only the caller's threads, filters by category, paginates", async () => {
    const db = await freshDb();
    const a = await seed(db, "u1", "mine-new", "2026-11-05T00:00:00Z", "hi", ["\\Seen"]);
    await seed(db, "u1", "mine-old", "2026-11-04T00:00:00Z");
    const theirs = await seed(db, "u2", "theirs", "2026-11-06T00:00:00Z");
    await db.update(mailThreads).set({ triageCategory: "newsletter" }).where(eq(mailThreads.id, a));

    const all = await listThreads(db, "u1", { limit: 50 });
    expect(all.items.map((t) => t.subject)).toEqual(["mine-new", "mine-old"]);
    expect(all.items[0]).toMatchObject({ unread: false, snippet: "hi", messageCount: 1 });
    expect(all.items[1]!.unread).toBe(true);
    const news = await listThreads(db, "u1", { limit: 50, category: "newsletter" });
    expect(news.items).toHaveLength(1);

    const p1 = await listThreads(db, "u1", { limit: 1 });
    expect(p1.nextCursor).toBe(1);
    const p2 = await listThreads(db, "u1", { limit: 1, cursor: 1 });
    expect(p2.items[0]!.subject).toBe("mine-old");
    expect(p2.nextCursor).toBeNull();

    await expect(getThread(db, "u1", theirs)).rejects.toBeInstanceOf(MailThreadNotFoundError);
    expect((await getThread(db, "u1", a)).messages[0]!.bodyText).toBe("hi");
  });

  test("the inbox scope leaves out threads outside INBOX unless Gmail labels them \\Inbox", async () => {
    const db = await freshDb();
    const trashed = await seed(db, "u1", "trashed", "2026-11-05T00:00:00Z");
    const archived = await seed(db, "u1", "gmail-inbox", "2026-11-04T00:00:00Z");
    await db.update(mailMessages).set({ folder: "Trash" }).where(eq(mailMessages.threadId, trashed));
    await db
      .update(mailMessages)
      .set({ folder: "[Gmail]/All Mail", labels: ["\\Inbox"] })
      .where(eq(mailMessages.threadId, archived));
    const subjects = async (scope?: "inbox" | "all") =>
      (await listThreads(db, "u1", { limit: 50, scope })).items.map((t) => t.subject);
    expect(await subjects()).toEqual(["gmail-inbox"]);
    expect(await subjects("all")).toEqual(["trashed", "gmail-inbox"]);
  });

  test("on-demand triage needs a model and the caller's thread", async () => {
    const db = await freshDb();
    const mine = await seed(db, "u1", "mine", "2026-11-05T00:00:00Z");
    const theirs = await seed(db, "u2", "theirs", "2026-11-06T00:00:00Z");
    await expect(retriageThread(db, null, "u1", mine, opts)).rejects.toBeInstanceOf(
      TriageUnavailableError,
    );
    await expect(retriageThread(db, fake(good), "u1", theirs, opts)).rejects.toBeInstanceOf(
      MailThreadNotFoundError,
    );
    const done = await retriageThread(db, fake(good), "u1", mine, opts);
    expect(done.error).toBeNull();
    expect(done.thread.triageCategory).toBe("actionable");
  });

  test("the participant filter escapes LIKE wildcards and matches party fields only", async () => {
    const db = await freshDb();
    const id = await seed(db, "u1", "mine", "2026-11-05T00:00:00Z");
    for (const filter of ["%", "_", "name", "address", "\\"]) {
      expect((await listThreads(db, "u1", { limit: 50, participant: filter })).items).toEqual([]);
    }
    const found = await listThreads(db, "u1", { limit: 50, participant: "ann@x.com" });
    expect(found.items.map((thread) => thread.id)).toEqual([id]);
  });
});
