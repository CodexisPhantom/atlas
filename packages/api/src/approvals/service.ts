import type { Database } from "@atlas/db";
import { proposals } from "@atlas/db/schema/proposals";
import { EventPublisher } from "@orpc/server";
import { atlasAudit, type AuditActor } from "@atlas/auth/audit";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { audit, auditDiff, auditRedactPreset, type AuditInput } from "evlog";

import type { CapabilityRegistry } from "../capabilities/registry";
import { SafeToolError } from "../errors";
import { InvalidTransitionError, transition } from "./state";

export type Proposal = typeof proposals.$inferSelect;

/** Runs an approved action. Throwing marks the proposal failed. */
export type Executor = {
  (payload: Record<string, unknown>, proposal: Proposal): Promise<unknown>;
  /** Projects the execution result to fields safe for PROPOSAL_EXECUTED. None audited without it. */
  auditResult?(result: unknown): unknown;
};

/** In-process change bus. Every surface subscribed over SSE sees the same queue. */
export const proposalBus = new EventPublisher<{ changed: Proposal }>();

export class ProposalNotFoundError extends SafeToolError {
  constructor() {
    super("Proposal not found");
  }
}

/** The row changed between read and write (another surface acted first). */
export class ProposalConflictError extends SafeToolError {
  constructor() {
    super("Proposal changed concurrently, reload and retry");
  }
}

/** The AI asked for a decision only the user may take. */
export class ProposalForbiddenError extends SafeToolError {
  constructor() {
    super("Only the user can approve or reject a proposal");
  }
}

/** Who triggered a change: the user, or the AI acting through chat or the agent. */
export type Actor = Proposal["actor"];

type ProposalAction = Exclude<keyof typeof atlasAudit, "_prefix" | "_actions" | "AUTH_DENIED">;

function auditActor(by: Actor, userId: string): AuditActor {
  return by === "user" ? { type: "user", id: userId } : { type: "agent", id: by };
}

/** One audit event per proposal action, success or not. */
function auditProposal(
  action: ProposalAction,
  target: Pick<Proposal, "id" | "userId"> & Partial<Proposal>,
  by: Actor,
  extra: Pick<AuditInput, "outcome" | "reason" | "changes"> = {},
) {
  audit(
    atlasAudit[action]({
      actor: auditActor(by, target.userId),
      target: { id: target.id, actionType: target.actionType, status: target.status },
      outcome: "success",
      ...extra,
    }),
  );
}

function changed(
  proposal: Proposal,
  action: ProposalAction,
  by: Actor,
  changes?: AuditInput["changes"],
) {
  auditProposal(action, proposal, by, { changes });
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

export class UnknownProposalTypeError extends SafeToolError {
  constructor(readonly actionType: string) {
    super(`Unknown proposal type "${actionType}"`);
  }
}

/**
 * Creates a pending proposal. Repeating the idempotency key returns the first one.
 * The payload is stored without schema validation so it can be drafted and then edited;
 * previews parse it when they can and executors validate it before acting.
 */
export async function createProposal(
  db: Database,
  input: NewProposal,
  registry: CapabilityRegistry,
): Promise<Proposal> {
  if (!registry.proposalType(input.actionType)) {
    throw new UnknownProposalTypeError(input.actionType);
  }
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

/** Reads a proposal of this user. A missing or foreign id is audited as a denial. */
export async function getProposal(db: Database, id: string, userId: string, by: Actor = "user") {
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.id, id), eq(proposals.userId, userId)));
  if (!row) {
    audit(
      atlasAudit.AUTH_DENIED({
        actor: auditActor(by, userId),
        target: { id, kind: "proposal" },
        outcome: "denied",
        reason: "Proposal not found or not owned",
      }),
    );
    throw new ProposalNotFoundError();
  }
  return row;
}

type Decision =
  | { event: "approve"; updatedAt?: Date }
  | { event: "reject" }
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
  const action = auditAction[decision.event];
  if (decision.event !== "edit" && by !== "user") {
    const error = new ProposalForbiddenError();
    auditProposal(action, { id, userId }, by, { outcome: "denied", reason: error.message });
    throw error;
  }
  const current = await getProposal(db, id, userId, by);
  if (
    decision.event === "approve" &&
    decision.updatedAt &&
    current.updatedAt.getTime() !== decision.updatedAt.getTime()
  ) {
    const error = new ProposalConflictError();
    auditProposal(action, current, by, { outcome: "failure", reason: error.message });
    throw error;
  }
  let status: Proposal["status"];
  try {
    status = transition(current.status, decision.event);
  } catch (error) {
    if (error instanceof InvalidTransitionError) {
      auditProposal(action, current, by, { outcome: "failure", reason: error.message });
    }
    throw error;
  }
  const stamp = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
  const [updated] = await db
    .update(proposals)
    .set(
      decision.event === "edit"
        ? {
            status,
            payload: decision.payload ?? current.payload,
            summary: decision.summary ?? current.summary,
            updatedAt: stamp,
          }
        : { status, updatedAt: stamp },
    )
    .where(
      and(
        eq(proposals.id, id),
        eq(proposals.status, current.status),
        decision.event === "approve" && decision.updatedAt
          ? sql`date_trunc('milliseconds', ${proposals.updatedAt}) = ${new Date(current.updatedAt.getTime())}`
          : undefined,
      ),
    )
    .returning();
  if (!updated) {
    const error = new ProposalConflictError();
    auditProposal(action, current, by, { outcome: "failure", reason: error.message });
    throw error;
  }
  const noteSummary = current.actionType === "create_note" || current.actionType === "link_note";
  const contactAction = current.actionType.endsWith("_contact");
  const calendarEvent = current.actionType === "create_event";
  const changes =
    decision.event === "edit"
      ? auditDiff(
          { summary: current.summary, payload: current.payload },
          { summary: updated.summary, payload: updated.payload },
          {
            redactPaths: [
              ...(auditRedactPreset.paths ?? []),
              ...(noteSummary || contactAction || calendarEvent ? ["summary"] : []),
              ...(contactAction
                ? ["payload.before", "payload.before.**", "payload.after", "payload.after.**"]
                : []),
              ...(calendarEvent
                ? [
                    "payload.summary",
                    "payload.description",
                    "payload.location",
                    "payload.attendees",
                    "payload.attendees.**",
                    "result.summary",
                  ]
                : []),
              "payload.text",
              "payload.html",
              "payload.content",
            ],
          },
        )
      : undefined;
  return changed(updated, action, by, changes);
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
  const executor = Object.hasOwn(executors, current.actionType)
    ? executors[current.actionType]
    : undefined;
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
  if (update.status === "executed") {
    const audited = executor.auditResult?.(done!.result);
    const changes =
      audited === undefined
        ? undefined
        : auditDiff(
            {},
            { result: audited },
            {
              redactPaths: [
                ...(auditRedactPreset.paths ?? []),
                "result.text",
                "result.html",
                "result.body",
                "result.content",
              ],
              includeAfter: true,
            },
          );
    return changed(done!, "PROPOSAL_EXECUTED", "user", changes);
  }
  auditProposal("PROPOSAL_FAILED", done!, "user", {
    outcome: "failure",
    reason: done!.error ?? "",
  });
  proposalBus.publish("changed", done!);
  return done!;
}
