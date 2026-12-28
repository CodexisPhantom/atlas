import type { ToolCall, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import type { z } from "zod";

import type { Proposal } from "../approvals/service";

export type Tool = {
  definition: ToolDefinition;
  /** Must not send anything. Outgoing actions only go through the approval queue. */
  run(args: Record<string, unknown>, call: ToolCall): Promise<unknown>;
};

export type ToolContext = { db: Database; userId: string; sessionId: string };

/** One approval-queue action type: its payload shape, queue preview and runner. */
export type ProposalType = {
  actionType: string;
  schema: z.ZodType<Record<string, unknown>>;
  preview(payload: Record<string, unknown>): string;
  execute(payload: Record<string, unknown>, proposal: Proposal): Promise<unknown>;
};

/**
 * A capability declares its chat tools and proposal types in one module.
 * Tools that change something may only create a proposal; execute runs after approval.
 */
export type Capability = {
  name: string;
  proposalTypes?: readonly ProposalType[];
  tools?: (context: ToolContext) => readonly Tool[];
};
