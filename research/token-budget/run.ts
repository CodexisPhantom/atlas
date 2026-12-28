import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getThread } from "../../packages/api/src/mail/inbox";
import { searchMail } from "../../packages/api/src/mail/search";
import { createTestDb } from "../../packages/api/src/test-db";
import { mailAccounts, mailMessages, mailThreads } from "../../packages/db/src/schema/mail";

import {
  MODEL,
  PROVIDER,
  THINKING,
  alternateArms,
  redactDeep,
  runPi,
  type PathReplacement,
  type Usage,
} from "../lib/runner";

console.log = (...args: unknown[]) => console.error(...args);

const RAW_DIR = join(import.meta.dir, "raw");
const RESULTS_FILE = join(import.meta.dir, "results.json");
const MAILBOX_FILE = join(import.meta.dir, "mailbox.json");
const ROOT = join(import.meta.dir, "..", "..");
const REDACTIONS: PathReplacement[] = [{ path: ROOT, label: "<REPO>" }];

type Party = { name?: string; address?: string };
type MailboxMessage = {
  id: string;
  subject: string;
  from: Party[];
  to: Party[];
  cc: Party[];
  date: string;
  flags: string[];
  labels: string[];
  bodyText: string;
  snippet: string;
};
type MailboxThread = {
  id: string;
  subject: string;
  lastMessageAt: string;
  messages: MailboxMessage[];
};
type Mailbox = {
  seed: number;
  description: string;
  account: { id: string; userId: string; email: string };
  threads: MailboxThread[];
};

type Task = {
  id: string;
  question: string;
  score: (text: string) => { success: boolean; rubric: number; checks: Record<string, boolean> };
};

const tasks: Task[] = [
  {
    id: "hotel",
    question:
      "What is the reservation code for the Hotel Bellevue stay in Lisbon, and which dates does the reservation cover?",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        code: /blv[- ]?4827/i.test(text),
        dates: /\b12\b/.test(lower) && /\b15\b/.test(lower) && lower.includes("june"),
        year: /\b2027\b/.test(lower),
      };
      const success = checks.code && checks.dates && checks.year;
      const rubric = success
        ? 5
        : checks.code
          ? 4
          : checks.dates || checks.year
            ? 3
            : lower.includes("lisbon") || lower.includes("hotel")
              ? 2
              : 1;
      return { success, rubric, checks };
    },
  },
  {
    id: "invoice",
    question: "Which Nordwind Energie invoice is unpaid, and what amount is due?",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        invoice: /nw[- ]?2027[- ]?0312/i.test(text),
        amount: /419[.,]60/.test(text),
        currency: /\beur\b|€/i.test(text),
        deadline: /(?:30\s+april\s+2027|2027-04-30)/i.test(text),
      };
      const success = checks.invoice && checks.amount && checks.currency && checks.deadline;
      const rubric = success
        ? 5
        : checks.invoice
          ? 4
          : checks.amount || checks.currency || checks.deadline
            ? 3
            : lower.includes("nordwind")
              ? 2
              : 1;
      return { success, rubric, checks };
    },
  },
  {
    id: "meeting",
    question:
      "What time does the quarterly planning meeting start on 14 March 2027, and who is bringing the projector?",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        time: /\b0?9[:h]30\b/i.test(text),
        person: /mira\s+chen/i.test(text),
      };
      const success = checks.time && checks.person;
      const rubric = success
        ? 5
        : checks.time
          ? 4
          : checks.person
            ? 3
            : lower.includes("meeting")
              ? 2
              : 1;
      return { success, rubric, checks };
    },
  },
];

const WIDE_SYSTEM =
  "You are a careful assistant. Answer the user's question using only the mailbox below. Include exact facts and be concise. If the mailbox does not contain the answer, say so.";
const TARGETED_SYSTEM =
  "You are a careful assistant. Use the mail tools to answer the question. First search with short keywords, then read the matching message. Use only facts in the mail. Be concise and include exact facts. If no message contains the answer, say so.";

function formatParty(parties: Party[]): string {
  return parties.map((party) => (party.name ? `${party.name} <${party.address ?? ""}>` : (party.address ?? ""))).join(", ");
}

