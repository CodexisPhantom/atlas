import type { AIProvider, StreamEvent } from "@atlas/ai";
import { mailAccounts, mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { expect, test } from "bun:test";

import { dashboardStats } from "./dashboard";
import { metered } from "./metered";
import { createTestDb } from "./test-db";

test("counts the user's inbox and the model calls made through metered()", async () => {
  const db = await createTestDb("ada");
  const [account] = await db
    .insert(mailAccounts)
    .values({
      userId: "ada",
      provider: "gmail",
      email: "ada@test.dev",
      username: "ada@test.dev",
      passwordEncrypted: "x",
      imapHost: "h",
      imapPort: 1,
      smtpHost: "h",
      smtpPort: 1,
    })
    .returning();
  const [thread] = await db
    .insert(mailThreads)
    .values({ accountId: account!.id, externalId: "t", triageCategory: "actionable" })
    .returning();
  await db.insert(mailMessages).values({
    accountId: account!.id,
    threadId: thread!.id,
    externalId: "m",
    folder: "INBOX",
    uid: 1,
    uidValidity: "1",
    from: [],
    to: [],
    cc: [],
    date: new Date("2026-11-10T12:00:00Z"),
    flags: [],
    labels: [],
    attachments: [],
  });

  const fake = {
    config: { model: "m" },
    async *streamChat(): AsyncGenerator<StreamEvent> {
      yield { type: "text", delta: "hi" };
      yield { type: "usage", inputTokens: 100, outputTokens: 20 };
    },
  } as unknown as AIProvider;
  const events: StreamEvent[] = [];
  for await (const event of metered(fake, db, "ada", "chat").streamChat([])) events.push(event);
  expect(events).toEqual([{ type: "text", delta: "hi" }]);

  // The usage row is stamped with the database clock, so read the window that ends today.
  const usage = (await dashboardStats(db, "ada")).ai;
  expect(usage.features[0]).toEqual({
    feature: "chat",
    calls: 1,
    inputTokens: 100,
    outputTokens: 20,
  });
  expect(usage.tokens.at(-1)!.value).toBe(120);

  const { mail } = await dashboardStats(db, "ada", new Date("2026-11-11T00:00:00Z"));
  expect(mail.threads).toBe(1);
  expect(mail.unread).toBe(1);
  expect(mail.categories[0]).toEqual({ category: "actionable", threads: 1 });
  expect(mail.received.at(-2)).toEqual({ day: "2026-11-10", value: 1 });

  expect((await dashboardStats(db, "someone-else")).mail.threads).toBe(0);
});
