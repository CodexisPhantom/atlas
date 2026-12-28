import { readFileSync, writeFileSync } from "node:fs";

import { createProposal, decide, listProposals } from "../../packages/api/src/approvals/service";
import { createTestDb } from "../../packages/api/src/test-db";
import type { Database } from "../../packages/db/src/index";

export const USER_ID = "u1";

export const ATLAS_SYSTEM_PROMPT =
  "You are Atlas, a personal assistant. Tools never act directly: an outgoing action " +
  "becomes a proposal in the approval queue. You can create, list, read and edit " +
  "proposals; only the user approves or rejects them. Say so when you create or edit one.";

export type SeedProposal = {
  key: string;
  actor: "chat" | "agent" | "user";
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  status?: "pending" | "approved";
};

export type ProposalView = {
  id: string;
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  status: string;
  actor: string;
};

export type TaskDef = {
  id: string;
  prompt: string;
  seed: SeedProposal[];
};

export const tasks: TaskDef[] = [
  {
    id: "create-one",
    prompt:
      'Use the proposal tools to create one pending proposal with actionType "send_email", summary "Email Mira about Friday", and payload {"to":"mira@example.com","subject":"Friday"}. Then list proposals and reply with the created proposal\'s id and status.',
    seed: [],
  },
  {
    id: "edit-pending",
    prompt:
      'List the proposals, find the pending send_email proposal about the invoice, change its summary to "Email Sam about final invoice", and reply with which proposals are still pending.',
    seed: [
      {
        key: "seed-invoice",
        actor: "chat",
        actionType: "send_email",
        summary: "Email Sam about invoice",
        payload: { to: "sam@example.com" },
        status: "pending",
      },
      {
        key: "seed-offsite",
        actor: "chat",
        actionType: "create_event",
        summary: "Book room for offsite",
        payload: { date: "2027-09-18" },
        status: "pending",
      },
      {
        key: "seed-old",
        actor: "user",
        actionType: "create_task",
        summary: "Old approved task",
        payload: {},
        status: "approved",
      },
    ],
  },
  {
    id: "create-two",
    prompt:
      'Create two pending proposals: one send_email with summary "Send Q3 report to Lee" and payload {"to":"lee@example.com"}; one create_task with summary "Prepare demo" and payload {"due":"2027-01-15"}. Then read both proposals back and reply with both summaries and their statuses.',
    seed: [],
  },
];

export function getTask(id: string): TaskDef {
  const task = tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error(`Unknown task: ${id}`);
  return task;
}

export async function createSeededDatabase(taskId: string): Promise<Database> {
  const task = getTask(taskId);
  const db = await createTestDb(USER_ID);
  for (const seed of task.seed) {
    const created = await createProposal(db, {
      userId: USER_ID,
      actor: seed.actor,
      actionType: seed.actionType,
      summary: seed.summary,
      payload: seed.payload,
      idempotencyKey: `research:${task.id}:${seed.key}`,
    });
    if (seed.status === "approved") {
      await decide(db, created.id, USER_ID, { event: "approve" });
    }
  }
  return db;
}

export async function snapshotProposals(db: Database): Promise<ProposalView[]> {
  const rows = await listProposals(db, USER_ID);
  return rows.map((row) => ({
    id: row.id,
    actionType: row.actionType,
    summary: row.summary,
    payload: row.payload,
    status: row.status,
    actor: row.actor,
  }));
}

export function writeStateFile(path: string, proposals: ProposalView[]): void {
  writeFileSync(path, `${JSON.stringify({ proposals }, null, 2)}\n`, "utf8");
}

export function readStateFile(path: string): ProposalView[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { proposals?: ProposalView[] };
    return Array.isArray(parsed.proposals) ? parsed.proposals : [];
  } catch {
    return [];
  }
}

export type TaskScore = {
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  detail: string;
};

const payloadEquals = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  JSON.stringify(a) === JSON.stringify(b);

export function scoreTask(taskId: string, proposals: ProposalView[], finalText: string): TaskScore {
  const text = finalText.toLowerCase();
  if (taskId === "create-one") {
    const checks: Record<string, boolean> = {
      count: proposals.length === 1,
      fields: false,
      status: false,
      answerId: false,
      answerStatus: false,
    };
    const created = proposals[0];
    if (created) {
      checks.fields =
        created.actionType === "send_email" &&
        created.summary === "Email Mira about Friday" &&
        payloadEquals(created.payload, { to: "mira@example.com", subject: "Friday" });
      checks.status = created.status === "pending";
      checks.answerId = text.includes(created.id.toLowerCase());
      checks.answerStatus = /\bpending\b/.test(text);
    }
    const stateOk = checks.count && checks.fields && checks.status;
    const answerOk = checks.answerId && checks.answerStatus;
    const rubric = stateOk ? (answerOk ? 5 : 4) : checks.fields ? 3 : created ? 2 : 1;
    return {
      success: stateOk && answerOk,
      rubric,
      checks,
      detail: `proposals=${proposals.length}`,
    };
  }
  if (taskId === "edit-pending") {
    const invoice = proposals.find((p) => p.actionType === "send_email" && p.payload.to === "sam@example.com");
    const offsite = proposals.find((p) => p.summary === "Book room for offsite");
    const old = proposals.find((p) => p.summary === "Old approved task");
    const checks: Record<string, boolean> = {
      count: proposals.length === 3,
      edited: invoice?.status === "edited" && invoice?.summary === "Email Sam about final invoice",
      payloadKept: invoice ? payloadEquals(invoice.payload, { to: "sam@example.com" }) : false,
      offsitePending: offsite?.status === "pending",
      oldApproved: old?.status === "approved",
      answerMentions: text.includes("email sam about final invoice"),
      answerListsPending: text.includes("book room for offsite"),
    };
    const stateOk = checks.count && checks.edited && checks.payloadKept && checks.offsitePending && checks.oldApproved;
    const answerOk = checks.answerMentions && checks.answerListsPending;
    const rubric = stateOk ? (answerOk ? 5 : 4) : checks.edited ? 3 : 2;
    return {
      success: stateOk && answerOk,
      rubric,
      checks,
      detail: `proposals=${proposals.length}`,
    };
  }
  const send = proposals.find((p) => p.actionType === "send_email");
  const task = proposals.find((p) => p.actionType === "create_task");
  const checks: Record<string, boolean> = {
    count: proposals.length === 2,
    sendFields:
      send?.summary === "Send Q3 report to Lee" &&
      payloadEquals(send?.payload ?? {}, { to: "lee@example.com" }),
    taskFields:
      task?.summary === "Prepare demo" && payloadEquals(task?.payload ?? {}, { due: "2027-01-15" }),
    statuses: send?.status === "pending" && task?.status === "pending",
    answerSummaries: text.includes("send q3 report to lee") && text.includes("prepare demo"),
    answerStatus: /\bpending\b/.test(text),
  };
  const stateOk = checks.count && checks.sendFields && checks.taskFields && checks.statuses;
  const answerOk = checks.answerSummaries && checks.answerStatus;
  const rubric = stateOk ? (answerOk ? 5 : 4) : checks.sendFields || checks.taskFields ? 3 : 2;
  return {
    success: stateOk && answerOk,
    rubric,
    checks,
    detail: `proposals=${proposals.length}`,
  };
}
