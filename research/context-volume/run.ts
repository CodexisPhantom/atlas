import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
const THREAD_FILE = join(import.meta.dir, "thread.json");
const ROOT = join(import.meta.dir, "..", "..");
const REDACTIONS: PathReplacement[] = [{ path: ROOT, label: "<REPO>" }];

type Party = { name: string; address: string };
type ThreadMessage = {
  id: string;
  index: number;
  from: Party;
  to: Party[];
  date: string;
  subject: string;
  bodyText: string;
};
type Thread = {
  seed: number;
  description: string;
  subject: string;
  participants: string[];
  messages: ThreadMessage[];
};

type Task = {
  id: string;
  question: string;
  score: (text: string) => { success: boolean; rubric: number; checks: Record<string, boolean> };
};

const decisionOwners = [
  { name: "sofia almeida", pattern: /sofia\s+almeida/gi },
  { name: "luca ferrari", pattern: /luca\s+ferrari/gi },
  { name: "priya nair", pattern: /priya\s+nair/gi },
];

function nearestOwner(text: string, start: number, length: number): string | null {
  const center = start + length / 2;
  let nearest: string | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const owner of decisionOwners) {
    const pattern = new RegExp(owner.pattern.source, owner.pattern.flags);
    for (const match of text.matchAll(pattern)) {
      const matchStart = match.index ?? 0;
      const distance = Math.abs(matchStart + match[0].length / 2 - center);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = owner.name;
      }
    }
  }
  return nearest;
}

function pairedWithOwner(text: string, decision: RegExp, ownerName: string): boolean {
  const flags = decision.flags.includes("g") ? decision.flags : `${decision.flags}g`;
  const pattern = new RegExp(decision.source, flags);
  for (const match of text.matchAll(pattern)) {
    if (nearestOwner(text, match.index ?? 0, match[0].length) === ownerName) return true;
  }
  return false;
}

const tasks: Task[] = [
  {
    id: "venue-budget",
    question: "What venue, date, and per-person budget were confirmed for the team offsite?",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        venue: /kraftwerk\s+z(?:ü|u)rich/i.test(text),
        date: /18\s+september\s+2027/i.test(text),
        budget: /chf\s*140\b/i.test(text),
      };
      const count = [checks.venue, checks.date, checks.budget].filter(Boolean).length;
      const success = count === 3;
      const rubric = count === 3 ? 5 : count === 2 ? 4 : count === 1 ? 3 : lower.includes("offsite") ? 2 : 1;
      return { success, rubric, checks };
    },
  },
  {
    id: "catering-deadline",
    question: "Who is running catering, and what is the headcount deadline?",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        person: /sofia\s+almeida/i.test(text),
        deadline: /3\s+september\s+2027/i.test(text),
      };
      const success = checks.person && checks.deadline;
      const rubric = success ? 5 : checks.person || checks.deadline ? 4 : lower.includes("catering") ? 2 : 1;
      return { success, rubric, checks };
    },
  },
  {
    id: "open-decisions",
    question: "List the three open decisions from the thread and the owner of each.",
    score: (text) => {
      const lower = text.toLowerCase();
      const checks = {
        menu: pairedWithOwner(text, /menu\s+tasting/i, "sofia almeida"),
        shuttle: pairedWithOwner(text, /shuttle\s+bus/i, "luca ferrari"),
        budget: pairedWithOwner(text, /budget\s+cap/i, "priya nair"),
      };
      const count = [checks.menu, checks.shuttle, checks.budget].filter(Boolean).length;
      const success = count === 3;
      const rubric = count === 3 ? 5 : count === 2 ? 4 : count === 1 ? 3 : lower.includes("decision") ? 2 : 1;
      return { success, rubric, checks };
    },
  },
];

