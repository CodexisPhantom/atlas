import type { Database } from "@atlas/db";
import {
  mailAccounts,
  mailMessages,
  mailProviders,
  mailThreads,
  syncState,
} from "@atlas/db/schema/mail";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

import { createTestDb } from "../test-db";
import { createMailAccount, setMailEnabled } from "./accounts";
import { openMailConnector, type MailConnectionConfig, type MailConnector } from "./connector";
import { cloneFixture, startFakeImap, type FakeServer, type ImapFixture } from "./fixtures";
import { syncDueMailAccounts, syncMailAccount } from "./sync";

let db: Database;
const userId = "u1";
const key = new Uint8Array(randomBytes(32));
const password = "app-password-1234";

beforeAll(async () => {
  db = await createTestDb(userId);
});

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

/** A mutable fake server, an account for it, and an `open` that dials the fake instead. */
async function setup(provider: (typeof mailProviders)[number]) {
  const fixture = cloneFixture(provider);
  const email = `${crypto.randomUUID()}@example.com`;
  const imap = startFakeImap(fixture, { user: email, pass: password });
  servers.push(imap);
  const account = await createMailAccount(db, key, { userId, provider, email, password });
  const open = (config: MailConnectionConfig) =>
    openMailConnector({ ...config, imap: { host: "127.0.0.1", port: imap.port, tls: "off" } });
  const sync = () => syncMailAccount(db, key, account.id, userId, open);
  return { fixture, account, sync };
}

const messagesOf = (accountId: string) =>
  db.select().from(mailMessages).where(eq(mailMessages.accountId, accountId));
const threadsOf = (accountId: string) =>
  db.select().from(mailThreads).where(eq(mailThreads.accountId, accountId));
const stateOf = (accountId: string) =>
  db.select().from(syncState).where(eq(syncState.accountId, accountId));

const bumpModseq = (fixture: ImapFixture) =>
  Math.max(...fixture.messages.map((m) => m.modseq)) + 10;

for (const provider of mailProviders) {
  // Gmail syncs only All Mail. Dovecot syncs INBOX, Sent, Drafts and Trash.
  const folders = provider === "gmail" ? 1 : 4;

  describe(`mirror sync against ${provider} fixtures`, () => {
    test("first sync mirrors threads, messages, labels, flags and attachments", async () => {
      const { fixture, account, sync } = await setup(provider);
      const stats = await sync();
      expect(stats).toEqual({ folders, inserted: folders * 2, updated: 0, deleted: 0 });

      const rows = await messagesOf(account.id);
      const first = fixture.messages[0]!;
      const row = rows.find((r) => r.messageId === first.messageId)!;
      expect(row).toMatchObject({
        subject: first.subject,
        flags: first.flags,
        labels: first.labels ?? [],
        from: [{ name: first.from[0], address: first.from[1] }],
        attachments: [
          {
            partId: "2",
            filename: first.attachments![0]!.filename,
            contentType: first.attachments![0]!.contentType.join("/").toLowerCase(),
            size: first.attachments![0]!.size,
          },
        ],
      });
      expect(row.date).toEqual(new Date(first.date));
      const second = rows.find((r) => r.messageId === fixture.messages[1]!.messageId)!;
      expect(second.attachments).toEqual([]);

      expect(await threadsOf(account.id)).toHaveLength(2);
      expect(await stateOf(account.id)).toHaveLength(folders);
    });

    test("bodies are backfilled with text and snippet", async () => {
      const { fixture, account, sync } = await setup(provider);
      await sync();
      const rows = await messagesOf(account.id);
      const first = fixture.messages[0]!;
      const row = rows.find((r) => r.messageId === first.messageId)!;
      expect(row.bodyText).toBe(`Body of ${first.subject}`);
      expect(row.snippet).toBe(`Body of ${first.subject}`);
      expect(rows.every((r) => r.bodyText !== null)).toBe(true);
    });

    test("a second sync over unchanged data writes nothing", async () => {
      const { account, sync } = await setup(provider);
      await sync();
      const before = {
        messages: await messagesOf(account.id),
        threads: await threadsOf(account.id),
        state: await stateOf(account.id),
      };

      expect(await sync()).toEqual({ folders, inserted: 0, updated: 0, deleted: 0 });
      const key = (r: { id: string }) => r.id;
      const sorted = <T extends { id: string }>(rows: T[]) =>
        rows.toSorted((a, b) => key(a).localeCompare(key(b)));
      expect(sorted(await messagesOf(account.id))).toEqual(sorted(before.messages));
      expect(sorted(await threadsOf(account.id))).toEqual(sorted(before.threads));
      expect(sorted(await stateOf(account.id))).toEqual(sorted(before.state));
    });

    test("a flag change is one update per mirrored copy", async () => {
      const { fixture, account, sync } = await setup(provider);
      await sync();
      const target = fixture.messages[1]!;
      target.flags = ["\\Seen"];
      target.modseq = bumpModseq(fixture);

      expect(await sync()).toEqual({ folders, inserted: 0, updated: folders, deleted: 0 });
      const rows = (await messagesOf(account.id)).filter((r) => r.messageId === target.messageId);
      expect(rows.every((r) => r.flags.join() === "\\Seen")).toBe(true);
      expect(await sync()).toEqual({ folders, inserted: 0, updated: 0, deleted: 0 });
    });

    test("a message removed on the server is removed from the mirror", async () => {
      const { fixture, account, sync } = await setup(provider);
      await sync();
      const [gone] = fixture.messages.splice(0, 1);

      expect(await sync()).toEqual({ folders, inserted: 0, updated: 0, deleted: folders });
      const rows = await messagesOf(account.id);
      expect(rows.some((r) => r.messageId === gone!.messageId)).toBe(false);
      expect(rows).toHaveLength(folders);
      // Its thread had no other message.
      expect(await threadsOf(account.id)).toHaveLength(1);
    });
  });
}