function formatMailbox(mailbox: Mailbox): string {
  return mailbox.threads
    .map(
      (thread) =>
        `=== THREAD ${thread.id}: ${thread.subject} ===\n` +
        thread.messages
          .map(
            (message) =>
              `--- Message ${message.id} ---\nFrom: ${formatParty(message.from)}\nTo: ${formatParty(message.to)}\nDate: ${message.date}\nSubject: ${message.subject}\nLabels: ${message.labels.join(" ")}\n\n${message.bodyText}`,
          )
          .join("\n\n"),
    )
    .join("\n\n");
}

async function seedMailbox(mailbox: Mailbox) {
  const db = await createTestDb(mailbox.account.userId);
  await db.insert(mailAccounts).values({
    id: mailbox.account.id,
    userId: mailbox.account.userId,
    provider: "gmail",
    email: mailbox.account.email,
    username: mailbox.account.email,
    passwordEncrypted: "fixture",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    enabled: true,
    status: "ok",
  });
  let uid = 100;
  for (const thread of mailbox.threads) {
    await db.insert(mailThreads).values({
      id: thread.id,
      accountId: mailbox.account.id,
      externalId: thread.id,
      subject: thread.subject,
      lastMessageAt: new Date(thread.lastMessageAt),
    });
    for (const message of thread.messages) {
      uid += 1;
      await db.insert(mailMessages).values({
        id: message.id,
        accountId: mailbox.account.id,
        threadId: thread.id,
        externalId: message.id,
        folder: message.labels.includes("\\Sent") ? "[Gmail]/Sent Mail" : "INBOX",
        uid,
        uidValidity: "fixture",
        messageId: `<${message.id}@example>`,
        subject: message.subject,
        from: message.from,
        to: message.to,
        cc: message.cc,
        date: new Date(message.date),
        flags: message.flags,
        labels: message.labels,
        attachments: [],
        bodyText: message.bodyText,
        snippet: message.snippet,
      });
    }
  }
  return db;
}

