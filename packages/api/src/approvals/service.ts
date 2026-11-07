import type { Database } from "@atlas/db";
import { proposals } from "@atlas/db/schema/proposals";
import { EventPublisher } from "@orpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { log } from "evlog";

import { transition } from "./state";

export type Proposal = typeof proposals.$inferSelect;

/** Runs an approved action. Throwing marks the proposal failed. */
export type Executor = (payload: Record<string, unknown>, proposal: Proposal) => Promise<unknown>;

/** In-process change bus. Every surface subscribed over SSE sees the same queue. */
export const proposalBus = new EventPublisher<{ changed: Proposal }>();

export class ProposalNotFoundError extends Error {
  constructor() {
    super("Proposal not found");
  }
}

/** The row changed between read and write (another surface acted first). */
export class ProposalConflictError extends Error {
  constructor() {
    super("Proposal changed concurrently, reload and retry");
  }
}

/** Who triggered a change: the user, or the AI acting through chat or the agent. */
export type Actor = Proposal["actor"];

function changed(proposal: Proposal, action: string, by: Actor) {
  log.info({
    action: `atlas.${action}`,
    by,
    proposalId: proposal.id,
    actionType: proposal.actionType,
    status: proposal.status,
  });
  proposalBus.publish("changed", proposal);
  return proposal;
}

export type NewProposal = {
  userId: string;
  actor: Proposal["actor"];
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
};

/** Creates a pending proposal. Repeating the idempotency key returns the first one. */
export async function createProposal(db: Database, input: NewProposal): Promise<Proposal> {
  const [created] = await db
    .insert(proposals)
    .values(input)
    .onConflictDoNothing({ target: proposals.idempotencyKey })
    .returning();
  if (created) return changed(created, "PROPOSAL_CREATED", input.actor);

  const [existing] = await db
    .select()
    .from(proposals)
    .where(
      and(eq(proposals.idempotencyKey, input.idempotencyKey), eq(proposals.userId, input.userId)),
    );
  if (!existing) throw new ProposalConflictError();
  return existing;
}

export function listProposals(db: Database, userId: string, status?: Proposal["status"]) {
  return db
    .select()
    .from(proposals)
    .where(and(eq(proposals.userId, userId), status ? eq(proposals.status, status) : undefined))
    .orderBy(desc(proposals.createdAt))
    .limit(200);
}

export async function getProposal(db: Database, id: string, userId: string) {
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.id, id), eq(proposals.userId, userId)));
  if (!row) throw new ProposalNotFoundError();
  return row;
}

type Decision =
  | { event: "approve" | "reject" }
  | { event: "edit"; summary?: string; payload?: Record<string, unknown> };

const auditAction = {
  approve: "PROPOSAL_APPROVED",
  reject: "PROPOSAL_REJECTED",
  edit: "PROPOSAL_EDITED",
} as const;

/**
 * Applies a decision or an edit. The update only matches the status that was read, so two
 * surfaces acting at once cannot both win. Only the user may approve or reject.
 */
export async function decide(
  db: Database,
  id: string,
  userId: string,
  decision: Decision,
  by: Actor = "user",
): Promise<Proposal> {
  if (decision.event !== "edit" && by !== "user") {
    throw new Error("Only the user can approve or reject a proposal");
  }
  const current = await getProposal(db, id, userId);
  const status = transition(current.status, decision.event);
  const [updated] = await db
    .update(proposals)
    .set(
      decision.event === "edit"
        ? {
            status,
            payload: decision.payload ?? current.payload,
            summary: decision.summary ?? current.summary,
          }
        : { status },
    )
    .where(and(eq(proposals.id, id), eq(proposals.status, current.status)))
    .returning();
  if (!updated) throw new ProposalConflictError();
  return changed(updated, auditAction[decision.event], by);
}

/**
 * Executes an approved proposal at most once. The claim sets `executionStartedAt` only if
 * it is still null, so a retry or a concurrent call returns the row without running again.
 * Without an executor for its action type the proposal stays approved.
 */
export async function executeProposal(
  db: Database,
  id: string,
  executors: Record<string, Executor>,
): Promise<Proposal> {
  const [current] = await db.select().from(proposals).where(eq(proposals.id, id));
  if (!current) throw new ProposalNotFoundError();
  const executor = executors[current.actionType];
  if (!executor) return current;

  const [claimed] = await db
    .update(proposals)
    .set({ executionStartedAt: new Date() })
    .where(
      and(
        eq(proposals.id, id),
        eq(proposals.status, "approved"),
        isNull(proposals.executionStartedAt),
      ),
    )
    .returning();
  if (!claimed) {
    const [latest] = await db.select().from(proposals).where(eq(proposals.id, id));
    return latest!;
  }

  let update: Partial<Proposal>;
  try {
    const result = await executor(claimed.payload, claimed);
    update = { status: transition(claimed.status, "execute"), result: result ?? null };
  } catch (error) {
    update = { status: transition(claimed.status, "fail"), error: (error as Error).message };
  }
  const [done] = await db.update(proposals).set(update).where(eq(proposals.id, id)).returning();
  return changed(
    done!,
    update.status === "executed" ? "PROPOSAL_EXECUTED" : "PROPOSAL_FAILED",
    "user",
  );
}

/** Action executors by action type. Empty until connectors land (send_email in #12). */
export const executors: Record<string, Executor> = {};