test("a reply joins its parent's thread when the provider gives no thread id", async () => {
  const { fixture, account, sync } = await setup("infomaniak");
  await sync();
  const parent = fixture.messages[1]!;
  fixture.messages.push({
    ...parent,
    uid: 14,
    modseq: bumpModseq(fixture),
    flags: [],
    attachments: undefined,
    date: "2026-11-05T08:00:00Z",
    subject: "Re: Réunion lundi",
    messageId: "<re-meeting@ik.me>",
    inReplyTo: parent.messageId,
  });

  const stats = await sync();
  expect(stats.inserted).toBe(4);
  expect(await threadsOf(account.id)).toHaveLength(2);
  const rows = await messagesOf(account.id);
  const threadOf = (messageId: string) =>
    new Set(rows.filter((r) => r.messageId === messageId).map((r) => r.threadId));
  const parentThread = threadOf(parent.messageId);
  expect(parentThread.size).toBe(1);
  expect(threadOf("<re-meeting@ik.me>")).toEqual(parentThread);
  const [thread] = await db
    .select()
    .from(mailThreads)
    .where(eq(mailThreads.id, [...parentThread][0]!));
  expect(thread!.lastMessageAt).toEqual(new Date("2026-11-05T08:00:00Z"));
});

describe("scheduled sync", () => {
  test("skips disabled, auth_failed and not-yet-due accounts, and survives a failure", async () => {
    // Own database: the tick syncs every due account, including the ones other tests made.
    const db = await createTestDb(userId);
    const now = new Date("2026-11-09T12:00:00Z");
    const add = (name: string) =>
      createMailAccount(db, key, {
        userId,
        provider: "gmail",
        email: `${name}-${crypto.randomUUID()}@example.com`,
        password,
      });
    const [fresh, retryDue, retryLater, disabled, authFailed, broken] = await Promise.all(
      ["fresh", "due", "later", "off", "auth", "broken"].map(add),
    );
    const set = (id: string, values: Partial<typeof mailAccounts.$inferInsert>) =>
      db.update(mailAccounts).set(values).where(eq(mailAccounts.id, id));
    await set(retryDue!.id, { status: "error", nextRetryAt: new Date("2026-11-09T11:59:00Z") });
    await set(retryLater!.id, { status: "error", nextRetryAt: new Date("2026-11-09T12:01:00Z") });
    await setMailEnabled(db, disabled!.id, userId, false);
    await set(authFailed!.id, { status: "auth_failed" });

    const opened: string[] = [];
    const open = async (config: MailConnectionConfig) => {
      opened.push(config.auth.user);
      if (config.auth.user === broken!.email) throw new Error("connect ETIMEDOUT");
      return { listFolders: async () => [], close: async () => {} } as unknown as MailConnector;
    };

    const results = await syncDueMailAccounts(db, key, now, open);
    expect(opened.toSorted()).toEqual([fresh!.email, retryDue!.email, broken!.email].toSorted());
    expect(results).toHaveLength(3);
    expect(results.find((r) => r.accountId === broken!.id)).toEqual({
      accountId: broken!.id,
      error: "connect ETIMEDOUT",
    });
    expect(results.find((r) => r.accountId === fresh!.id)).toEqual({
      accountId: fresh!.id,
      stats: { folders: 0, inserted: 0, updated: 0, deleted: 0 },
    });
  });
});