type RunRecord = {
  runId: string;
  arm: "wide" | "targeted";
  task: string;
  model: string;
  provider: string;
  thinking: string;
  question: string;
  promptChars: number;
  promptSha256: string;
  prompt?: string;
  usage: Usage;
  iterations: number;
  wallMs: number;
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  finalText: string;
  toolCalls: { name: string; arguments: unknown; result: string; isError: boolean; durationMs: number | null }[];
  exitCode: number | null;
  error: string | null;
  retries: number;
};

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const mailbox = JSON.parse(readFileSync(MAILBOX_FILE, "utf8")) as Mailbox;
  const formatted = formatMailbox(mailbox);
  const db = await seedMailbox(mailbox);
  const preflight = await Promise.all(
    ["Hotel Bellevue Lisbon", "Nordwind Energie invoice", "quarterly planning meeting projector"].map(
      async (query) => ({
        query,
        hits: (await searchMail(db, null, mailbox.account.userId, { query, limit: 3 })).length,
      }),
    ),
  );
  console.error("preflight", JSON.stringify(preflight));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/search") {
        const query = url.searchParams.get("q") ?? "";
        const rawLimit = Number(url.searchParams.get("limit") ?? 3);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(5, Math.round(rawLimit))) : 3;
        try {
          const rows = await searchMail(db, null, mailbox.account.userId, { query, limit });
          return Response.json({
            results: rows.map((row) => ({
              threadId: row.id,
              messageId: row.match.messageId,
              subject: row.subject,
              date: row.lastMessageAt,
              highlight: row.match.highlight,
            })),
          });
        } catch (error) {
          return Response.json({ error: (error as Error).message }, { status: 500 });
        }
      }
      if (url.pathname === "/message") {
        const id = url.searchParams.get("id") ?? "";
        const threadId = url.searchParams.get("threadId") ?? "";
        try {
          const thread = await getThread(db, mailbox.account.userId, threadId);
          const message = thread.messages.find((item) => item.id === id);
          if (!message) return Response.json({ error: "Message not found" }, { status: 404 });
          return Response.json({
            id: message.id,
            threadId,
            subject: message.subject,
            from: message.from,
            to: message.to,
            date: message.date,
            bodyText: message.bodyText,
          });
        } catch {
          return Response.json({ error: "Message not found" }, { status: 404 });
        }
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });
  const mailToolUrl = `http://127.0.0.1:${server.port}`;

  rmSync(RAW_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
  const records: RunRecord[] = [];
  try {
    for (const [taskIndex, task] of tasks.entries()) {
      for (const arm of alternateArms(["wide", "targeted"] as const, taskIndex)) {
        const widePrompt = `Question: ${task.question}\n\nMailbox:\n\n${formatted}`;
        const prompt = arm === "wide" ? widePrompt : task.question;
        const result = await runPi({
          cwd: join(import.meta.dir, ".."),
          prompt,
          systemPrompt: arm === "wide" ? WIDE_SYSTEM : TARGETED_SYSTEM,
          noTools: arm === "wide",
          tools: arm === "targeted" ? ["search_mail", "read_message"] : undefined,
          extensions: arm === "targeted" ? [join(import.meta.dir, "mail-tools-ext.ts")] : undefined,
          env: arm === "targeted" ? { MAIL_TOOL_URL: mailToolUrl } : undefined,
        });
        const scored = task.score(result.finalText);
        const runId = `${task.id}-${arm}`;
        const record: RunRecord = {
          runId,
          arm,
          task: task.id,
          model: MODEL,
          provider: PROVIDER,
          thinking: THINKING,
          question: task.question,
          promptChars: prompt.length,
          promptSha256: createHash("sha256").update(prompt).digest("hex"),
          prompt: prompt.length <= 5000 ? prompt : undefined,
          usage: result.usage,
          iterations: result.iterations,
          wallMs: result.wallMs,
          success: scored.success,
          rubric: scored.rubric,
          checks: scored.checks,
          finalText: result.finalText,
          toolCalls: result.toolCalls.map((call) => ({
            name: call.name,
            arguments: call.arguments,
            result: call.result.slice(0, 3000),
            isError: call.isError,
            durationMs: call.durationMs,
          })),
          exitCode: result.exitCode,
          error: result.error,
          retries: result.retries,
        };
        const safeRecord = redactDeep(record, REDACTIONS);
        records.push(safeRecord);
        writeFileSync(join(RAW_DIR, `${runId}.json`), `${JSON.stringify(safeRecord, null, 2)}\n`, "utf8");
        console.error(
          `${runId}: tokens=${result.usage.totalTokens} iters=${result.iterations} wall=${result.wallMs}ms retries=${result.retries} success=${scored.success} rubric=${scored.rubric}${result.error ? ` error=${result.error}` : ""}`,
        );
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 2500));
      }
    }
  } finally {
    server.stop(true);
  }

  const summary = summarize(records);
  const results = redactDeep(
    {
      startedAt,
      finishedAt: new Date().toISOString(),
      conditions: {
        provider: PROVIDER,
        model: MODEL,
        thinking: THINKING,
        pi: "1.12.0",
        bun: Bun.version,
        corpus: {
          file: "research/token-budget/mailbox.json",
          seed: mailbox.seed,
          threads: mailbox.threads.length,
          messages: mailbox.threads.reduce((total, thread) => total + thread.messages.length, 0),
          chars: JSON.stringify(mailbox).length,
          fileBytes: Buffer.byteLength(readFileSync(MAILBOX_FILE, "utf8")),
        },
        armOrder: "alternates wide and targeted across tasks; recorded run used fixed order wide then targeted",
        wide: "full mailbox text in the user prompt, no tools",
        targeted: "pi extension tools search_mail and read_message over packages/api searchMail and mail_messages",
        scoring: "deterministic keyword checks in research/token-budget/run.ts",
      },
      preflight,
      runs: records,
      summary,
    },
    REDACTIONS,
  );
  writeFileSync(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`, "utf8");
  console.error(JSON.stringify({ preflight, summary }, null, 2));
}

function summarize(records: RunRecord[]) {
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    groups.set(record.arm, [...(groups.get(record.arm) ?? []), record]);
  }
  return [...groups.entries()].map(([arm, runs]) => ({
    arm,
    runs: runs.length,
    meanTokens: Math.round(runs.reduce((n, run) => n + run.usage.totalTokens, 0) / runs.length),
    meanInput: Math.round(runs.reduce((n, run) => n + run.usage.input, 0) / runs.length),
    meanCacheRead: Math.round(runs.reduce((n, run) => n + run.usage.cacheRead, 0) / runs.length),
    meanIterations: Number((runs.reduce((n, run) => n + run.iterations, 0) / runs.length).toFixed(2)),
    meanWallMs: Math.round(runs.reduce((n, run) => n + run.wallMs, 0) / runs.length),
    successRate: Number(((runs.filter((run) => run.success).length / runs.length) * 100).toFixed(1)),
    meanRubric: Number((runs.reduce((n, run) => n + run.rubric, 0) / runs.length).toFixed(2)),
    totalRetries: runs.reduce((n, run) => n + run.retries, 0),
  }));
}

await main();
