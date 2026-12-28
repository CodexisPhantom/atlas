import { proposalStatuses } from "@atlas/db/schema/proposals";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import {
  createProposal,
  decide,
  executeProposal,
  listProposals,
  proposalBus,
  ProposalConflictError,
  ProposalForbiddenError,
  ProposalNotFoundError,
  UnknownProposalTypeError,
  type Proposal,
} from "../approvals/service";
import { InvalidTransitionError } from "../approvals/state";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { protectedProcedure } from "../index";

const id = z.object({ id: z.string() });
const payload = z.record(z.string(), z.unknown());

function withPreview(registry: CapabilityRegistry, proposal: Proposal) {
  return { ...proposal, preview: registry.preview(proposal.actionType, proposal.payload) };
}

/** Maps service errors to API errors. */
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProposalNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof ProposalForbiddenError) {
      throw new ORPCError("FORBIDDEN", { message: error.message });
    }
    if (error instanceof UnknownProposalTypeError) {
      throw new ORPCError("BAD_REQUEST", { message: error.message });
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
    .handler(async ({ context, input }) => {
      const registry = createCapabilityRegistry({
        db: context.db,
        encryptionKey: context.encryptionKey,
      });
      const rows = await listProposals(context.db, context.session.user.id, input?.status);
      return rows.map((proposal) => withPreview(registry, proposal));
    }),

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
      guard(() => {
        const registry = createCapabilityRegistry({
          db: context.db,
          encryptionKey: context.encryptionKey,
        });
        return createProposal(
          context.db,
          {
            ...input,
            userId: context.session.user.id,
            actor: "user",
            idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
          },
          registry,
        ).then((proposal) => withPreview(registry, proposal));
      }),
    ),

  /** Approves, then executes when an executor exists for the action type. */
  approve: protectedProcedure.input(id.extend({ updatedAt: z.coerce.date() })).handler(({ context, input }) =>
    guard(async () => {
      const registry = createCapabilityRegistry({
        db: context.db,
        encryptionKey: context.encryptionKey,
      });
      await decide(context.db, input.id, context.session.user.id, {
        event: "approve",
        updatedAt: input.updatedAt,
      });
      const executed = await executeProposal(context.db, input.id, registry.executors());
      return withPreview(registry, executed);
    }),
  ),

  reject: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(async () => {
      const registry = createCapabilityRegistry({
        db: context.db,
        encryptionKey: context.encryptionKey,
      });
      const rejected = await decide(context.db, input.id, context.session.user.id, {
        event: "reject",
      });
      return withPreview(registry, rejected);
    }),
  ),

  edit: protectedProcedure
    .input(id.extend({ summary: z.string().min(1).max(500).optional(), payload }))
    .handler(({ context, input }) =>
      guard(async () => {
        const registry = createCapabilityRegistry({
          db: context.db,
          encryptionKey: context.encryptionKey,
        });
        const edited = await decide(context.db, input.id, context.session.user.id, {
          event: "edit",
          summary: input.summary,
          payload: input.payload,
        });
        return withPreview(registry, edited);
      }),
    ),

  /** Streams every change to the caller's proposals over SSE. */
  subscribe: protectedProcedure.handler(async function* ({
    context,
    signal,
  }): AsyncGenerator<Proposal & { preview: string | null }> {
    const registry = createCapabilityRegistry({
      db: context.db,
      encryptionKey: context.encryptionKey,
    });
    for await (const proposal of proposalBus.subscribe("changed", { signal })) {
      if (proposal.userId === context.session.user.id) {
        yield withPreview(registry, proposal);
      }
    }
  }),
};