const STOPWORDS = new Set([
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "that",
  "this",
  "these",
  "those",
  "with",
  "from",
  "have",
  "has",
  "had",
  "were",
  "was",
  "will",
  "would",
  "could",
  "should",
  "about",
  "into",
  "over",
  "under",
  "after",
  "before",
  "between",
  "there",
  "their",
  "they",
  "them",
  "your",
  "yours",
  "does",
  "did",
  "for",
  "and",
  "the",
  "are",
  "you",
  "each",
  "list",
  "three",
  "team",
  "thread",
]);

function queryTokens(question: string): string[] {
  return [...new Set(question.toLowerCase().match(/[a-z0-9äöüéèàç]+/g) ?? [])].filter(
    (token) => token.length >= 3 && !STOPWORDS.has(token),
  );
}

function selectRelevant(messages: ThreadMessage[], question: string, limit = 6): ThreadMessage[] {
  const tokens = queryTokens(question);
  const scored = messages.map((message) => {
    const haystack = `${message.subject} ${message.bodyText}`.toLowerCase();
    const score = tokens.reduce((total, token) => total + (haystack.includes(token) ? 1 : 0), 0);
    return { message, score };
  });
  const selected = scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.message.index - a.message.index)
    .slice(0, limit)
    .map((entry) => entry.message)
    .sort((a, b) => a.index - b.index);
  return selected;
}

function formatMessages(messages: ThreadMessage[]): string {
  return messages
    .map(
      (message) =>
        `--- Message ${message.id} ---\nFrom: ${message.from.name} <${message.from.address}>\nDate: ${message.date}\nSubject: ${message.subject}\n\n${message.bodyText}`,
    )
    .join("\n\n");
}

const SYSTEM =
  "You are a careful assistant. Answer the user's question using only the thread below. Include exact facts and be concise. If the thread does not contain the answer, say so.";

type RunRecord = {
  runId: string;
  arm: "whole-history" | "selected";
  task: string;
  model: string;
  provider: string;
  thinking: string;
  question: string;
  messageCount: number;
  selectedMessageIds?: string[];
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
  const thread = JSON.parse(readFileSync(THREAD_FILE, "utf8")) as Thread;
  rmSync(RAW_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
  const preflight = tasks.map((task) => ({
    task: task.id,
    selectedMessageIds: selectRelevant(thread.messages, task.question).map((message) => message.id),
  }));
  console.error("preflight", JSON.stringify(preflight));

  const records: RunRecord[] = [];
  for (const [taskIndex, task] of tasks.entries()) {
    const selected = selectRelevant(thread.messages, task.question);
    for (const arm of alternateArms(["whole-history", "selected"] as const, taskIndex)) {
      const messages = arm === "whole-history" ? thread.messages : selected;
      const prompt = `Question: ${task.question}\n\nThread:\n\n${formatMessages(messages)}`;
      const result = await runPi({
        cwd: join(import.meta.dir, ".."),
        prompt,
        systemPrompt: SYSTEM,
        noTools: true,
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
        messageCount: messages.length,
        selectedMessageIds: arm === "selected" ? selected.map((message) => message.id) : undefined,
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
        `${runId}: messages=${messages.length} tokens=${result.usage.totalTokens} iters=${result.iterations} wall=${result.wallMs}ms retries=${result.retries} success=${scored.success} rubric=${scored.rubric}${result.error ? ` error=${result.error}` : ""}`,
      );
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 2500));
    }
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
          file: "research/context-volume/thread.json",
          seed: thread.seed,
          messages: thread.messages.length,
          chars: JSON.stringify(thread).length,
          fileBytes: Buffer.byteLength(readFileSync(THREAD_FILE, "utf8")),
        },
        armOrder:
          "alternates whole-history and selected across tasks; recorded run used fixed order whole-history then selected",
        wholeHistory: "all thread messages in the user prompt, no tools",
        selected:
          "deterministic keyword-overlap selection of at most 6 messages using queryTokens/selectRelevant in run.ts, no LLM call in the selection step",
        scoring: "deterministic keyword checks in research/context-volume/run.ts",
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
