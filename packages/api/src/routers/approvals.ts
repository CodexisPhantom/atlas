import { proposals, proposalStatuses } from "@atlas/db/schema/proposals";
import { ORPCError } from "@orpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import {
  createProposal,
  decide,
  executeProposal,
  executors,
  proposalBus,
  ProposalConflictError,
  ProposalNotFoundError,
  type Proposal,
} from "../approvals/service";
import { InvalidTransitionError } from "../approvals/state";
import { protectedProcedure } from "../index";

const id = z.object({ id: z.string() });
const payload = z.record(z.string(), z.unknown());

/** Maps service errors to API errors. */
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProposalNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof InvalidTransitionError || error instanceof ProposalConflictError) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    throw error;
  }
}

export const approvalsRouter = {
  list: protectedProcedure
    .input(z.object({ status: z.enum(proposalStatuses).optional() }).optional())
    .handler(({ context, input }) =>
      context.db
        .select()
        .from(proposals)
        .where(
          and(
            eq(proposals.userId, context.session.user.id),
            input?.status ? eq(proposals.status, input.status) : undefined,
          ),
        )
        .orderBy(desc(proposals.createdAt))
        .limit(200),
    ),

  create: protectedProcedure
    .input(
      z.object({
        actionType: z.string().min(1).max(100),
        summary: z.string().min(1).max(500),
        payload: payload.default({}),
        idempotencyKey: z.string().min(1).max(200).optional(),
      }),
    )
    .handler(({ context, input }) =>
      createProposal(context.db, {
        ...input,
        userId: context.session.user.id,
        actor: "user",
        idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
      }),
    ),

  /** Approves, then executes when an executor exists for the action type. */
  approve: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(async () => {
      await decide(context.db, input.id, context.session.user.id, { event: "approve" });
      return executeProposal(context.db, input.id, executors);
    }),
  ),

  reject: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => decide(context.db, input.id, context.session.user.id, { event: "reject" })),
    ),

  edit: protectedProcedure
    .input(id.extend({ summary: z.string().min(1).max(500).optional(), payload }))
    .handler(({ context, input }) =>
      guard(() =>
        decide(context.db, input.id, context.session.user.id, {
          event: "edit",
          summary: input.summary,
          payload: input.payload,
        }),
      ),
    ),

  /** Streams every change to the caller's proposals over SSE. */
  subscribe: protectedProcedure.handler(async function* ({
    context,
    signal,
  }): AsyncGenerator<Proposal> {
    for await (const proposal of proposalBus.subscribe("changed", { signal })) {
      if (proposal.userId === context.session.user.id) yield proposal;
    }
  }),
};
