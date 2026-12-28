import type { Database } from "@atlas/db";
import { aiFeatures, aiUsage } from "@atlas/db/schema/ai";
import { mailAccounts, mailMessages, mailThreads, triageCategories } from "@atlas/db/schema/mail";
import { proposals } from "@atlas/db/schema/proposals";
import { and, count, eq, gte, inArray, sql, sum } from "drizzle-orm";

import { inInbox } from "./mail/inbox";

export const STATS_DAYS = 14;

/** The user's inbox as it is now, plus mail received and model calls over the last days (UTC). */
export async function dashboardStats(db: Database, userId: string, now = new Date()) {
  const days = Array.from({ length: STATS_DAYS }, (_, i) =>
    new Date(now.getTime() - (STATS_DAYS - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
  const since = new Date(`${days[0]}T00:00:00Z`);
  const messageDay = sql<string>`to_char(${mailMessages.date}, 'YYYY-MM-DD')`;
  const usageDay = sql<string>`to_char(${aiUsage.createdAt}, 'YYYY-MM-DD')`;
  const ownUsage = and(eq(aiUsage.userId, userId), gte(aiUsage.createdAt, since));
  const totals = {
    calls: count(),
    inputTokens: sum(aiUsage.inputTokens).mapWith(Number),
    outputTokens: sum(aiUsage.outputTokens).mapWith(Number),
  };

  const [categories, received, [approvals], features, usage] = await Promise.all([
    db
      .select({
        category: mailThreads.triageCategory,
        threads: count(),
        unread: sql<number>`count(*) filter (where exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and not ('\\Seen' = any(${mailMessages.flags}))))`.mapWith(
          Number,
        ),
      })
      .from(mailThreads)
      .innerJoin(mailAccounts, eq(mailAccounts.id, mailThreads.accountId))
      .where(
        and(
          eq(mailAccounts.userId, userId),
          sql`exists (select 1 from ${mailMessages} where ${mailMessages.threadId} = ${mailThreads.id} and ${inInbox})`,
        ),
      )
      .groupBy(mailThreads.triageCategory),
    db
      .select({ day: messageDay, messages: count() })
      .from(mailMessages)
      .innerJoin(mailAccounts, eq(mailAccounts.id, mailMessages.accountId))
      .where(and(eq(mailAccounts.userId, userId), gte(mailMessages.date, since), inInbox))
      .groupBy(messageDay),
    db
      .select({ pending: count() })
      .from(proposals)
      .where(and(eq(proposals.userId, userId), inArray(proposals.status, ["pending", "edited"]))),
    db
      .select({ feature: aiUsage.feature, ...totals })
      .from(aiUsage)
      .where(ownUsage)
      .groupBy(aiUsage.feature),
    db
      .select({ day: usageDay, ...totals })
      .from(aiUsage)
      .where(ownUsage)
      .groupBy(usageDay),
  ]);

  return {
    mail: {
      threads: categories.reduce((n, row) => n + row.threads, 0),
      unread: categories.reduce((n, row) => n + row.unread, 0),
      pendingApprovals: approvals!.pending,
      /** `null` is mail not triaged yet. */
      categories: [...triageCategories, null].map((category) => ({
        category,
        threads: categories.find((row) => row.category === category)?.threads ?? 0,
      })),
      received: days.map((day) => ({
        day,
        value: received.find((row) => row.day === day)?.messages ?? 0,
      })),
    },
    ai: {
      features: aiFeatures.map((feature) => {
        const row = features.find((r) => r.feature === feature);
        return {
          feature,
          calls: row?.calls ?? 0,
          inputTokens: row?.inputTokens ?? 0,
          outputTokens: row?.outputTokens ?? 0,
        };
      }),
      tokens: days.map((day) => {
        const row = usage.find((r) => r.day === day);
        return { day, value: (row?.inputTokens ?? 0) + (row?.outputTokens ?? 0) };
      }),
    },
  };
}
